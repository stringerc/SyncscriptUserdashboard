/**
 * wish-executor.ts — hands-off wish→task bridge for the autonomous goal loop.
 *
 * Wishes sit in the wishlist ledger until something claims them; this module
 * is that claimer. On each tick it:
 *
 *  1. Expired-stale sweeps pending strategy proposals (>72h) so MAX_PENDING
 *     can't deadlock the governed inbox.
 *  2. Reconciles wish→proposal links: dispatched → wish in_progress + the
 *     wish enters `active` tracking with its builder taskId; failed/
 *     dismissed/stale-pending → released back to `accepted` (or rejected
 *     on explicit dismissal).
 *  3. Reconciles `active` wishes against the task archive: a completed
 *     non-partial task moves the wish to `verifying`; a partial/failed/
 *     vetoed task releases it back to `accepted` for retry (max 3
 *     attempts, then `failed`). Wishes in_progress from earlier runs are
 *     adopted automatically — nothing dispatched by this executor is
 *     ever silently lost.
 *  4. Files NEW work: `accepted` goal-scoped wishes become governed
 *     [process] strategy proposals (ladder-gated, deduped, capped
 *     MAX_PER_DAY/day) that auto-approve and dispatch to builder.
 *
 * Governance is inherited, not bypassed — the goal in mission.json is the
 * off switch; removing/deactivating goal-1m-revenue goes quiet.
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadWishlist, updateWish } from './wishlist-ledger';
import { fileStrategyProposals, listStrategyProposals, decideStrategyProposal } from '../cortex-agents/strategy-proposals';

const IS_NODE = typeof process !== 'undefined' && !!process?.versions?.node;
const RUNTIME = process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime');
const STATE_FILE = path.join(RUNTIME, 'wish-executor.json');
const MISSION_FILE = path.join(RUNTIME, 'mission.json');
const ARCHIVE_FILE = path.join(RUNTIME, 'task-archive.jsonl');

/** Goal scope: wishes whose statement/origin/verdict notes carry this tag. */
export const GOAL_TAG = 'goal-1m-revenue';
const MAX_PER_DAY = 3;
const MIN_INTERVAL_MS = 30 * 60_000;
/** A linked proposal still pending after this long is treated as stuck —
 *  release the wish so a fresh planNote can file tomorrow. */
const LINK_STALE_MS = 24 * 3600_000;
/** Pending proposals older than this are auto-dismissed — the governed
 *  inbox caps at MAX_PENDING and stale human-queue items otherwise
 *  deadlock ALL future filings. */
const STALE_PENDING_MS = 72 * 3600_000;
/** Builder attempts per wish before the executor marks it failed. */
const MAX_ATTEMPTS = 3;

interface ActiveWish { taskId: string; planNote: string; dispatchedAt: number; attempts: number; }
interface ExecState {
  dayKey: string;
  filedToday: number;
  lastRunAt: number;
  /** wishId → planNote of the proposal we filed for it (until resolved). */
  links: Record<string, string>;
  /** wishId → dispatched builder task under evaluation. */
  active: Record<string, ActiveWish>;
  /** wishId → dayKey of last auto-fulfill attempt (once/day, gate decides). */
  fulfillTried: Record<string, string>;
  /** wishId → cumulative dispatch attempts across release cycles.
   *  Persisted separately from `active` because release deletes the
   *  active entry — without this, attempts reset to 1 every retry and
   *  MAX_ATTEMPTS could never be reached (infinite retry bug). */
  attempts: Record<string, number>;
}

function loadState(): ExecState {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    return {
      dayKey: String(s.dayKey || ''),
      filedToday: Number(s.filedToday) || 0,
      lastRunAt: Number(s.lastRunAt) || 0,
      links: (s.links && typeof s.links === 'object') ? s.links : {},
      active: (s.active && typeof s.active === 'object') ? s.active : {},
      fulfillTried: (s.fulfillTried && typeof s.fulfillTried === 'object') ? s.fulfillTried : {},
      attempts: (s.attempts && typeof s.attempts === 'object') ? s.attempts : {},
    };
  } catch { return { dayKey: '', filedToday: 0, lastRunAt: 0, links: {}, active: {}, fulfillTried: {}, attempts: {} }; }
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
  retried: number;
  verified: number;
  fulfilled: number;
  wishIds: string[];
  reason?: string;
}

/** Find a task in the archive tail by id — returns null if not archived yet. */
function findArchivedTask(taskId: string): any | null {
  try {
    const lines = fs.readFileSync(ARCHIVE_FILE, 'utf8').split('\n').filter(Boolean).slice(-4000);
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const t = JSON.parse(lines[i]);
        if (t.id === taskId) return t;
      } catch { }
    }
  } catch { }
  return null;
}

const TERMINAL = new Set(['completed', 'failed', 'vetoed', 'cancelled']);

/**
 * Reconcile wish→proposal links against proposal state.
 * Dispatched wishes move into `active` with their taskId for outcome
 * tracking; unresolved proposals stay linked.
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
      state.active[wishId] = {
        taskId: String(live.dispatchedTaskId),
        planNote,
        dispatchedAt: Date.now(),
        attempts: (state.attempts[wishId] || 0) + 1,
      };
      state.attempts[wishId] = state.active[wishId].attempts;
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

/**
 * Evaluate dispatched builder tasks against the archive. Clean completion
 * → wish 'verifying' (evidence check is the ledger's job, not ours).
 * Partial/failed/vetoed → release to 'accepted' for retry, or 'failed'
 * after MAX_ATTEMPTS. Tasks not yet archived are still running — skip.
 */
function reconcileActive(state: ExecState, repoRoot: string): { retried: string[]; verified: string[] } {
  const retried: string[] = [];
  const verified: string[] = [];
  const doc = loadWishlist({ repoRoot });
  for (const [wishId, act] of Object.entries(state.active)) {
    const task = findArchivedTask(act.taskId);
    if (!task || !TERMINAL.has(String(task.status))) continue; // still running or not yet archived

    const partial = task.result?.partial === true;
    const clean = task.status === 'completed' && !partial;

    if (clean) {
      // Honest criteria marking: only when the builder's artifact gate
      // verified declared artifacts on disk do we mark ACs met — the
      // fulfillment gate still re-checks evidence before 'fulfilled'.
      const wish = doc.wishes.find((w: any) => w.id === wishId) as any;
      const av = task.result?.artifactVerification;
      const artifactsVerified = av?.allVerified === true && Number(av?.declared || 0) > 0;
      updateWish(wishId, {
        status: 'verifying', actor: 'wish-executor', verdict: 'verifying',
        note: `Builder task ${act.taskId} completed cleanly (attempt ${act.attempts})${artifactsVerified ? ' with all artifacts verified on disk' : ''} — awaiting fulfillment gate`,
        ...(artifactsVerified && wish?.acceptanceCriteria?.length
          ? { criteriaUpdates: wish.acceptanceCriteria.map((c: any) => ({ id: c.id, met: true, evidence: `task:${act.taskId} artifactVerification allVerified` })) }
          : {}),
        addEvidence: [{
          kind: 'telemetry', ref: `task:${act.taskId}`,
          detail: `Builder completed attempt ${act.attempts}; artifactVerification declared=${av?.declared ?? 0} verified=${av?.verified ?? 0} allVerified=${av?.allVerified === true}`,
        }],
      }, { repoRoot });
      delete state.active[wishId];
      verified.push(wishId);
    } else if (act.attempts >= MAX_ATTEMPTS) {
      updateWish(wishId, {
        status: 'failed', actor: 'wish-executor', verdict: 'failed',
        note: `Builder task ${act.taskId} ended ${task.status}${partial ? ' (partial)' : ''} — ${act.attempts} attempts exhausted, marked failed`,
      }, { repoRoot });
      delete state.active[wishId];
      retried.push(wishId);
    } else {
      updateWish(wishId, {
        status: 'accepted', actor: 'wish-executor', verdict: 'accepted',
        note: `Builder task ${act.taskId} ended ${task.status}${partial ? ' (partial — steps failed)' : ''} on attempt ${act.attempts}/${MAX_ATTEMPTS} — released for retry`,
      }, { repoRoot });
      delete state.active[wishId];
      retried.push(wishId);
    }
  }
  return { retried, verified };
}

/**
 * Adopt wishes already in_progress with a wish-executor verdict but no
 * active entry (dispatched before outcome tracking existed) — re-link
 * them to their task so reconcileActive can judge the outcome. Idempotent:
 * runs every tick, only fills gaps.
 */
function adoptOrphans(state: ExecState, repoRoot: string): void {
  const doc = loadWishlist({ repoRoot });
  const proposals = listStrategyProposals();
  for (const w of doc.wishes as any[]) {
    if (w.status !== 'in_progress' || state.active[w.id] || state.links[w.id]) continue;
    const ours = (w.verdictLog || []).some((v: any) => v.actor === 'wish-executor' && /dispatched/i.test(String(v.note || '')));
    if (!ours) continue;
    const prop = proposals
      .filter((p: any) => String(p.planNote || '').startsWith(`wish-exec-${w.id}-`))
      .sort((a: any, b: any) => (b.createdAt || 0) - (a.createdAt || 0))[0];
    if (prop?.dispatchedTaskId) {
      const attempts = (state.attempts[w.id] || 0) + 1;
      state.attempts[w.id] = attempts;
      state.active[w.id] = {
        taskId: String(prop.dispatchedTaskId),
        planNote: String(prop.planNote || ''),
        dispatchedAt: Number(prop.decidedAt || prop.createdAt || Date.now()),
        attempts,
      };
    }
  }
}

/**
 * Auto-fulfillment sweep: goal-scoped 'verifying' wishes get ONE fulfill
 * attempt per day — the ledger's fail-closed gate decides (needs verified
 * file evidence + all ACs met). Rejected attempts stay 'verifying' and
 * retry tomorrow; nothing is force-fulfilled.
 */
function reconcileVerifying(state: ExecState, repoRoot: string, dayKey: string): string[] {
  const fulfilled: string[] = [];
  const doc = loadWishlist({ repoRoot });
  for (const w of doc.wishes as any[]) {
    if (w.status !== 'verifying' || !wishIsGoalScoped(w)) continue;
    if (state.fulfillTried[w.id] === dayKey) continue;
    state.fulfillTried[w.id] = dayKey;
    const r = updateWish(w.id, {
      status: 'fulfilled', actor: 'wish-executor', verdict: 'fulfilled',
      note: 'Auto-fulfillment attempt — ledger gate verifies evidence + acceptance criteria',
    }, { repoRoot });
    if (r.ok) fulfilled.push(w.id);
  }
  return fulfilled;
}

export function runWishExecutor(opts?: { force?: boolean; repoRoot?: string }): WishExecResult {
  if (!IS_NODE) return { ok: false, filed: 0, dispatched: 0, released: 0, expired: 0, retried: 0, verified: 0, fulfilled: 0, wishIds: [], reason: 'node-only' };
  const root = opts?.repoRoot || process.cwd();
  const now = Date.now();
  const dayKey = new Date(now).toISOString().slice(0, 10);
  const state = loadState();
  if (state.dayKey !== dayKey) { state.dayKey = dayKey; state.filedToday = 0; }

  if (!goalActive()) {
    saveState(state);
    return { ok: true, filed: 0, dispatched: 0, released: 0, expired: 0, retried: 0, verified: 0, fulfilled: 0, wishIds: [], reason: `goal ${GOAL_TAG} inactive/absent` };
  }

  // 1. Inbox hygiene: expire stale pending proposals so MAX_PENDING can't
  //    deadlock the pipeline. Only 'pending' — approved/executed are
  //    history, failed already refile under -rN.
  let expired = 0;
  for (const p of listStrategyProposals('pending')) {
    if (now - (p.createdAt || 0) > STALE_PENDING_MS) {
      const d = decideStrategyProposal(p.id, 'dismissed', 'auto-expired: pending >72h — wish-executor hygiene sweep');
      if (d) expired++;
    }
  }

  // 2. Adopt any wishes dispatched before outcome tracking existed.
  adoptOrphans(state, root);

  // 3. Reconcile links (proposal state → wish status).
  const rec = reconcileLinks(state, root);

  // 4. Reconcile active tasks (archive outcome → retry/verify/release).
  const act = reconcileActive(state, root);

  // 5. Auto-fulfillment sweep for verifying wishes (once/day each, gated).
  const fulfilled = reconcileVerifying(state, root, dayKey);

  const res: WishExecResult = {
    ok: true, filed: 0,
    dispatched: rec.dispatched.length, released: rec.released.length,
    expired, retried: act.retried.length, verified: act.verified.length,
    fulfilled: fulfilled.length,
    wishIds: [...rec.dispatched, ...rec.released, ...act.retried, ...act.verified, ...fulfilled],
  };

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
      taskInput: { wishId: w.id, workspace: root },
      actions: [`[process] Execute wish ${w.id}: ${w.wishStatement} — acceptance criteria: ${acs || 'see wishlist ledger'} — evidence: ${root}/.cortex-runtime/wishlist.json ${w.id}, ${root}/.cortex-runtime/mission.json ${GOAL_TAG} — workspace: ${root} — PATH RULE: all file paths absolute under ${root} (e.g. ${root}/src/..., ${root}/.cortex-runtime/...); never use /workspace, never bare filenames like mission.json — resolve everything against the workspace root before calling file tools. BUDGET RULE: this task has a small step budget — pick the SINGLE highest-value acceptance criterion and ship real working code for it (a file on disk, a tool, a doc); do not attempt the whole wish in one task`],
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
  if (!res.filed && !res.dispatched && !res.released && !res.retried && !res.verified && !res.fulfilled && !res.expired) res.reason = 'no eligible accepted wishes';
  return res;
}
