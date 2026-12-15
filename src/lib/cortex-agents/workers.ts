/**
 * Cortex Agent Workers — Scout, Librarian, Builder (+ Sentinel on-demand).
 *
 * Every worker executes through real channels only:
 *  - LLM calls → ctx.llm() → /api/cortex/agents/llm (matrix-routed)
 *  - Host tools → POST /api/cortex/tools/execute with the sovereign key
 *    (the same governed path the visualizer voice loop uses)
 *  - Web fetches → raw HTTPS (DuckDuckGo HTML search, direct page fetch)
 *
 * No worker may report success without a real result object.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { AgentContext, AgentRuntime, WorkerHandler } from './runtime';
import { mcpPromptBlock } from './mcp-client';
import { computerPromptBlock } from './computer';
import type { AgentId, SpawnSpec, ToolScope } from './types';
import { registerWardenWorker } from './warden';
import { registerDistributorWorker } from './distribution';
import { runForecastCycle, type RoutedForecast, type ProbeDeps } from './forecaster';
import { makePrepWorker } from './prep';
import {
  gatherContextCached,
  gatherFieldsCached,
  temporalContextProvider,
  eventlogContextProvider,
  signalsFieldProvider,
  agentGraphFieldProvider,
  agentDependencyProvider,
  worldModelFieldProvider,
  causalFieldProvider,
} from './context-aggregator';
import { readEvents } from './eventlog';
import {
  createContextPassport,
  forwardContextPassport,
  hydrateContextPassport,
  attachContextPassport,
} from './context-passport';
import { makeBriefWorker } from './brief';
import { makeDebriefWorker } from './debrief';
import { makeStrategistWorker } from './strategist';
import { runCounselPosition } from './counsel-position';
import { getCortexProactiveInitiative } from '../cortex-proactive-initiative';
import { relevantRules, rulesBlock } from './rules';
import { recallCortexMemory } from '../cortex-memory';
import { BASE, toolExecute, str, retryNote, expandTaskSpec, designBlock, specBlock, ENGINEERING_DISCIPLINE, verifyArtifactOnDisk, verifyArtifactContent, writeStepLockKeys, readStepLockKeys, effectiveTaskLockPriority, isDeepWorkTask, taskLockPriority, ArtifactVerificationError, resolveArtifactPath, extractShellWriteTargets, collectExpectedArtifacts, verifyExpectedArtifacts, type TaskSpec, type ArtifactCheckEntry, type ArtifactVerificationSummary } from './workers-shared';
import { acquireResourceLocks, acquireSharedResourceLocks, releaseResourceLock, releaseSharedResourceLock, startLockHeartbeat } from './resource-locks';
import { devinWorker, antigravityWorker, claudecodeWorker, openclawWorker, hermesWorker } from './workers-bridges';
import { blastLane, TIER2_RE, type BlastLane } from './blast-lane';
import { loadAgentMemory, appendAgentMemory, memoryBlock, loadFleetMemory, appendFleetMemory, fleetMemoryBlock } from './workers-shared';
import { registerFleetIntent, noteFleetIntentPaths, clearFleetIntent, startFleetIntentHeartbeat, intentKeywords, fleetIntentPulseBlock } from './fleet-intents';
import { trainerEvalWorker, idleReflectWorker } from './workers-trainer';
import { sentinelWorker, scoutWorker, librarianWorker, verifyGateWorker } from './workers-research';
import { docAssemblyWorker } from './workers-doc';
import { custodySynthesizeWorker } from './custody-synthesizer';
import { exhibitPacketWorker } from './exhibit-packet';
import {
  formatNumberedMaterial,
  indexUnifiedDiff,
  verifyReviewerClaims,
  dawidSkeneAggregate,
  parseReviewerPayload,
  stripCommentsForTokenCheck,
  type BinaryCriterionVote,
  type MaterialEntry,
} from './judge-panel';
export { expandTaskSpec };
export type { TaskSpec };
export { blastLane };
export type { BlastLane } from './blast-lane';



const builderWorker: WorkerHandler = async (ctx) => {
  if (ctx.task.kind === 'verify_gate') return verifyGateWorker(ctx);
  // 'doc' kind: long-form deliverable assembly — gather → draft → write →
  // verify. Builder's one-shot plan can't carry document-sized write_file
  // args, so document tasks route to the scribe pipeline instead.
  if (ctx.task.kind === 'doc' || ctx.task.kind === 'assemble') return docAssemblyWorker(ctx);
  if (ctx.task.kind === 'custody_synthesize' || ctx.task.kind === 'trial_brief') return custodySynthesizeWorker(ctx);
  if (ctx.task.kind === 'exhibit_packet') return exhibitPacketWorker(ctx);
  const rawInstruction = str(ctx.task.input.instruction || ctx.task.input.query);
  if (!rawInstruction) throw new Error('builder requires input.instruction');
  // Verify-kind contract: verification tasks must EXECUTE commands and
  // report PASS/FAIL with real output — a read-only inspection is an
  // automatic fail (learned from task-mxowq7b3-s reading files only).
  const instruction = ctx.task.kind === 'verify'
    ? `VERIFY CONTRACT — EXECUTE, do not inspect: for every numbered check use run_command to run the actual command (npm/tsx/cat/grep/node as appropriate). Reading files alone is an automatic FAIL. Report PASS or FAIL per check with the real command output, then one verdict line per check.\n\n${rawInstruction}`
    : rawInstruction;
  const taskStartMs = Date.now();

  // Fleet intent gossip: broadcast what this task is doing so siblings
  // see related live work before duplicating or colliding with it.
  const intentKw = intentKeywords(instruction);
  registerFleetIntent({
    taskId: ctx.task.id,
    agentId: ctx.task.agentId || 'builder',
    kind: ctx.task.kind || 'build',
    summary: instruction,
    keywords: intentKw,
    priority: taskLockPriority(ctx.task),
    deepWork: isDeepWorkTask(ctx.task),
  });
  const stopIntentHb = startFleetIntentHeartbeat(ctx.task.id);
  const endIntent = () => { stopIntentHb(); clearFleetIntent(ctx.task.id); };

  ctx.progress(0.1);
  const distilledRules = relevantRules(instruction);
  const memoryCtx = await recallCortexMemory(instruction, { budget: 'low', timeoutMs: 2500 });
  // Cross-task + cross-agent memory: her own journal plus what sibling
  // agents already learned about this kind of work.
  const priorMissions = loadAgentMemory('builder', 8);
  const fleetFindings = loadFleetMemory(instruction, 6, 'builder');
  // Spec expansion: terse instruction → contract (objective/constraints/
  // non-goals/verification) before planning. Fail-soft to raw instruction.
  const spec = await expandTaskSpec(ctx.llm, instruction + retryNote(ctx.task.input), 'reason');
  ctx.progress(0.2);
  // Plan step: reason about the task into concrete tool steps. One retry
  // with a corrective nudge — small models sometimes answer in prose.
  const planMessages = [
    {
      role: 'system',
      content: `You are BUILDER, Cortex's engineering operative. Given a coding task, output a JSON array of steps, each {"tool": "<name>", "args": {...}, "why": "..."}. Allowed tools: read_file, write_file, edit_file, list_dir, run_command, search_code, mcp_list, mcp_call, computer_exec, computer_screenshot, computer_status, runtime_wire, formal_math, harness2. Prefer read/search before write. For service endpoint/port/LaunchAgent wiring (e.g. HERMES_EXECUTOR_URL, CORTEX_LORA_SERVE_URL, com.syncscript.*), use runtime_wire (inspect -> set -> kickstart_launchagent -> run_hermes_ping) instead of mutating encrypted .env.local directly. For Lean 4 proof checks, Proof-DAG search, Lemma RAG, or SymPy/Z3 falsification, use formal_math. For recursive prompt/skill/harness Propose–Probe–Compose optimization, use harness2. If the task needs anything destructive or external (deploy, push, rm -rf, purchases, messages to people), output {"veto": true, "reason": "..."} instead — those become user proposals, never silent execution. Output ONLY the JSON array.${mcpPromptBlock()}${computerPromptBlock()}${distilledRules ? `\n\nDISTILLED RULES (constraints learned from accepted agent outcomes — follow unless they conflict with governance):\n${distilledRules}` : ''}${memoryCtx ? `\n\n${memoryCtx}` : ''}${ENGINEERING_DISCIPLINE}`,
    },
    { role: 'user', content: instruction + specBlock(spec) + designBlock() + retryNote(ctx.task.input) + memoryBlock(priorMissions) + fleetMemoryBlock(fleetFindings) + fleetIntentPulseBlock({ taskId: ctx.task.id, keywords: intentKw }) },
  ];
  let planText = await ctx.llm({ tier: 'reason', maxTokens: 700, messages: planMessages });
  ctx.progress(0.3);

  let steps: any[] = [];
  const tryParse = (text: string) => {
    try {
      const m = text.match(/\[[\s\S]*\]/);
      const parsed = m ? JSON.parse(m[0]) : null;
      return Array.isArray(parsed) ? parsed : [];
    } catch { return []; }
  };
  steps = tryParse(planText);
  if (!steps.length) {
    planText = await ctx.llm({
      tier: 'reason', maxTokens: 700,
      messages: [...planMessages,
      { role: 'assistant', content: planText.slice(0, 1500) },
      { role: 'user', content: 'That was not a valid JSON array of steps. Output ONLY the JSON array now — no prose, no markdown fences.' }],
    });
    steps = tryParse(planText);
  }
  if (!Array.isArray(steps) || !steps.length)
    throw new Error(`builder could not decompose task into steps (model returned: ${planText.slice(0, 160).replace(/\s+/g, ' ')})`);

  // Governor gate: veto or tier-2 → convert to proposal, do not execute.
  const risky = steps.find((s) => s?.veto || TIER2_RE.test(JSON.stringify(s)));
  if (risky) {
    ctx.progress(1);
    endIntent();
    return {
      vetoed: true,
      reason: risky.reason || 'task requires tier-2 approval',
      proposal: { title: ctx.task.title, instruction, steps: steps.slice(0, 5) },
      note: 'Routed to initiative proposal path — nothing was executed.',
    };
  }

  const results: any[] = [];
  const lanes: Record<BlastLane, number> = { contained: 0, reversible: 0, hard: 0 };
  const attemptedWrites: Array<{ path: string; via: string }> = [];
  const wsRoot = str(ctx.task.input.workspace) || process.cwd();
  const resolveOut = (p: string) => resolveArtifactPath(p, wsRoot);
  let i = 0;
  const lockRetried = new Set<number>();
  for (let si = 0; si < Math.min(steps.length, 8); si++) {
    const step = steps[si];
    if (ctx.signal.aborted) throw new Error('cancelled');
    const tool = String(step?.tool || '');
    const args = (step?.args && typeof step.args === 'object') ? step.args : {};
    const argsJson = JSON.stringify(args);
    const lane = blastLane(tool, argsJson);
    lanes[lane]++;
    if (lane === 'hard') {
      results.push({ step: i, tool, vetoed: true, lane, reason: 'hard blast-radius — routed to proposal, never executed' });
      continue;
    }
    // Atomic write lock: a write step must hold its target path before it
    // executes, so two running tasks can't collide mid-flight (Cortex's
    // conflict wish — the lock layer). Waits up to 15s, then fails honestly.
    const lockKeys = writeStepLockKeys(tool, args as Record<string, unknown>, resolveOut);
    const sharedKeys = lockKeys.length ? [] : readStepLockKeys(tool, args as Record<string, unknown>, resolveOut);
    let heldLocks: string[] = [];
    let heldShared: string[] = [];
    if (lockKeys.length) {
      const acq = await acquireResourceLocks(lockKeys, ctx.task.id, ctx.task.agentId, 15_000, effectiveTaskLockPriority(ctx.task));
      if (!acq.ok) {
        // Self-healing coordination: a lock-blocked step (incl. deadlock
        // victim aborts) retries once after a pause — the cycle is broken
        // and the holder drains, so the second attempt usually lands.
        if (!lockRetried.has(si)) {
          lockRetried.add(si);
          lanes[lane]--;
          await new Promise((r) => setTimeout(r, 2_000));
          si--;
          continue;
        }
        const dl = acq.deadlock ? ` — DEADLOCK cycle: ${acq.deadlock.cycle.join(' → ')}` : '';
        results.push({ step: i, tool, lane, ok: false, locked: true, deadlock: acq.deadlock, intentConflict: acq.intentConflict, reason: acq.intentConflict ? `intent conflict — higher-priority live intent overlaps ${acq.intentConflict.length} path(s); step deferred until it drains` : `resource locked by ${acq.holder?.agentId}/${acq.holder?.taskId}${dl} — write deferred after auto-retry` });
        i++;
        ctx.progress(0.3 + 0.7 * (i / Math.min(steps.length, 8)));
        continue;
      }
      heldLocks = acq.acquired;
      noteFleetIntentPaths(ctx.task.id, acq.acquired);
    } else if (sharedKeys.length) {
      // Read/write locks: readers take shared leases — they coexist with
      // each other but queue behind writers (and vice versa). The batch
      // acquire reorders around unsafe waits, arbitrates cycles by
      // priority, and heal-retries silently before reporting blocked.
      const acq = await acquireSharedResourceLocks(sharedKeys, ctx.task.id, ctx.task.agentId, 15_000, effectiveTaskLockPriority(ctx.task));
      heldShared = acq.acquired;
      noteFleetIntentPaths(ctx.task.id, heldShared);
      const blocked: any = acq.ok ? null : acq;
      if (blocked) {
        if (!lockRetried.has(si)) {
          lockRetried.add(si);
          lanes[lane]--;
          for (const k of heldShared) releaseSharedResourceLock(k, ctx.task.id);
          await new Promise((r) => setTimeout(r, 2_000));
          si--;
          continue;
        }
        const dl = blocked.deadlock ? ` — DEADLOCK cycle: ${blocked.deadlock.cycle.join(' → ')}` : '';
        results.push({ step: i, tool, lane, ok: false, locked: true, deadlock: blocked.deadlock, intentConflict: blocked.intentConflict, reason: blocked.intentConflict ? `intent conflict — higher-priority live intent overlaps ${blocked.intentConflict.length} path(s); read deferred until it drains` : `read blocked by ${blocked.holder?.agentId}/${blocked.holder?.taskId || 'queued writer'}${dl} — retry failed after auto-retry` });
        for (const k of heldShared) releaseSharedResourceLock(k, ctx.task.id);
        i++;
        ctx.progress(0.3 + 0.7 * (i / Math.min(steps.length, 8)));
        continue;
      }
    }
    const stopHeartbeat = heldLocks.length ? startLockHeartbeat(heldLocks, ctx.task.id) : null;
    try {
      const out = await toolExecute(tool, args, 45_000, ctx.telemetry);
      results.push({ step: i, tool, lane, ok: out.ok !== false, output: JSON.stringify(out).slice(0, 800) });
      if (tool === 'write_file' || tool === 'edit_file' || tool === 'patch_file') {
        const p = String((args as any).path || (args as any).file || '');
        if (p) attemptedWrites.push({ path: p, via: `step:${tool}` });
      } else if (tool === 'run_command') {
        for (const target of extractShellWriteTargets(String((args as any).command || (args as any).cmd || ''), wsRoot)) {
          attemptedWrites.push({ path: target, via: 'step:run_command' });
        }
      }
    } finally {
      stopHeartbeat?.();
      for (const k of heldLocks) releaseResourceLock(k, ctx.task.id);
      for (const k of heldShared) releaseSharedResourceLock(k, ctx.task.id);
    }
    i++;
    ctx.progress(0.3 + 0.7 * (i / Math.min(steps.length, 8)));
  }

  // ── Artifact self-verification ──
  // "completed" must mean "the artifact exists and is valid", not "the
  // model said so" — verify every attempted write, structured input output,
  // shell redirect target, and instruction-declared deliverable on disk.
  const expectedOutputs = collectExpectedArtifacts(
    { kind: ctx.task.kind, title: ctx.task.title, input: ctx.task.input },
    attemptedWrites,
  );
  const { checks: artifactChecks } = verifyExpectedArtifacts(expectedOutputs, taskStartMs, instruction);
  // Semantic pass — deterministic checks can't judge whether the artifact
  // actually satisfies the instruction. One bounded fast-tier judgment per
  // text artifact (cap 4); fail-open: LLM/parse errors degrade to a note,
  // never a failure. This is the "plausible-but-wrong" layer.
  const SEMANTIC_EXT = /\.(md|markdown|txt|json|ya?ml|ts|tsx|js|jsx|py|sh|html)$/i;
  let semanticJudged = 0;
  for (const c of artifactChecks) {
    if (c.verdict !== 'verified' || !SEMANTIC_EXT.test(c.path) || semanticJudged >= 4) continue;
    semanticJudged++;
    try {
      const head = fs.readFileSync(c.path, 'utf8').slice(0, 12_000);
      const judgeOut = await ctx.llm({
        tier: 'fast',
        maxTokens: 200,
        temperature: 0,
        timeoutMs: 20_000,
        messages: [
          { role: 'system', content: 'You are a strict artifact verifier. Given a task instruction and the artifact it produced, decide whether the artifact actually satisfies the instruction. Output ONLY JSON: {"satisfies":true|false,"reason":"one line"}. Answer false only when the artifact clearly fails the instruction — partial-but-honest work still satisfies.' },
          { role: 'user', content: `INSTRUCTION:\n${instruction.slice(0, 2000)}\n\nARTIFACT (${c.path}):\n${head}` },
        ],
      });
      const jm = String(judgeOut || '').match(/\{[\s\S]*?\}/);
      const jp = jm ? JSON.parse(jm[0]) : null;
      if (jp && jp.satisfies === false) {
        c.verdict = 'semantic-mismatch';
        c.note = `judge: ${String(jp.reason || 'artifact does not satisfy instruction').slice(0, 160)}`;
      } else if (!jp) {
        c.note = c.note ? `${c.note}; semantic-check-inconclusive` : 'semantic-check-inconclusive';
      }
    } catch {
      c.note = c.note ? `${c.note}; semantic-check-unavailable` : 'semantic-check-unavailable';
    }
  }
  const artifactFailures: ArtifactCheckEntry[] = artifactChecks.filter((c) => c.verdict !== 'verified');
  const failed = results.filter((r) => r.vetoed || r.ok === false);
  const requireArtifact = ctx.task.input.requireArtifact === true;
  const missingRequiredArtifact = requireArtifact && artifactChecks.length === 0;
  // Record the outcome — own journal + fleet findings — so the next task
  // (any agent) inherits what this one learned instead of starting cold.
  const avSummary = artifactChecks.length
    ? `${artifactChecks.length - artifactFailures.length}/${artifactChecks.length} artifacts verified`
    : (missingRequiredArtifact ? 'required artifact missing (0 written)' : 'no artifacts declared');
  const outcomeNote = [
    avSummary,
    artifactFailures[0] ? `first failure: ${path.basename(artifactFailures[0].path)}=${artifactFailures[0].verdict}` : '',
    failed.length ? `${failed.length} step failure(s)` : '',
  ].filter(Boolean).join('; ').slice(0, 300);
  const missionSatisfied = failed.length === 0 && artifactFailures.length === 0 && !missingRequiredArtifact;
  const artifactVerification: ArtifactVerificationSummary = {
    declared: artifactChecks.length,
    verified: artifactChecks.length - artifactFailures.length,
    failures: artifactFailures,
    allVerified: !missingRequiredArtifact && artifactChecks.length > 0 && artifactFailures.length === 0,
    semanticJudged,
    checkedAt: Date.now(),
  };
  appendAgentMemory('builder', {
    ts: Date.now(),
    instruction: instruction.slice(0, 300),
    satisfied: missionSatisfied,
    failedSteps: failed.length + artifactFailures.length + (missingRequiredArtifact ? 1 : 0),
    note: outcomeNote || undefined,
  });
  appendFleetMemory({
    ts: Date.now(),
    agentId: 'builder',
    kind: ctx.task.kind || 'build',
    instruction: instruction.slice(0, 300),
    satisfied: missionSatisfied,
    failedSteps: failed.length + artifactFailures.length + (missingRequiredArtifact ? 1 : 0),
    note: outcomeNote || undefined,
  });
  ctx.progress(1);
  endIntent();
  const payload = {
    instruction,
    spec: spec ?? undefined,
    stepsExecuted: results.length,
    lanes,
    results,
    partial: failed.length > 0 || artifactFailures.length > 0 || missingRequiredArtifact,
    failedSteps: failed.length,
    // Honest verification status: the spec names the check; whether it ran
    // is reported, never assumed.
    verification: spec?.verification ? { required: spec.verification, ran: results.some((r) => /test|typecheck|lint|verify|check/i.test(String(r.tool))) } : undefined,
    artifactVerification,
  };
  // Fail-closed gate: never allow builder to report 'completed' when any
  // declared/written artifact fails verification or requireArtifact has 0 outputs.
  if (artifactFailures.length > 0 || missingRequiredArtifact) {
    const first = artifactFailures[0];
    const reason = missingRequiredArtifact
      ? 'artifact_verification_failed: requireArtifact=true but 0 artifacts declared or written'
      : `artifact_verification_failed: ${artifactFailures.length}/${artifactChecks.length} failed (${path.basename(first.path)}=${first.verdict})`;
    throw new ArtifactVerificationError(reason, artifactVerification, payload);
  }
  return payload;
};

// ── Reviewer: read-only code critic ───────────────────────────────
// The article's top keeper: isolates verbose diff/file content and
// returns prioritized findings. Read-only by construction — it only ever
// calls read_file and two fixed git inspection commands.

const reviewerWorker: WorkerHandler = async (ctx) => {
  if (ctx.task.kind === 'verify_gate') return verifyGateWorker(ctx);
  const instruction = str(ctx.task.input.instruction || ctx.task.input.query || ctx.task.title);
  const files = Array.isArray(ctx.task.input.files)
    ? ctx.task.input.files.map(String).filter(Boolean).slice(0, 10)
    : [];
  if (!instruction && !files.length) throw new Error('reviewer requires input.instruction or input.files');

  ctx.progress(0.15);
  let material = '';
  const sources: string[] = [];

  if (files.length) {
    // Adaptive budget: few files → deep reads; many files → shallow slices.
    // A single 20k-char module must not be truncated to 8k or the reviewer
    // audits a file it cannot fully see (observed: verdicts citing
    // "function body is cut off in the material").
    const perFileCap = files.length === 1 ? 40000 : files.length <= 2 ? 20000 : files.length <= 4 ? 12000 : 8000;
    for (const f of files) {
      const out = await toolExecute('read_file', { path: f }, 20_000, ctx.telemetry);
      const content = typeof out?.content === 'string' ? out.content : '';
      if (out?.ok !== false && content) {
        material += `\n\n=== ${f} ===\n${content.slice(0, perFileCap)}`;
        sources.push(f);
      } else {
        sources.push(`${f} (unreadable)`);
      }
    }
  } else {
    // Default scope: the working-tree diff — the canonical review target.
    const [diff, stat] = await Promise.all([
      toolExecute('run_command', { command: 'git diff HEAD', timeout: 20 }, 30_000, ctx.telemetry),
      toolExecute('run_command', { command: 'git status --porcelain', timeout: 10 }, 15_000, ctx.telemetry),
    ]);
    const diffText = String((diff as any)?.stdout || (diff as any)?.result?.stdout || '');
    const statText = String((stat as any)?.stdout || (stat as any)?.result?.stdout || '');
    material = `GIT STATUS:\n${statText.slice(0, 2000)}\n\nDIFF:\n${diffText.slice(0, 30000)}`;
    sources.push('git diff HEAD');
  }
  ctx.progress(0.5);

  if (!material.trim() || material.trim() === 'DIFF:\n')
    throw new Error('reviewer found no material to review (clean tree? pass input.files)');

  const reviewMessages = [
    {
      role: 'system',
      content: 'You are REVIEWER, Cortex\'s read-only code critic and evaluator. Score the material on FIVE axes — accuracy, completeness, clarity, actionability, conciseness — each 1-5. RULES: every score requires an evidence citation (file:line, diff hunk, or quoted text); a score of 5 requires concrete proof, not persuasive prose; if evidence is absent for an axis, cap that axis at 3. Then list findings as CRITICAL (bugs, security, data loss), WARNINGS (design, maintainability, error handling), SUGGESTIONS (style, nits) — cite file:line, describe fixes in one line, never rewrite code. Output ONLY a JSON object: {"scorecard":{"accuracy":n,"completeness":n,"clarity":n,"actionability":n,"conciseness":n,"evidence":["cite1","cite2"]},"verdict":"pass|warn|fail","findings":[{"severity":"critical|warning|suggestion","where":"file:line","issue":"...","fix":"one line"}]}. If material is clean, scorecard axes may be 5 only with citations proving cleanliness.' + rulesBlock(instruction || files.join(' ') || 'code review', 'constraints learned from accepted agent outcomes — follow unless they conflict with the review task'),
    },
    {
      role: 'user',
      content: `REVIEW REQUEST: ${instruction || 'Review the changes.'}\n\nMATERIAL:\n${material.slice(0, 56000)}`,
    },
  ];
  let reviewOut = await ctx.llm({ tier: 'reason', maxTokens: 1600, messages: reviewMessages });
  // Protocol-parroting guard: the reason tier sometimes emits workspace_op
  // fences instead of the JSON contract (same failure SCRIBE's gather had).
  // One bounded retry with an explicit output-only directive before
  // accepting raw text as the finding.
  const isProtocolDump = (t: string): boolean => {
    const fences = String(t || '').match(/```[\s\S]*?```/g) || [];
    const fenceChars = fences.reduce((n, f) => n + f.length, 0);
    return fences.length > 0 && fenceChars > String(t || '').length * 0.5;
  };
  if (isProtocolDump(String(reviewOut)) || !String(reviewOut || '').includes('scorecard')) {
    reviewOut = await ctx.llm({
      tier: 'reason',
      maxTokens: 1600,
      messages: [...reviewMessages, { role: 'user', content: 'CRITICAL: output ONLY the JSON scorecard object — no workspace_op commands, no markdown fences, no commentary.' }],
    });
  }
  ctx.progress(1);
  // Parse the JSON scorecard; fall back to raw text if the model drifted.
  let scorecard: any = null;
  let verdict = 'unknown';
  let findingsList: any[] = [];
  try {
    const m = String(reviewOut).match(/\{[\s\S]*\}/);
    const parsed = m ? JSON.parse(m[0]) : null;
    if (parsed?.scorecard) {
      scorecard = parsed.scorecard;
      verdict = String(parsed.verdict || 'unknown');
      findingsList = Array.isArray(parsed.findings) ? parsed.findings.slice(0, 20) : [];
    }
  } catch { /* fall through to raw */ }
  const findings = scorecard
    ? `VERDICT: ${verdict}\nSCORECARD: ${JSON.stringify(scorecard)}\nFINDINGS:\n${findingsList.map((f: any) => `- [${f.severity}] ${f.where || ''}: ${f.issue || ''} → ${f.fix || ''}`).join('\n')}`
    : reviewOut;
  return { sources, scorecard, verdict, findings, findingsList };
};

// ── Runner: execute → filter → summarize (the context firewall) ───
// Verbose command output never reaches chat or the task result raw —
// the worker holds it server-side and returns a distilled report.

const runnerWorker: WorkerHandler = async (ctx) => {
  const kind = ctx.task.kind;

  // calendar_create — approved Life Radar events write to Apple/Google
  // Calendar via scripts/calendar-create.mjs. Approval already happened
  // upstream (strategy proposal gate); this is the execution half.
  if (kind === 'calendar_create') {
    const ev = (ctx.task.input.calendarEvent || {}) as any;
    if (!ev.title || !ev.startISO) throw new Error('calendar_create requires input.calendarEvent.{title,startISO}');
    ctx.progress(0.2);
    const script = path.join(process.cwd(), 'scripts', 'calendar-create.mjs');
    const parts = [
      `node ${JSON.stringify(script)}`,
      `--title ${JSON.stringify(String(ev.title).slice(0, 200))}`,
      `--start ${JSON.stringify(String(ev.startISO))}`,
    ];
    if (ev.endISO) parts.push(`--end ${JSON.stringify(String(ev.endISO))}`);
    if (ev.allDay) parts.push('--allday');
    if (ev.notes) parts.push(`--notes ${JSON.stringify(String(ev.notes).slice(0, 500))}`);
    const calendars = Array.isArray(ev.calendars) && ev.calendars.length ? ev.calendars.join(',') : 'apple,google';
    parts.push(`--calendars ${JSON.stringify(calendars)}`);
    const out = await toolExecute('run_command', {
      command: parts.join(' '),
      timeout: 90,
    }, 100_000, ctx.telemetry);
    ctx.progress(0.8);
    const stdout = String((out as any)?.stdout || '');
    let parsed: any = null;
    try { parsed = JSON.parse(stdout.slice(stdout.indexOf('CALENDAR_CREATE:') + 17).trim()); } catch { }
    const ok = parsed ? Object.values(parsed).every((r: any) => r?.ok) : out?.ok === true;
    ctx.progress(1);

    // Gap-fill: mirror server-created events into calendar-upcoming.json so
    // tomorrow's brief sees them even if the client feed is stale. Also
    // close the loop on the originating LifeEvent (candidate → added).
    if (ok) {
      try {
        const feedPath = path.join(process.cwd(), '.cortex-runtime', 'calendar-upcoming.json');
        const feed = JSON.parse(fs.readFileSync(feedPath, 'utf8'));
        const events = Array.isArray(feed?.events) ? feed.events : [];
        const startMs = new Date(String(ev.startISO)).getTime();
        const endMs = ev.endISO ? new Date(String(ev.endISO)).getTime() : startMs + 3600_000;
        if (Number.isFinite(startMs) && !events.some((e: any) => String(e?.title || '') === String(ev.title))) {
          events.push({
            id: `radar-${Date.now().toString(36)}`,
            title: String(ev.title), start: startMs, end: endMs,
            attendees: [], source: 'life-radar',
          });
          fs.writeFileSync(feedPath, JSON.stringify({ events: events.slice(-100) }));
        }
      } catch { }
      try {
        const lifeId = String(ctx.task.input.lifeEventId || '');
        if (lifeId) {
          const lf = path.join(process.cwd(), '.cortex-runtime', 'life-events.json');
          const ledger = JSON.parse(fs.readFileSync(lf, 'utf8'));
          const le = (ledger.events || []).find((e: any) => e.id === lifeId);
          if (le) { le.status = 'added'; le.updatedAt = Date.now(); fs.writeFileSync(lf, JSON.stringify(ledger, null, 1)); }
        }
      } catch { }
    }

    return {
      calendarEvent: { title: ev.title, startISO: ev.startISO, calendars },
      ok,
      results: parsed,
      tail: stdout.slice(-600),
    };
  }

  // message_send — approved commitment follow-ups. Resolves the
  // counterparty name to a live iMessage chat and sends via imsg-rpc.
  // Mac-only; honest failure elsewhere (no silent drop).
  if (kind === 'message_send') {
    const ms = (ctx.task.input.messageSend || {}) as any;
    const to = String(ms.to || ctx.task.input.to || '').trim();
    const text = String(ms.text || '').trim();
    if (!to || !text) throw new Error('message_send requires input.messageSend.{to,text}');
    if (process.platform !== 'darwin') {
      throw new Error('message_send requires macOS imsg-rpc — unavailable on this host');
    }
    ctx.progress(0.2);
    const { imsgRpcChats, imsgRpcSend } = await import('../imsg-rpc');
    const chats = await imsgRpcChats(60);
    if (!chats.ok) throw new Error(`imsg chats unavailable: ${chats.error || 'rpc down'}`);
    const needle = to.toLowerCase();
    const chat = (chats.data || []).find((c: any) =>
      String(c?.name || '').toLowerCase().includes(needle) ||
      String(c?.identifier || c?.chatIdentifier || '').toLowerCase().includes(needle));
    if (!chat) {
      const names = (chats.data || []).map((c: any) => c?.name || c?.identifier).filter(Boolean).slice(0, 10).join(', ');
      throw new Error(`no iMessage chat matching "${to}" — recent: ${names || 'none'}`);
    }
    ctx.progress(0.5);
    const sent = await imsgRpcSend({ chat_id: Number(chat.id), text });
    if (!sent.ok) throw new Error(`imsg send failed: ${sent.error || 'unknown'}`);
    ctx.progress(1);
    // Close the loop: mark the originating commitment kept-ish? No —
    // sending a nudge doesn't resolve the promise. Record the nudge on
    // the commitment note instead via resolve-free annotation.
    try {
      const cid = String(ctx.task.input.commitmentId || '');
      if (cid) {
        const { appendFileSync, mkdirSync } = await import('node:fs');
        const { join } = await import('node:path');
        const dir = process.env.CORTEX_AGENTS_STATE_DIR || join(process.cwd(), '.cortex-runtime');
        mkdirSync(dir, { recursive: true });
        appendFileSync(join(dir, 'commitment-nudges.jsonl'), JSON.stringify({ ts: Date.now(), commitmentId: cid, to, text: text.slice(0, 200), taskId: ctx.task.id }) + '\n');
      }
    } catch { }
    return { sent: true, to, chat: chat.name || chat.identifier || String(chat.id), text: text.slice(0, 200) };
  }

  // formal_dag / falsify_conjecture — persistent Proof-DAG MCTS with SymPy/Z3 falsifier + Lemma RAG + Lean LSP.
  if (kind === 'formal_dag' || kind === 'falsify_conjecture') {
    const { runProofDagSearch, falsifyConjecture } = await import('../cortex-agent/proof-dag');
    if (kind === 'falsify_conjecture') {
      ctx.progress(0.3);
      const fal = await falsifyConjecture({
        statement: str(ctx.task.input.statement || ctx.task.input.instruction || ctx.task.title) || undefined,
        z3Smtlib: str(ctx.task.input.z3Smtlib) || undefined,
        sympyPredicate: str(ctx.task.input.sympyPredicate) || undefined,
        vars: Array.isArray(ctx.task.input.vars) ? ctx.task.input.vars.map(String) : undefined,
        minInt: ctx.task.input.minInt != null ? Number(ctx.task.input.minInt) : undefined,
        maxInt: ctx.task.input.maxInt != null ? Number(ctx.task.input.maxInt) : undefined,
      });
      ctx.progress(1);
      return fal;
    }
    const statement = str(ctx.task.input.statement || ctx.task.input.instruction || ctx.task.title);
    if (!statement && !ctx.task.input.dagId) throw new Error('formal_dag requires input.statement or input.dagId');
    ctx.progress(0.2);
    const dagRes = await runProofDagSearch({
      statement,
      theoremName: str(ctx.task.input.theoremName) || `cortex_dag_${ctx.task.id.slice(-6)}`,
      dagId: str(ctx.task.input.dagId) || undefined,
      imports: Array.isArray(ctx.task.input.imports) ? ctx.task.input.imports.map(String) : undefined,
      helpers: str(ctx.task.input.helpers) || undefined,
      subgoals: Array.isArray(ctx.task.input.subgoals) ? (ctx.task.input.subgoals as any) : undefined,
      skeletonProof: str(ctx.task.input.skeletonProof) || undefined,
      maxIterations: Math.max(2, Math.min(30, Number(ctx.task.input.maxIterations) || 12)),
      z3Smtlib: str(ctx.task.input.z3Smtlib) || undefined,
      sympyPredicate: str(ctx.task.input.sympyPredicate) || undefined,
      sympyVars: Array.isArray(ctx.task.input.sympyVars) ? ctx.task.input.sympyVars.map(String) : undefined,
      useLlm: ctx.task.input.useLlm !== false,
      saveOnSuccess: ctx.task.input.saveOnSuccess !== false,
      secondaryKernelCheck: ctx.task.input.secondaryKernelCheck !== false,
      llmComplete: (messages, maxTokens) => ctx.llm({ tier: 'reason', maxTokens, messages }),
    });
    ctx.progress(1);
    return dagRes;
  }

  // formal_prove / lean_search / z3_check — iterative machine-checked math & formal proof search.
  if (kind === 'formal_prove' || kind === 'lean_search' || kind === 'z3_check') {
    const { createProverLlmStep, proveLeanTheorem, verifyWithZ3 } = await import('../cortex-agent/formal-math');
    if (kind === 'z3_check') {
      const smtlib = str(ctx.task.input.smtlib || ctx.task.input.instruction || ctx.task.title);
      ctx.progress(0.3);
      const z3Res = await verifyWithZ3({
        smtlib,
        timeoutMs: Number(ctx.task.input.timeoutMs) || 20_000,
      });
      ctx.progress(1);
      return z3Res;
    }
    const statement = str(ctx.task.input.statement || ctx.task.input.instruction || ctx.task.title);
    if (!statement) throw new Error(`${kind} requires input.statement or input.instruction`);
    const theoremName = str(ctx.task.input.theoremName) || `cortex_thm_${ctx.task.id.slice(-6)}`;
    const maxIterations = Math.max(2, Math.min(16, Number(ctx.task.input.maxIterations) || 10));
    const imports = Array.isArray(ctx.task.input.imports) ? ctx.task.input.imports.map(String) : undefined;
    const helpers = str(ctx.task.input.helpers) || undefined;
    const seedProofs = Array.isArray(ctx.task.input.seedProofs) ? ctx.task.input.seedProofs.map(String) : undefined;
    ctx.progress(0.15);

    const searchRes = await proveLeanTheorem({
      statement,
      theoremName,
      imports,
      helpers,
      seedProofs,
      maxIterations,
      saveOnSuccess: ctx.task.input.saveOnSuccess !== false,
      secondaryKernelCheck: ctx.task.input.secondaryKernelCheck !== false,
      llmStep: createProverLlmStep({
        helpers,
        onIteration: (iteration) => ctx.progress(Math.min(0.9, 0.15 + 0.75 * (iteration / maxIterations))),
        complete: (messages, maxTokens) => ctx.llm({ tier: 'reason', maxTokens, messages }),
      }),
    });
    ctx.progress(1);
    return searchRes;
  }

  const command = str(ctx.task.input.command || ctx.task.input.cmd);
  const effective = kind === 'test' ? (command || 'npm test') : command;
  if (!effective) throw new Error(`runner ${kind} requires input.command`);

  // Blast-radius gate: hard-lane commands become proposals, never run.
  const lane = blastLane('run_command', JSON.stringify({ command: effective }));
  if (lane === 'hard') {
    ctx.progress(1);
    return { vetoed: true, lane, reason: 'hard blast-radius — routed to proposal, never executed', command: effective };
  }

  ctx.progress(0.2);
  const cwd = str(ctx.task.input.cwd) || undefined;
  const timeoutMs = Math.min(Number(ctx.task.input.timeout) || 60, 110) * 1000;
  const out = await toolExecute('run_command', { command: effective, ...(cwd ? { cwd } : {}), timeout: timeoutMs / 1000 }, timeoutMs + 5_000, ctx.telemetry);
  ctx.progress(0.6);

  const stdout = String((out as any)?.stdout || (out as any)?.result?.stdout || '');
  const stderr = String((out as any)?.stderr || (out as any)?.result?.stderr || '');
  const exitCode = Number((out as any)?.exitCode ?? (out as any)?.result?.exitCode ?? (out?.ok === false ? 1 : 0));
  const ok = out?.ok !== false && exitCode === 0;
  const combined = [stdout, stderr].filter(Boolean).join('\n');

  // Distill: the summary is what the world sees; raw output stays here.
  const summary = await ctx.llm({
    tier: 'fast',
    maxTokens: 400,
    messages: [
      {
        role: 'system',
        content: 'You are RUNNER, Cortex\'s exec operative. Given a command and its output, report ONLY: what ran, whether it passed, the 3-5 most important facts (failures, errors, key numbers), and anything the operator must act on. No restating passing output. If it passed cleanly, one line is enough.' + rulesBlock(effective, 'constraints learned from accepted agent outcomes — follow unless they conflict with the reporting task'),
      },
      {
        role: 'user',
        content: `COMMAND: ${effective}\nEXIT: ${exitCode}\nDURATION: ${out?.durationMs ?? '?'}ms\n\nOUTPUT (truncated):\n${combined.slice(-6000)}`,
      },
    ],
  });
  ctx.progress(1);
  return {
    command: effective,
    cwd: cwd || null,
    ok,
    exitCode,
    durationMs: out?.durationMs ?? null,
    summary,
    tail: combined.slice(-1200),
  };
};

// ── Ephemeral worker: self-created agents (CORTEX_AGENTS_SELF.md) ──
// One generic worker for every spawned agent — they differ by SpawnSpec,
// never by code. Scope enforcement is deterministic: a step whose tool is
// outside spec.tools is vetoed before it can execute.

const SCOPE_TOOLS: Record<ToolScope, Set<string>> = {
  read: new Set(['read_file', 'list_dir', 'search_code', 'web_search', 'cortex_memory']),
  write: new Set(['write_file', 'edit_file', 'patch_file']),
  exec: new Set(['run_command', 'exec', 'execute_command']),
  surface: new Set(['cortex_surface', 'cortex_map']),
};

export function makeEphemeralWorker(spec: SpawnSpec): WorkerHandler {
  const allowed = new Set(spec.tools.flatMap((s) => [...SCOPE_TOOLS[s]]));
  const allowedToolsList = [...allowed].join(', ');
  // Worktree isolation (orca-pattern): spawned agents with spec.worktree get a
  // dedicated git worktree provisioned by runtime.approveSpawn. All relative
  // file args resolve inside it and run_command defaults its cwd there.
  // Path keys rewritten deterministically — the model can't forget.
  const WT_PATH_KEYS = ['path', 'filePath', 'filepath', 'targetPath', 'dir', 'cwd'];

  return async (ctx) => {
    const instruction = str(ctx.task.input.instruction || ctx.task.input.query || ctx.task.input.task || ctx.task.title);
    if (!instruction) throw new Error(`${spec.callSign}: task requires input.instruction|query|task`);

    // Fleet intent gossip — same pulse as the builder: live related work
    // is visible to siblings before they duplicate or collide with it.
    const intentKw = intentKeywords(instruction);
    registerFleetIntent({
      taskId: ctx.task.id,
      agentId: ctx.task.agentId || spec.callSign,
      kind: spec.callSign,
      summary: instruction,
      keywords: intentKw,
      priority: taskLockPriority(ctx.task),
      deepWork: isDeepWorkTask(ctx.task),
    });
    const stopIntentHb = startFleetIntentHeartbeat(ctx.task.id);
    const endIntent = () => { stopIntentHb(); clearFleetIntent(ctx.task.id); };

    const wtPath = spec.worktree
      ? path.join(process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime'), 'worktrees', String(ctx.task.agentId))
      : null;
    const wtPrompt = wtPath
      ? `\n\nWORKSPACE ISOLATION: you are inside git worktree ${wtPath}. All file work and command cwd stay inside it — relative paths resolve there automatically; do not reference the shared tree.`
      : '';
    const insideWt = (p: string) => p === wtPath || (wtPath != null && p.startsWith(wtPath + path.sep));

    ctx.progress(0.1);
    const distilledRules = relevantRules(instruction);
    const priorMissions = loadAgentMemory(ctx.task.agentId);
    // Per-task tier override: input.tier lets an operator route around a
    // saturated lane without respawning the agent. Still health-gated by
    // the matrix — a bad tier just fails over within that lane.
    const tier = (['fast', 'reason', 'deep'] as const).includes(ctx.task.input?.tier as any)
      ? (ctx.task.input.tier as 'fast' | 'reason' | 'deep')
      : spec.modelPin.tier;
    const taskSpec = await expandTaskSpec(ctx.llm, instruction + retryNote(ctx.task.input), tier);
    const planText = await ctx.llm({
      tier,
      maxTokens: 700,
      messages: [
        {
          role: 'system',
          content: `${spec.systemBrief}\n\nDONE CRITERIA: ${spec.doneCriteria}\n\nYou are ${spec.callSign}, an ephemeral agent. Given a task, output a JSON array of steps, each {"tool": "<name>", "args": {...}, "why": "..."}. Allowed tools ONLY: ${allowedToolsList}. Prefer read before write. Anything destructive or external becomes {"veto": true, "reason": "..."}. Output ONLY the JSON array.${wtPrompt}${distilledRules ? `\n\nDISTILLED RULES (constraints learned from accepted agent outcomes — follow unless they conflict with your scope):\n${distilledRules}` : ''}${ENGINEERING_DISCIPLINE}`,
        },
        { role: 'user', content: instruction + specBlock(taskSpec) + retryNote(ctx.task.input) + memoryBlock(priorMissions) + fleetIntentPulseBlock({ taskId: ctx.task.id, keywords: intentKw }) },
      ],
    });
    ctx.progress(0.3);

    let steps: any[] = [];
    try {
      const m = planText.match(/\[[\s\S]*\]/);
      const parsed = m ? JSON.parse(m[0]) : null;
      if (Array.isArray(parsed)) steps = parsed;
    } catch { steps = []; }
    if (!steps.length)
      throw new Error(`${spec.callSign} could not decompose task (model: ${planText.slice(0, 120).replace(/\s+/g, ' ')})`);

    const results: any[] = [];
    const lanes: Record<BlastLane, number> = { contained: 0, reversible: 0, hard: 0 };
    let i = 0;
    const lockRetried = new Set<number>();
    for (let si = 0; si < Math.min(steps.length, 8); si++) {
      const step = steps[si];
      if (ctx.signal.aborted) throw new Error('cancelled');
      const tool = String(step?.tool || '');
      const args = (step?.args && typeof step.args === 'object') ? step.args : {};
      const argsJson = JSON.stringify(args);
      if (step?.veto) {
        results.push({ step: i, tool, vetoed: true, lane: 'hard', reason: String(step.reason || 'model veto') });
        lanes.hard++;
        i++;
        continue;
      }
      // Deterministic scope gate — runs BEFORE the destructive-pattern gate.
      if (!allowed.has(tool)) {
        results.push({ step: i, tool, vetoed: true, lane: 'hard', reason: `outside spawn scope [${spec.tools.join(',')}]` });
        lanes.hard++;
        i++;
        continue;
      }
      if (tool === 'cortex_memory' && String(args.action || 'search') !== 'search') {
        results.push({ step: i, tool, vetoed: true, lane: 'hard', reason: 'cortex_memory limited to search for ephemeral agents' });
        lanes.hard++;
        i++;
        continue;
      }
      const lane = blastLane(tool, argsJson);
      lanes[lane]++;
      if (lane === 'hard') {
        results.push({ step: i, tool, vetoed: true, lane, reason: 'hard blast-radius — routed to proposal, never executed' });
        i++;
        continue;
      }
      // Worktree containment: relative path args resolve inside the agent's
      // worktree; `..` escapes and absolute paths outside it are vetoed.
      // run_command always executes with cwd=worktree.
      if (wtPath) {
        let escaped = false;
        for (const k of WT_PATH_KEYS) {
          const v = args[k];
          if (typeof v !== 'string' || !v.trim() || /^https?:\/\//i.test(v) || v.trim() === '~') continue;
          const raw = v.trim();
          if (path.isAbsolute(raw)) {
            if (!insideWt(path.resolve(raw))) { escaped = true; break; }
            continue; // absolute path already inside — leave as-is
          }
          const resolved = path.resolve(wtPath, raw);
          if (!insideWt(resolved)) { escaped = true; break; }
          args[k] = resolved;
        }
        if (escaped) {
          results.push({ step: i, tool, vetoed: true, lane: 'hard', reason: 'path escapes agent worktree' });
          lanes.hard++;
          i++;
          continue;
        }
        if (tool === 'run_command' || tool === 'exec' || tool === 'execute_command') args.cwd = wtPath;
      }
      // Atomic write lock — same mutual exclusion as the builder loop:
      // hold the target path before the write executes (resource-locks.ts).
      const lockKeys = writeStepLockKeys(tool, args as Record<string, unknown>, (p) => {
        const expanded = p.startsWith('~/') ? path.join(process.env.HOME || process.cwd(), p.slice(2)) : p;
        return path.isAbsolute(expanded) ? expanded : path.resolve(wtPath || process.cwd(), expanded);
      });
      const sharedKeys = lockKeys.length ? [] : readStepLockKeys(tool, args as Record<string, unknown>, (p) => {
        const expanded = p.startsWith('~/') ? path.join(process.env.HOME || process.cwd(), p.slice(2)) : p;
        return path.isAbsolute(expanded) ? expanded : path.resolve(wtPath || process.cwd(), expanded);
      });
      let heldLocks: string[] = [];
      let heldShared: string[] = [];
      if (lockKeys.length) {
        const acq = await acquireResourceLocks(lockKeys, ctx.task.id, ctx.task.agentId, 15_000, effectiveTaskLockPriority(ctx.task));
        if (!acq.ok) {
          // Self-healing: lock-blocked steps (incl. deadlock victim
          // aborts) retry once after a pause — same policy as builder.
          if (!lockRetried.has(si)) {
            lockRetried.add(si);
            lanes[lane]--;
            await new Promise((r) => setTimeout(r, 2_000));
            si--;
            continue;
          }
          const dl = acq.deadlock ? ` — DEADLOCK cycle: ${acq.deadlock.cycle.join(' → ')}` : '';
          results.push({ step: i, tool, lane, ok: false, locked: true, deadlock: acq.deadlock, intentConflict: acq.intentConflict, reason: acq.intentConflict ? `intent conflict — higher-priority live intent overlaps ${acq.intentConflict.length} path(s); step deferred until it drains` : `resource locked by ${acq.holder?.agentId}/${acq.holder?.taskId}${dl} — write deferred after auto-retry` });
          lanes.reversible++;
          i++;
          ctx.progress(0.3 + 0.7 * (i / Math.min(steps.length, 8)));
          continue;
        }
        heldLocks = acq.acquired;
        noteFleetIntentPaths(ctx.task.id, acq.acquired);
      } else if (sharedKeys.length) {
        // Batch shared acquire — same reorder/arbitrate/heal policy as
        // the builder loop.
        const acq = await acquireSharedResourceLocks(sharedKeys, ctx.task.id, ctx.task.agentId, 15_000, effectiveTaskLockPriority(ctx.task));
        heldShared = acq.acquired;
        const blocked: any = acq.ok ? null : acq;
        if (blocked) {
          if (!lockRetried.has(si)) {
            lockRetried.add(si);
            lanes[lane]--;
            for (const k of heldShared) releaseSharedResourceLock(k, ctx.task.id);
            await new Promise((r) => setTimeout(r, 2_000));
            si--;
            continue;
          }
          const dl = blocked.deadlock ? ` — DEADLOCK cycle: ${blocked.deadlock.cycle.join(' → ')}` : '';
          results.push({ step: i, tool, lane, ok: false, locked: true, deadlock: blocked.deadlock, intentConflict: blocked.intentConflict, reason: blocked.intentConflict ? `intent conflict — higher-priority live intent overlaps ${blocked.intentConflict.length} path(s); read deferred until it drains` : `read blocked by ${blocked.holder?.agentId}/${blocked.holder?.taskId || 'queued writer'}${dl} — retry failed after auto-retry` });
          for (const k of heldShared) releaseSharedResourceLock(k, ctx.task.id);
          lanes.reversible++;
          i++;
          ctx.progress(0.3 + 0.7 * (i / Math.min(steps.length, 8)));
          continue;
        }
        noteFleetIntentPaths(ctx.task.id, heldShared);
      }
      const stopHeartbeat = heldLocks.length ? startLockHeartbeat(heldLocks, ctx.task.id) : null;
      try {
        const out = await toolExecute(tool, args, 45_000, ctx.telemetry);
        results.push({ step: i, tool, lane, ok: out.ok !== false, output: JSON.stringify(out).slice(0, 800) });
      } finally {
        stopHeartbeat?.();
        for (const k of heldLocks) releaseResourceLock(k, ctx.task.id);
        for (const k of heldShared) releaseSharedResourceLock(k, ctx.task.id);
      }
      i++;
      ctx.progress(0.3 + 0.7 * (i / Math.min(steps.length, 8)));
    }
    ctx.progress(1);
    endIntent();
    const failed = results.filter((r) => r.vetoed || r.ok === false);
    appendAgentMemory(ctx.task.agentId, {
      ts: Date.now(),
      instruction: instruction.slice(0, 300),
      satisfied: failed.length === 0,
      failedSteps: failed.length,
      note: failed.length ? failed.slice(0, 2).map((r: any) => `${r.tool || '?'}: ${String(r.reason || r.output || '').slice(0, 80)}`).join('; ') : undefined,
    });
    return {
      agent: spec.callSign,
      instruction,
      taskSpec: taskSpec ?? undefined,
      stepsExecuted: results.length,
      lanes,
      results,
      doneCriteria: spec.doneCriteria,
      satisfied: failed.length === 0,
      partial: failed.length > 0,
      failedSteps: failed.length,
    };
  };
}

// ── Forecaster: evidence-cited prediction cycle ────────────────────
// Probes emit ForecastSignals; the router tiers them (ambient → initiative
// proposal → rationed spoken). No LLM in the loop for detection — signals
// are deterministic reads of real state. LLM composition comes later for
// interrupt-class narration only.

const forecasterWorker = (runtime: AgentRuntime): WorkerHandler => async (ctx) => {
  const kind = ctx.task.kind || 'forecast_cycle';
  if (kind === 'counsel_position') {
    return runCounselPosition(ctx, 'forecaster', 'FDO — trajectory & forecast counsel');
  }
  if (kind !== 'forecast_cycle' && kind !== 'forecast_status') {
    throw new Error(`forecaster: unknown task kind '${kind}'`);
  }
  ctx.progress(0.2);

  const deps: ProbeDeps = {
    now: Date.now(),
    base: BASE,
    fetchImpl: fetch,
    getAgentSnapshot: async () => {
      const res = await fetch(`${BASE}/api/cortex/agents/state`, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error(`agents/state HTTP ${res.status}`);
      return res.json();
    },
    listUpcomingEvents: async () => {
      // Calendar source is pluggable; until a local events endpoint exists
      // the probe gets an empty list and stays silent (honest, not an error).
      try {
        const res = await fetch(`${BASE}/api/cortex/calendar/upcoming`, { signal: AbortSignal.timeout(5000) });
        if (!res.ok) return [];
        const data: any = await res.json();
        const events = Array.isArray(data?.events) ? data.events : [];
        return events.map((e: any) => ({
          id: String(e?.id ?? e?.title ?? ''),
          title: String(e?.title ?? e?.summary ?? ''),
          start: Number(e?.start ?? e?.startTime ?? 0),
          end: Number.isFinite(Number(e?.end ?? e?.endTime)) ? Number(e?.end ?? e?.endTime) : undefined,
          attendees: Array.isArray(e?.attendees) ? e.attendees.length : Number(e?.attendees) || 0,
          attendeeNames: Array.isArray(e?.attendees)
            ? e.attendees.map((a: any) => String(a?.email ?? a?.name ?? a)).filter(Boolean)
            : Array.isArray(e?.attendeeNames) ? e.attendeeNames.map(String) : undefined,
          hasPrepBrief: e?.hasPrepBrief === true,
        })).filter((e: any) => e.title && e.start > 0);
      } catch {
        return [];
      }
    },
    getInboxSummary: async () => {
      try {
        const res = await fetch(`${BASE}/api/cortex/gmail/live-inbox`, { signal: AbortSignal.timeout(8000) });
        if (!res.ok) return null;
        return res.json();
      } catch {
        return null;
      }
    },
    getSenseSnapshot: async () => {
      try {
        const res = await fetch(`${BASE}/api/cortex/initiative/sense`, { signal: AbortSignal.timeout(8000) });
        if (!res.ok) return null;
        const data: any = await res.json();
        return data?.snapshot || data || null;
      } catch {
        return null;
      }
    },
    getDistributionStatus: async () => {
      try {
        const res = await fetch(`${BASE}/api/cortex/distribution/status`, { signal: AbortSignal.timeout(8000) });
        if (!res.ok) return null;
        return res.json();
      } catch {
        return null;
      }
    },
    getWeatherAlerts: async () => {
      // NWS CAP feed — free, no key. Watches zones from CORTEX_WATCH_ZONES
      // env or the client-reported location resolved via /api/cortex/geo/watch
      // (stored in .cortex-runtime/watch-zones.json). Neither configured →
      // silent rather than reporting national noise.
      let zones = (process.env.CORTEX_WATCH_ZONES || '')
        .split(',').map((z) => z.trim()).filter(Boolean);
      if (!zones.length) {
        try {
          const wf = path.join(process.cwd(), '.cortex-runtime', 'watch-zones.json');
          const w = JSON.parse(fs.readFileSync(wf, 'utf8'));
          if (Array.isArray(w?.zones)) zones = w.zones.map(String).filter(Boolean);
        } catch { }
      }
      if (!zones.length) return null;
      try {
        const res = await fetch('https://api.weather.gov/alerts/active?status=actual&message_type=alert', {
          headers: { 'User-Agent': 'cortex-forecaster (personal)' },
          signal: AbortSignal.timeout(10000),
        });
        if (!res.ok) return null;
        const data: any = await res.json();
        const features: any[] = Array.isArray(data?.features) ? data.features : [];
        const hits = features.filter((f) => {
          const areas = [
            ...(f?.properties?.geocode?.UGC || []),
            ...(f?.properties?.geocode?.SAME || []),
          ].map(String);
          return zones.some((z) => areas.includes(z));
        });
        if (!hits.length) return { count: 0, maxSeverity: 'None', regions: [] };
        const sevRank = ['Extreme', 'Severe', 'Moderate', 'Minor', 'Unknown'];
        const maxSeverity = hits
          .map((h) => String(h?.properties?.severity || 'Unknown'))
          .sort((a, b) => sevRank.indexOf(a) - sevRank.indexOf(b))[0] || 'Unknown';
        // Tier-1 globe markers: centroid each alert's GeoJSON geometry.
        const geos: { lat: number; lon: number; label: string }[] = [];
        for (const h of hits) {
          const geom = h?.geometry;
          const rings = geom?.type === 'Polygon' ? [geom.coordinates?.[0]]
            : geom?.type === 'MultiPolygon' ? (geom.coordinates || []).map((p: any) => p?.[0])
              : [];
          const ring = rings.find((r: any) => Array.isArray(r) && r.length > 2);
          if (!ring) continue;
          let sx = 0, sy = 0, n = 0;
          for (const pt of ring) {
            const lon = Number(pt?.[0]), lat = Number(pt?.[1]);
            if (Number.isFinite(lat) && Number.isFinite(lon)) { sx += lon; sy += lat; n++; }
          }
          if (n > 2) {
            geos.push({
              lat: sy / n, lon: sx / n,
              label: `${maxSeverity} · ${(h?.properties?.geocode?.UGC || [])[0] || 'alert'}`,
            });
          }
          if (geos.length >= 8) break;
        }
        return {
          count: hits.length,
          maxSeverity,
          regions: [...new Set(hits.flatMap((h) => (h?.properties?.geocode?.UGC || []).map(String)))],
          geos,
        };
      } catch {
        return null;
      }
    },
  };

  const result = await runForecastCycle(deps, {
    submitProposal: (r: RoutedForecast) => {
      const engine = getCortexProactiveInitiative();
      return engine.submitProposal({
        category: 'forecast',
        title: r.claim.slice(0, 140),
        summary: [
          r.why ? `Why: ${r.why}` : null,
          r.suggestedAction ? `Suggested: ${r.suggestedAction}` : null,
          `Evidence: ${r.evidence.map((e) => `${e.kind}:${e.ref}`).join(', ')}`,
          `Confidence: ${Math.round(r.confidence * 100)}% · domain: ${r.domain}`,
        ].filter(Boolean).join('\n'),
        urgency: r.confidence >= 0.85 ? 'high' : r.confidence >= 0.6 ? 'medium' : 'low',
        suggestedTool: 'cortex_memory',
        suggestedArgs: { action: 'search', query: r.claim.slice(0, 200), limit: 5 },
        requiresApproval: true,
        epistemicConfidence: r.confidence,
        source: 'sensor',
        dedupeKey: r.id,
        why: r.why,
      });
    },
  });
  ctx.progress(1);
  // Agent handoffs: routed signals may dispatch downstream tasks (e.g.
  // calendar noprep → PREP brief). Target agent budgets + submitTask dedupe
  // govern whether the handoff actually runs — FORECASTER never forces it.
  let prepsDispatched = 0;
  const handoffErrors: string[] = [];
  const hasHandoffs = result.routed.some((r) => Boolean(r.handoff));
  let sharedCtxBundle: Awaited<ReturnType<typeof gatherContextCached>> | null = null;
  let sharedFldBundle: Awaited<ReturnType<typeof gatherFieldsCached>> | null = null;
  const passportNeeds = [
    { kind: 'temporal', query: 'commitments', limit: 4 },
    { kind: 'temporal', query: 'calendar', limit: 4 },
    { kind: 'event', query: 'task.transition,agent.status', limit: 6 },
  ];
  const passportFieldNeeds = [
    { kind: 'signals', name: 'ambient' },
    { kind: 'agent-graph', name: 'roster' },
    { kind: 'agent-dependencies', name: 'edges' },
    { kind: 'world-model', name: 'summary' },
    { kind: 'causal', name: 'summary' },
  ];
  const incomingPassport = hydrateContextPassport(ctx.task?.input, Date.now(), { agent: 'forecaster' });
  if (hasHandoffs) {
    try {
      [sharedCtxBundle, sharedFldBundle] = await Promise.all([
        gatherContextCached(passportNeeds, [temporalContextProvider(), eventlogContextProvider((opts) => readEvents(opts))]),
        gatherFieldsCached(passportFieldNeeds, [
          signalsFieldProvider(),
          agentGraphFieldProvider(),
          agentDependencyProvider(),
          worldModelFieldProvider(),
          causalFieldProvider(),
        ]),
      ]);
    } catch { /* best-effort passport; handoff still dispatches */ }
  }
  for (const r of result.routed) {
    if (!r.handoff) continue;
    try {
      const passport = (sharedCtxBundle || sharedFldBundle)
        ? (incomingPassport.fresh && incomingPassport.passport
          ? forwardContextPassport({
            parent: incomingPassport.passport,
            toAgent: r.handoff.agent,
            contextBundle: sharedCtxBundle,
            fieldBundle: sharedFldBundle,
            needs: passportNeeds,
            fieldNeeds: passportFieldNeeds,
          })
          : createContextPassport({
            fromAgent: 'forecaster',
            toAgent: r.handoff.agent,
            contextBundle: sharedCtxBundle,
            fieldBundle: sharedFldBundle,
            needs: passportNeeds,
            fieldNeeds: passportFieldNeeds,
          }))
        : null;
      const payload = passport ? attachContextPassport(r.handoff.input, passport) : r.handoff.input;
      const sub = runtime.submitTask(r.handoff.agent as AgentId, r.handoff.kind, r.handoff.title, payload);
      if (sub.ok) prepsDispatched++; else handoffErrors.push(`${r.handoff.agent}: ${sub.error || 'rejected'}`);
    } catch (e) {
      handoffErrors.push(`${r.handoff.agent}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return {
    kind,
    probes: ['fleet', 'calendar', 'comms', 'build', 'distribution', 'weather', 'energy'],
    signalsFound: result.signalsFound,
    routed: result.routed.map((r) => ({
      id: r.id, domain: r.domain, tier: r.tier, claim: r.claim,
      confidence: r.confidence, demoted: r.demoted === true,
    })),
    droppedNoEvidence: result.droppedNoEvidence,
    proposalsFiled: result.proposalsFiled,
    spokenUsed: result.spokenUsed,
    spokenRemaining: result.spokenRemaining,
    probeErrors: result.probeErrors,
    prepsDispatched,
    handoffErrors,
  };
};

// ── Devin: Principal Architect ───────────────────────────────────
// The deepest agent in the fleet. Where BUILDER is a one-shot
// plan→execute operative, DEVIN runs a plan→execute→verify→repair loop:
// it treats its own output as guilty until a verification command or
// rendered evidence proves otherwise, then reports only what it can
// stand behind. Hard blast-radius still routes to proposals — depth
// never bypasses governance.

const curatorWorker: WorkerHandler = async (ctx) => {
  const input = ctx.task.input || {};
  const kind = String(ctx.task.kind || input.kind || 'audit_self');
  ctx.progress(0.2);
  const { curatorAuditSelf, curatorRadarAgents, curatorOptimizeAgent } = await import('./curator-tools');
  if (kind === 'audit_self') {
    const res = await curatorAuditSelf();
    ctx.progress(1);
    return res;
  }
  if (kind === 'radar_sweep' || kind === 'radar_agents') {
    const res = await curatorRadarAgents();
    ctx.progress(1);
    return res;
  }
  if (kind === 'optimize_agent') {
    const agentId = String(input.agentId || 'openclaw');
    const instruction = String(input.instruction || '');
    const res = await curatorOptimizeAgent(agentId, instruction);
    ctx.progress(1);
    return res;
  }
  ctx.progress(1);
  return { ok: true, kind, handledBy: 'curator', timestamp: Date.now() };
};

// ── TRAINER: offline A/B evaluator ────────────────────────────────
// Samples the task archive for recurring failure clusters, asks for ONE
// candidate distilled rule, then A/B-replays the failing instruction:
// arm A = current distilled rules, arm B = rules + candidate. A
// reason-tier judge picks the winner; only a judged-B win files a
// [rule] strategy proposal → INBOX → Crew approval → LIBRARIAN writes
// it into '04 - Rules'. No live traffic, no silent self-modification —
// the fleet improves through the same governance gate as everything else.


export function registerAgentWorkers(runtime: AgentRuntime) {
  runtime.setIdleReflectHandler(idleReflectWorker);
  runtime.registerWorker('antigravity', antigravityWorker);
  runtime.registerWorker('sentinel', sentinelWorker);
  runtime.registerWorker('scout', scoutWorker);
  runtime.registerWorker('librarian', librarianWorker);
  runtime.registerWorker('builder', builderWorker);
  runtime.registerWorker('devin', devinWorker);
  runtime.registerWorker('claudecode', claudecodeWorker);
  runtime.registerWorker('openclaw', openclawWorker);
  runtime.registerWorker('hermes', hermesWorker);
  runtime.registerWorker('curator', curatorWorker);
  runtime.registerWorker('reviewer', reviewerWorker);
  runtime.registerWorker('runner', runnerWorker);
  registerDistributorWorker(runtime);
  runtime.registerWorker('forecaster', forecasterWorker(runtime));
  runtime.registerWorker('prep', makePrepWorker({
    runtime,
    toolExecute: (name, args, timeoutMs, telemetry) => toolExecute(name, args, timeoutMs, telemetry),
    fetchInbox: async () => {
      try {
        const res = await fetch(`${BASE}/api/cortex/gmail/live-inbox`, { signal: AbortSignal.timeout(8000) });
        if (!res.ok) return null;
        return res.json();
      } catch {
        return null;
      }
    },
  }));
  // Prep doubles as the initiative-inbox drain: approves safe tier-1
  // proposals server-side so the client executes them on next poll.
  // Tier-2/consequential proposals stay pending for the Crew.
  runtime.addRoutine({
    agentId: 'prep',
    kind: 'initiative_drain',
    title: 'Initiative Inbox Drain (1m)',
    everyMinutes: 1,
    enabled: true,
  });

  // ── Continuous Cognition standing orders (CORTEX_COGNITION_SPEC.md) ──
  // Code-seeded so the fleet's self-improvement cadence survives runtime
  // state resets. addRoutine dedupes on agent+kind+title — API-created
  // copies with identical titles are not duplicated.
  const COGNITION_ROUTINES: Array<{ agentId: any; kind: string; title: string; input?: Record<string, unknown>; everyMinutes: number }> = [
    { agentId: 'sentinel', kind: 'catalog_scan', title: 'Sentinel: model catalog scan (30m)', everyMinutes: 30 },
    { agentId: 'curator', kind: 'audit_self', title: 'Curator: dynamic capability audit & sync (60m)', everyMinutes: 60 },
    { agentId: 'curator', kind: 'radar_sweep', title: 'Curator: agent ecosystem radar sweep (180m)', everyMinutes: 180 },
    { agentId: 'forecaster', kind: 'forecast_cycle', title: 'Forecaster: domain forecast cycle (30m)', everyMinutes: 30 },
    { agentId: 'scout', kind: 'radar_sweep', title: 'Scout: external radar sweep (60m)', everyMinutes: 60 },
    { agentId: 'librarian', kind: 'vault_sync', title: 'Librarian: memory vault sync (60m)', everyMinutes: 60 },
    { agentId: 'scout', kind: 'repo_scan', title: 'Scout: repo drift scan (120m)', everyMinutes: 120 },
    { agentId: 'scout', kind: 'github_trend_scan', title: 'Scout: GitHub rising-repo scan (12h)', everyMinutes: 720 },
    { agentId: 'strategist', kind: 'cluster', title: 'Strategist: fleet state clustering (120m)', everyMinutes: 120 },
    {
      agentId: 'reviewer', kind: 'review', title: 'Reviewer: diff critic pass (180m)', everyMinutes: 180,
      input: { instruction: 'Review the most recent committed diff (git show HEAD) for correctness, honesty violations, and dead code. Report findings only — do not modify files.' }
    },
    { agentId: 'librarian', kind: 'distill', title: 'Librarian: distill recurring learnings (240m)', everyMinutes: 240 },
    // Deferred-capability orders: self-improvement proposals. These file
    // into the strategy-proposal/INBOX lane — the Crew approves, agents
    // never self-modify silently.
    { agentId: 'strategist', kind: 'regress', title: 'Strategist: regression sweep (360m)', everyMinutes: 360 },
    { agentId: 'scout', kind: 'agent_ideas', title: 'Scout: agent improvement ideas (360m)', everyMinutes: 360 },
    { agentId: 'strategist', kind: 'propose_skill', title: 'Strategist: skill-gap proposals (720m)', everyMinutes: 720 },
    { agentId: 'strategist', kind: 'propose_agent', title: 'Strategist: spawn-candidate proposals (1440m)', everyMinutes: 1440 },
    // TRAINER: offline A/B eval of recurring failure clusters → judge-gated
    // distilled-rule proposals. Twice daily is plenty — evals are expensive
    // and clusters need time to recur before they're worth judging.
    { agentId: 'trainer', kind: 'eval_cycle', title: 'Trainer: failure-cluster A/B eval (720m)', everyMinutes: 720 },
    // Mission planner: keeps UP NEXT filled — user-task mirrors + daily
    // goal reviews. Self-deduping; safe to run every 6h.
    { agentId: 'prep', kind: 'mission_plan', title: 'Prep: mission day planner (360m)', everyMinutes: 360 },
    // 8 AM - 6 PM autonomous work shift + 6:30 PM presentation compiler
    { agentId: 'prep', kind: 'shift_cycle', title: 'Prep: 8am-6pm autonomous shift & 6:30pm presentation check (15m)', everyMinutes: 15 },
    // ECC-evolution routines: instinct mining, skill audit, eval-gated
    // tuning, verification gate. All proposal-governed — nothing self-
    // modifies; every artifact lands in the Crew's INBOX first.
    { agentId: 'librarian', kind: 'instinct_cycle', title: 'Librarian: instinct mining cycle (360m)', everyMinutes: 360 },
    { agentId: 'librarian', kind: 'skill_audit', title: 'Librarian: skill inventory audit (weekly)', everyMinutes: 10080 },
    { agentId: 'strategist', kind: 'tune_cycle', title: 'Strategist: eval-gated tune cycle (720m)', everyMinutes: 720 },
    { agentId: 'builder', kind: 'verify_gate', title: 'Builder: verification gate sweep (720m)', everyMinutes: 720 },
  ];
  for (const r of COGNITION_ROUTINES) {
    runtime.addRoutine({ agentId: r.agentId, kind: r.kind, title: r.title, input: r.input, everyMinutes: r.everyMinutes, enabled: true });
  }

  // ── User-defined standing routines ──
  // .cortex-runtime/user-routines.json — the operator (or Cortex herself
  // via an approved proposal) can add standing sweeps without a code
  // change. Schema: [{ agentId, kind, title, everyMinutes, input? }].
  // Same dedupe + enabled semantics as code-seeded routines; malformed
  // entries are skipped honestly, never crash registration.
  try {
    const uf = path.join(process.env.CORTEX_AGENTS_STATE_DIR || '.cortex-runtime', 'user-routines.json');
    const userRoutines = JSON.parse(fs.readFileSync(uf, 'utf8'));
    if (Array.isArray(userRoutines)) {
      let added = 0;
      for (const r of userRoutines.slice(0, 20)) {
        if (!r || typeof r.agentId !== 'string' || typeof r.kind !== 'string' || typeof r.title !== 'string') continue;
        const mins = Math.max(15, Math.min(10080, Number(r.everyMinutes) || 60));
        runtime.addRoutine({
          agentId: r.agentId, kind: r.kind, title: String(r.title).slice(0, 120),
          input: r.input && typeof r.input === 'object' ? r.input : undefined,
          everyMinutes: mins, enabled: r.enabled !== false,
        });
        added++;
      }
      if (added) console.log(`[cortex-agents] user-routines: ${added} standing routine(s) registered`);
    }
  } catch { /* absent or malformed file = no user routines, not an error */ }
  registerWardenWorker(runtime);
  runtime.registerWorker('strategist', makeStrategistWorker(runtime));
  runtime.registerWorker('brief', makeBriefWorker());
  runtime.registerWorker('debrief', makeDebriefWorker());
  runtime.registerWorker('trainer', trainerEvalWorker);
}
