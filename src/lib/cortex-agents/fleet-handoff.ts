/**
 * Fleet handoff orchestration — Cortex's next wish: cross-team
 * predictive load balancing with dependency-aware handoff scheduling.
 *
 * When agent A's forecast shows a crest and agent B's shows a trough,
 * dependent queued work shouldn't wait in line — it should move to the
 * agent whose rhythm fits. This module is the proposal engine: it
 * scores every queued task against every alternative agent on three
 * honest signals and emits consent-gated HandoffProposals. Nothing
 * moves without approval — 'proposes, and with consent, executes'.
 *
 * Scoring (0..1 composite, threshold 0.4):
 *   forecastDelta 0.50 — target's 60min projected saturation minus
 *     source's, normalized. The core signal: crest → trough.
 *   skillMatch    0.25 — token overlap between the task text and the
 *     target agent's name/role/blurb. Right person for the work.
 *   velocity      0.15 — target's recent avg task duration vs the
 *     fleet median for the same kind. Historical throughput.
 *   dependency    +0.10 — task paths/keywords overlap the target's
 *     LIVE intents: shared context, coordinated territory.
 *   conflict      -0.30 — target's queue already holds path-overlapping
 *     work: the handoff would just relocate the collision.
 *
 * Eligibility: queued tasks only; deepWork and urgent/critical are
 * exempt (protected class and emergencies never get re-planned);
 * retired/offline agents can't receive; an agent can't hand off to
 * itself. One pending proposal per task; proposals expire after 30min.
 *
 * Outcomes: executed handoffs report completion back through
 * noteHandoffOutcome (fleet-outcomes.ts) so the ledger learns which
 * pairings actually accelerate delivery vs create coordination drag.
 */

import { forecastAgentSaturation, collectTaskPaths, type FleetPressure, type SaturationForecast } from './fleet-scheduler';
import { activeFleetIntents } from './fleet-intents';
import { isDeepWorkTask, taskLockPriority } from './workers-shared';

const PROPOSE_THRESHOLD = 0.2;
const PROPOSAL_TTL_MS = 30 * 60_000;
const MAX_PENDING = 20;

export interface HandoffAgentView {
  id: string;
  name: string;
  role: string;
  blurb: string;
  concurrency: number;
  status: string;
  running: number;
  queued: number;
}

export interface HandoffTaskView {
  id: string;
  agentId: string;
  kind: string;
  title: string;
  input: Record<string, unknown>;
  status: string;
}

export interface HandoffWorld {
  agents: HandoffAgentView[];
  /** Flattened queued tasks across the fleet. */
  queued: HandoffTaskView[];
  /** Completed-task avg duration per `${agentId}|${kind}`, ms. */
  kindAvgMs: Record<string, number>;
  /** Fleet median avg duration per kind, ms — the velocity baseline. */
  kindMedianMs: Record<string, number>;
}

export interface HandoffProposal {
  id: string;
  taskId: string;
  fromAgentId: string;
  toAgentId: string;
  kind: string;
  title: string;
  score: number;
  reasons: string[];
  createdAt: number;
  expiresAt: number;
  status: 'pending' | 'approved' | 'rejected' | 'executed' | 'expired';
  executedAt?: number;
  /** Set when the moved task reaches a terminal state — outcome feed. */
  outcome?: { ok: boolean; durationMs: number };
}

const proposals = new Map<string, HandoffProposal>(); // keyed by taskId
let proposalSeq = 0;

const tokens = (s: string) =>
  new Set((s.toLowerCase().match(/[a-z][a-z\-]{3,}/g) || []).map((w) => w.replace(/s$/, '')));

function taskText(t: HandoffTaskView): string {
  const inp = t.input || {};
  const parts = [t.title, t.kind, String(inp.instruction || ''), String(inp.task || ''), String(inp.prompt || '')];
  return parts.filter(Boolean).join(' ');
}

/** Token-overlap skill match: how much of the task's vocabulary the
 *  agent's identity (name+role+blurb) already speaks. 0..1. */
function skillMatch(task: HandoffTaskView, agent: HandoffAgentView): number {
  const tt = tokens(taskText(task));
  if (!tt.size) return 0.5; // no textual signal — neutral, forecast decides
  const at = tokens(`${agent.name} ${agent.role} ${agent.blurb}`);
  let hit = 0;
  for (const w of tt) if (at.has(w)) hit++;
  return Math.min(1, hit / Math.max(4, tt.size * 0.5));
}

/** Historical velocity: is this agent faster than the fleet median on
 *  this kind? Returns -1..1 (positive = faster). Null data → 0. */
function velocityDelta(agentId: string, kind: string, world: HandoffWorld): number {
  const mine = world.kindAvgMs[`${agentId}|${kind}`];
  const med = world.kindMedianMs[kind];
  if (mine == null || med == null || med <= 0) return 0;
  return Math.max(-1, Math.min(1, (med - mine) / med));
}

/** Dependency signal: does the task's declared territory overlap the
 *  target's LIVE intents? Shared paths/keywords = shared context. */
function dependencyBonus(task: HandoffTaskView, agentId: string): { bonus: number; shared: string[] } {
  const paths = new Set(collectTaskPaths(task.input));
  const kw = tokens(taskText(task));
  const shared: string[] = [];
  for (const i of activeFleetIntents(undefined, 50)) {
    if (i.agentId !== agentId) continue;
    const pHit = i.paths.filter((p) => paths.has(p));
    const kHit = i.keywords.filter((k) => kw.has(k.toLowerCase()));
    if (pHit.length || kHit.length) shared.push(...pHit.slice(0, 2), ...kHit.slice(0, 2));
  }
  return { bonus: shared.length ? 0.1 : 0, shared: [...new Set(shared)].slice(0, 4) };
}

/** Path-overlap conflict: does the target's own queue already hold
 *  work touching the same files? Handing off would relocate the crash. */
function queueConflict(task: HandoffTaskView, toAgentId: string, world: HandoffWorld): boolean {
  const mine = new Set(collectTaskPaths(task.input));
  if (!mine.size) return false;
  return world.queued.some((q) =>
    q.agentId === toAgentId && q.id !== task.id &&
    collectTaskPaths(q.input).some((p) => mine.has(p)),
  );
}

function agentForecast(agent: HandoffAgentView): SaturationForecast {
  const p: FleetPressure = {
    running: agent.running,
    capacity: agent.concurrency || 1,
    queued: agent.queued,
  };
  return forecastAgentSaturation(agent.id, p);
}

/** Score one queued task against one alternative agent. Returns null
 *  when the pairing is ineligible or not worth proposing. */
function scoreHandoff(task: HandoffTaskView, from: HandoffAgentView, to: HandoffAgentView, world: HandoffWorld) {
  if (task.agentId !== from.id) return null;
  if (isDeepWorkTask(task) || taskLockPriority(task) >= 3) return null;
  if (to.status === 'retired' || to.status === 'offline') return null;
  if (to.id === from.id) return null;

  const fcFrom = agentForecast(from);
  const fcTo = agentForecast(to);
  // forecastDelta: positive when the target projects calmer 60min out.
  // peakEta asymmetry breaks ties toward whoever peaks later.
  const satDelta = fcTo.in60m - fcFrom.in60m; // negative = target calmer
  // Normalize: a 0.25 saturation-point gap is a decisive crest→trough
  // divergence; smaller gaps still contribute proportionally. Proposals
  // are consent-gated, so the scanner errs toward surfacing candidates.
  const forecastScore = Math.max(-1, Math.min(1, -satDelta / 0.25)) * 0.5;
  const reasons: string[] = [];
  if (forecastScore > 0.05) reasons.push(`forecast:${from.id} in60m=${fcFrom.in60m} → ${to.id}=${fcTo.in60m}`);
  else if (fcFrom.peakEtaMin != null && (fcTo.peakEtaMin == null || fcTo.peakEtaMin > fcFrom.peakEtaMin))
    reasons.push(`peak-eta:${fcFrom.peakEtaMin}m→${fcTo.peakEtaMin ?? 'none'}m`);

  const skill = skillMatch(task, to) - skillMatch(task, from);
  const vel = velocityDelta(to.id, task.kind, world) - velocityDelta(from.id, task.kind, world);
  const dep = dependencyBonus(task, to.id);
  const conflict = queueConflict(task, to.id, world) ? -0.3 : 0;
  if (dep.bonus) reasons.push(`shared-context:${dep.shared.slice(0, 2).join(',')}`);
  if (conflict) reasons.push('queue-conflict');
  if (skill > 0.1) reasons.push(`skill-fit:+${skill.toFixed(2)}`);
  if (vel > 0.1) reasons.push(`velocity:+${vel.toFixed(2)}`);

  const score = forecastScore + skill * 0.25 + Math.max(0, vel) * 0.15 + dep.bonus + conflict;
  // !(>=) rejects NaN too — a degenerate score must never propose.
  if (!(score >= PROPOSE_THRESHOLD)) return null;
  return { score: Math.round(score * 1000) / 1000, reasons };
}

/** Scan the fleet for handoff opportunities. Returns the BEST proposal
 *  per task (highest score across targets). Mutates the proposal store:
 *  refreshes pending entries, expires stale ones. */
export function scanHandoffOpportunities(world: HandoffWorld, now = Date.now()): HandoffProposal[] {
  // Expire stale pendings first.
  for (const [taskId, p] of proposals) {
    if (p.status === 'pending' && now > p.expiresAt) { p.status = 'expired'; proposals.delete(taskId); }
  }

  const byId = new Map(world.agents.map((a) => [a.id, a]));
  const best = new Map<string, HandoffProposal>();
  for (const task of world.queued) {
    if (task.status !== 'queued') continue;
    const from = byId.get(task.agentId);
    if (!from) continue;
    for (const to of world.agents) {
      const s = scoreHandoff(task, from, to, world);
      if (!s) continue;
      const prev = best.get(task.id);
      if (!prev || s.score > prev.score) {
        best.set(task.id, {
          id: `ho-${++proposalSeq}`,
          taskId: task.id, fromAgentId: from.id, toAgentId: to.id,
          kind: task.kind, title: task.title,
          score: s.score, reasons: s.reasons,
          createdAt: now, expiresAt: now + PROPOSAL_TTL_MS,
          status: 'pending',
        });
      }
    }
  }

  // Merge: refresh matching pendings in place, add new, drop pendings
  // whose task vanished or whose score collapsed below threshold.
  const out: HandoffProposal[] = [];
  for (const [taskId, p] of best) {
    const existing = proposals.get(taskId);
    if (existing && existing.status === 'pending' &&
        existing.toAgentId === p.toAgentId && existing.fromAgentId === p.fromAgentId) {
      existing.score = p.score; existing.reasons = p.reasons; existing.expiresAt = p.expiresAt;
      out.push(existing);
    } else {
      proposals.set(taskId, p);
      out.push(p);
    }
  }
  // Pendings with no fresh candidate expire.
  for (const [taskId, p] of proposals) {
    if (p.status === 'pending' && !best.has(taskId)) { p.status = 'expired'; proposals.delete(taskId); }
  }
  // Bound the pending set — oldest first out.
  const pending = [...proposals.values()].filter((p) => p.status === 'pending')
    .sort((a, b) => a.createdAt - b.createdAt);
  while (pending.length > MAX_PENDING) {
    const drop = pending.shift()!;
    drop.status = 'expired'; proposals.delete(drop.taskId);
  }
  return out;
}

export function listHandoffProposals(status?: HandoffProposal['status']): HandoffProposal[] {
  const now = Date.now();
  const all = [...proposals.values()].filter((p) => !status || p.status === status);
  return all.sort((a, b) => b.createdAt - a.createdAt).slice(0, 50);
}

export function getHandoffProposal(taskId: string): HandoffProposal | undefined {
  return proposals.get(taskId);
}

export function resolveHandoffProposal(taskId: string, action: 'approve' | 'reject'): HandoffProposal | null {
  const p = proposals.get(taskId);
  if (!p || p.status !== 'pending') return null;
  if (Date.now() > p.expiresAt) { p.status = 'expired'; return null; }
  p.status = action === 'approve' ? 'approved' : 'rejected';
  return p;
}

export function markHandoffExecuted(taskId: string) {
  const p = proposals.get(taskId);
  if (p) { p.status = 'executed'; p.executedAt = Date.now(); }
}

export function recordHandoffOutcome(taskId: string, ok: boolean, durationMs: number) {
  const p = proposals.get(taskId);
  if (p) p.outcome = { ok, durationMs };
}

/** Test hook. */
export function _resetHandoffsForTest() {
  proposals.clear();
  proposalSeq = 0;
}
