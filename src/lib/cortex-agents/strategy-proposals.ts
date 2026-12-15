/**
 * Strategy proposals — the approval bridge between STRATEGIST's plans
 * and the human gate.
 *
 * STRATEGIST files ranked actions here; the Initiative Inbox renders them;
 * approval dispatches a real agent task; the decision is written back.
 * Durable JSON (survives restarts) — the vault plan note remains the
 * long-form evidence document, this file is the actionable queue.
 */

import fs from 'node:fs';
import path from 'node:path';
import { ladderAllows, recordProposalOutcome } from '../cortex-agent/autonomy-ladder';
import { activeGrantFor, recordGrantUse } from '../cortex-agent/standing-grants';
import { proposalEffectType, forbiddenEffects } from '../cortex-math/effects';

function getStateDir(): string {
  return process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime');
}
function getProposalsPath(): string {
  return path.join(getStateDir(), 'strategy-proposals.json');
}
const MAX_FILED_PER_PLAN = 3;
const MAX_PENDING = 12;

export interface StrategyProposal {
  id: string;
  planNote: string;
  planTaskId: string;
  actionIndex: number;
  title: string;
  /** Intervention class from the plan: rule|prompt|skill|eval|config|code|infra|process */
  actionClass: string;
  /** Agent that would execute on approval. */
  agentId: string;
  /** Task kind + input.instruction for POST /api/cortex/agents/task. */
  kind: string;
  instruction: string;
  evidence: string[];
  status: 'pending' | 'approved' | 'dismissed' | 'executed' | 'failed';
  createdAt: number;
  decidedAt?: number;
  decisionNote?: string;
  /** Agent task dispatched on approval — reconciled to executed/failed. */
  dispatchedTaskId?: string;
  /** Deterministic action executed on approval instead of agent dispatch —
   *  budgetRaise auto-executes ≤128 via triage; budgetTrim always waits
   *  for the Crew (cutting capacity is never autonomous). */
  action?: { type: 'budgetRaise' | 'budgetTrim'; agentId: string; budget: number };
  /** Extra fields merged into the dispatched task's input on approval —
   *  e.g. devin_task carries operatorApproved/approvedProposalId proof. */
  taskInput?: Record<string, unknown>;
  /** Venture scope (enterprise spec) — tagged proposals aggregate per venture
   *  in the attention strip; also stamped into taskInput for dispatch. */
  ventureId?: string;
  /** Eval-harness evidence (P4): baseline-vs-candidate EvalRun summaries.
   *  REQUIRED for self-modifying classes — enforced at filing time. */
  evalEvidence?: Array<{ evalId: string; verdict: string; passCaretK?: Record<string, number>; at?: number; baselineEvalId?: string; candidateEvalId?: string }>;
}

function readAll(): StrategyProposal[] {
  try {
    const p = getProposalsPath();
    if (!fs.existsSync(p)) return [];
    const data = JSON.parse(fs.readFileSync(p, 'utf-8'));
    return Array.isArray(data) ? data : [];
  } catch { return []; }
}

function writeAll(list: StrategyProposal[]) {
  try {
    fs.mkdirSync(getStateDir(), { recursive: true });
    fs.writeFileSync(getProposalsPath(), JSON.stringify(list.slice(-100), null, 1));
  } catch { /* best-effort */ }
}

export type ProposalFiledHook = (proposal: StrategyProposal) => void | Promise<void>;
let onProposalFiledHook: ProposalFiledHook | null = null;

/** Register an event-driven hook to immediately triage or auto-approve filed proposals with zero polling delay. */
export function setOnProposalFiledHook(hook: ProposalFiledHook | null): void {
  onProposalFiledHook = hook;
}

function notifyProposalFiled(proposal: StrategyProposal): void {
  if (onProposalFiledHook) {
    try {
      const res = onProposalFiledHook(proposal);
      if (res && typeof (res as Promise<void>).catch === 'function') {
        (res as Promise<void>).catch((err) => {
          console.warn('[strategy-proposals] onProposalFiledHook async error:', err);
        });
      }
    } catch (e) {
      console.warn('[strategy-proposals] onProposalFiledHook error:', e);
    }
  }
}

/** Class → executing agent. Routes dynamically to the best specialist agent
 *  so BUILDER is never a single-threaded bottleneck for the whole fleet. */
export function agentForClass(cls: string): string {
  const c = String(cls || '').toLowerCase();
  // 'eval' is analysis work (review findings, pick an approach, file steps)
  // — runner is exec-only and rejects instruction tasks with "requires
  // input.command" (observed: 47-count runner|worker|task incident).
  if (c === 'eval') return 'builder';
  if (c === 'test') return 'runner';
  if (c === 'rule' || c === 'memory') return 'librarian';
  if (c === 'review' || c === 'audit') return 'reviewer';
  if (c === 'web' || c === 'portal' || c === 'scrape') return 'openclaw';
  if (c === 'mutate' || c === 'tool' || c === 'exec_tool') return 'hermes';
  if (c === 'refactor' || c === 'deep_code') return 'claudecode';
  return 'builder';
}

/**
 * File up to MAX_FILED_PER_PLAN proposals from a plan's action lines.
 * Action lines look like: `1. [eval | process] Title — evidence: ... — why ...`
 * Dedupe: same planNote + actionIndex never files twice.
 */
/** Classes that mutate agent behavior/config — require evalEvidence (P4). */
export const SELF_MOD_CLASSES = new Set(['prompt', 'code', 'skill', 'tune', 'prompt_patch', 'patch', 'config-self', 'mutate', 'tool', 'exec_tool']);

export function fileStrategyProposals(opts: {
  planNote: string | null;
  planTaskId: string;
  actions: string[];
  ventureId?: string;
  /** Baseline-vs-candidate eval run evidence — mandatory for SELF_MOD_CLASSES. */
  evalEvidence?: StrategyProposal['evalEvidence'];
  /** Extra fields merged into proposal.taskInput — e.g. wishId for
   *  recordTaskWishOutcome ledger tracking, workspace root for builders. */
  taskInput?: Record<string, unknown>;
}): { filed: number; skipped: number; rejected?: string[] } {
  const all = readAll();
  const pending = all.filter((p) => p.status === 'pending').length;
  let filed = 0, skipped = 0;
  const newlyFiled: StrategyProposal[] = [];
  const rejected: string[] = [];
  for (let i = 0; i < Math.min(opts.actions.length, MAX_FILED_PER_PLAN); i++) {
    const raw = opts.actions[i];
    if (!raw) continue;
    const baseId = `strat-${(opts.planNote || opts.planTaskId).replace(/[^a-z0-9]+/gi, '-').slice(-40)}-${i}`;
    // Failed proposals never executed — they must not bury the
    // recommendation forever. Refile under a -rN suffix; pending,
    // approved, executed and dismissed still block permanently.
    const prior = all.filter((p) => p.id === baseId || p.id.startsWith(`${baseId}-r`));
    if (prior.some((p) => p.status !== 'failed')) { skipped++; continue; }
    const dedupeId = prior.length ? `${baseId}-r${prior.length}` : baseId;
    if (pending + filed >= MAX_PENDING) { skipped++; continue; }
    const clsMatch = raw.match(/\[([^\]]+)\]/);
    const actionClass = (clsMatch?.[1] || 'process').split('|')[0].trim().toLowerCase();
    // P4 eval-gate: self-modifying proposals without baseline-vs-candidate
    // eval evidence are rejected at filing — no silent self-tuning path.
    if (SELF_MOD_CLASSES.has(actionClass) && !opts.evalEvidence?.length) {
      skipped++;
      rejected.push(`${actionClass}: ${raw.slice(0, 80)}`);
      continue;
    }
    const title = raw.replace(/\[[^\]]+\]/, '').split('—')[0].split('–')[0].trim().slice(0, 140) || `Strategy action ${i + 1}`;
    const evidence = (raw.match(/evidence:\s*([^—]+)/i)?.[1] || '').split(',').map((s) => s.trim()).filter(Boolean).slice(0, 6);
    const agentId = agentForClass(actionClass);
    // Runner only executes command-bearing kinds — a 'test' proposal must
    // arrive as kind 'test' (runner defaults it to `npm test`) or it dies
    // on "requires input.command" like the eval misroutes did.
    const kind = agentId === 'runner' && actionClass === 'test' ? 'test' : 'task';
    const proposal: StrategyProposal = {
      id: dedupeId,
      planNote: opts.planNote || '',
      planTaskId: opts.planTaskId,
      actionIndex: i,
      title,
      actionClass,
      agentId,
      kind,
      instruction: `[STRATEGIST plan ${opts.planNote || opts.planTaskId}] ${raw.slice(0, 1200)}`,
      evidence,
      status: 'pending',
      createdAt: Date.now(),
      ventureId: opts.ventureId || undefined,
      ...(opts.ventureId || opts.taskInput ? { taskInput: { ...(opts.ventureId ? { ventureId: opts.ventureId } : {}), ...(opts.taskInput || {}) } } : {}),
      ...(opts.evalEvidence?.length ? { evalEvidence: opts.evalEvidence } : {}),
    };
    all.push(proposal);
    newlyFiled.push(proposal);
    filed++;
  }
  if (filed) {
    writeAll(all);
    for (const p of newlyFiled) notifyProposalFiled(p);
  }
  return { filed, skipped, rejected: rejected.length ? rejected : undefined };
}

/**
 * File a budget-raise proposal when an agent exhausts its daily budget.
 * One pending proposal per agent — repeated rejections don't spam the Inbox.
 * Approval executes the deterministic budgetRaise action (no BUILDER task).
 */
export function fileBudgetProposal(opts: { agentId: string; agentName: string; currentBudget: number; suggestedBudget: number; error: string }): boolean {
  const all = readAll();
  const day = new Date().toISOString().slice(0, 10);
  const proposalId = `budget-${opts.agentId}-${day}`;
  // One raise ask per agent per day, period — pending, approved, or
  // already-answered all count. Repeated exhaustions after an approved
  // raise are a workload problem, not a reason to re-ask the same day.
  if (all.some((p) => p.id === proposalId)) return false;
  if (all.filter((p) => p.status === 'pending').length >= MAX_PENDING) return false;
  const proposal: StrategyProposal = {
    id: `budget-${opts.agentId}-${day}`,
    planNote: '',
    planTaskId: `budget-guard-${opts.agentId}`,
    actionIndex: 0,
    title: `${opts.agentName} daily budget exhausted — raise to ${opts.suggestedBudget}?`,
    actionClass: 'config',
    agentId: 'runtime',
    kind: 'budget',
    instruction: `${opts.error}. Options: approve raises ${opts.agentName} dailyBudget ${opts.currentBudget}→${opts.suggestedBudget} (persists until changed), or dismiss and wait for tomorrow's reset.`,
    evidence: [`${opts.agentId} budget ${opts.currentBudget}/day exhausted`],
    status: 'pending',
    createdAt: Date.now(),
    action: { type: 'budgetRaise', agentId: opts.agentId, budget: opts.suggestedBudget },
  };
  all.push(proposal);
  writeAll(all);
  notifyProposalFiled(proposal);
  return true;
}

/**
 * File a budget-trim proposal from the yield review — an agent burning
 * budget on low-yield work gets a smaller cap. Unlike raises, trims are
 * NEVER auto-approved: reducing capacity is a Crew decision. Approval
 * executes the deterministic budgetTrim action (no agent dispatch).
 * One ask per agent per day; dedupes against pending/approved/answered.
 */
export function fileBudgetTrimProposal(opts: { agentId: string; agentName: string; currentBudget: number; suggestedBudget: number; evidence: string[] }): boolean {
  const all = readAll();
  const day = new Date().toISOString().slice(0, 10);
  const proposalId = `budget-trim-${opts.agentId}-${day}`;
  if (all.some((p) => p.id === proposalId)) return false;
  if (all.filter((p) => p.status === 'pending').length >= MAX_PENDING) return false;
  const proposal: StrategyProposal = {
    id: proposalId,
    planNote: '',
    planTaskId: `budget-review-${opts.agentId}`,
    actionIndex: 0,
    title: `${opts.agentName} low yield — trim daily budget ${opts.currentBudget}→${opts.suggestedBudget}?`,
    actionClass: 'config',
    agentId: 'runtime',
    kind: 'budget',
    instruction: `Yield review: ${opts.agentName} completed under half its runs over 7d while consuming ${opts.currentBudget}/day. Approve trims dailyBudget ${opts.currentBudget}→${opts.suggestedBudget} (persists until changed); dismiss keeps current cap. Evidence: ${opts.evidence.slice(0, 3).join('; ')}.`,
    evidence: opts.evidence.slice(0, 4),
    status: 'pending',
    createdAt: Date.now(),
    action: { type: 'budgetTrim', agentId: opts.agentId, budget: opts.suggestedBudget },
  };
  all.push(proposal);
  writeAll(all);
  notifyProposalFiled(proposal);
  return true;
}

/**
 * File an investigation proposal for a stale incident (auto-escalation
 * from the Warden patrol sweep). One pending proposal per incident key —
 * recurring patrols don't spam the Inbox. Returns true when filed.
 */
export function fileIncidentProposal(inc: {
  key: string; agentId: string; agentName?: string; kind: string;
  failureClass: string; title: string; count: number;
  firstSeenAt: number; lastSeenAt: number; lastError?: string; evidence: string[];
}): boolean {
  const all = readAll();
  const base = `incident-${inc.key.replace(/[^a-z0-9]+/gi, '-').slice(0, 60)}`;
  const prior = all.filter((p) => p.id === base || p.id.startsWith(`${base}-r`));
  // A live proposal already covers this incident — don't double-file.
  if (prior.some((p) => p.status === 'pending' || p.status === 'approved')) return false;
  if (all.filter((p) => p.status === 'pending').length >= MAX_PENDING) return false;
  // Re-file only when there's new evidence: the failure recurred after
  // the last proposal was decided, or the last attempt was orphaned by
  // a restart (never actually ran). Otherwise the open ticket just sits
  // in the Inbox — visible, not spammed.
  const latest = prior.sort((a, b) => (b.decidedAt ?? 0) - (a.decidedAt ?? 0))[0];
  if (latest) {
    const orphaned = /lost — runtime restarted/.test(latest.decisionNote || '');
    if (!orphaned && (latest.decidedAt ?? 0) >= inc.lastSeenAt) return false;
  }
  const dedupeId = prior.length ? `${base}-r${prior.length + 1}` : base;
  const ageMin = Math.max(1, Math.floor((Date.now() - inc.firstSeenAt) / 60_000));
  const proposal: StrategyProposal = {
    id: dedupeId,
    planNote: '',
    planTaskId: `incident-${inc.key.slice(0, 40)}`,
    actionIndex: 0,
    title: `Investigate stale incident: ${inc.agentName || inc.agentId} ${inc.kind} (${inc.failureClass})`,
    actionClass: 'process',
    agentId: 'builder',
    kind: 'task',
    instruction: `[INCIDENT ESCALATION] Ticket open ${ageMin}min, seen ${inc.count}x.\nFailure: ${inc.failureClass} on ${inc.kind}\nTitle: ${inc.title}\nLast error: ${inc.lastError || 'none'}\nEvidence tasks: ${inc.evidence.slice(-5).join(', ')}\nInvestigate root cause and propose or implement a verified fix. The incident auto-resolves only when a matching task completes.`,
    evidence: inc.evidence.slice(-5),
    status: 'pending',
    createdAt: Date.now(),
  };
  all.push(proposal);
  writeAll(all);
  notifyProposalFiled(proposal);
  return true;
}

/**
 * File a Devin cloud-session proposal when a devin_task is submitted
 * without operator approval. One proposal per instruction per day —
 * repeat submissions dedupe instead of spamming the Inbox. Approval
 * dispatches kind 'devin_task' back to the devin agent with
 * taskInput.approvedProposalId as governance proof.
 */
export function fileDevinSessionProposal(opts: {
  taskId: string; title: string; instruction: string;
  taskInput?: Record<string, unknown>;
}): boolean {
  const all = readAll();
  const day = new Date().toISOString().slice(0, 10);
  const hash = opts.instruction.replace(/[^a-z0-9]+/gi, '-').slice(0, 40);
  const proposalId = `devin-task-${hash}-${day}`;
  if (all.some((p) => p.id === proposalId)) return false;
  if (all.filter((p) => p.status === 'pending').length >= MAX_PENDING) return false;
  const proposal: StrategyProposal = {
    id: proposalId,
    planNote: '',
    planTaskId: opts.taskId,
    actionIndex: 0,
    title: `Launch Devin session: ${opts.title.slice(0, 100)}`,
    actionClass: 'infra',
    agentId: 'devin',
    kind: 'devin_task',
    instruction: opts.instruction.slice(0, 1500),
    evidence: [`requested by task ${opts.taskId}`, 'cloud session can push code — approval required'],
    status: 'pending',
    createdAt: Date.now(),
    taskInput: { ...(opts.taskInput || {}), approvedProposalId: proposalId },
  };
  all.push(proposal);
  writeAll(all);
  notifyProposalFiled(proposal);
  return true;
}

/**
 * File a Life Radar calendar-add proposal (approve-each per spec §2.4).
 * Approval dispatches kind 'calendar_create' to RUNNER with the event
 * details in taskInput — the worker writes Apple/Google Calendar.
 * Dedupe: one proposal per life-event id, ever.
 */
export function fileCalendarProposal(opts: {
  lifeEventId: string;
  title: string;
  whenLabel: string;
  event: {
    title: string; startISO: string; endISO?: string;
    allDay?: boolean; notes?: string; calendars?: string[];
  };
  evidence: string[];
}): boolean {
  const all = readAll();
  const proposalId = `cal-${opts.lifeEventId}`.slice(0, 80);
  if (all.some((p) => p.id === proposalId)) return false;
  if (all.filter((p) => p.status === 'pending').length >= MAX_PENDING) return false;
  const proposal: StrategyProposal = {
    id: proposalId,
    planNote: 'life-radar',
    planTaskId: 'radar',
    actionIndex: 0,
    title: `Add to calendar: ${opts.title.slice(0, 90)}`,
    actionClass: 'process',
    agentId: 'runner',
    kind: 'calendar_create',
    instruction: `Create calendar event "${opts.event.title}" at ${opts.whenLabel}. Source: ${opts.evidence[0] || 'life radar'}.`,
    evidence: opts.evidence.slice(0, 4),
    status: 'pending',
    createdAt: Date.now(),
    taskInput: {
      calendarEvent: opts.event,
      lifeEventId: opts.lifeEventId,
    },
  };
  all.push(proposal);
  writeAll(all);
  notifyProposalFiled(proposal);
  return true;
}

/**
 * File a commitment follow-up proposal (approve-each). Approval dispatches
 * kind 'message_send' to RUNNER — the worker resolves the counterparty to
 * an iMessage chat and sends the drafted text via imsg-rpc. Dedupe: one
 * proposal per commitment per NUDGE_EVERY_MS window (caller enforces).
 */
export function fileCommitmentFollowupProposal(opts: {
  commitmentId: string;
  counterparty: string;
  draftText: string;
  evidence: string[];
}): boolean {
  const all = readAll();
  const proposalId = `followup-${opts.commitmentId}`.slice(0, 80);
  if (all.some((p) => p.id === proposalId && (p.status === 'pending' || p.status === 'approved'))) return false;
  if (all.filter((p) => p.status === 'pending').length >= MAX_PENDING) return false;
  const proposal: StrategyProposal = {
    id: proposalId,
    planNote: 'commitment-intel',
    planTaskId: 'radar',
    actionIndex: 0,
    title: `Follow up with ${opts.counterparty}: ${opts.draftText.slice(0, 60)}`,
    actionClass: 'comms',
    agentId: 'runner',
    kind: 'message_send',
    instruction: `Send this iMessage to ${opts.counterparty}: "${opts.draftText}". Commitment: ${opts.commitmentId}.`,
    evidence: opts.evidence.slice(0, 4),
    status: 'pending',
    createdAt: Date.now(),
    taskInput: {
      messageSend: { to: opts.counterparty, text: opts.draftText, channel: 'imessage' },
      commitmentId: opts.commitmentId,
    },
  };
  all.push(proposal);
  writeAll(all);
  notifyProposalFiled(proposal);
  return true;
}

/**
 * File a commitment rescue proposal (Priora/Nous pattern): a high-risk
 * you-owe commitment gets a pre-drafted deliverable task so approval is
 * one tap, not a blank page. Always human-gated — class 'task' is not
 * in the auto-triage safe set and can never climb the ladder.
 */
export function fileCommitmentRescueProposal(opts: {
  commitmentId: string;
  counterparty: string;
  commitmentText: string;
  dueAt?: number;
  riskScore: number;
  drivers: string[];
}): boolean {
  const all = readAll();
  const proposalId = `rescue-${opts.commitmentId}`.slice(0, 80);
  if (all.some((p) => p.id === proposalId && (p.status === 'pending' || p.status === 'approved'))) return false;
  if (all.filter((p) => p.status === 'pending').length >= MAX_PENDING) return false;
  const dueStr = opts.dueAt ? new Date(opts.dueAt).toLocaleDateString() : 'no date';
  const proposal: StrategyProposal = {
    id: proposalId,
    planNote: 'commitment-risk',
    planTaskId: 'radar',
    actionIndex: 0,
    title: `Rescue: ${opts.commitmentText.slice(0, 60)}`,
    actionClass: 'task',
    agentId: 'builder',
    kind: 'task',
    instruction: `Draft the deliverable for this at-risk promise to ${opts.counterparty}: "${opts.commitmentText}" (due ${dueStr}, miss-risk ${opts.riskScore}). Produce a concrete draft the user can review and send — not a plan, the actual artifact.`,
    evidence: [`commitment:${opts.commitmentId}`, `risk:${opts.riskScore}`, ...opts.drivers.slice(0, 2)],
    status: 'pending',
    createdAt: Date.now(),
    taskInput: { commitmentId: opts.commitmentId, rescueRisk: opts.riskScore },
  };
  all.push(proposal);
  writeAll(all);
  notifyProposalFiled(proposal);
  return true;
}

export function listStrategyProposals(status?: string): StrategyProposal[] {
  const all = readAll();
  const filtered = status ? all.filter((p) => p.status === status) : all;
  return filtered.sort((a, b) => b.createdAt - a.createdAt).slice(0, 50);
}

export function decideStrategyProposal(id: string, decision: 'approved' | 'dismissed' | 'executed' | 'failed', note?: string, dispatchedTaskId?: string): StrategyProposal | null {
  const all = readAll();
  // Prefer a live (pending/approved) match — legacy duplicate ids exist
  // in the ledger and find() would otherwise shadow the actionable one.
  const p = all.find((x) => x.id === id && (x.status === 'pending' || x.status === 'approved'))
    || all.find((x) => x.id === id);
  if (!p || p.status !== 'pending' && p.status !== 'approved') return null;
  p.status = decision;
  p.decidedAt = Date.now();
  if (note) p.decisionNote = note.slice(0, 300);
  if (dispatchedTaskId) p.dispatchedTaskId = dispatchedTaskId;
  writeAll(all);
  // Earned-autonomy ledger: executed/failed/dismissed move the class's
  // trust level; bare 'approved' is neutral until the task resolves.
  recordProposalOutcome(p, decision);
  return p;
}

/**
 * Reconcile approved proposals against terminal task states. Called on
 * read so the Inbox reflects reality: approved + task failed → 'failed',
 * task completed → 'executed'. Never throws.
 */
export function reconcileStrategyProposals(
  taskStatus: (taskId: string) => { status: string; error?: string; result?: unknown } | null,
  onExecuted?: (proposal: StrategyProposal) => void,
): number {
  const all = readAll();
  let changed = 0;
  for (const p of all) {
    if (p.status !== 'approved') continue;
    // Backfill: v1 stored the task id inside decisionNote.
    if (!p.dispatchedTaskId) {
      const m = p.decisionNote?.match(/dispatched\s+(task-[a-z0-9-]+)/i);
      if (m) p.dispatchedTaskId = m[1];
    }
    if (!p.dispatchedTaskId) continue;
    const t = taskStatus(p.dispatchedTaskId);
    if (!t) {
      // Orphaned dispatch: the task id is gone from runtime state — it
      // died with a server restart before reaching a terminal state.
      // Don't leave the proposal 'approved' forever; fail it honestly
      // once it's been missing for >10min (state restore grace window).
      if (p.decidedAt && Date.now() - p.decidedAt > 10 * 60_000) {
        p.status = 'failed';
        p.decisionNote = `dispatched task ${p.dispatchedTaskId} lost — runtime restarted before it finished`;
        changed++;
      }
      continue;
    }
    if (t.status === 'completed') {
      p.status = 'executed';
      p.decidedAt = Date.now();
      changed++;
      try { onExecuted?.(p); } catch { /* requeue hook must never break reads */ }
      recordProposalOutcome(p, 'executed');
    } else if (['failed', 'vetoed', 'cancelled'].includes(t.status)) {
      p.status = 'failed';
      p.decidedAt = Date.now();
      p.decisionNote = `task ${t.status}${t.error ? `: ${String(t.error).slice(0, 200)}` : ''}`;
      changed++;
      recordProposalOutcome(p, 'failed');
    }
  }
  if (changed) writeAll(all);
  return changed;
}

export interface AutoApproveResult {
  approved: Array<{ id: string; title: string; agentId: string; taskId?: string }>;
  executed: Array<{ id: string; title: string; action: string }>;
  skipped: number;
}

/**
 * Autonomous Strategy Proposal Triage Engine.
 * Auto-approves and dispatches low-risk, high-confidence strategy proposals
 * without waiting for manual human clicks.
 *
 * Safe classes:
 * - Deterministic 'budgetRaise' (<= 128)
 * - Safe action classes: 'rule', 'prompt', 'eval', 'process', 'config', 'skill'
 * - Non-destructive incident investigation tasks
 *
 * Gated / Kept Pending for Operator:
 * - 'devin_task' (Devin cloud sessions that can push code externally)
 * - High-risk destructive infrastructure commands
 */
export async function autoApproveSafeStrategyProposals(
  runtime: {
    submitTask: (agentId: any, kind: string, title: string, input?: any) => { ok: boolean; task?: any; error?: string };
    setDailyBudget?: (agentId: any, budget: number) => boolean;
  },
  by = 'auto:strategist-triage',
): Promise<AutoApproveResult> {
  const all = readAll();
  const pending = all.filter((p) => p.status === 'pending');
  const approved: Array<{ id: string; title: string; agentId: string; taskId?: string }> = [];
  const executed: Array<{ id: string; title: string; action: string }> = [];
  let skipped = 0;

  for (const p of pending) {
    // Devin tasks always require explicit operator approval per safety policy
    if (p.kind === 'devin_task') {
      skipped++;
      continue;
    }

    // Deterministic budget raises under cap
    if (p.action?.type === 'budgetRaise') {
      const targetBudget = Math.min(128, Math.max(1, p.action.budget));
      const ok = runtime.setDailyBudget ? runtime.setDailyBudget(p.action.agentId, targetBudget) : true;
      p.status = ok ? 'executed' : 'approved';
      p.decidedAt = Date.now();
      p.decisionNote = `[${by}] auto-approved budget ${p.action.agentId} → ${targetBudget}/day`;
      executed.push({ id: p.id, title: p.title, action: `budgetRaise:${p.action.agentId}:${targetBudget}` });
      continue;
    }

    // Adoption follow-ups always require the Crew — installing a new
    // capability is a decision, not maintenance. planNote prefix is the
    // marker written by cortex-agents/adoption.ts.
    if (p.planNote.startsWith('adoption-')) {
      skipped++;
      continue;
    }

    // Agent→Crew messages are asks, not maintenance — an agent must never
    // be able to auto-approve its own request into executed work.
    if (p.planNote.startsWith('agent-message ')) {
      skipped++;
      continue;
    }

    // Standing grants: explicit, time-boxed, scoped user authorization
    // ("always allow texts to Catherine for 24h"). Checked AFTER the
    // structural guards (adoption/agent-message can never be granted
    // into execution) and BEFORE the ladder — a grant is a user
    // decision, so it may cover classes the ladder floor forbids
    // (message_send), but only within its exact scope + TTL.
    const grant = activeGrantFor(p);

    // Safe action classes — now gated by the earned-autonomy ladder:
    // a class only auto-approves while its track record holds level.
    // NEVER_AUTO floor (message_send, devin_task, destructive ops)
    // can never climb regardless of streaks.
    // Type-level floor (cortex-math/effects): proposals whose effect type
    // carries forbidden effects (comms/spend/delete/selfmod) can never
    // auto-execute — complements the heuristic isNeverAuto below.
    const effType = proposalEffectType(p);
    const forbidden = forbiddenEffects(effType);
    const safeClasses = new Set(['rule', 'prompt', 'eval', 'process', 'config', 'skill']);
    const isSafe = (safeClasses.has(p.actionClass.toLowerCase()) || p.title.startsWith('Investigate stale incident:'))
      && ladderAllows({ actionClass: p.actionClass, kind: p.kind, title: p.title })
      && forbidden.length === 0;

    if (grant || isSafe) {
      // Determine best agent dynamically
      const targetAgent = p.agentId || agentForClass(p.actionClass);

      const t = runtime.submitTask(targetAgent, p.kind || 'task', String(p.title || '').slice(0, 120), {
        instruction: p.instruction,
        ...(p.taskInput || {}),
        autoApprovedBy: grant ? `grant:${grant.id}` : by,
      });

      if (t.ok && t.task) {
        p.status = 'approved';
        p.decidedAt = Date.now();
        p.dispatchedTaskId = t.task.id;
        p.decisionNote = grant
          ? `[${by}] auto-approved via standing grant ${grant.id} & dispatched ${t.task.id} to ${targetAgent}`
          : `[${by}] auto-approved & dispatched ${t.task.id} to ${targetAgent}`;
        if (grant) recordGrantUse(grant.id);
        approved.push({ id: p.id, title: p.title, agentId: targetAgent, taskId: t.task.id });
      } else {
        // If agent budget was exhausted or concurrency full, keep pending without failing
        skipped++;
      }
    } else {
      skipped++;
    }
  }

  if (approved.length > 0 || executed.length > 0) {
    writeAll(all);
  }

  return { approved, executed, skipped };
}
