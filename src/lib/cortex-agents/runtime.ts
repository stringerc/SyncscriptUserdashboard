/**
 * Cortex Agent Runtime — singleton workforce manager.
 *
 * Owns: agent registry, per-agent task queues, global concurrency cap,
 * daily task budgets (restraint), heartbeat/staleness tracking, the
 * event ring buffer that feeds the SSE stream and Agents tab snapshot.
 *
 * Workers are plain async handlers registered by workers.ts. A task is
 * 'completed' only when its handler returns — status is never inferred.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ModelMatrix, type AgentPin } from './registry';
import { ModelSentinel } from './sentinel';
import { DETERMINISTIC_TASKS } from './lights';
import { ackMentioned, directivesBlock, markDelivered } from './directives';
import { consumeMentioned, extractAndSendMessages, markMessagesDelivered, messagesBlock, sendMessage } from './messages';
import { extractWorkspaceOps, workspaceBlock } from './agent-workspace';
import { ambientBlock } from './signals';
import './verification'; // registers the verdict.request vote hook on the message bus
import { extractVerifyRequests } from './verification';
import { selectPolicy } from './learning';
import { extractTaskResources, findTaskConflicts, conflictAdvisoryBlock, type TaskResources } from './resource-conflicts';
import { recordLockEvent } from './resource-locks';
import { fleetFocusSnapshot, planTaskDispatch } from './fleet-scheduler';
import { recordResonanceOutcome } from './resonance-controller';
import { recordFleetTrace } from '../cortex-agent/fleet-trace';
import { isDeepWorkTask, verifyArtifactOnDisk, resolveArtifactPath, ArtifactVerificationError, type ArtifactVerificationSummary } from './workers-shared';
import { noteHandoffOutcome, noteScheduleDeferral, noteTaskCompleted, noteTaskStarted, observeProtectCycle } from './fleet-outcomes';
import { listHandoffProposals, markHandoffExecuted, recordHandoffOutcome, resolveHandoffProposal, scanHandoffOpportunities, type HandoffAgentView, type HandoffTaskView, type HandoffWorld } from './fleet-handoff';
import { isValidVenture, listVentures } from '../cortex-ventures';
import { tickPlans } from './plan';
import type {
  AgentEvent, AgentId, AgentRoutine, AgentState, AgentStatus, AgentTask, AgentsSnapshot, SpawnProposal, SpawnSpec, TaskFailureClass, TaskStatus, TaskTelemetry,
} from './types';

export interface AgentContext {
  task: AgentTask;
  /** Report 0-1 progress; emits task.progress events. */
  progress(p: number): void;
  /** Matrix-routed LLM completion (calls the /api/cortex/agents/llm endpoint). */
  llm(opts: { tier?: 'fast' | 'reason' | 'deep'; model?: string; messages: { role: string; content: string }[]; maxTokens?: number; ventureId?: string; temperature?: number; timeoutMs?: number }): Promise<string>;
  /** Emit a custom event onto the bus (e.g. worker-specific telemetry). */
  emit(e: AgentEvent): void;
  signal: AbortSignal;
  /** Live instrumentation counters — workers pass this to toolExecute. */
  telemetry: TaskTelemetry;
}

export type WorkerHandler = (ctx: AgentContext) => Promise<unknown>;

/** Reserved kind: wakes any agent to drain pending agent_messages. Bypasses
 *  the per-agent worker vocabulary — one llm() call, messages inject via
 *  the standard block, fenced replies route back through the bus. */
export const MESSAGE_FLUSH_KIND = 'message_flush';
const messageFlushHandler: WorkerHandler = async (ctx) => {
  const pending = (ctx.task.input?.pendingCount as number) ?? 0;
  const text = await ctx.llm({
    tier: 'fast',
    maxTokens: 500,
    messages: [{
      role: 'user',
      content: `You have ${pending || 'pending'} agent message(s) in your AGENT MESSAGES context block. Acknowledge each by id, state the action you took or will take, and emit an \`\`\`agent_message ack reply per message — "to" must be the exact sender agent id shown after "from" in the block, "correlationId" the original message id. If a message needs Crew approval, say so explicitly — do not act on it.`,
    }],
  });
  return { flushed: true, pendingSeen: pending, reply: String(text).slice(0, 1200) };
};

/** Reserved kind: peer-review wake. verification.ts submits this to each
 *  verifier so an open verification gets votes inside its window instead
 *  of expiring unseen. The handler asks for a strict JSON vote, then emits
 *  a fenced agent_message on verdict.request — the bus hook records it. */
export const PEER_VERDICT_KIND = 'peer_verdict';
const peerVerdictHandler: WorkerHandler = async (ctx) => {
  const inp = (ctx.task.input || {}) as Record<string, unknown>;
  const verificationId = String(inp.verificationId || '');
  const subject = String(inp.subject || '');
  const claim = String(inp.claim || '');
  const evidence = String(inp.evidence || '');
  const to = String(inp.requestedBy || 'cortex');
  if (!verificationId) throw new Error('peer_verdict requires input.verificationId');

  const text = await ctx.llm({
    tier: 'fast',
    maxTokens: 300,
    messages: [{
      role: 'user',
      content: `You are ${ctx.task.agentId}, asked to peer-review a fleet claim before it is acted on.\n\nSUBJECT: ${subject}\nCLAIM: ${claim}\nEVIDENCE: ${evidence || '(none provided)'}\n\nJudge only whether the claim is supported by the evidence. Reply with STRICT JSON only: {"vote":"approve|contest|abstain","rationale":"one sentence"}. approve = evidence supports the claim; contest = evidence contradicts it or claim is unsupported; abstain = genuinely cannot judge.`,
    }],
  });
  let vote = 'abstain';
  let rationale = '';
  try {
    const m = String(text).match(/\{[\s\S]*\}/);
    const obj = m ? JSON.parse(m[0]) : {};
    const raw = String(obj.vote ?? obj.verdict ?? '').toLowerCase();
    vote = /approve|agree|confirm|verified/.test(raw) ? 'approve'
      : /contest|reject|disagree|false|wrong/.test(raw) ? 'contest' : 'abstain';
    rationale = String(obj.rationale || '').slice(0, 300);
  } catch { /* unparseable → abstain, still recorded */ }

  // Direct bus send — result text gets JSON.stringify'd downstream, which
  // would escape a fenced block's newlines/quotes and silently drop it.
  const r = sendMessage({
    from: ctx.task.agentId,
    to,
    type: 'signal',
    channel: 'verdict.request',
    payload: JSON.stringify({ vote, rationale: rationale || 'no rationale parsed' }),
    correlationId: verificationId,
  });
  return { voted: vote, sent: r.ok, deduped: r.deduped === true, rationale };
};

/** Reserved kind: bounded idle cognition. When an agent has been idle
 *  past IDLE_REFLECT_AFTER_MS the sweeper submits one of these; the
 *  handler (wired by workers.ts, which owns agent memory + archive
 *  access) reviews recent work on the cheap tier and journals a short
 *  reflection. Rate-limited to once per IDLE_REFLECT_EVERY_MS per agent
 *  and still subject to dailyBudget — thinking is cheap, not free. */
export const IDLE_REFLECT_KIND = 'idle_reflect';

/** Reserved kind: group-chat speech. A room message that @mentions an
 *  agent submits one of these; the handler (wired by group-chat.ts,
 *  which owns room state) produces the agent's reply and posts it back
 *  to the room. Same bypass pattern as message_flush — one LLM call,
 *  no per-agent worker vocabulary needed. */
export const GROUP_SPEAK_KIND = 'group_speak';
const IDLE_REFLECT_AFTER_MS = 45 * 60_000;
const IDLE_REFLECT_EVERY_MS = 4 * 3600_000;

export interface AgentSpec {
  id: AgentId;
  name: string;
  role: string;
  blurb: string;
  concurrency: number;
  dailyBudget: number;
  modelPin: AgentPin | null;
  /** 'enterprise' = revenue/production fleet — satellite visuals, stricter review. */
  tier?: 'standard' | 'enterprise';
}

export const AGENT_SPECS: AgentSpec[] = [
  {
    id: 'antigravity',
    name: 'ANTIGRAVITY',
    role: 'Quantum Hyper-Architect',
    blurb: 'Sovereign meta-intelligence eons ahead of its time — orchestrates fleet resonance, cross-agent synthesis, cognitive harmony, and high-order strategic directives. Communicates directly with Cortex and all agents.',
    concurrency: 2,
    dailyBudget: 64,
    modelPin: { tier: 'deep' },
    tier: 'enterprise',
  },
  {
    id: 'sentinel',
    name: 'SENTINEL',
    role: 'Model Warden',
    blurb: 'Watches every provider catalog and probes model health so routing never dies on a stale model.',
    concurrency: 1,
    dailyBudget: 96, // mostly probe cycles, cheap
    // Bootstrap safety: sentinel's own LLM work never routes through NIM —
    // the models it monitors must not be able to silence the monitor.
    modelPin: { tier: 'fast', excludeProviders: ['nvidia-nim', 'nvidia-nim-550b'] },
  },
  {
    id: 'scout',
    name: 'SCOUT',
    role: 'Research Operative',
    blurb: 'Web research, docs, competitive scans — deep-work parallel investigations.',
    concurrency: 2,
    dailyBudget: 24,
    modelPin: { tier: 'reason' },
  },
  {
    id: 'librarian',
    name: 'LIBRARIAN',
    role: 'Memory Keeper',
    blurb: 'Recall, knowledge-graph queries, vault sync, episodic continuity.',
    concurrency: 1,
    dailyBudget: 48,
    modelPin: { tier: 'fast' },
  },
  {
    id: 'builder',
    name: 'BUILDER',
    role: 'Engineering Operative',
    blurb: 'Code tasks through governed tools only — tier-2 actions become proposals, never silent execution.',
    concurrency: 2,
    dailyBudget: 64,
    modelPin: { tier: 'reason' },
  },
  {
    id: 'reviewer',
    name: 'REVIEWER',
    role: 'Code Critic',
    blurb: 'Read-only diff and file review — returns prioritized findings, never edits. The context firewall for verbose code.',
    concurrency: 1,
    dailyBudget: 24,
    modelPin: { tier: 'reason' },
  },
  {
    id: 'runner',
    name: 'RUNNER',
    role: 'Exec Operative',
    blurb: 'Runs commands and tests, returns distilled results — verbose output stays quarantined server-side.',
    concurrency: 3,
    dailyBudget: 96,
    modelPin: { tier: 'fast' },
  },
  {
    id: 'distributor',
    name: 'DISTRIBUTOR',
    role: 'Revenue Operative',
    blurb: 'Runs the Gumroad distribution engine — Pinterest pins, Reddit participation, Dreamina assets, calendar cadence — every action verified before it counts.',
    concurrency: 1,
    dailyBudget: 64,
    modelPin: { tier: 'fast' },
    tier: 'enterprise',
  },
  {
    id: 'prep',
    name: 'PREP',
    role: 'Meeting Ready-Writer',
    blurb: 'Builds cited prep briefs before meetings — attendee history, open items, suggested agenda — local artifacts only, every claim sourced.',
    concurrency: 1,
    dailyBudget: 16,
    modelPin: { tier: 'reason' },
  },
  {
    id: 'forecaster',
    name: 'FORECASTER',
    role: 'Anticipator',
    blurb: 'Predicts forming states across calendar, weather, build, fleet, comms and distribution — evidence-cited, tiered alerts, silence over vibes.',
    concurrency: 1,
    dailyBudget: 32,
    modelPin: { tier: 'reason' },
  },
  {
    id: 'strategist',
    name: 'STRATEGIST',
    role: 'Fleet Synthesist',
    blurb: 'Consumes the task archive, outcomes and rules inventory — clusters failures, ranks interventions, files governed proposals. Proposes; never applies.',
    concurrency: 1,
    dailyBudget: 24,
    modelPin: { tier: 'reason' },
  },
  {
    id: 'warden',
    name: 'WARDEN',
    role: 'Systems Custodian',
    blurb: 'Read-only patrol of Cortex itself — probes runtime, SSE, model matrix, tools, persistence, and ledger; reports anomalies, never repairs.',
    concurrency: 1,
    dailyBudget: 160, // ~10-min patrol cadence + manual runs
    modelPin: { tier: 'fast' },
  },
  {
    id: 'brief',
    name: 'BRIEF',
    role: "Chief's Brief Writer",
    blurb: 'Composes the daily morning brief — decisions first, verified accomplishments, personal equal billing — and pushes Discord + print artifacts. Assembles from real runtime state only; never invents a win.',
    concurrency: 1,
    dailyBudget: 8,
    modelPin: { tier: 'reason' },
  },
  {
    id: 'debrief',
    name: 'DEBRIEF',
    role: 'Shutdown Reviewer',
    blurb: 'Composes the evening debrief — verified day ledger, evidence-attached gap questions, tomorrow\'s if-then plan, one reflection prompt, closing signal. Reconciles plan-vs-verified; never claims attention it can\'t see.',
    concurrency: 1,
    dailyBudget: 10,
    modelPin: { tier: 'reason' },
  },
  {
    id: 'devin',
    name: 'DEVIN',
    role: 'Principal Architect',
    blurb: 'The deep-tier pair-programmer — plans, executes through governed tools, then verifies its own work and repairs failures before reporting. Claims only what evidence shows.',
    concurrency: 1,
    dailyBudget: 12, // deep lane is the expensive tier — small cap, high signal
    modelPin: { tier: 'deep' },
    tier: 'enterprise',
  },
  {
    id: 'claudecode',
    name: 'CLAUDE_CODE',
    role: 'Terminal Architect & Consensus Auditor',
    blurb: 'Host-level CLI engineer and primary gatekeeper — executes AST refactoring, multi-file code synthesis, and serves as Auditor 1 in the multi-IDE self-heal consensus gate.',
    concurrency: 1,
    dailyBudget: 24,
    modelPin: { tier: 'deep' },
    tier: 'enterprise',
  },
  {
    id: 'trainer',
    name: 'TRAINER',
    role: 'Offline Evaluator',
    blurb: 'A/B-replays recurring failure clusters against candidate distilled rules — judge-gated, proposal-only. The fleet improves through governance, never silently.',
    concurrency: 1,
    dailyBudget: 8, // ~4 LLM calls per eval cycle — twice-daily cadence max
    modelPin: { tier: 'reason' },
  },
  {
    id: 'openclaw',
    name: 'OPENCLAW',
    role: 'Sovereign WebMCP & Portal Navigator',
    blurb: 'Autonomous web copilot operating inside human-authenticated Chrome tabs via Apple Events and WebMCP (:18789) — navigates federal procurement portals, storefront syndication, and visual UI verification without token waste.',
    concurrency: 1,
    dailyBudget: 32,
    modelPin: { tier: 'fast' },
    tier: 'enterprise',
  },
  {
    id: 'hermes',
    name: 'HERMES',
    role: 'Sovereign Tool Execution Host & Mutating Action Gateway',
    blurb: 'Sovereign tool execution runtime (:18880) — executes mutating host commands, sandboxed filesystem mutations, and external network calls under strict safety invariants and state verification.',
    concurrency: 2,
    dailyBudget: 48,
    modelPin: { tier: 'fast' },
    tier: 'enterprise',
  },
  {
    id: 'curator',
    name: 'CURATOR',
    role: 'Fleet Meta-Cognitive Curator & Capability Auditor',
    blurb: 'Continuous intelligence curator — audits internal host tools and runtime specialists, syncs dynamic bodySchema, tracks upstream agent releases, and files reflexive prompt optimization proposals.',
    concurrency: 1,
    dailyBudget: 32,
    modelPin: { tier: 'reason' },
    tier: 'enterprise',
  },
];

const GLOBAL_CONCURRENCY = 4;
const EVENT_BUFFER_MAX = 500;
const TASK_HISTORY_MAX = 8;
const RUNTIME_DIR = process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime');
const STATE_FILE = path.join(RUNTIME_DIR, 'agents-state.json');
const REGISTRY_FILE = path.join(RUNTIME_DIR, 'model-registry.json');

let taskCounter = 0;
const newTaskId = () => `task-${Date.now().toString(36)}-${(++taskCounter).toString(36)}`;

/**
 * Deterministic failure taxonomy — turns raw error strings into classes the
 * learning loop and eval metrics can aggregate. Order matters: specific
 * patterns before the generic 'worker' catch-all.
 */
function classifyFailure(msg: string): TaskFailureClass {
  // "The operation was aborted due to timeout" is a TIMEOUT, not a cancel —
  // the abort pattern must yield to timeout phrasing or vault_sync-style
  // stalls get misclassified 'unknown' (observed: 20 failures).
  if (/cancel|abort/i.test(msg) && !/timed?\s?out|timeout|deadline/i.test(msg)) return 'unknown'; // cancellations never reach 'failed'
  if (/budget|daily limit/i.test(msg)) return 'budget';
  if (/timed?\s?out|timeout|deadline/i.test(msg)) return 'timeout';
  if (/http \d|provider|empty content|no usable|bridge|econn|enotfound|fetch failed|rate.?limit/i.test(msg)) return 'provider';
  if (/veto|scope|not allowed|permission|forbidden|policy/i.test(msg)) return 'policy';
  // External-dependency outages (chrome debug port, logged-in sessions,
  // third-party scrapes) are infrastructure failures, not agent failures —
  // kept distinct so fleet health metrics don't blame the worker.
  if (/returned no|unreachable|not reachable|connection refused|econnrefused|chrome on|logged into|no threads|dependency/i.test(msg)) return 'dependency';
  return 'worker';
}

/**
 * Bookkeeping kinds — governance plumbing, not cognition. These poll
 * ledgers/proposals on tight cadences (e.g. initiative_drain every 1m)
 * and must never consume an agent's daily task budget: a 1-minute poll
 * would otherwise exhaust a 16-task budget before real work runs.
 * They neither check nor count against dailyBudget.
 */
const BOOKKEEPING_KINDS = new Set(['initiative_drain']);

/** Resumable kinds — work that is idempotent or read-only enough to
 *  safely re-run after a process restart. Anything that mutates external
 *  state (posts, sends, purchases, deploys) is NOT resumable: on boot it
 *  fails honestly as 'infra' rather than risk a double-effect.
 *  `input.resumable === true` opts an arbitrary kind in, but only when
 *  the submitter can guarantee idempotency. */
const RESUMABLE_KINDS = new Set([
  MESSAGE_FLUSH_KIND,
  PEER_VERDICT_KIND,
  'probe_model', 'catalog_scan', 'repo_scan', 'github_trend_scan',
  'social_scan', 'radar_sweep', 'recall', 'graph_query', 'distill',
  'vault_sync', 'skill_audit', 'audit_self', 'memory_flush',
  'instinct_cycle',
]);
const MAX_RESUMES = 2;

export class AgentRuntime {
  readonly matrix = new ModelMatrix();
  private agents = new Map<AgentId, AgentState>();
  private tasks = new Map<string, AgentTask>();
  private queues = new Map<AgentId, AgentTask[]>();
  /** Handoff scan throttle — the proposal engine runs at most once a
   *  minute inside the 15s sweeper (fleet-handoff.ts). */
  private lastHandoffScan = 0;
  private running = new Map<string, AbortController>();
  /** Resource footprints of in-flight tasks — conflict detection reads
   *  this at pump time; entries die with their task. */
  private runningResources = new Map<string, TaskResources>();
  /** taskIds already announced as conflicted — emit once per task. */
  private conflictNotified = new Set<string>();
  private handlers = new Map<AgentId, WorkerHandler>();
  private idleReflectHandler: WorkerHandler | null = null;
  private groupSpeakHandler: WorkerHandler | null = null;
  private lastActivityAt = new Map<AgentId, number>();
  private lastReflectAt = new Map<AgentId, number>();
  private events: AgentEvent[] = [];
  private listeners = new Set<(e: AgentEvent) => void>();
  private sentinel: ModelSentinel | null = null;
  private sweeper: ReturnType<typeof setInterval> | null = null;
  private startedAt = Date.now();
  private llmBridge: ((opts: { tier?: 'fast' | 'reason' | 'deep'; agentId?: AgentId; model?: string; messages: { role: string; content: string }[]; maxTokens?: number; ventureId?: string; temperature?: number; timeoutMs?: number }) => Promise<{ content: string; model?: string; usage?: { tokensIn?: number; tokensOut?: number } }>) | null = null;
  private spawnWorkerFactory: ((spec: SpawnSpec) => WorkerHandler) | null = null;
  private onTaskCompleted: ((task: AgentTask, agent: AgentState) => void) | null = null;
  private onTaskFinished: ((task: AgentTask, agent: AgentState | undefined) => void) | null = null;
  /** Fires on budget-exhaustion rejections — covers the routine path,
   *  which previously swallowed rejections silently (fireRoutine ignores
   *  the submitTask result). vite wires this to fileBudgetProposal. */
  private onBudgetExhausted: ((agentId: AgentId, error: string) => void) | null = null;
  /** vite wires goal attribution here: enriches task.input (e.g. stamps
   *  goalId) on EVERY submitTask path — tool calls, routines, retries,
   *  scheduler fires — so attribution can't be bypassed by the caller. */
  private taskDecorator: ((input: Record<string, unknown>) => Record<string, unknown>) | null = null;
  private taskForecaster: ((agentId: AgentId, kind: string) => Record<string, unknown> | null) | null = null;
  /** vite wires goal progress here: suffix appended to resolution notices
   *  so 'X reports: … — PASSED' carries its strategic delta. */
  private resolutionAnnotator: ((task: AgentTask) => string) | null = null;
  private proposals = new Map<string, SpawnProposal>();
  private spawnCounter = 0;
  private routines = new Map<string, AgentRoutine>();
  private routineCounter = 0;
  private stopped = false;

  constructor() {
    for (const spec of AGENT_SPECS) {
      this.agents.set(spec.id, {
        id: spec.id,
        name: spec.name,
        role: spec.role,
        blurb: spec.blurb,
        status: 'offline',
        currentTaskId: null,
        concurrency: spec.concurrency,
        dailyBudget: spec.dailyBudget,
        modelPin: spec.modelPin,
        tier: spec.tier || 'standard',
        lastHeartbeatAt: null,
        tasksCompleted: 0,
        tasksFailed: 0,
        recentTaskIds: [],
      });
      this.queues.set(spec.id, []);
    }
    this.loadSnapshot();
  }

  /** vite.config wires the actual LLM endpoint here once middleware mounts. */
  setLLMBridge(fn: (opts: { tier?: 'fast' | 'reason' | 'deep'; agentId?: AgentId; model?: string; messages: { role: string; content: string }[]; maxTokens?: number; ventureId?: string; temperature?: number; timeoutMs?: number }) => Promise<{ content: string; model?: string; usage?: { tokensIn?: number; tokensOut?: number } }>) { this.llmBridge = fn; }

  /** vite.config wires the ephemeral worker factory (workers.ts). */
  setSpawnWorkerFactory(fn: (spec: SpawnSpec) => WorkerHandler) {
    this.spawnWorkerFactory = fn;
    // Restored spawned agents get their worker handlers here — the factory
    // arrives after loadSnapshot ran in the constructor.
    for (const agent of this.agents.values()) {
      if (agent.spawnSpec && !this.handlers.has(agent.id))
        this.handlers.set(agent.id, fn(agent.spawnSpec));
    }
  }

  registerWorker(agentId: AgentId, handler: WorkerHandler) {
    this.handlers.set(agentId, handler);
  }

  /** Completion hook — vite wires accomplishment logging here. */
  setTaskCompletedHook(fn: (task: AgentTask, agent: AgentState) => void) {
    this.onTaskCompleted = fn;
  }

  /** Terminal-state hook (completed/failed/vetoed/cancelled) — archive,
   *  outcome capture, and observability wire here. */
  setTaskFinishedHook(fn: (task: AgentTask, agent: AgentState | undefined) => void) {
    this.onTaskFinished = fn;
  }

  /** Budget-exhaustion hook — fires on every rejection so routine-driven
   *  starvation becomes a visible governance event, not a silent skip. */
  setBudgetExhaustedHook(fn: (agentId: AgentId, error: string) => void) {
    this.onBudgetExhausted = fn;
  }

  /** Task-input decorator — runs inside submitTask before the task is
   *  created, so goalId/venture attribution applies to every dispatch
   *  path uniformly. Must be cheap and never throw. */
  setTaskDecorator(fn: (input: Record<string, unknown>) => Record<string, unknown>) {
    this.taskDecorator = fn;
  }

  /** Advisory outcome forecast stamped onto every admitted task — the
   *  consciousness layer's prediction of how this agent will do on this
   *  kind of work. Never blocks dispatch; rides input.tomForecast. */
  setIdleReflectHandler(fn: WorkerHandler) {
    this.idleReflectHandler = fn;
  }

  setGroupSpeakHandler(fn: WorkerHandler) {
    this.groupSpeakHandler = fn;
  }

  setTaskForecaster(fn: (agentId: AgentId, kind: string) => Record<string, unknown> | null) {
    this.taskForecaster = fn;
  }

  /** Resolution annotator — returns a short suffix (e.g. goal progress
   *  delta) appended to notifyOnFinish/high-signal ambient notices. */
  setResolutionAnnotator(fn: (task: AgentTask) => string) {
    this.resolutionAnnotator = fn;
  }

  attachSentinel(sources: ConstructorParameters<typeof ModelSentinel>[2], probeFactory: ConstructorParameters<typeof ModelSentinel>[3]) {
    this.sentinel = new ModelSentinel(this.matrix, (e) => this.emit(e), sources, probeFactory);
    this.sentinel.start();
  }

  /** Manual catalog refresh — re-polls every provider's live model list
   *  (NIM rotates models in/out), then runs one probe cycle so newcomers
   *  get vetted immediately instead of waiting for the interval. */
  async refreshCatalogs(): Promise<{ discovered: number; catalog: unknown; probed: boolean }> {
    if (!this.sentinel) return { discovered: 0, catalog: null, probed: false };
    const discovered = await this.sentinel.catalogScan();
    void this.sentinel.probeCycle();
    return { discovered, catalog: this.sentinel.lastCatalogScan, probed: true };
  }

  start() {
    this.stopped = false;
    if (this.sweeper) return;
    this.sweeper = setInterval(() => this.sweep(), 15_000);
    this.sweeper.unref?.();
    // A running runtime means its agents are alive — 'offline' is reserved
    // for stale heartbeats, not "hasn't worked yet".
    for (const agent of this.agents.values())
      if (agent.status === 'offline') this.setStatus(agent.id, 'idle');
    for (const id of this.agents.keys()) this.pump(id);
  }

  stop() {
    this.stopped = true;
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = null;
    this.sentinel?.stop();
    for (const ac of this.running.values()) ac.abort();
    this.persist();
  }

  // ── Events ──────────────────────────────────────────────────────

  emit(e: AgentEvent) {
    this.events.push(e);
    if (this.events.length > EVENT_BUFFER_MAX) this.events.splice(0, this.events.length - EVENT_BUFFER_MAX);
    for (const l of this.listeners) {
      try { l(e); } catch { /* listener faults never kill the bus */ }
    }
  }

  subscribe(fn: (e: AgentEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  recentEvents(since = 0): AgentEvent[] {
    return this.events.filter((e) => (e.at ?? 0) >= since);
  }

  getAgent(agentId: AgentId): AgentState | undefined {
    return this.agents.get(agentId);
  }

  listAgents(): AgentState[] {
    return [...this.agents.values()];
  }

  pinFor(agentId?: AgentId | null) {
    return agentId ? this.agents.get(agentId)?.modelPin ?? null : null;
  }

  // ── Tasks ───────────────────────────────────────────────────────

  submitTask(agentId: AgentId, kind: string, title: string, input: Record<string, unknown> = {}): { ok: boolean; task?: AgentTask; error?: string } {
    const agent = this.agents.get(agentId);
    if (!agent) return { ok: false, error: `unknown agent: ${agentId}` };
    if (agent.status === 'retired') return { ok: false, error: `${agent.name} is retired` };
    if (!kind || !title) return { ok: false, error: 'kind and title required' };
    // Venture scope (enterprise spec §5): optional input.ventureId must name
    // a registered venture — unknown ids rejected like unknown recipients.
    const ventureId = input?.ventureId;
    if (ventureId !== undefined && ventureId !== null && ventureId !== '' && !isValidVenture(ventureId)) {
      return { ok: false, error: `unknown venture: ${String(ventureId).slice(0, 40)}` };
    }
    // Per-venture daily task budget — the enterprise's economic boundary.
    // Counts every task admitted today carrying this ventureId, regardless
    // of outcome; attempted work consumes budget.
    if (ventureId) {
      const v = listVentures().find((x) => x.id === ventureId);
      if (v?.taskBudgetPerDay) {
        const today = new Date().toISOString().slice(0, 10);
        let used = 0;
        for (const t of this.tasks.values()) {
          if (t.input?.ventureId === ventureId && new Date(t.createdAt).toISOString().slice(0, 10) === today) used++;
        }
        if (used >= v.taskBudgetPerDay) {
          return { ok: false, error: `${v.name} daily task budget exhausted (${v.taskBudgetPerDay} tasks)` };
        }
      }
    }
    if (!BOOKKEEPING_KINDS.has(kind) && this.dailyCount(agentId) >= agent.dailyBudget) {
      const error = `${agent.name} daily budget exhausted (${agent.dailyBudget} tasks)`;
      try { this.onBudgetExhausted?.(agentId, error); } catch { /* hook must never break submit */ }
      return { ok: false, error };
    }
    // Dedupe: identical queued/running task → return the existing one.
    for (const t of this.tasks.values()) {
      if (t.agentId === agentId && t.kind === kind && t.title === title && (t.status === 'queued' || t.status === 'running'))
        return { ok: true, task: t };
    }
    // Goal attribution: decorator stamps input.goalId (primary goal) when
    // the caller didn't set one — applies to tools, routines, retries,
    // and scheduler fires alike. Explicit goalId always wins.
    let effectiveInput = input;
    if (this.taskDecorator) {
      try { effectiveInput = this.taskDecorator({ ...input }); } catch { effectiveInput = input; }
    }
    // Bandit policy stamp: every task carries its sampled arm so rewards
    // attribute correctly and untiered llm calls adopt the arm's tier.
    // Explicit caller stamps always win (retries keep their original arm).
    if (effectiveInput.policyArm === undefined) {
      try {
        const pol = selectPolicy(agentId, kind);
        effectiveInput = { ...effectiveInput, policyArm: pol.arm.id, policyTier: pol.arm.tier, policyTemp: pol.arm.temperature };
      } catch { /* bandit is advisory — never block a task */ }
    }
    // ToM forecast: the breath predicts this agent's outcome on this kind
    // before the work is accepted. Advisory stamp only — workers, HUD,
    // and the archive see what the system expected vs. what happened.
    try {
      const fc = this.taskForecaster?.(agentId, kind);
      if (fc) effectiveInput = { ...effectiveInput, tomForecast: fc };
    } catch { /* forecaster advisory — never block a task */ }
    const task: AgentTask = {
      id: newTaskId(), agentId, kind, title, input: effectiveInput,
      status: 'queued', progress: null, createdAt: Date.now(),
    };
    this.tasks.set(task.id, task);
    agent.recentTaskIds.push(task.id);
    if (agent.recentTaskIds.length > TASK_HISTORY_MAX) agent.recentTaskIds.shift();
    this.queues.get(agentId)!.push(task);
    this.setStatus(agentId, 'idle');
    this.emit({ type: 'task.transition', task: { ...task }, at: Date.now() });
    try {
      recordFleetTrace({
        domain: 'task', kind: 'task.queued', agentId, taskId: task.id,
        summary: `[${agentId}] ${kind} queued — ${title.slice(0, 80)}`,
      });
    } catch { /* telemetry must never break submit */ }
    this.persist();
    this.pump(agentId);
    return { ok: true, task };
  }

  getTask(taskId: string): AgentTask | undefined {
    return this.tasks.get(taskId);
  }

  cancelTask(taskId: string): boolean {
    const task = this.tasks.get(taskId);
    if (!task || (task.status !== 'queued' && task.status !== 'running')) return false;
    const q = this.queues.get(task.agentId);
    if (q) {
      const i = q.findIndex((t) => t.id === taskId);
      if (i >= 0) q.splice(i, 1);
    }
    this.running.get(taskId)?.abort();
    this.runningResources.delete(taskId);
    this.conflictNotified.delete(taskId);
    this.transition(task, 'cancelled');
    return true;
  }

  // ── Self-creating agents (spec: CORTEX_AGENTS_SELF.md) ──────────
  // Creation is a proposal, never an action. The gate below is
  // deterministic: it re-derives evidence from real task history and
  // rejects fabricated or duplicative requests before they reach a human.

  private static BUILT_INS: ReadonlySet<string> = new Set(['sentinel', 'scout', 'librarian', 'builder', 'reviewer', 'runner', 'distributor', 'forecaster', 'prep', 'warden', 'strategist', 'brief', 'debrief']);
  private static MAX_SPAWNED = 4;
  private static MAX_PENDING_PROPOSALS = 10;
  private static SPAWN_PROPOSAL_TTL_MS = 72 * 3600_000;

  get proposalsList(): SpawnProposal[] {
    return [...this.proposals.values()].sort((a, b) => b.createdAt - a.createdAt);
  }

  /** Word-set Jaccard for capability-overlap detection. */
  private static words(s: string): Set<string> {
    return new Set(s.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((w) => w.length > 3));
  }
  private static jaccard(a: Set<string>, b: Set<string>): number {
    if (!a.size || !b.size) return 0;
    let inter = 0;
    for (const w of a) if (b.has(w)) inter++;
    return inter / (a.size + b.size - inter);
  }

  /**
   * Validate + register a spawn proposal. Returns the proposal (pending) or
   * throws with the rejection reason. Deterministic gate — no LLM judgment.
   */
  proposeSpawn(rawSpec: SpawnSpec, evidence: SpawnProposal['evidence'], proposedBy: string): { ok: boolean; proposal?: SpawnProposal; reason?: string } {
    const fail = (reason: string) => ({ ok: false as const, reason });

    // ── Structural sanity ──
    const spec = rawSpec;
    if (!spec || typeof spec !== 'object') return fail('spec required');
    if (!/^[A-Z0-9][A-Z0-9-]{1,23}$/.test(String(spec.callSign || ''))) return fail('callSign must be UPPER-DASH, 2-24 chars');
    if (!String(spec.role || '').trim() || !String(spec.mission || '').trim()) return fail('role and mission required');
    if (!Array.isArray(spec.tools) || !spec.tools.length || spec.tools.some((t) => !['read', 'write', 'exec', 'surface'].includes(t)))
      return fail('tools must be a non-empty subset of read|write|exec|surface');
    if (!['fast', 'reason', 'deep'].includes(spec.modelPin?.tier)) return fail('modelPin.tier must be fast|reason|deep');
    if (!(spec.dailyBudget >= 1 && spec.dailyBudget <= 32)) return fail('dailyBudget must be 1-32');
    if (!(spec.ttlHours >= 1 && spec.ttlHours <= 168)) return fail('ttlHours must be 1-168');
    if (String(spec.systemBrief || '').length > 4000 || String(spec.doneCriteria || '').length > 1000) return fail('brief/criteria too long');

    // ── Anti-nesting: spawned agents cannot spawn agents (depth-1 only) ──
    if (!AgentRuntime.BUILT_INS.has(proposedBy))
      return fail(`agent_spawn proposals must come from a built-in agent (got '${proposedBy}')`);

    // ── Fleet caps ──
    const spawnedCount = [...this.agents.values()].filter((a) => a.spawnSpec).length;
    if (spawnedCount >= AgentRuntime.MAX_SPAWNED) return fail(`spawn cap reached (${AgentRuntime.MAX_SPAWNED} concurrent spawned agents)`);
    const pending = this.proposalsList.filter((p) => p.status === 'pending').length;
    if (pending >= AgentRuntime.MAX_PENDING_PROPOSALS) return fail('too many pending spawn proposals');
    if ([...this.agents.values()].some((a) => a.spawnSpec?.callSign === spec.callSign))
      return fail(`callSign '${spec.callSign}' already active`);

    // ── Evidence gate: must cite verifiable runtime history ──
    if (!Array.isArray(evidence) || !evidence.length) return fail('evidence required — a spawn must cite real task history');
    for (const ev of evidence) {
      if (!ev || typeof ev.kind !== 'string' || !Array.isArray(ev.refs) || !String(ev.summary || '').trim())
        return fail('each evidence item needs {kind, refs[], summary}');
      // Re-derive: at least one cited ref must resolve to a real task unless
      // the evidence kind is explicitly capability_gap (no task refs exist).
      if (ev.kind !== 'capability_gap' && ev.refs.length) {
        const hits = ev.refs.filter((r) => this.tasks.has(String(r)));
        if (!hits.length) return fail(`evidence cites unknown task ids: ${ev.refs.slice(0, 3).join(', ')}`);
      } else if (ev.kind !== 'capability_gap' && !ev.refs.length) {
        return fail(`evidence kind '${ev.kind}' requires task refs`);
      }
    }

    // ── Capability-overlap check vs built-ins AND active spawns ──
    const proposalWords = AgentRuntime.words(`${spec.role} ${spec.mission} ${spec.systemBrief}`);
    for (const builtin of AGENT_SPECS) {
      const overlap = AgentRuntime.jaccard(proposalWords, AgentRuntime.words(`${builtin.role} ${builtin.blurb}`));
      if (overlap >= 0.6) return fail(`capability overlap with ${builtin.id} (jaccard ${overlap.toFixed(2)}) — extend it instead of spawning`);
    }
    for (const a of this.agents.values()) {
      if (a.spawnSpec) {
        const overlap = AgentRuntime.jaccard(proposalWords, AgentRuntime.words(`${a.spawnSpec.role} ${a.spawnSpec.mission}`));
        if (overlap >= 0.6) return fail(`capability overlap with spawned agent ${a.id} (jaccard ${overlap.toFixed(2)})`);
      }
    }

    const proposal: SpawnProposal = {
      id: `spawn-${Date.now().toString(36)}-${++this.spawnCounter}`,
      spec: { ...spec, parentAgentId: spec.parentAgentId || proposedBy },
      evidence,
      proposedBy,
      status: 'pending',
      createdAt: Date.now(),
    };
    this.proposals.set(proposal.id, proposal);
    this.emit({ type: 'agent.spawn_proposed', proposal: { ...proposal, spec: { ...proposal.spec } }, at: Date.now() });
    this.persist();
    return { ok: true, proposal };
  }

  /** Provision an isolated git worktree for a spawned agent. Returns the
   *  absolute path, or null on failure (caller fails the spawn closed —
   *  an agent that asked for isolation never runs unisolated). */
  private provisionWorktree(agentId: string): string | null {
    try {
      const root = process.cwd();
      const wtRoot = path.join(process.env.CORTEX_AGENTS_STATE_DIR || path.join(root, '.cortex-runtime'), 'worktrees');
      const wtPath = path.join(wtRoot, agentId);
      const branch = `agent/${agentId}`;
      fs.mkdirSync(wtRoot, { recursive: true });
      // Branch may already exist from a prior crashed spawn — reuse it.
      try {
        execFileSync('git', ['worktree', 'add', wtPath, '-b', branch], { cwd: root, stdio: 'pipe', timeout: 30_000 });
      } catch {
        execFileSync('git', ['worktree', 'add', wtPath, branch], { cwd: root, stdio: 'pipe', timeout: 30_000 });
      }
      return wtPath;
    } catch { return null; }
  }

  /** Best-effort worktree teardown on retire: remove the worktree and its
   *  branch. Agent work is discarded by design — merges go through the
   *  proposal→approval path before retirement, never silently here. */
  private removeWorktree(agentId: string, wtPath?: string) {
    if (!wtPath) return;
    try {
      execFileSync('git', ['worktree', 'remove', '--force', wtPath], { cwd: process.cwd(), stdio: 'pipe', timeout: 30_000 });
    } catch { /* already gone or locked — prune below catches strays */ }
    try {
      execFileSync('git', ['worktree', 'prune'], { cwd: process.cwd(), stdio: 'pipe', timeout: 15_000 });
      execFileSync('git', ['branch', '-D', `agent/${agentId}`], { cwd: process.cwd(), stdio: 'pipe', timeout: 15_000 });
    } catch { /* branch may be checked out nowhere / already deleted */ }
  }

  /** Human approval path — called by the Inbox accept flow. */
  approveSpawn(proposalId: string, decidedBy = 'user'): { ok: boolean; agentId?: string; reason?: string } {
    const p = this.proposals.get(proposalId);
    if (!p) return { ok: false, reason: 'unknown proposal' };
    if (p.status !== 'pending') return { ok: false, reason: `proposal already ${p.status}` };
    if (Date.now() - p.createdAt > AgentRuntime.SPAWN_PROPOSAL_TTL_MS) {
      p.status = 'expired'; p.decidedAt = Date.now();
      this.persist();
      return { ok: false, reason: 'proposal expired (72h)' };
    }
    if (!this.spawnWorkerFactory) return { ok: false, reason: 'spawn worker factory not wired' };

    const agentId = `spawn-${p.spec.callSign.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${this.spawnCounter}` as AgentId;
    const spec = p.spec;
    // Worktree isolation is fail-closed: if provisioning fails the spawn is
    // rejected rather than silently running unisolated against the shared tree.
    const worktreePath = spec.worktree ? this.provisionWorktree(agentId) : undefined;
    if (spec.worktree && !worktreePath) {
      p.status = 'rejected';
      p.decidedAt = Date.now();
      p.decidedBy = decidedBy;
      p.rejectionReason = 'worktree provisioning failed (git worktree add)';
      this.persist();
      return { ok: false, reason: 'worktree provisioning failed' };
    }
    this.agents.set(agentId, {
      id: agentId,
      name: spec.callSign,
      role: spec.role,
      blurb: `${spec.role} — ephemeral agent (TTL ${spec.ttlHours}h, budget ${spec.dailyBudget}/day)`,
      status: 'idle',
      currentTaskId: null,
      concurrency: 1,
      dailyBudget: spec.dailyBudget,
      modelPin: { tier: spec.modelPin.tier, excludeProviders: spec.modelPin.excludeProviders },
      tier: 'enterprise', // self-created agents always fly the satellite deck
      spawnSpec: spec,
      worktreePath: worktreePath ?? undefined,
      spawnedAt: Date.now(),
      lastHeartbeatAt: Date.now(),
      tasksCompleted: 0,
      tasksFailed: 0,
      recentTaskIds: [],
    });
    this.queues.set(agentId, []);
    this.handlers.set(agentId, this.spawnWorkerFactory(spec));
    p.status = 'spawned';
    p.decidedAt = Date.now();
    p.decidedBy = decidedBy;
    p.agentId = agentId;
    this.setStatus(agentId, 'idle');
    this.emit({ type: 'agent.spawned', agentId, spec: { ...spec }, at: Date.now() });
    this.persist();
    this.pump(agentId);
    return { ok: true, agentId };
  }

  /** Reject a pending proposal (human or gate). */
  rejectSpawn(proposalId: string, reason: string, decidedBy = 'user') {
    const p = this.proposals.get(proposalId);
    if (!p || p.status !== 'pending') return false;
    p.status = 'rejected';
    p.decidedAt = Date.now();
    p.decidedBy = decidedBy;
    p.rejectionReason = reason.slice(0, 200);
    this.persist();
    return true;
  }

  /** Retire a spawned agent: drain queue, keep audit record. */
  retireAgent(agentId: string, reason: string) {
    const agent = this.agents.get(agentId as AgentId);
    if (!agent || !agent.spawnSpec || agent.status === 'retired') return false;
    const q = this.queues.get(agentId as AgentId);
    if (q) {
      for (const t of q.splice(0)) this.transition(t, 'cancelled');
    }
    agent.status = 'retired';
    agent.currentTaskId = null;
    for (const [tid, ac] of this.running) {
      if (this.tasks.get(tid)?.agentId === agentId) ac.abort();
    }
    this.emit({ type: 'agent.retired', agentId, reason, at: Date.now() });
    this.removeWorktree(agentId, agent.worktreePath);
    this.persist();
    return true;
  }

  // ── Routines: recurring agent assignments ───────────────────────
  // Interval-based scheduler. Each fire goes through submitTask(), so
  // budgets, dedupe, telemetry, and governance apply unchanged. Routines
  // on retired/unknown agents are skipped, not errors.

  private static ROUTINE_MIN_MINUTES = 15;

  listRoutines(): AgentRoutine[] {
    return [...this.routines.values()].sort((a, b) => a.nextRunAt - b.nextRunAt);
  }

  addRoutine(raw: { agentId: AgentId; kind: string; title: string; input?: Record<string, unknown>; everyMinutes?: number; enabled?: boolean }): { ok: boolean; routine?: AgentRoutine; reason?: string } {
    const agent = this.agents.get(raw.agentId);
    if (!agent) return { ok: false, reason: `unknown agent: ${raw.agentId}` };
    if (agent.status === 'retired') return { ok: false, reason: `${agent.name} is retired` };
    if (!raw.kind || !raw.title) return { ok: false, reason: 'kind and title required' };
    const every = Math.max(AgentRuntime.ROUTINE_MIN_MINUTES, Math.floor(Number(raw.everyMinutes) || 0));
    if (!every) return { ok: false, reason: `everyMinutes required (min ${AgentRuntime.ROUTINE_MIN_MINUTES})` };
    // Dedupe: same agent+kind+title routine already exists.
    for (const r of this.routines.values()) {
      if (r.agentId === raw.agentId && r.kind === raw.kind && r.title === raw.title)
        return { ok: false, reason: 'identical routine already exists', routine: r };
    }
    const now = Date.now();
    const routine: AgentRoutine = {
      id: `routine-${now.toString(36)}-${++this.routineCounter}`,
      agentId: raw.agentId,
      kind: raw.kind,
      title: raw.title,
      input: raw.input && typeof raw.input === 'object' ? raw.input : {},
      everyMinutes: every,
      enabled: raw.enabled !== false,
      createdAt: now,
      lastRunAt: null,
      nextRunAt: now + every * 60_000,
      runCount: 0,
    };
    this.routines.set(routine.id, routine);
    this.persist();
    return { ok: true, routine };
  }

  removeRoutine(routineId: string): boolean {
    const ok = this.routines.delete(routineId);
    if (ok) this.persist();
    return ok;
  }

  /** Adjust a live routine's cadence without losing run history.
   *  Used by the mission-loop cadence advisor — bounded, audited. */
  updateRoutine(routineId: string, patch: { everyMinutes?: number; enabled?: boolean }): { ok: boolean; routine?: AgentRoutine; reason?: string } {
    const r = this.routines.get(routineId);
    if (!r) return { ok: false, reason: 'unknown routine' };
    if (patch.everyMinutes != null) {
      const every = Math.floor(Number(patch.everyMinutes));
      if (!Number.isFinite(every) || every < AgentRuntime.ROUTINE_MIN_MINUTES)
        return { ok: false, reason: `everyMinutes must be >= ${AgentRuntime.ROUTINE_MIN_MINUTES}` };
      r.everyMinutes = every;
      // Rebase nextRunAt from now so a tighter interval doesn't burst-fire.
      r.nextRunAt = Date.now() + every * 60_000;
    }
    if (patch.enabled != null) r.enabled = !!patch.enabled;
    this.persist();
    return { ok: true, routine: r };
  }

  private fireRoutine(r: AgentRoutine) {
    r.lastRunAt = Date.now();
    r.nextRunAt = r.lastRunAt + r.everyMinutes * 60_000;
    r.runCount++;
    // submitTask enforces budgets/dedupe — a 'budget exhausted' result is
    // fine; the routine stays scheduled and retries next interval.
    this.submitTask(r.agentId, r.kind, r.title, { ...r.input, routineId: r.id });
  }

  private dailyCount(agentId: AgentId): number {
    const dayStart = new Date();
    dayStart.setUTCHours(0, 0, 0, 0);
    let n = 0;
    for (const t of this.tasks.values())
      if (t.agentId === agentId && t.createdAt >= dayStart.getTime() && !BOOKKEEPING_KINDS.has(t.kind)) n++;
    return n;
  }

  private transition(task: AgentTask, status: TaskStatus, patch: Partial<AgentTask> = {}) {
    Object.assign(task, patch, { status });
    if (status === 'running' && !task.startedAt) task.startedAt = Date.now();
    if (['completed', 'failed', 'vetoed', 'cancelled'].includes(status)) {
      task.finishedAt = Date.now();
      this.lastActivityAt.set(task.agentId, task.finishedAt);
      if (task.telemetry && task.startedAt)
        task.telemetry.durationMs = task.finishedAt - task.startedAt;
      // WISH-012 outcome learning: feed treatment/control results back to
      // the resonance controller's retune loop. No-op unless the task
      // passed through the dispatch overlay.
      try { recordResonanceOutcome(task); } catch { /* never break transition */ }
    }
    const agent = this.agents.get(task.agentId);
    if (agent) {
      if (status === 'completed') agent.tasksCompleted++;
      if (status === 'failed') agent.tasksFailed++;
      if (agent.currentTaskId === task.id) {
        agent.currentTaskId = [...this.tasks.values()]
          .find((t) => t.agentId === task.agentId && t.status === 'running')?.id ?? null;
      }
    }
    this.emit({ type: 'task.transition', task: { ...task }, at: Date.now() });
    // Fleet causal trace: every lifecycle transition lands on the unified
    // backbone so queryFleetTraces can reconstruct task chains.
    try {
      recordFleetTrace({
        domain: 'task', kind: `task.${status}`, agentId: task.agentId, taskId: task.id,
        severity: status === 'failed' || status === 'vetoed' ? 'warn' : 'info',
        durationMs: task.telemetry?.durationMs,
        summary: `[${task.agentId}] ${task.kind} ${status} — ${task.title.slice(0, 80)}`,
      });
    } catch { /* telemetry must never break transition */ }
    if (status === 'completed') {
      // ── Pillar 3: Proactive Voice Resonance ──
      // Emit ambient completion notice so Cortex's proactive voice client announces completed background work
      try {
        const ambientFile = path.join(process.cwd(), '.cache', 'cortex-ambient.jsonl');
        const dir = path.dirname(ambientFile);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        const notice = {
          id: `notice-task-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
          kind: 'ambient',
          text: `${agent ? agent.name : 'Agent'} completed: ${task.title.slice(0, 72)}.`,
          ts: Date.now(),
        };
        fs.appendFileSync(ambientFile, JSON.stringify(notice) + '\n');
      } catch {}
      if (agent && this.onTaskCompleted) {
        try { this.onTaskCompleted(task, agent); } catch { /* hook must never break runtime */ }
      }
    }
    // ── Resolution notices: "I'll monitor X and report back" made real.
    // Routine completions stay muted (the 'completed:' text above is
    // filtered client-side as chatter), but a task explicitly flagged
    // notifyOnFinish — or one in the high-signal class Cortex promises to
    // watch (gates, patrols, invariants, launches) — gets a spoken
    // resolution on ANY terminal state. Failed/vetoed used to be silent;
    // a gate check that fails is the outcome most worth reporting.
    // Text deliberately avoids the 'completed:' pattern so the routine
    // filter doesn't eat it.
    if (['completed', 'failed', 'vetoed', 'cancelled'].includes(status)) {
      try {
        const HIGH_SIGNAL_RE = /gate|invariant|patrol|warden|security|launch|paying|customer|mission|audit|review|deploy|release/i;
        // Agent housekeeping (self-healing incident sweeps, distillation,
        // repo hygiene, trend evaluation) is routine fleet churn — spoken
        // resolutions for it were drowning real notices. These still get
        // the muted 'completed:' record; they just don't get a voice.
        const HOUSEKEEPING_RE = /stale incident|incident:|repo_hygiene|distill|evaluate adopting|housekeep|trend sweep/i;
        const flagged = task.input?.notifyOnFinish === true;
        const highSignal = HIGH_SIGNAL_RE.test(`${task.kind} ${task.title}`) && !HOUSEKEEPING_RE.test(task.title);
        if (flagged || highSignal) {
          const ambientFile = path.join(process.cwd(), '.cache', 'cortex-ambient.jsonl');
          const dir = path.dirname(ambientFile);
          if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
          const outcome = status === 'completed' ? 'PASSED'
            : status === 'failed' ? 'FAILED'
            : status === 'vetoed' ? 'VETOED' : 'CANCELLED';
          const errHint = (status === 'failed' || status === 'vetoed') && task.error
            ? ` — ${String(task.error).slice(0, 120)}` : '';
          let goalSuffix = '';
          if (this.resolutionAnnotator) {
            try { goalSuffix = this.resolutionAnnotator(task) || ''; } catch { goalSuffix = ''; }
          }
          const notice = {
            id: `notice-resolve-${task.id}-${Date.now()}`,
            kind: 'ambient',
            text: `${agent ? agent.name : 'Agent'} reports: ${task.title.slice(0, 90)} — ${outcome}.${errHint}${goalSuffix}`,
            ts: Date.now(),
          };
          fs.appendFileSync(ambientFile, JSON.stringify(notice) + '\n');
        }
      } catch {}
    }
    if (['completed', 'failed', 'vetoed', 'cancelled'].includes(status) && this.onTaskFinished) {
      try { this.onTaskFinished(task, agent); } catch { /* hook must never break runtime */ }
    }
    this.persist();
  }

  private setStatus(agentId: AgentId, status: AgentStatus) {
    const agent = this.agents.get(agentId);
    if (!agent || agent.status === status) return;
    agent.status = status;
    agent.lastHeartbeatAt = Date.now();
    this.emit({ type: 'agent.status', agentId, status, at: Date.now() });
  }

  private activeCount(agentId: AgentId): number {
    let n = 0;
    for (const t of this.tasks.values())
      if (t.agentId === agentId && t.status === 'running') n++;
    return n;
  }

  private pump(agentId: AgentId) {
    const agent = this.agents.get(agentId);
    const queue = this.queues.get(agentId);
    const handler = this.handlers.get(agentId);
    if (!agent || !queue || !handler) return;
    while (queue.length && this.activeCount(agentId) < agent.concurrency && this.running.size < GLOBAL_CONCURRENCY) {
      // Conflict gate: peek before committing. A write∩write overlap with
      // any in-flight task holds this task in queue (serialized, not
      // dropped); softer overlaps stamp task.conflicts for advisory.
      const peek = queue[0];
      const runningList = [...this.running.keys()].map((id) => ({
        id,
        agentId: this.tasks.get(id)?.agentId || '',
        kind: this.tasks.get(id)?.kind || '',
        resources: this.runningResources.get(id) || { writes: new Set(), reads: new Set() },
      }));
      const conflicts = findTaskConflicts(peek, runningList);
      if (conflicts.some((c) => c.hard)) {
        if (!this.conflictNotified.has(peek.id)) {
          this.conflictNotified.add(peek.id);
          peek.conflicts = conflicts;
          this.emit({ type: 'task.conflict', taskId: peek.id, conflicts, at: Date.now() });
          this.persist();
        }
        break; // head-of-line block: later tasks in THIS queue may be
        // conflict-free, but FIFO order is the honest contract — a jumped
        // task would silently reorder the agent's commitments.
      }
      if (conflicts.length) peek.conflicts = conflicts;
      // Proactive energy scheduling (fleet-scheduler): before committing
      // this task, defer the queue head when the fleet predicts a conflict
      // — a higher-priority live intent on its paths, a learned contention
      // peak with a calm trough inside the horizon, or heavy live lock
      // pressure. Deferrals are capped; the lock-layer gates stay the
      // backstop so a permanently-contended fleet can't starve the task.
      if (peek.notBefore && peek.notBefore > Date.now()) {
        setTimeout(() => this.pumpAll(), peek.notBefore - Date.now() + 50);
        break;
      }
      if ((peek.scheduleDeferrals || 0) < 3) {
        const plan = planTaskDispatch(peek, this.fleetPressure());
        // Capture the resonance actuation record on the task itself — it
        // survives deferral→dispatch and lets the terminal transition
        // attribute the outcome to treatment vs control arm.
        if (plan.resonance !== undefined) peek.resonanceActuation = plan.resonance;
        if (plan.delayMs > 0) {
          peek.notBefore = Date.now() + plan.delayMs;
          peek.dispatchPlan = plan;
          peek.scheduleDeferrals = (peek.scheduleDeferrals || 0) + 1;
          noteScheduleDeferral();
          this.emit({ type: 'task.schedule', taskId: peek.id, delayMs: plan.delayMs, reasons: plan.reasons, at: Date.now() });
          recordLockEvent({ ts: Date.now(), type: 'schedule', resource: peek.kind || '*', taskId: peek.id, durationMs: plan.delayMs });
          this.persist();
          // Long reschedules (forecast shifts to a post-peak trough)
          // rotate the task to the queue TAIL — it literally moves out
          // of the way instead of head-blocking the agent's queue.
          // Short defers keep head-of-line semantics. The notBefore
          // check above still guards it when it reaches head again.
          if (plan.delayMs > 120_000 && queue.length > 1) {
            queue.push(queue.shift()!);
            setTimeout(() => this.pumpAll(), plan.delayMs + 50);
            continue;
          }
          setTimeout(() => this.pumpAll(), plan.delayMs + 50);
          break;
        }
      }
      peek.notBefore = undefined;
      const task = queue.shift()!;
      noteTaskStarted(isDeepWorkTask(task));
      agent.currentTaskId = task.id;
      this.setStatus(agentId, 'working');
      this.transition(task, 'running');
      const ac = new AbortController();
      this.running.set(task.id, ac);
      this.runningResources.set(task.id, extractTaskResources(task));
      const telemetry: TaskTelemetry = { llmCalls: 0, tokensIn: 0, tokensOut: 0, llmMs: 0, toolCalls: 0, toolFailures: 0 };
      task.telemetry = telemetry;
      const ctx: AgentContext = {
        task,
        signal: ac.signal,
        telemetry,
        progress: (p) => {
          const clamped = Math.max(0, Math.min(1, p));
          task.progress = clamped;
          this.emit({ type: 'task.progress', taskId: task.id, progress: clamped, at: Date.now() });
        },
        llm: async (opts) => {
          if (!this.llmBridge) throw new Error('llm bridge not wired');
          // Cortex→agent directive injection: pending orders-of-the-day are
          // prepended as a system message on the first LLM call of a task,
          // then marked delivered. Deterministic tasks never see directives
          // (they don't reason) — they expire honestly instead.
          const dirBlock = directivesBlock(agentId);
          if (dirBlock) markDelivered(agentId, task.id);
          const msgBlock = messagesBlock(agentId);
          if (msgBlock) markMessagesDelivered(agentId, task.id);
          const wsBlock = workspaceBlock(agentId);
          // Ambient field: decaying peer pheromones — agents sense each
          // other's recent success/strain/activity without asking.
          const ambBlock = ambientBlock(agentId);
          // Venture asset contract: any venture-scoped task that produces
          // files should drop them where the console's ASSETS tab reads.
          const vid = (task.input as any)?.ventureId;
          const assetBlock = vid
            ? `VENTURE ASSETS: this task is scoped to venture "${vid}". If you produce files or deliverables (images, exports, docs, renders), save them under .cortex-runtime/venture-assets/${vid}/ — the venture console ASSETS tab lists that directory.`
            : '';
          const conflictBlk = task.conflicts?.length ? conflictAdvisoryBlock(task.conflicts) : '';
          const injected = [dirBlock, msgBlock, wsBlock, ambBlock, assetBlock, conflictBlk].filter(Boolean).join('\n\n');
          const llmT0 = Date.now();
          const r = await this.llmBridge({
            ...opts,
            // Bandit-steered default: untiered calls adopt the task's sampled
            // arm tier; explicit worker tiers always win.
            tier: opts.tier ?? ((task.input?.policyTier as 'fast' | 'reason' | 'deep' | undefined) || undefined),
            agentId,
            ventureId: (task.input as any)?.ventureId || opts.ventureId,
            messages: injected
              ? [{ role: 'system', content: injected }, ...opts.messages]
              : opts.messages,
          });
          telemetry.llmCalls++;
          telemetry.llmMs += Date.now() - llmT0;
          telemetry.tokensIn += r?.usage?.tokensIn ?? 0;
          telemetry.tokensOut += r?.usage?.tokensOut ?? 0;
          // Record the model that actually served — the task window badge
          // must name the real model, not the intended one.
          if (r?.model && r.model !== task.model) {
            task.model = r.model;
            this.emit({ type: 'task.transition', task: { ...task }, at: Date.now() });
          }
          return r?.content ?? '';
        },
        emit: (e) => this.emit(e),
      };
      // Deterministic kinds (lights_status, lights_set, …) bypass the
      // agent's LLM worker entirely — hardware I/O must not depend on a
      // model lane being alive.
      // Venture asset verification: snapshot the scoped asset dir before
      // the run so completion can diff for landed deliverables.
      const scopedVid = (task.input as any)?.ventureId;
      const preAssetFiles = scopedVid && isValidVenture(scopedVid) ? this.assetDirFiles(scopedVid) : null;
      const run = task.kind === MESSAGE_FLUSH_KIND
        ? messageFlushHandler
        : task.kind === PEER_VERDICT_KIND
        ? peerVerdictHandler
        : task.kind === IDLE_REFLECT_KIND && this.idleReflectHandler
        ? this.idleReflectHandler
        : task.kind === GROUP_SPEAK_KIND && this.groupSpeakHandler
        ? this.groupSpeakHandler
        : (DETERMINISTIC_TASKS[task.kind] ?? (() => handler(ctx)));
      run(ctx)
        .then((result) => {
          // Directive ack: if the result cites a delivered directive id,
          // close the loop — Cortex sees the order was actioned.
          try { ackMentioned(agentId, JSON.stringify(result ?? '')); } catch { /* best-effort */ }
          // Venture asset verification — did deliverables actually land?
          if (preAssetFiles && scopedVid) {
            try { task.assetCheck = this.checkVentureAssets(scopedVid, preAssetFiles, result); } catch { /* best-effort */ }
          }
          // Agent-message bus: fenced ```agent_message blocks in the result
          // are validated + sent; cited inbound ids are consumed.
          try {
            const text = JSON.stringify(result ?? '');
            extractAndSendMessages(agentId, text);
            consumeMentioned(agentId, text);
            // Shared workspace: fenced ```workspace_op blocks execute under
            // the agent's ACL; read/list results return next task.
            extractWorkspaceOps(agentId, text);
            // Peer review: fenced ```verify_request blocks open a
            // verification; the verdict returns via agent message.
            extractVerifyRequests(agentId, text);
          } catch { /* best-effort */ }
          // Runtime-level fail-closed artifact gate (defense-in-depth):
          // worker-level verification can be bypassed by custom or
          // ephemeral handlers, so the runtime re-checks declared outputs
          // itself. A task that names outputPath — or returns verified:
          // false / an outputPath that isn't on disk — fails, never
          // completes. Workers that self-verify (artifactVerification.
          // allVerified) are trusted; their evidence is already on disk.
          const resObj = (result && typeof result === 'object' ? result : {}) as Record<string, any>;
          const selfVerified = resObj.artifactVerification?.allVerified === true;
          if (!selfVerified) {
            const declared = String((task.input as any)?.outputPath || resObj.outputPath || resObj.path || '').trim();
            const ws = String((task.input as any)?.workspace || '');
            const failures: { path: string; via: string; verdict: string; bytes: number }[] = [];
            if (declared) {
              const abs = resolveArtifactPath(declared, ws || undefined);
              try {
                if (fs.statSync(abs).isDirectory()) { /* dir deliverable — existence is the check */ }
                else {
                  const chk = verifyArtifactOnDisk(abs, 'input.outputPath', task.startedAt ?? task.createdAt);
                  if (chk.verdict !== 'verified') failures.push({ path: abs, via: 'input.outputPath', verdict: chk.verdict, bytes: chk.bytes });
                }
              } catch {
                failures.push({ path: abs, via: 'input.outputPath', verdict: 'missing', bytes: 0 });
              }
            }
            if (resObj.verified === false && !failures.length) {
              failures.push({ path: declared || '(result)', via: 'result.verified', verdict: 'unverified', bytes: 0 });
            }
            if (failures.length) {
              const av: ArtifactVerificationSummary = {
                declared: Math.max(1, failures.length), verified: 0, failures,
                allVerified: false, checkedAt: Date.now(),
              };
              throw new ArtifactVerificationError(
                `artifact_verification_failed: ${failures[0].path.split('/').pop()}=${failures[0].verdict}`,
                av,
                { runtimeGate: true },
              );
            }
          }
          noteTaskCompleted(isDeepWorkTask(task));
          this.transition(task, 'completed', { result, progress: task.progress ?? 1 });
          this.noteHandoffTerminal(task, true);
          this.setStatus(agentId, queue.length ? 'working' : 'idle');
        })
        .catch((err: any) => {
          if (ac.signal.aborted || task.status === 'cancelled') return;
          const msg = String(err?.message || err).slice(0, 300);
          if (task.telemetry) task.telemetry.failureClass = classifyFailure(msg);
          // ArtifactVerificationError carries its evidence summary — attach
          // it to the failed result so callers/tests can inspect verdicts.
          const av = (err as any)?.artifactVerification as ArtifactVerificationSummary | undefined;
          this.transition(task, 'failed', {
            error: msg,
            ...(av ? { result: { artifactVerification: av, ...((err as any)?.details || {}) } } : {}),
          });
          this.noteHandoffTerminal(task, false);
          this.setStatus(agentId, 'error');
          this.maybeRetry(task, msg);
          // Error is not terminal — next pump returns to idle if queue empty.
          setTimeout(() => { if (!this.activeCount(agentId)) this.setStatus(agentId, 'idle'); }, 4000);
        })
        .finally(() => {
          this.running.delete(task.id);
          this.runningResources.delete(task.id);
          this.conflictNotified.delete(task.id);
          this.persist();
          // Global cap is shared across agents: a task queued behind
          // GLOBAL_CONCURRENCY only gets pumped when ITS agent finishes —
          // other agents' completions must drain every queue.
          this.pumpAll();
        });
    }
    if (!queue.length && !this.activeCount(agentId) && agent.status === 'working')
      this.setStatus(agentId, 'idle');
  }

  /** Files currently in a venture's asset drop dir (empty set if absent). */
  private assetDirFiles(vid: string): Set<string> {
    try {
      const dir = path.join(process.cwd(), '.cortex-runtime', 'venture-assets', vid);
      return new Set(fs.readdirSync(dir).filter((f) => {
        try { return fs.statSync(path.join(dir, f)).isFile(); } catch { return false; }
      }));
    } catch { return new Set(); }
  }

  /**
   * Post-completion asset audit for venture-scoped tasks. Returns a short
   * note string or null:
   *  - files landed in venture-assets/<vid>/ since task start → names them
   *  - result references file deliverables but dir is unchanged → warns
   *  - no file evidence either way → undefined (no noise on non-file tasks)
   */
  private checkVentureAssets(vid: string, before: Set<string>, result: unknown): string | undefined {
    const after = this.assetDirFiles(vid);
    const added = [...after].filter((f) => !before.has(f));
    if (added.length) {
      const names = added.slice(0, 5).join(', ') + (added.length > 5 ? ` +${added.length - 5} more` : '');
      return `[asset-check] ${added.length} deliverable(s) landed in venture-assets/${vid}/: ${names}`;
    }
    const text = typeof result === 'string' ? result : JSON.stringify(result ?? '');
    const claimsFiles = /\.(png|jpe?g|gif|webp|svg|pdf|zip|mp4|mov|csv|json|md)\b/i.test(text)
      || /venture-assets|assets\//i.test(text);
    if (claimsFiles) {
      return `[asset-check] result references file deliverables but nothing new landed in venture-assets/${vid}/ — verify the output path`;
    }
    return undefined;
  }

  private pumpAll() {
    for (const agentId of this.queues.keys()) this.pump(agentId);
  }

  /** Fleet snapshot for the handoff scanner: per-agent views (running
   *  vs capacity vs queue depth), flattened queued tasks, and per-kind
   *  velocity learned from completed tasks' actual durations. */
  private buildHandoffWorld(): HandoffWorld {
    const runningByAgent = new Map<string, number>();
    for (const tid of this.running.keys()) {
      const t = this.tasks.get(tid);
      if (t) runningByAgent.set(t.agentId, (runningByAgent.get(t.agentId) || 0) + 1);
    }
    const agents: HandoffAgentView[] = [...this.agents.values()].map((a) => ({
      id: a.id, name: a.name, role: a.role, blurb: a.blurb,
      concurrency: a.concurrency || 1, status: a.status,
      running: runningByAgent.get(a.id) || 0,
      queued: this.queues.get(a.id)?.length || 0,
    }));
    const queued: HandoffTaskView[] = [];
    for (const q of this.queues.values())
      for (const t of q) if (t.status === 'queued') queued.push(t);
    const sums = new Map<string, { n: number; ms: number }>();
    const byKind = new Map<string, number[]>();
    for (const t of this.tasks.values()) {
      if (t.status !== 'completed' || t.startedAt == null || t.finishedAt == null) continue;
      const ms = t.finishedAt - t.startedAt;
      if (ms <= 0) continue;
      const k = `${t.agentId}|${t.kind}`;
      const s = sums.get(k) || { n: 0, ms: 0 };
      s.n++; s.ms += ms; sums.set(k, s);
      const arr = byKind.get(t.kind) || [];
      arr.push(ms); byKind.set(t.kind, arr);
    }
    const kindAvgMs: Record<string, number> = {};
    for (const [k, s] of sums) kindAvgMs[k] = Math.round(s.ms / s.n);
    const kindMedianMs: Record<string, number> = {};
    for (const [kind, arr] of byKind) {
      arr.sort((x, y) => x - y);
      kindMedianMs[kind] = arr[Math.floor(arr.length / 2)];
    }
    return { agents, queued, kindAvgMs, kindMedianMs };
  }

  /** Execute an approved handoff: move a QUEUED task to another agent's
   *  queue. Running work is never preempted — the handoff is a scheduling
   *  decision made before dispatch, not an interruption. The task keeps
   *  its id/history; handoffFrom records provenance for the outcome
   *  ledger's collaboration-yield measurement. */
  handoffTask(taskId: string, toAgentId: AgentId): { ok: boolean; error?: string } {
    const task = this.tasks.get(taskId);
    if (!task) return { ok: false, error: 'unknown task' };
    if (task.status !== 'queued') return { ok: false, error: `task is ${task.status}, not queued` };
    const toAgent = this.agents.get(toAgentId);
    if (!toAgent) return { ok: false, error: `unknown agent: ${toAgentId}` };
    if (toAgent.status === 'retired') return { ok: false, error: `${toAgent.name} is retired` };
    const fromQ = this.queues.get(task.agentId);
    const idx = fromQ ? fromQ.indexOf(task) : -1;
    if (idx < 0) return { ok: false, error: 'task not in source queue' };
    fromQ!.splice(idx, 1);
    const fromId = task.agentId;
    task.agentId = toAgentId;
    task.handoffFrom = fromId;
    // Fresh queue, fresh scheduling budget — the deferral cap exists to
    // prevent starvation, and a handoff is a deliberate re-placement.
    task.scheduleDeferrals = 0;
    task.notBefore = undefined;
    task.dispatchPlan = undefined;
    let toQ = this.queues.get(toAgentId);
    if (!toQ) { toQ = []; this.queues.set(toAgentId, toQ); }
    toQ.push(task);
    this.emit({ type: 'task.handoff', taskId, fromAgentId: fromId, toAgentId, at: Date.now() });
    this.persist();
    this.pumpAll();
    return { ok: true };
  }

  /** Approve a pending handoff proposal and execute the move. */
  approveHandoff(taskId: string): { ok: boolean; error?: string } {
    const p = resolveHandoffProposal(taskId, 'approve');
    if (!p) return { ok: false, error: 'no pending proposal for task' };
    const r = this.handoffTask(p.taskId, p.toAgentId as AgentId);
    if (!r.ok) return r;
    markHandoffExecuted(p.taskId);
    return { ok: true };
  }

  rejectHandoff(taskId: string): { ok: boolean } {
    return { ok: resolveHandoffProposal(taskId, 'reject') != null };
  }

  /** Pending + recent handoff proposals for the surface endpoint. */
  listHandoffs() {
    return listHandoffProposals();
  }

  /** A handed-off task reached a terminal state — feed BOTH ledgers:
   *  the proposal record (per-task outcome) and fleet-outcomes (the
   *  collaboration-yield aggregate that future matching can learn from). */
  private noteHandoffTerminal(task: AgentTask, ok: boolean) {
    if (!task.handoffFrom) return;
    const dur = Math.max(0, (task.finishedAt ?? Date.now()) - (task.startedAt ?? task.createdAt));
    try {
      recordHandoffOutcome(task.id, ok, dur);
      noteHandoffOutcome({
        taskId: task.id, fromAgent: task.handoffFrom, toAgent: task.agentId,
        kind: task.kind, ok, durationMs: dur,
      });
    } catch { /* ledgers are advisory — never break task completion */ }
  }

  /** Live fleet pressure for the scheduler + focus snapshot: running vs
   *  summed per-agent concurrency, plus total queued depth. */
  fleetPressure(): { running: number; capacity: number; queued: number; deepWorkQueued: number } {
    let capacity = 0, queued = 0, deepWorkQueued = 0;
    for (const a of this.agents.values()) capacity += a.concurrency || 1;
    for (const q of this.queues.values()) {
      queued += q.length;
      for (const t of q) if (isDeepWorkTask(t)) deepWorkQueued++;
    }
    return { running: this.running.size, capacity: capacity || GLOBAL_CONCURRENCY, queued, deepWorkQueued };
  }

  /**
   * Bounded unit-scoped retry (loops-and-graphs discipline): a failed task
   * is resubmitted at most twice, carrying {retryOf, priorError, scope} so
   * the worker fixes only the failing unit instead of regrowing the diff.
   * Deterministic caller errors (bad kind, missing input) never retry —
   * they'd just burn budget reproducing the same failure.
   */
  private static MAX_ATTEMPTS = 3;
  /** Transient infra failures (provider/timeout) get a longer fuse — delayed
   *  retries survive brownouts that instant retries can't. Every retry still
   *  consumes daily budget at submitTask, so governance is unchanged. */
  private static MAX_TRANSIENT_ATTEMPTS = 6;
  private static NON_RETRYABLE_RE = /unknown task kind|requires input|cancelled|daily budget/i;

  private maybeRetry(task: AgentTask, error: string) {
    const attempt = Number(task.input?.attempt ?? 0);
    const cls = task.telemetry?.failureClass;
    // Dependency outages (dead chrome session, IP-blocked upstream, logged-out
    // integrations) are environmental — an immediate retry is a guaranteed
    // re-fail that triples the noise. The next scheduled run is the retry.
    if (cls === 'dependency') return;
    const transient = cls === 'provider' || cls === 'timeout';
    const maxAttempts = transient ? AgentRuntime.MAX_TRANSIENT_ATTEMPTS : AgentRuntime.MAX_ATTEMPTS;
    if (attempt + 1 >= maxAttempts) return;
    if (task.input?.noRetry === true) return;
    if (AgentRuntime.NON_RETRYABLE_RE.test(error)) return;
    const agent = this.agents.get(task.agentId);
    if (!agent || agent.status === 'retired') return;
    const input = {
      ...task.input,
      attempt: attempt + 1,
      retryOf: task.id,
      priorError: error,
      scope: 'Fix only the failing unit described in priorError; do not expand beyond the original instruction.',
    };
    if (!transient) {
      this.submitTask(task.agentId, task.kind, task.title, input);
      return;
    }
    // Exponential backoff for infra failures: ~90s, 3m, 6m, 12m, 15m(cap).
    // The delay lets provider cooldowns recover before the next attempt;
    // submitTask re-checks budget at fire time, so a raised/lowered budget
    // during the wait is honored honestly.
    const delayMs = Math.min(90_000 * Math.pow(2, attempt), 15 * 60_000);
    const timer = setTimeout(() => {
      if (this.stopped) return;
      this.submitTask(task.agentId, task.kind, task.title, input);
    }, delayMs);
    timer.unref?.();
  }

  /** Human-approved daily budget override — persisted via agents-state,
   *  clamped to a sane range. Used by budgetRaise strategy proposals. */
  setDailyBudget(agentId: AgentId, budget: number): boolean {
    const agent = this.agents.get(agentId);
    if (!agent) return false;
    agent.dailyBudget = Math.max(1, Math.min(200, Math.floor(budget)));
    this.persist();
    this.emit({ type: 'agent.status', agentId, status: agent.status, at: Date.now() });
    return true;
  }

  private sweep() {
    const now = Date.now();
    // Closed-loop outcomes: observe the fleet posture each sweep so
    // protect cycles open/close with measured counters — the rhythm
    // data that retunes the scheduler's own thresholds.
    try {
      const f = fleetFocusSnapshot(this.fleetPressure());
      observeProtectCycle(f.posture === 'protect', f.deepWorkQueued);
    } catch { /* telemetry must never break the sweep */ }
    // Cross-team load balancing (fleet-handoff.ts): once a minute, score
    // every queued task against every agent's forecast/skill/velocity
    // and refresh the pending-proposal store. Proposals never execute
    // on their own — approval is a separate, explicit act.
    if (now - this.lastHandoffScan > 60_000) {
      this.lastHandoffScan = now;
      try { scanHandoffOpportunities(this.buildHandoffWorld()); } catch { /* advisory — never break the sweep */ }
    }
    // Fire due routines — runs inside the existing 15s sweeper.
    for (const r of this.routines.values()) {
      if (!r.enabled || r.nextRunAt > now) continue;
      const agent = this.agents.get(r.agentId);
      if (!agent || agent.status === 'retired') { r.enabled = false; continue; }
      try { this.fireRoutine(r); } catch { /* a bad routine never kills the sweep */ }
    }
    for (const agent of this.agents.values()) {
      // Agents are in-process workers: while the runtime sweeps, they are
      // alive. 'offline' is reserved for restored state before start() and
      // for a dead runtime (which the client detects via fetch failure).
      if (agent.status === 'idle' || agent.status === 'working' || agent.status === 'error')
        agent.lastHeartbeatAt = now;
      // Bounded idle cognition: an agent idle past the threshold with an
      // empty queue gets ONE reflection task per window. submitTask still
      // enforces dailyBudget — a broke agent simply skips the cycle.
      if (this.idleReflectHandler && agent.status === 'idle'
        && !(this.queues.get(agent.id)?.length)
        && now - (this.lastActivityAt.get(agent.id) ?? agent.spawnedAt ?? 0) > IDLE_REFLECT_AFTER_MS
        && now - (this.lastReflectAt.get(agent.id) ?? 0) > IDLE_REFLECT_EVERY_MS) {
        const r = this.submitTask(agent.id, IDLE_REFLECT_KIND, 'Idle reflection', {});
        if (r.ok) this.lastReflectAt.set(agent.id, now);
      }
      // TTL retirement for spawned agents — ephemeral by design.
      if (agent.spawnSpec && agent.spawnedAt && agent.status !== 'retired') {
        const ttlMs = agent.spawnSpec.ttlHours * 3600_000;
        if (now - agent.spawnedAt > ttlMs) this.retireAgent(agent.id, `TTL expired (${agent.spawnSpec.ttlHours}h)`);
      }
    }
    // Prerequisite-gated plans: advance intent queues one tick.
    try { tickPlans(this); } catch { /* a bad plan never kills the sweep */ }
    // Expire stale pending spawn proposals.
    for (const p of this.proposals.values()) {
      if (p.status === 'pending' && now - p.createdAt > AgentRuntime.SPAWN_PROPOSAL_TTL_MS) {
        p.status = 'expired';
        p.decidedAt = now;
      }
    }
  }

  // ── Snapshot / persistence ──────────────────────────────────────

  snapshot(): AgentsSnapshot {
    const tasks = [...this.tasks.values()]
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 100);
    return {
      agents: [...this.agents.values()],
      models: this.matrix.allHealth(),
      tasks,
      matrix: this.matrix.snapshot(),
      proposals: this.proposalsList.filter((p) => p.status === 'pending' || p.status === 'spawned'),
      routines: this.listRoutines(),
      runtime: {
        startedAt: this.startedAt,
        eventCount: this.events.length,
        totals: (() => {
          const t = { tasks: 0, completed: 0, failed: 0, tokensIn: 0, tokensOut: 0, toolCalls: 0 };
          for (const task of this.tasks.values()) {
            t.tasks++;
            if (task.status === 'completed') t.completed++;
            if (task.status === 'failed') t.failed++;
            t.tokensIn += task.telemetry?.tokensIn ?? 0;
            t.tokensOut += task.telemetry?.tokensOut ?? 0;
            t.toolCalls += task.telemetry?.toolCalls ?? 0;
          }
          return t;
        })(),
        window24h: (() => {
          const cutoff = Date.now() - 24 * 60 * 60 * 1000;
          const out: Record<string, { completed: number; failed: number; byClass: Record<string, number> }> = {};
          for (const task of this.tasks.values()) {
            if ((task.finishedAt ?? task.createdAt) < cutoff) continue;
            if (task.status !== 'completed' && task.status !== 'failed') continue;
            const slot = (out[task.agentId] ??= { completed: 0, failed: 0, byClass: {} });
            if (task.status === 'completed') slot.completed++;
            else {
              slot.failed++;
              const cls = task.telemetry?.failureClass ?? 'unknown';
              slot.byClass[cls] = (slot.byClass[cls] ?? 0) + 1;
            }
          }
          return out;
        })(),
      },
    };
  }

  private persist() {
    try {
      fs.mkdirSync(RUNTIME_DIR, { recursive: true });
      const data = {
        savedAt: Date.now(),
        agents: [...this.agents.values()].map((a) => ({ ...a, status: a.status === 'working' ? 'idle' : a.status })),
        tasks: [...this.tasks.values()].slice(-200),
        proposals: [...this.proposals.values()],
        routines: [...this.routines.values()],
        spawnCounter: this.spawnCounter,
        routineCounter: this.routineCounter,
      };
      fs.writeFileSync(STATE_FILE, JSON.stringify(data));
      fs.writeFileSync(REGISTRY_FILE, JSON.stringify({ savedAt: Date.now(), models: this.matrix.allHealth(), matrix: this.matrix.snapshot() }));
    } catch { /* persistence is best-effort; runtime continues */ }
  }

  /** Public resume-policy check — survival-sync uses this to decide
   *  which bundled tasks may cross hosts. */
  resumableKind(kind: string, input?: Record<string, unknown>): boolean {
    return RESUMABLE_KINDS.has(kind) || input?.resumable === true;
  }

  private isResumable(t: AgentTask): boolean {
    return this.resumableKind(t.kind, t.input)
      && Number(t.input?.__resumes ?? 0) < MAX_RESUMES;
  }

  private loadSnapshot() {
    try {
      if (!fs.existsSync(STATE_FILE)) return;
      const data = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      for (const saved of data.agents ?? []) {
        const existing = this.agents.get(saved.id);
        if (existing) {
          existing.tasksCompleted = saved.tasksCompleted ?? 0;
          existing.tasksFailed = saved.tasksFailed ?? 0;
          existing.recentTaskIds = saved.recentTaskIds ?? [];
          // Restore human-approved budget overrides — without this every
          // restart silently resets dailyBudget to the spec default and
          // approved budgetRaise proposals evaporate.
          if (typeof saved.dailyBudget === 'number') existing.dailyBudget = saved.dailyBudget;
          existing.status = 'offline'; // never trust persisted liveness
          if (saved.spawnSpec) {
            existing.spawnSpec = saved.spawnSpec;
            existing.spawnedAt = saved.spawnedAt;
            existing.modelPin = saved.modelPin ?? existing.modelPin;
          }
        } else if (saved.spawnSpec) {
          // Restore a self-created agent — handler attaches when the
          // spawn worker factory is wired (setSpawnWorkerFactory).
          this.agents.set(saved.id, {
            ...saved,
            status: 'offline',
            currentTaskId: null,
            lastHeartbeatAt: null,
          });
          this.queues.set(saved.id, []);
        }
      }
      for (const p of data.proposals ?? []) {
        if (p && typeof p.id === 'string') this.proposals.set(p.id, p);
      }
      if (typeof data.spawnCounter === 'number') this.spawnCounter = data.spawnCounter;
      if (typeof data.routineCounter === 'number') this.routineCounter = data.routineCounter;
      for (const r of data.routines ?? []) {
        if (r && typeof r.id === 'string' && typeof r.everyMinutes === 'number') {
          // Catch up missed runs: if nextRunAt is far in the past, fire once
          // now-ish rather than replaying every missed interval.
          if (r.nextRunAt < Date.now() - r.everyMinutes * 60_000) r.nextRunAt = Date.now() + 60_000;
          this.routines.set(r.id, r);
        }
      }
      for (const t of data.tasks ?? []) {
        if (['completed', 'failed', 'vetoed', 'cancelled'].includes(t.status)) {
          this.tasks.set(t.id, t);
        } else if (this.isResumable(t)) {
          // Durable work queue: read-only/bookkeeping kinds survive a
          // process restart. Requeue instead of recording a death — the
          // agent picks up where the queue left off (input carries all
          // task state; workers are stateless by contract).
          const resumes = Number(t.input?.__resumes ?? 0);
          t.status = 'queued';
          t.progress = null;
          t.error = undefined;
          t.startedAt = undefined;
          t.finishedAt = undefined;
          t.input = { ...(t.input || {}), __resumes: resumes + 1, __resumedAt: Date.now() };
          this.tasks.set(t.id, t);
          const q = this.queues.get(t.agentId);
          if (q) q.push(t);
          else this.queues.set(t.agentId, [t]);
          this.emit({ type: 'task.transition', task: { ...t }, at: Date.now() });
        } else {
          // Non-terminal tasks died with the process. Record the death
          // honestly instead of letting them vanish — a silent drop is the
          // exact failure class Cortex exists to expose.
          const wasRunning = t.status === 'running';
          t.status = 'failed';
          t.error = `runtime restart — ${wasRunning ? 'interrupted mid-flight' : 'queued task never dispatched'} (process reboot)`;
          t.finishedAt = Date.now();
          // Honest class: a process reboot is infrastructure, not an agent
          // fault — without this the task counted as 'unknown' in fleet24h
          // and as 'worker' in the incident ledger (blaming the agent).
          t.telemetry = {
            llmCalls: 0, tokensIn: 0, tokensOut: 0, llmMs: 0, toolCalls: 0, toolFailures: 0,
            ...(t.telemetry || {}),
            failureClass: 'infra',
          };
          this.tasks.set(t.id, t);
        }
      }
    } catch { /* corrupt snapshot → start clean */ }
  }
}

let runtime: AgentRuntime | null = null;
export function getAgentRuntime(): AgentRuntime {
  if (!runtime) runtime = new AgentRuntime();
  return runtime;
}
