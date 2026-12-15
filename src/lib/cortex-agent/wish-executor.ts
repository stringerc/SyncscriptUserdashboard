/**
 * wish-executor.ts — hands-off wish→task bridge for the autonomous goal loop.
 *
 * Wishes sit in the wishlist ledger until something claims them; this module
 * is that claimer. On each tick it finds `accepted` wishes scoped to an
 * active mission goal (goal-1m-revenue), files ONE strategy proposal per
 * wish through the governed pipeline (fileStrategyProposals →
 * autoApproveSafeStrategyProposals), and reconciles the outcome on later
 * ticks: dispatched → wish in_progress; failed/dismissed/stale → released
 * back to `accepted` (or rejected on explicit dismissal) so work is never
 * silently lost or double-dispatched.
 *
 * Governance is inherited, not bypassed:
 *  - actionClass 'process' is ladder-gated (currently L2) — if the ladder
 *    ever demotes it, proposals queue as pending instead of executing.
 *  - fileStrategyProposals dedupes by planNote+actionIndex; failed proposals
 *    refile under -rN, pending/approved/executed block permanently.
 *  - MAX_PER_DAY bounds dispatch rate; the executor never touches wishes
 *    that are not 'accepted' (proposed needs a human/agent decision,
 *    in_progress/fulfilled/failed are already claimed).
 *  - If the scoped goal is removed or set inactive in mission.json, the
 *    executor goes quiet — the goal IS the switch.
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadWishlist, updateWish } from './wishlist-ledger';
import { fileStrategyProposals, listStrategyProposals, decideStrategyProposal } from '../cortex-agents/strategy-proposals';

const IS_NODE = typeof process !== 'undefined' && !!process?.versions?.node;
const RUNTIME = process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime');
const STATE_FILE = path.join(RUNTIME, 'wish-executor.json');
const MISSION_FILE = path.join(RUNTIME, 'mission.json');

/** Goal scope: wishes whose statement/origin/verdict notes carry this tag. */
export const GOAL_TAG = 'goal-1m-revenue';
const MAX_PER_DAY = 3;
const MIN_INTERVAL_MS = 30 * 60_000;
/** A linked proposal still pending after this long is treated as stuck —
 *  release the wish so a fresh planNote can file tomorrow. */
const LINK_STALE_MS = 24 * 3600_000;
/** Pending proposals older than this are auto-dismissed — the governed
 *  inbox caps at MAX_PENDING and stale human-queue items otherwise
 *  deadlock ALL future filings (observed: 12 week-old pendings blocked
 *  the revenue loop entirely). */
const STALE_PENDING_MS = 72 * 3600_000;

interface ExecState {
  dayKey: string;
  filedToday: number;
  lastRunAt: number;
  /** wishId → planNote of the proposal we filed for it (until resolved). */
  links: Record<string, string>;
}

function loadState(): ExecState {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    return {
      dayKey: String(s.dayKey || ''),
      filedToday: Number(s.filedToday) || 0,
      lastRunAt: Number(s.lastRunAt) || 0,
      links: (s.links && typeof s.links === 'object') ? s.links : {},
    };
  } catch { return { dayKey: '', filedToday: 0, lastRunAt: 0, links: {} }; }
}
function saveState(s: ExecState) {
  try {
    fs.mkdirSync(RUNTIME, { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 1));
  } catch {}
}

/** The goal must exist and be active — removing it from mission.json is the off switch. */
function goalActive(): boolean {
  try {
    const m = JSON.parse(fs.readFileSync(MISSION_FILE, 'utf8'));
    const g = (m.goals || []).find((x: any) => x.id === GOAL_TAG);
    return !!g && g.status === 'active';
  } catch { return false; }
}

function wishIsGoalScoped(w: any): boolean {
  const hay = [
    w.wishStatement, w.origin, w.assignedAgent,
    ...(w.verdictLog || []).map((v: any) => `${v.note || ''} ${v.verdict || ''}`),
  ].join(' ').toLowerCase();
  return hay.includes(GOAL_TAG);
}

export interface WishExecResult {
  ok: boolean;
  filed: number;
  dispatched: number;
  released: number;
  expired: number;
  wishIds: string[];
  reason?: string;
}

/**
 * Reconcile previously filed wish→proposal links against proposal state.
 * Returns wish ids that transitioned this tick.
 */
function reconcileLinks(state: ExecState, repoRoot: string): { dispatched: string[]; released: string[] } {
  const dispatched: string[] = [];
  const released: string[] = [];
  const proposals = listStrategyProposals(); // newest-first, cap 50 — links are fresh
  for (const [wishId, planNote] of Object.entries(state.links)) {
    const ps = proposals.filter((p: any) => p.planNote === planNote);
    const live = ps.find((p: any) => p.status === 'approved' && p.dispatchedTaskId)
      || ps.find((p: any) => p.status === 'pending' || p.status === 'approved');
    const failed = ps.find((p: any) => p.status === 'failed' || p.status === 'dismissed');
    const newest = ps.sort((a: any, b: any) => (b.createdAt || 0) - (a.createdAt || 0))[0];

    if (live && live.status === 'approved' && live.dispatchedTaskId) {
      updateWish(wishId, {
        status: 'in_progress', actor: 'wish-executor', verdict: 'in_progress',
        note: `Auto-dispatched to ${live.agentId || 'builder'} as task ${live.dispatchedTaskId} via ${planNote} — hands-off ${GOAL_TAG} loop`,
      }, { repoRoot });
      delete state.links[wishId];
      dispatched.push(wishId);
    } else if (failed && !live) {
      if (failed.status === 'dismissed') {
        updateWish(wishId, {
          status: 'rejected', actor: 'wish-executor', verdict: 'rejected',
          note: `Strategy proposal ${planNote} dismissed during governed review — wish released`,
        }, { repoRoot });
      }
      // 'failed' proposals refile under -rN automatically; wish stays accepted.
      delete state.links[wishId];
      released.push(wishId);
    } else if (newest && Date.now() - (newest.createdAt || 0) > LINK_STALE_MS) {
      // Stuck pending >24h — release so tomorrow's planNote can file fresh.
      delete state.links[wishId];
      released.push(wishId);
    }
    // else: still pending/approved-undispatched — keep the link, check next tick.
  }
  return { dispatched, released };
}

export function runWishExecutor(opts?: { force?: boolean; repoRoot?: string }): WishExecResult {
  if (!IS_NODE) return { ok: false, filed: 0, dispatched: 0, released: 0, expired: 0, wishIds: [], reason: 'node-only' };
  const root = opts?.repoRoot || process.cwd();
  const now = Date.now();
  const dayKey = new Date(now).toISOString().slice(0, 10);
  const state = loadState();
  if (state.dayKey !== dayKey) { state.dayKey = dayKey; state.filedToday = 0; }

  if (!goalActive()) {
    saveState(state);
    return { ok: true, filed: 0, dispatched: 0, released: 0, expired: 0, wishIds: [], reason: `goal ${GOAL_TAG} inactive/absent` };
  }

  // Reconcile links first — a wish whose proposal dispatched this tick
  // becomes in_progress and drops out of the accepted pool below.
  const rec = reconcileLinks(state, root);

  // Inbox hygiene: expire stale pending proposals so MAX_PENDING can't
  // deadlock the pipeline. Only 'pending' status — approved/executed are
  // history, failed already refile under -rN.
  let expired = 0;
  for (const p of listStrategyProposals('pending')) {
    if (now - (p.createdAt || 0) > STALE_PENDING_MS) {
      const d = decideStrategyProposal(p.id, 'dismissed', 'auto-expired: pending >72h — wish-executor hygiene sweep');
      if (d) expired++;
    }
  }

  const res: WishExecResult = { ok: true, filed: 0, dispatched: rec.dispatched.length, released: rec.released.length, expired, wishIds: [...rec.dispatched, ...rec.released] };

  if (!opts?.force) {
    if (state.filedToday >= MAX_PER_DAY) { saveState(state); return { ...res, reason: `daily cap ${MAX_PER_DAY} reached` }; }
    if (now - state.lastRunAt < MIN_INTERVAL_MS) { saveState(state); return { ...res, reason: 'interval not elapsed' }; }
  }

  const doc = loadWishlist({ repoRoot: root });
  const candidates = doc.wishes
    .filter((w: any) => w.status === 'accepted' && !state.links[w.id] && wishIsGoalScoped(w))
    .sort((a: any, b: any) => String(a.createdAtIso).localeCompare(String(b.createdAtIso)));

  for (const w of candidates) {
    if (state.filedToday >= MAX_PER_DAY) break;
    const acs = (w.acceptanceCriteria || []).map((c: any) => c.text || c).filter(Boolean).join('; ');
    const planNote = `wish-exec-${w.id}-${dayKey}`;
    const filed = fileStrategyProposals({
      planNote,
      planTaskId: `wish-exec-${w.id}`,
      actions: [`[process] Execute wish ${w.id}: ${w.wishStatement} — acceptance criteria: ${acs || 'see wishlist ledger'} — evidence: .cortex-runtime/wishlist.json ${w.id}, mission.json ${GOAL_TAG}`],
    });
    if (filed.filed > 0) {
      state.links[w.id] = planNote;
      state.filedToday++;
      res.filed++;
      res.wishIds.push(w.id);
    }
  }

  state.lastRunAt = now;
  saveState(state);
  if (!res.filed && !res.dispatched && !res.released) res.reason = 'no eligible accepted wishes';
  return res;
}
