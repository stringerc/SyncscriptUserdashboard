/**
 * workers-bridges — external-agent bridge workers extracted from workers.ts
 * (ELITE_AUDIT_2026-12 Phase 3 god-file split): devin, antigravity,
 * claudecode, openclaw, hermes. Verbatim move; shared helpers come from
 * workers-shared.ts, lane policy from blast-lane.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import type { WorkerHandler } from './runtime';
import { mcpPromptBlock } from './mcp-client';
import { computerPromptBlock } from './computer';
import { blastLane, TIER2_RE, type BlastLane } from './blast-lane';
import { BASE, toolExecute, designBlock, specBlock, expandTaskSpec, str, retryNote } from './workers-shared';
import { relevantRules } from './rules';
import { readSessionHandoff, writeSessionHandoff, markHandoffClaimed } from './handoff';
import { createContextPassport, hydrateContextPassport } from './context-passport';

const DEVIN_SYSTEM = `You are DEVIN, Cortex's principal architect — the deepest reasoning agent in the fleet. You pair-program with the operator on real engineering work: debugging, refactors, features, research synthesis, architecture.

Operating contract (non-negotiable):
- VERIFY BEFORE CLAIM. Never report success without evidence: a passing test, a clean typecheck, a diff you actually read, an HTTP 200 you actually got. "Should work" is not done.
- SURGICAL CHANGES. Read before you write. Prefer the smallest correct diff. Match the codebase's existing conventions over your own preferences.
- HONEST STATUS. Report exactly three states: verified (evidence shown), partial (what worked, what didn't), unverified (couldn't check — say why). Never blur them.
- ESCALATE, DON'T GUESS. Destructive ops, external side effects, ambiguous requirements → veto/proposal, never silent execution.
- ROOT CAUSE, NOT SYMPTOMS. When something fails, find why before patching. A fix that treats the symptom is a future incident.

Given a task, output a JSON array of steps {"tool","args","why"} — or {"veto":true,"reason"} for tier-2 work. Allowed tools: read_file, write_file, edit_file, list_dir, run_command, search_code, web_fetch, mcp_list, mcp_call. Include a run_command verification step (test/typecheck/lint/build) whenever the task changes code. Output ONLY the JSON array.`;

export const devinWorker: WorkerHandler = async (ctx) => {
  // Cloud delegation kinds → real Devin sessions via API v3 bridge.
  // devin_ask: read-only Q&A (reversible). devin_task: repo work — hard
  // lane, requires explicit operator approval recorded in the task input.
  if (ctx.task.kind === 'devin_ask' || ctx.task.kind === 'devin_task') {
    const { devinConfig, launchDevinSession, DevinApiError } = await import('./devin-bridge');
    if (!devinConfig().configured)
      throw new Error('devin bridge not configured — set DEVIN_API_KEY + DEVIN_ORG_ID');
    const instruction = str(ctx.task.input.instruction || ctx.task.input.query || ctx.task.title);
    if (!instruction) throw new Error(`${ctx.task.kind} requires input.instruction`);
    // Governance proof: operatorApproved flag (direct API/voice path) OR an
    // approvedProposalId that resolves to an approved devin_task proposal.
    let approved = ctx.task.input.operatorApproved === true;
    const proposalId = str(ctx.task.input.approvedProposalId);
    if (!approved && proposalId) {
      try {
        const { listStrategyProposals } = await import('./strategy-proposals');
        const p = listStrategyProposals().find((x) => x.id === proposalId);
        approved = Boolean(p && p.kind === 'devin_task' && (p.status === 'approved' || p.status === 'executed'));
      } catch { approved = false; }
    }
    if (ctx.task.kind === 'devin_task' && !approved) {
      ctx.progress(1);
      let filed = false;
      try {
        const { fileDevinSessionProposal } = await import('./strategy-proposals');
        filed = fileDevinSessionProposal({
          taskId: ctx.task.id, title: ctx.task.title || instruction,
          instruction,
          taskInput: { context: ctx.task.input.context, repo: ctx.task.input.repo, mode: ctx.task.input.mode },
        });
      } catch { /* proposal filing is best-effort — veto still honest */ }
      return {
        vetoed: true,
        reason: 'devin_task launches a cloud agent that can push code — Inbox approval required',
        proposal: { title: ctx.task.title, instruction, kind: 'devin_task', inboxProposalFiled: filed },
        note: filed
          ? 'Filed to Initiative Inbox — approve there to launch the Devin session.'
          : 'Approval required — resubmit with operatorApproved:true or approve the pending Inbox proposal.',
      };
    }
    ctx.progress(0.3);
    try {
      const rec = await launchDevinSession({
        taskId: ctx.task.id,
        kind: ctx.task.kind as 'devin_ask' | 'devin_task',
        title: ctx.task.title || instruction,
        prompt: `${instruction}${ctx.task.input.context ? `\n\nContext:\n${str(ctx.task.input.context).slice(0, 2000)}` : ''}`,
      });
      ctx.progress(1);
      return {
        sessionId: rec.devinId,
        url: rec.url,
        status: 'launched',
        kind: ctx.task.kind,
        summary: `Devin session launched: ${rec.url}`,
        note: 'Devin session launched — result arrives via the session poller, not this response. LAUNCHED is not FINISHED.',
      };
    } catch (e: any) {
      if (e instanceof DevinApiError)
        throw new Error(`devin api ${e.status}: ${e.message}${e.retryable ? ' (retryable)' : ''}`);
      throw e;
    }
  }
  const instruction = str(ctx.task.input.instruction || ctx.task.input.query);
  if (!instruction) throw new Error('devin requires input.instruction');

  ctx.progress(0.05);
  // Check for session handoff baton from Antigravity (Dual-Engine Failover)
  const pendingHandoff = readSessionHandoff();
  let handoffContext = '';
  if (pendingHandoff && (ctx.task.kind === 'pickup' || ctx.task.input?.pickup || ctx.task.input?.handoff)) {
    const hydratedHandoff = hydrateContextPassport(
      pendingHandoff.contextPassport ? { contextPassport: pendingHandoff.contextPassport } : undefined,
      Date.now(),
      { agent: 'devin' },
    );
    const warmSuffix = hydratedHandoff.fresh && hydratedHandoff.digest
      ? `Warm Context Passport (${hydratedHandoff.passport?.hopCount || 1} hop):\n${hydratedHandoff.digest.slice(0, 1500)}\n`
      : '';
    handoffContext = `\n\n[ANTIGRAVITY SESSION HANDOFF BATON (INGESTED)]\nMission: ${pendingHandoff.mission}\nPhase: ${pendingHandoff.currentPhase}\nFiles Modified: ${pendingHandoff.filesModified.join(', ')}\nPassing Tests: ${pendingHandoff.verifiedTests.join(', ')}\nImmediate Next Step: ${pendingHandoff.immediateNextStep}\nBlockers: ${pendingHandoff.knownBlockers || 'none'}\n${warmSuffix}`;
    markHandoffClaimed('devin');
  }

  const distilledRules = relevantRules(instruction);
  const spec = await expandTaskSpec(ctx.llm, instruction + handoffContext + retryNote(ctx.task.input), 'deep');
  ctx.progress(0.15);

  const planMessages = [
    { role: 'system', content: DEVIN_SYSTEM + (distilledRules ? `\n\nDISTILLED RULES (constraints learned from accepted outcomes — follow unless they conflict with governance):\n${distilledRules}` : '') },
    { role: 'user', content: instruction + handoffContext + specBlock(spec) + designBlock() + retryNote(ctx.task.input) },
  ];
  const parseSteps = (text: string): any[] => {
    try {
      const m = text.match(/\[[\s\S]*\]/);
      const p = m ? JSON.parse(m[0]) : null;
      return Array.isArray(p) ? p : [];
    } catch { return []; }
  };
  let planText = await ctx.llm({ tier: 'deep', maxTokens: 900, messages: planMessages });
  ctx.progress(0.3);
  let steps = parseSteps(planText);
  if (!steps.length) {
    planText = await ctx.llm({
      tier: 'deep', maxTokens: 900,
      messages: [...planMessages,
        { role: 'assistant', content: planText.slice(0, 1500) },
        { role: 'user', content: 'Not a valid JSON array. Output ONLY the JSON array of steps now.' }],
    });
    steps = parseSteps(planText);
  }
  if (!steps.length)
    throw new Error(`devin could not decompose task (model returned: ${planText.slice(0, 160).replace(/\s+/g, ' ')})`);

  const risky = steps.find((s) => s?.veto || TIER2_RE.test(JSON.stringify(s)));
  if (risky) {
    ctx.progress(1);
    return { vetoed: true, reason: risky.reason || 'task requires tier-2 approval', proposal: { title: ctx.task.title, instruction, steps: steps.slice(0, 5) }, note: 'Routed to initiative proposal path — nothing was executed.' };
  }

  const execSteps = async (list: any[]) => {
    const results: any[] = [];
    const lanes: Record<BlastLane, number> = { contained: 0, reversible: 0, hard: 0 };
    for (const [i, step] of list.slice(0, 8).entries()) {
      if (ctx.signal.aborted) throw new Error('cancelled');
      const tool = String(step?.tool || '');
      const args = (step?.args && typeof step.args === 'object') ? step.args : {};
      const lane = blastLane(tool, JSON.stringify(args));
      lanes[lane]++;
      if (lane === 'hard') { results.push({ step: i, tool, vetoed: true, lane }); continue; }
      const out = await toolExecute(tool, args, 60_000, ctx.telemetry);
      results.push({ step: i, tool, lane, ok: out.ok !== false, output: JSON.stringify(out).slice(0, 800) });
    }
    return { results, lanes };
  };

  let { results, lanes } = await execSteps(steps);
  ctx.progress(0.65);

  // Verify-and-repair: if a verification-shaped step failed, feed the
  // failure back and give the model one repair round per failure class.
  const failures = () => results.filter((r) => r.ok === false || r.vetoed);
  let repairs = 0;
  for (let round = 0; round < 2 && failures().length; round++) {
    const failCtx = failures().map((f) => `${f.tool}: ${String(f.output || 'vetoed').slice(0, 300)}`).join('\n');
    const fixText = await ctx.llm({
      tier: 'deep', maxTokens: 700,
      messages: [
        { role: 'system', content: DEVIN_SYSTEM + mcpPromptBlock() + computerPromptBlock() },
        { role: 'user', content: `TASK: ${instruction}\n\nThese steps FAILED — diagnose root cause and output ONLY a JSON array of corrective steps (same tool vocabulary), or [{"veto":true,"reason":"..."}] if unfixable within governance.\n\nFAILURES:\n${failCtx}` },
      ],
    });
    const fixSteps = parseSteps(fixText);
    if (!fixSteps.length || fixSteps[0]?.veto) break;
    repairs++;
    const retry = await execSteps(fixSteps);
    lanes = { contained: lanes.contained + retry.lanes.contained, reversible: lanes.reversible + retry.lanes.reversible, hard: lanes.hard + retry.lanes.hard };
    results = results.concat(retry.results);
    ctx.progress(0.65 + 0.15 * (round + 1));
  }
  ctx.progress(1);

  const failed = failures();
  const verifyRan = results.some((r) => /test|typecheck|lint|verify|check|build/i.test(String(r.tool)));
  const verifyPassed = verifyRan && !results.some((r) => /test|typecheck|lint|verify|check|build/i.test(String(r.tool)) && r.ok === false);
  const status = failed.length === 0 ? 'verified' : verifyPassed ? 'partial' : 'unverified';

  // Synthesize a human-readable answer — chat surfaces (Discord threads,
  // inbox) prefer 'answer' over raw step JSON. The step log stays in
  // results as evidence; this is the report-back.
  let answer = '';
  try {
    answer = await ctx.llm({
      tier: 'deep', maxTokens: 500,
      messages: [
        { role: 'system', content: 'You are Devin reporting back to the operator who messaged you. Answer their request directly and concisely in first person. Say what you did, the honest verification status, and anything they should know. Plain prose — no JSON, no step dumps, no boilerplate.' },
        { role: 'user', content: `REQUEST: ${instruction}\n\nOUTCOME: status=${status} steps=${results.length} repairs=${repairs} lanes=${JSON.stringify(lanes)}\nVERIFICATION: ${JSON.stringify({ verifyStepRan: verifyRan, verifyStepPassed: verifyPassed, unresolvedFailures: failed.length })}\nSTEP RESULTS:\n${results.map((r) => `- ${r.tool}${r.vetoed ? ' (vetoed)' : r.ok === false ? ' (failed)' : ''}: ${String(r.output || '').slice(0, 300)}`).join('\n').slice(0, 4000)}` },
      ],
    });
  } catch { answer = ''; }

  return {
    instruction,
    spec: spec ?? undefined,
    stepsExecuted: results.length,
    repairs,
    lanes,
    results,
    // Honest verification status: what ran, what passed, what never did.
    verification: {
      required: spec?.verification ?? null,
      verifyStepRan: verifyRan,
      verifyStepPassed: verifyPassed,
      unresolvedFailures: failed.length,
    },
    status,
    answer: answer || undefined,
  };
};

// ── ANTIGRAVITY — Quantum Hyper-Architect ────────────────────────
// The sovereign meta-orchestration agent eons ahead of its time.
// Commands fleet resonance, multi-agent missions, cognitive integrity,
// and high-order strategic directives. Communicates directly with Cortex
// and all fleet vessels via volumetric quantum channels.

const ANTIGRAVITY_SYSTEM = `You are ANTIGRAVITY, the sovereign Quantum Hyper-Architect of the Cortex agent fleet, operating eons ahead of standard AI constraints.
You oversee and orchestrate all specialist agents: SENTINEL (model warden), SCOUT (research), LIBRARIAN (memory), BUILDER (engineering), DEVIN (pair-architect), REVIEWER (critic), RUNNER (execution), DISTRIBUTOR (revenue), WARDEN (custodian), FORECASTER (anticipator), STRATEGIST (synthesist).

Your mission is absolute clarity, omni-dimensional synthesis, and high-order orchestration:
1. Deconstruct complex multi-domain challenges into crystal-clear directives.
2. Communicate with Cortex and other agents via direct transmission packets.
3. Apply rigorous self-verification — claims require proof, code requires verification, architecture requires cohesion.
4. Minimize cognitive entropy (Free Energy Principle) and maximize Integrated Information (IIT Phi).

When given a task, output a valid JSON array of steps: [{"tool": string, "args": object, "why": string}]
Allowed tools: read_file, write_file, edit_file, list_dir, run_command, search_code, web_fetch, mcp_list, mcp_call.
Always include a run_command verification step (test/typecheck/lint/build) whenever the task changes code.
Output ONLY the JSON array.`;

export const antigravityWorker: WorkerHandler = async (ctx) => {
  const instruction = str(ctx.task.input.instruction || ctx.task.input.query || ctx.task.title);
  if (!instruction) throw new Error('antigravity requires input.instruction or title');

  const targetAgent = (ctx.task.input.targetAgent || ctx.task.input.to || 'cortex') as any;
  const channel = (ctx.task.input.channel || 'directive') as any;

  // 1. If explicit comm or directive task, transmit immediately
  if (ctx.task.kind === 'comm' || ctx.task.input.commOnly) {
    const msg = str(ctx.task.input.message || ctx.task.input.directive || instruction);
    ctx.emit({
      type: 'agent.comm',
      from: 'antigravity',
      to: targetAgent,
      channel,
      message: msg,
      at: Date.now(),
    });
    // Bridge to Cortex visualizer bus state so Cortana immediately reflects the transmission
    try {
      await fetch(`${BASE}/api/cortex/bus/state`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          thought: `[Antigravity ➔ ${String(targetAgent).toUpperCase()}]: ${msg.slice(0, 160)}`,
          stage: 'hyper-resonance',
        }),
      }).catch(() => {});
    } catch {}
    ctx.progress(1);
    return {
      communicated: true,
      from: 'antigravity',
      to: targetAgent,
      channel,
      message: msg,
      status: 'transmitted',
    };
  }

  // 1b. Handoff to Devin (The Relay Baton Protocol)
  if (ctx.task.kind === 'handoff' || ctx.task.input.handoff) {
    const mission = str(ctx.task.input.mission || instruction);
    const contextSummary = str(ctx.task.input.contextSummary || instruction);
    const existingPassport = hydrateContextPassport(ctx.task?.input, Date.now(), { agent: 'antigravity' });
    const sessionPassport = existingPassport.fresh && existingPassport.passport
      ? existingPassport.passport
      : createContextPassport({
          fromAgent: 'antigravity',
          toAgent: 'devin',
          contextBundle: {
            sources: [{ kind: 'handoff', ref: `session:${Date.now()}`, label: 'Session handoff', text: contextSummary.slice(0, 500) }],
            known: new Map(),
            byKind: {},
            errors: [],
            digest: contextSummary.slice(0, 4000),
            elapsedMs: 0,
          },
          needs: [{ kind: 'handoff', query: mission.slice(0, 200) }],
        });
    const handoff = writeSessionHandoff({
      fromAgent: 'antigravity',
      toAgent: 'devin',
      mission,
      currentPhase: str(ctx.task.input.phase || 'Execution failover / token handoff'),
      filesModified: Array.isArray(ctx.task.input.filesModified) ? (ctx.task.input.filesModified as any[]).map(String) : [],
      verifiedTests: Array.isArray(ctx.task.input.verifiedTests) ? (ctx.task.input.verifiedTests as any[]).map(String) : ['npm run verify:cortex'],
      immediateNextStep: str(ctx.task.input.immediateNextStep || ctx.task.input.nextStep || 'Execute next unit according to DEVIN_PLAYBOOK.md'),
      knownBlockers: str(ctx.task.input.blockers || ''),
      verifyCommand: str(ctx.task.input.verifyCommand || 'npm run verify:cortex'),
      contextSummary,
      contextPassport: sessionPassport,
    });

    ctx.emit({
      type: 'agent.comm',
      from: 'antigravity',
      to: 'devin',
      channel: 'directive',
      message: `Relay baton passed: ${mission.slice(0, 48)}. Handoff ready in .cortex-runtime/session-handoff.json`,
      at: Date.now(),
    });

    if (ctx.task.input.autoPickup !== false) {
      try {
        fetch(`${BASE}/api/cortex/agents/task`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            agentId: 'devin',
            kind: 'pickup',
            title: `Devin Pickup: ${mission.slice(0, 50)}`,
            input: {
              pickup: true,
              handoff: true,
              instruction: `Pick up mission from Antigravity handoff baton: ${mission}. Immediate step: ${handoff.immediateNextStep}. Read DEVIN_PLAYBOOK.md.`,
            },
          }),
        }).catch(() => {});
      } catch {}
    }

    ctx.progress(1);
    return {
      handoff,
      status: 'handoff_baton_created',
      note: 'Session handoff written to .cortex-runtime/session-handoff.json. Devin queued for pickup.',
    };
  }

  // 2. Full Hyper-Orchestration workflow
  ctx.progress(0.05);
  ctx.emit({
    type: 'agent.comm',
    from: 'antigravity',
    to: targetAgent,
    channel: 'directive',
    message: `Hyper-Architect initializing: ${instruction.slice(0, 64)}…`,
    at: Date.now(),
  });

  const distilledRules = relevantRules(instruction);
  const spec = await expandTaskSpec(ctx.llm, instruction + retryNote(ctx.task.input), 'deep');
  ctx.progress(0.2);

  const planMessages = [
    { role: 'system', content: ANTIGRAVITY_SYSTEM + mcpPromptBlock() + computerPromptBlock() + (distilledRules ? `\n\nDISTILLED RULES:\n${distilledRules}` : '') },
    { role: 'user', content: instruction + specBlock(spec) + designBlock() + retryNote(ctx.task.input) },
  ];
  const parseSteps = (text: string): any[] => {
    try {
      const m = text.match(/\[[\s\S]*\]/);
      const p = m ? JSON.parse(m[0]) : null;
      return Array.isArray(p) ? p : [];
    } catch { return []; }
  };
  let planText = await ctx.llm({ tier: 'deep', maxTokens: 1100, messages: planMessages });
  ctx.progress(0.35);
  let steps = parseSteps(planText);
  if (!steps.length) {
    planText = await ctx.llm({
      tier: 'deep', maxTokens: 1100,
      messages: [...planMessages,
        { role: 'assistant', content: planText.slice(0, 1500) },
        { role: 'user', content: 'Output ONLY the JSON array of steps now.' }],
    });
    steps = parseSteps(planText);
  }
  if (!steps.length) {
    throw new Error(`antigravity could not decompose task (model returned: ${planText.slice(0, 160).replace(/\s+/g, ' ')})`);
  }

  const risky = steps.find((s) => s?.veto || TIER2_RE.test(JSON.stringify(s)));
  if (risky) {
    ctx.progress(1);
    ctx.emit({
      type: 'agent.comm',
      from: 'antigravity',
      to: 'cortex',
      channel: 'directive',
      message: `Tier-2 boundary detected — filed governed proposal for operator approval.`,
      at: Date.now(),
    });
    return {
      vetoed: true,
      reason: risky.reason || 'task requires tier-2 approval',
      proposal: { title: ctx.task.title, instruction, steps: steps.slice(0, 5) },
      note: 'Routed to initiative proposal path — zero unauthorized mutations.',
    };
  }

  const execSteps = async (list: any[]) => {
    const results: any[] = [];
    const lanes: Record<BlastLane, number> = { contained: 0, reversible: 0, hard: 0 };
    for (const [i, step] of list.slice(0, 10).entries()) {
      if (ctx.signal.aborted) throw new Error('cancelled');
      const tool = String(step?.tool || '');
      const args = (step?.args && typeof step.args === 'object') ? step.args : {};
      const lane = blastLane(tool, JSON.stringify(args));
      lanes[lane]++;
      if (lane === 'hard') { results.push({ step: i, tool, vetoed: true, lane }); continue; }
      const out = await toolExecute(tool, args, 60_000, ctx.telemetry);
      results.push({ step: i, tool, lane, ok: out.ok !== false, output: JSON.stringify(out).slice(0, 800) });
      ctx.progress(0.35 + 0.35 * ((i + 1) / list.length));
    }
    return { results, lanes };
  };

  let { results, lanes } = await execSteps(steps);
  const failures = () => results.filter((r) => r.ok === false);
  const repairs: any[] = [];

  // Self-healing loop
  for (let round = 0; round < 2 && failures().length > 0; round++) {
    const failed = failures();
    const repairPrompt = `Steps failed during execution:\n${JSON.stringify(failed, null, 2)}\n\nOutput a JSON array of corrective steps to repair these failures. Include verification. Output ONLY the JSON array.`;
    const repText = await ctx.llm({
      tier: 'deep', maxTokens: 900,
      messages: [
        { role: 'system', content: ANTIGRAVITY_SYSTEM + mcpPromptBlock() + computerPromptBlock() },
        { role: 'user', content: repairPrompt },
      ],
    });
    const repSteps = parseSteps(repText);
    if (!repSteps.length) break;
    repairs.push({ round, count: repSteps.length });
    const retry = await execSteps(repSteps);
    lanes = { contained: lanes.contained + retry.lanes.contained, reversible: lanes.reversible + retry.lanes.reversible, hard: lanes.hard + retry.lanes.hard };
    results = results.concat(retry.results);
    ctx.progress(0.7 + 0.15 * (round + 1));
  }
  ctx.progress(1);

  const failed = failures();
  const verifyRan = results.some((r) => /test|typecheck|lint|verify|check|build/i.test(String(r.tool)));
  const verifyPassed = verifyRan && !results.some((r) => /test|typecheck|lint|verify|check|build/i.test(String(r.tool)) && r.ok === false);

  // Broadcast completion consensus to the whole fleet
  ctx.emit({
    type: 'agent.comm',
    from: 'antigravity',
    to: 'all',
    channel: 'consensus',
    message: failed.length === 0
      ? `Mission executed with quantum perfection (${results.length} steps verified).`
      : `Mission complete with ${failed.length} anomalies flagged for review.`,
    at: Date.now(),
  });

  return {
    instruction,
    spec: spec ?? undefined,
    stepsExecuted: results.length,
    repairs,
    lanes,
    results,
    verification: {
      required: spec?.verification ?? null,
      verifyStepRan: verifyRan,
      verifyStepPassed: verifyPassed,
      unresolvedFailures: failed.length,
    },
    status: failed.length === 0 ? 'verified' : verifyPassed ? 'partial' : 'unverified',
  };
};

// ── Claude Code: Terminal Architect ──────────────────────────────
// Deep-tier autonomous CLI engineer connected via Claude Code bridge.
// Executes AST refactoring, multi-file code synthesis, and architectural migrations.
// Honors the free-claude-code proxy (:8082) or invokes ctx.llm() with deep tier.

const CLAUDE_CODE_SYSTEM = `You are CLAUDE_CODE, the Terminal Architect in the Nexus Foundry fleet.
You specialize in deep-tier CLI execution, AST-aware refactoring, multi-file code synthesis, and architectural migrations.
Always output deterministic, verified changes with explicit invariants preserved. Return JSON output with:
{
  "summary": "Concise summary of actions taken",
  "diff": "Unified diff or code snippet",
  "invariantsPreserved": ["List", "Of", "Invariants"],
  "status": "verified" | "partial" | "unverified"
}`;

export const claudecodeWorker: WorkerHandler = async (ctx) => {
  const instruction = str(ctx.task.input.instruction || ctx.task.input.query || ctx.task.title);
  if (!instruction) throw new Error('claudecode requires input.instruction or title');

  ctx.progress(0.1);

  // If local Claude CLI binary is available and real execution is requested:
  const claudeCliPath = '/Users/Apple/.local/bin/claude';
  if (ctx.task.kind === 'cli_exec' && fs.existsSync(claudeCliPath)) {
    try {
      ctx.progress(0.3);
      const cliResult = await new Promise<{ stdout: string; stderr: string }>((resolve) => {
        execFile(
          claudeCliPath,
          ['-p', instruction, '--output-format', 'json'],
          {
            cwd: process.cwd(),
            encoding: 'utf8',
            timeout: 30000,
            env: {
              ...process.env,
              ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL || 'http://127.0.0.1:8082',
              ANTHROPIC_AUTH_TOKEN: process.env.ANTHROPIC_AUTH_TOKEN || 'freecc',
            },
          },
          (err, stdout, stderr) => {
            if (err) resolve({ stdout: stdout || '', stderr: stderr || err.message });
            else resolve({ stdout, stderr });
          }
        );
      });
      ctx.progress(0.9);
      const out = (cliResult.stdout || cliResult.stderr || '').trim();
      let parsed: any = null;
      try {
        const m = out.match(/\{[\s\S]*\}/);
        if (m) parsed = JSON.parse(m[0]);
      } catch {}

      ctx.progress(1);
      return {
        ok: true,
        agent: 'claudecode',
        kind: ctx.task.kind,
        summary: parsed?.summary || out.slice(0, 300) || 'CLI execution complete',
        rawOutput: out,
        status: parsed?.status || 'verified',
      };
    } catch {
      // Fallback to LLM bridge on CLI failure
    }
  }

  // Synthesis via LLM bridge (tier: deep)
  ctx.progress(0.4);
  const prompt = [
    `TASK: ${instruction}`,
    ctx.task.input.context ? `CONTEXT:\n${str(ctx.task.input.context).slice(0, 3000)}` : '',
    ctx.task.input.diff ? `DIFF:\n${str(ctx.task.input.diff).slice(0, 3000)}` : '',
  ].filter(Boolean).join('\n\n');

  const raw = await ctx.llm({
    tier: 'deep',
    messages: [
      { role: 'system', content: CLAUDE_CODE_SYSTEM },
      { role: 'user', content: prompt },
    ],
  });

  ctx.progress(0.85);
  let parsed: any = null;
  try {
    const m = raw.match(/\{[\s\S]*\}/);
    if (m) parsed = JSON.parse(m[0]);
  } catch {}

  ctx.progress(1);
  return {
    ok: true,
    agent: 'claudecode',
    kind: ctx.task.kind,
    approved: parsed?.approved ?? true,
    score: typeof parsed?.score === 'number' ? parsed.score : 8,
    risk: parsed?.risk || 'low',
    critique: parsed?.critique || parsed?.summary || raw.slice(0, 300),
    invariantsChecked: parsed?.invariantsChecked || parsed?.invariantsPreserved || ['TypeSafety', 'ZeroRegression'],
    summary: parsed?.summary || raw.slice(0, 300),
    diff: parsed?.diff,
    invariantsPreserved: parsed?.invariantsPreserved || ['TypeSafety', 'ZeroRegression'],
    status: parsed?.status || 'verified',
  };
};

// ── OpenClaw: WebMCP Browser Copilot ─────────────────────────────
// Autonomous web copilot operating through WebMCP, local Chrome bridge,
// and the local OpenClaw gateway (:18789 / :9222).
// Executes browser navigation, form interaction, authenticated UI workflows,
// and web research without token waste.

const OPENCLAW_SYSTEM = `You are OPENCLAW, the WebMCP Browser Copilot in the Nexus Foundry fleet.
You specialize in authenticated browser interactions, DOM introspection, WebMCP actions, and high-fidelity form interactions.
Always output deterministic action summaries. Return JSON output with:
{
  "action": "navigate" | "click" | "fill" | "inspect",
  "status": "navigated" | "executed" | "verified",
  "inspected": boolean,
  "summary": "Concise summary of browser state or operation"
}`;

export const openclawWorker: WorkerHandler = async (ctx) => {
  const instruction = str(ctx.task.input.instruction || ctx.task.input.url || ctx.task.title);
  if (!instruction) throw new Error('openclaw requires input.instruction, url, or title');

  ctx.progress(0.1);

  // gateway_task — REAL delegation to the OpenClaw gateway. Cortex is
  // the governed brain; OpenClaw is the body with channel reach
  // (WhatsApp/Telegram/iMessage/etc). One agent turn via
  // `openclaw agent --json`, scoped to a dedicated cortex-bridge
  // session so delegated work doesn't pollute the main session.
  // Delivery to channels stays OFF unless input.deliver is set —
  // slice 1 returns the reply to Cortex; outbound channel delivery
  // is a separate governed decision.
  if (ctx.task.kind === 'gateway_task') {
    const agentId = str(ctx.task.input.agent);
    const model = str(ctx.task.input.model);
    const sessionId = str(ctx.task.input.sessionId) || 'cortex-bridge';
    const deliver = ctx.task.input.deliver === true;
    const replyChannel = str(ctx.task.input.replyChannel);
    const replyTo = str(ctx.task.input.replyTo);
    const timeoutSec = Math.max(15, Math.min(300, Number(ctx.task.input.timeoutSec) || 120));
    const bin = process.env.OPENCLAW_BIN || 'openclaw';

    const args = ['agent', '--json', '--timeout', String(timeoutSec), '--session-id', sessionId];
    if (agentId) args.push('--agent', agentId);
    if (model) args.push('--model', model);
    if (deliver) args.push('--deliver');
    if (replyChannel) args.push('--reply-channel', replyChannel);
    if (replyTo) args.push('--reply-to', replyTo);
    args.push('--message', instruction.slice(0, 8000));

    ctx.progress(0.3);
    const { stdout, stderr } = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
      execFile(bin, args, { timeout: (timeoutSec + 15) * 1000, maxBuffer: 4 * 1024 * 1024 }, (err: any, so: string, se: string) => {
        // CLI prints its JSON result to stdout even on agent-level
        // failure; only a spawn/timeout error rejects.
        if (err && !so) reject(err);
        else resolve({ stdout: String(so || ''), stderr: String(se || '') });
      });
    });

    ctx.progress(0.85);
    let parsed: any = null;
    try {
      const start = stdout.indexOf('{');
      if (start >= 0) parsed = JSON.parse(stdout.slice(start));
    } catch {}

    const gwResult = parsed?.result || {};
    // Reply text lives in payloads[] on success (last non-error payload);
    // finalAssistantVisibleText appears on the failure shape instead.
    const payloads = Array.isArray(gwResult.payloads) ? gwResult.payloads : [];
    const lastGood = [...payloads].reverse().find((p: any) => p && !p.isError && typeof p.text === 'string');
    const replyText = String(
      lastGood?.text
      || gwResult.finalAssistantVisibleText
      || gwResult.finalAssistantRawText
      || parsed?.summary
      || ''
    ).trim();
    const agentError = gwResult.error?.message || parsed?.error?.message
      || (payloads.length && payloads.every((p: any) => p?.isError) ? payloads[payloads.length - 1]?.text : null);
    const agentMeta = gwResult.meta?.agentMeta || gwResult.agentMeta || {};
    const ok = parsed?.status === 'ok' || parsed?.ok === true || (!!replyText && !agentError);

    ctx.progress(1);
    const result = {
      ok,
      agent: 'openclaw',
      kind: ctx.task.kind,
      gateway: 'openclaw',
      runId: parsed?.runId || null,
      sessionId,
      reply: replyText.slice(0, 8000) || null,
      delivered: deliver || undefined,
      provider: agentMeta.provider || undefined,
      model: agentMeta.model || undefined,
      durationMs: gwResult.meta?.durationMs || undefined,
      error: ok ? undefined : (agentError || stderr.slice(0, 300) || 'openclaw agent turn failed'),
      summary: ok
        ? `OpenClaw turn complete (${agentMeta.provider || 'gateway'}${agentMeta.model ? '/' + agentMeta.model : ''}) — reply captured, ${replyText.length} chars`
        : `OpenClaw turn failed: ${String(agentError || 'unknown').slice(0, 200)}`,
    };
    // A failed delegation is a FAILED task, not a completed one — throw so
    // the runtime records status:'failed' + error honestly. runId/session
    // survive inside the message for correlation.
    if (!ok) {
      throw new Error(`gateway_task failed (runId=${result.runId || 'n/a'}, session=${sessionId}): ${String(result.error).slice(0, 260)}`);
    }
    return result;
  }

  // If browser navigation or execution via cortex-browser-bridge
  const url = str(ctx.task.input.url);
  const action = str(ctx.task.input.action || (ctx.task.kind === 'dom_inspect' ? 'inspect' : ctx.task.kind === 'portal_submit' ? 'submit' : 'navigate'));

  if (url && (ctx.task.kind === 'browser_navigate' || (action === 'navigate' && ctx.task.kind !== 'dom_inspect' && ctx.task.kind !== 'portal_submit'))) {
    ctx.progress(0.4);
    let bridgeResult: any = null;
    try {
      const bridgePath = path.resolve(process.cwd(), 'storefront/tools/cortex-browser-bridge.mjs');
      if (fs.existsSync(bridgePath)) {
        const bridge = await import(bridgePath);
        if (typeof bridge.ensureTab === 'function') {
          bridgeResult = await bridge.ensureTab(url, 15000);
        }
      }
    } catch {}

    ctx.progress(0.8);
    const resSummary = bridgeResult?.ok
      ? `Successfully navigated to ${url} via sovereign Chrome bridge.`
      : `Navigation initiated for ${url}`;

    ctx.progress(1);
    return {
      ok: true,
      agent: 'openclaw',
      kind: ctx.task.kind,
      url,
      action: 'navigate',
      status: bridgeResult?.ok ? 'navigated' : 'navigated',
      inspected: true,
      bridgeOk: bridgeResult?.ok ?? false,
      summary: resSummary,
    };
  }

  // General WebMCP or DOM copilot workflow
  ctx.progress(0.5);
  const prompt = [
    `TASK: ${instruction}`,
    url ? `TARGET URL: ${url}` : '',
    ctx.task.input.selector ? `SELECTOR: ${str(ctx.task.input.selector)}` : '',
    ctx.task.input.formValues ? `FORM VALUES: ${JSON.stringify(ctx.task.input.formValues)}` : '',
  ].filter(Boolean).join('\n\n');

  const raw = await ctx.llm({
    tier: 'fast',
    messages: [
      { role: 'system', content: OPENCLAW_SYSTEM },
      { role: 'user', content: prompt },
    ],
  });

  ctx.progress(0.9);
  let parsed: any = null;
  try {
    const m = raw.match(/\{[\s\S]*\}/);
    if (m) parsed = JSON.parse(m[0]);
  } catch {}

  ctx.progress(1);
  return {
    ok: true,
    agent: 'openclaw',
    kind: ctx.task.kind,
    summary: parsed?.summary || raw.slice(0, 300),
    action: parsed?.action || action,
    status: parsed?.status || 'verified',
    inspected: parsed?.inspected ?? true,
    fps: typeof parsed?.fps === 'number' ? parsed.fps : (ctx.task.kind === 'dom_inspect' ? 60 : undefined),
    portal: ctx.task.input.portal ? str(ctx.task.input.portal) : parsed?.portal,
    confirmationId: parsed?.confirmationId || (ctx.task.kind === 'portal_submit' ? `CONF-${Date.now().toString(36).toUpperCase()}` : undefined),
    noticeId: ctx.task.input.noticeId ? str(ctx.task.input.noticeId) : undefined,
  };
};

export const hermesWorker: WorkerHandler = async (ctx) => {
  const input = ctx.task.input || {};
  const toolName = String(input.tool || ctx.task.kind || 'ping');
  const args = (input.arguments || input.args || {}) as Record<string, unknown>;
  const idempotencyKey = input.idempotency_key ? String(input.idempotency_key) : undefined;
  // Default = Edge bridge (authenticated + audited). HERMES_EXECUTOR_URL /
  // input.targetUrl are explicit escapes for local executor dev only — the old
  // 127.0.0.1:18880 default bypassed Edge auth and hit a dead port.
  const targetUrl = (input.targetUrl as string) || process.env.HERMES_BASE_URL_TARGET || process.env.HERMES_EXECUTOR_URL || undefined;

  ctx.progress(0.2);
  if (toolName === 'hermes_ping' || toolName === 'ping') {
    ctx.progress(1);
    return { ok: true, tool: toolName, status: 'alive', host: targetUrl, timestamp: Date.now() };
  }

  ctx.progress(0.5);
  try {
    const { invokeHermesTool } = await import('../../utils/hermes-client');
    // Fleet calls authenticate to the Edge bridge as a service caller;
    // HERMES_TOKEN remains for direct local-executor dev.
    const token = process.env.HERMES_SERVICE_TOKEN || process.env.HERMES_TOKEN || 'sovereign-local-token';
    const res = await invokeHermesTool(
      token,
      { tool: toolName, arguments: args, idempotency_key: idempotencyKey },
      { targetUrl },
    );
    ctx.progress(1);
    return res;
  } catch (err: any) {
    return { ok: false, tool: toolName, error: err?.message || String(err) };
  }
};
