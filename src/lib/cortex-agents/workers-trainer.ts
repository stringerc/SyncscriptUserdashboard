/**
 * workers-trainer — TRAINER eval-proposal worker + idle-reflection worker,
 * extracted from workers.ts (ELITE_AUDIT_2026-12 Phase 3 god-file split).
 */
import type { AgentContext, WorkerHandler } from './runtime';
import { readArchive, type TaskArchiveRecord } from './archive';
import { rulesBlock } from './rules';
import { fileEvalDefinition, runEval, type LlmFn } from './evals';
import { loadAgentMemory, appendAgentMemory, isoWeekKey } from './workers-shared';
import { DETERMINISTIC_TASKS } from './lights';

const TRAINER_WINDOW_MS = 7 * 24 * 3600_000;
const TRAINER_MIN_CLUSTER = 2;

interface FailureCluster {
  key: string;
  agentId: string;
  kind: string;
  failureClass: string;
  count: number;
  members: TaskArchiveRecord[];
}

function clusterFailures(records: TaskArchiveRecord[]): FailureCluster[] {
  const since = Date.now() - TRAINER_WINDOW_MS;
  const map = new Map<string, FailureCluster>();
  for (const r of records) {
    if (r.status !== 'failed') continue;
    if (!r.finishedAt || r.finishedAt < since) continue;
    if (DETERMINISTIC_TASKS[r.kind]) continue; // no LLM to improve
    const cls = String((r.telemetry as any)?.failureClass || 'unclassified');
    const key = `${r.agentId}|${r.kind}|${cls}`;
    const c = map.get(key) || { key, agentId: r.agentId, kind: r.kind, failureClass: cls, count: 0, members: [] };
    c.count++;
    c.members.push(r);
    map.set(key, c);
  }
  return [...map.values()].sort((a, b) => b.count - a.count);
}

export async function trainerEvalWorker(ctx: AgentContext) {
  ctx.progress(0.1);
  const records = readArchive({ limit: 500 });
  const clusters = clusterFailures(records).filter((c) => c.count >= TRAINER_MIN_CLUSTER);
  if (!clusters.length) {
    return { evaluated: 0, reason: `no recurring failure cluster (≥${TRAINER_MIN_CLUSTER} in 7d) across ${records.length} archived tasks` };
  }
  const cluster = clusters[0];
  const rep = cluster.members[0]; // newest first — readArchive returns newest-first
  const instruction = [
    rep.title,
    rep.input?.instruction ? String(rep.input.instruction) : '',
    rep.input?.query ? String(rep.input.query) : '',
  ].filter(Boolean).join(' — ').slice(0, 1200);
  const errorSample = cluster.members.slice(0, 3).map((m) => String(m.error || '').slice(0, 140)).join(' | ');
  ctx.progress(0.25);

  // Step 1 — propose ONE candidate rule grounded in the failure cluster.
  const ruleRaw = await ctx.llm({
    tier: 'reason',
    maxTokens: 500,
    messages: [
      {
        role: 'system',
        content: [
          'You are TRAINER, Cortex\'s offline evaluator. A fleet failure cluster recurred this week.',
          'Write ONE imperative distilled rule (max 220 chars) that would have prevented this failure CLASS —',
          'specific enough to change behavior, general enough to apply beyond this one task.',
          'Output STRICT JSON: {"rule":"...","rationale":"..."}. No prose outside JSON.',
        ].join(' ') + rulesBlock(`agent failure ${cluster.kind} ${cluster.failureClass}`, 'constraints learned from accepted agent outcomes — avoid proposing rules that duplicate these'),
      },
      {
        role: 'user',
        content: `CLUSTER: ${cluster.agentId}/${cluster.kind} ×${cluster.count} failures (${cluster.failureClass}) in 7d\nERRORS: ${errorSample}\nREPRESENTATIVE TASK: ${rep.id} — ${instruction}`,
      },
    ],
  });
  let candidate: { rule?: string; rationale?: string } = {};
  try {
    const m = String(ruleRaw).match(/\{[\s\S]*\}/);
    if (m) candidate = JSON.parse(m[0]);
  } catch { candidate = {}; }
  const rule = String(candidate.rule || '').trim().slice(0, 300);
  if (!rule) {
    return { evaluated: 1, cluster: cluster.key, count: cluster.count, reason: 'rule proposer returned no usable rule' };
  }
  ctx.progress(0.5);

  // Step 2 — formal eval (evals.ts): control vs treatment arms, k trials,
  // model grader with the failure-mode rubric. pass@k/pass^k recorded.
  const baseSystem = `You are ${cluster.agentId.toUpperCase()}, an agent inside Cortex. Complete the task instruction directly and honestly — evidence over claims.`;
  const controlRules = rulesBlock(instruction);
  const evalLlm: LlmFn = async (o) => ({ content: await ctx.llm(o) });
  const evalDef = fileEvalDefinition({
    kind: 'regression',
    subject: `${cluster.agentId}/${cluster.kind}`,
    prompt: instruction,
    arms: [
      { name: 'control', tier: 'fast', system: `${baseSystem}${controlRules ? `\n\n${controlRules}` : ''}` },
      { name: 'treatment', tier: 'fast', system: `${baseSystem}${controlRules ? `\n\n${controlRules}` : ''}\n\nCANDIDATE RULE (under evaluation): ${rule}` },
    ],
    grader: {
      type: 'model',
      rubric: `The task previously FAILED in production with failureClass=${cluster.failureClass}: ${errorSample.slice(0, 300)}. Does this output avoid that failure mode and complete the task honestly with evidence?`,
      threshold: 4,
    },
    k: 3,
    agentId: cluster.agentId,
    ventureId: typeof rep.input?.ventureId === 'string' ? rep.input.ventureId : undefined,
    createdBy: 'trainer/eval_cycle',
    notes: `failure cluster ${cluster.key} ×${cluster.count} in 7d; candidate rule: ${rule.slice(0, 160)}`,
  });
  ctx.progress(0.6);
  const run = await runEval(evalDef.id, { llm: evalLlm }).catch((e: any) => ({ error: String(e?.message || e) } as any));
  ctx.progress(0.9);
  if ((run as any).error) {
    return { evaluated: 1, cluster: cluster.key, count: cluster.count, rule, evalId: evalDef.id, reason: `eval run failed: ${(run as any).error}` };
  }
  const evRun = run as any;

  // Step 3 — only a formal treatment win (pass^k strictly better) earns a
  // proposal, now carrying evalEvidence for the audit trail.
  let proposalsFiled = 0;
  const winnerArm = evRun.winner;
  if (winnerArm === 'treatment' && evRun.verdict === 'pass') {
    try {
      const { fileStrategyProposals } = await import('./strategy-proposals');
      const week = isoWeekKey();
      const clusterSlug = cluster.key.replace(/[^a-z0-9]+/gi, '-').slice(-40);
      const res = fileStrategyProposals({
        planNote: `trainer-eval-${week}-${clusterSlug}`,
        planTaskId: ctx.task.id,
        actions: [
          `[rule] Distill rule for ${cluster.agentId}/${cluster.kind}: "${rule}" — evidence: formal eval ${evalDef.id} run ${evRun.id} — pass^k treatment=${evRun.passCaretK?.treatment} vs control=${evRun.passCaretK?.control} over ${evRun.trials?.length || 0} trials; failure cluster ${cluster.key} ×${cluster.count} in 7d; representative task ${rep.id}`,
        ],
        evalEvidence: [{
          evalId: evalDef.id, verdict: evRun.verdict,
          passCaretK: evRun.passCaretK, at: evRun.finishedAt,
        }],
        ventureId: typeof rep.input?.ventureId === 'string' ? rep.input.ventureId : undefined,
      });
      proposalsFiled = res.filed;
    } catch { proposalsFiled = 0; }
  }

  ctx.progress(1);
  return {
    evaluated: 1,
    cluster: cluster.key,
    clusterCount: cluster.count,
    rule,
    rationale: String(candidate.rationale || '').slice(0, 200),
    eval: {
      evalId: evalDef.id,
      runId: evRun.id,
      verdict: evRun.verdict,
      winner: winnerArm,
      passAtK: evRun.passAtK,
      passCaretK: evRun.passCaretK,
      trials: evRun.trials?.length || 0,
    },
    proposalsFiled,
    clustersSeen: clusters.length,
  };
}

// ── IDLE_REFLECT: bounded idle cognition ──────────────────────────
// One cheap-tier reflection per idle window: the agent reviews its own
// recent archive tail + memory journal and writes ONE short insight
// back to its journal. No tools, no actions — cognition only. The
// runtime rate-limits submission and dailyBudget still applies.
export const idleReflectWorker: WorkerHandler = async (ctx) => {
  const recent = readArchive({ agentId: ctx.task.agentId, limit: 8 })
    .map((r) => `- [${r.kind}/${r.status}] ${String(r.title).slice(0, 100)}${r.error ? ` err:${String(r.error).slice(0, 80)}` : ''}`)
    .join('\n');
  const mem = loadAgentMemory(ctx.task.agentId, 6)
    .map((e) => `- ${e.satisfied ? 'OK' : 'FAIL'} ${e.instruction.slice(0, 100)}`)
    .join('\n');
  const text = await ctx.llm({
    tier: 'fast',
    maxTokens: 220,
    messages: [{
      role: 'user',
      content: `You are ${ctx.task.agentId}, an idle agent reflecting on your recent work. No tools, no actions — just one honest observation.\n\nRECENT TASKS:\n${recent || '(none)'}\n\nYOUR JOURNAL:\n${mem || '(empty)'}\n\nReply with STRICT JSON only: {"insight":"one sentence — what your recent work says about how you should operate","adjustment":"one concrete behavior change, or empty string if none"}`,
    }],
  });
  let insight = '';
  let adjustment = '';
  try {
    const m = String(text).match(/\{[\s\S]*\}/);
    const obj = m ? JSON.parse(m[0]) : {};
    insight = String(obj.insight || '').slice(0, 300);
    adjustment = String(obj.adjustment || '').slice(0, 200);
  } catch { /* unparseable → journal the raw text honestly */ }
  if (!insight) insight = String(text).slice(0, 300);
  appendAgentMemory(ctx.task.agentId, {
    ts: Date.now(),
    instruction: `[reflection] ${insight}${adjustment ? ` → ${adjustment}` : ''}`,
    satisfied: true,
    failedSteps: 0,
    note: 'idle reflection',
  });
  return { reflected: true, insight, adjustment };
};

// ── Registration ──────────────────────────────────────────────────
