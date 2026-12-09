/**
 * resource-locks — atomic per-write mutual exclusion.
 *
 * The third turn of Cortex's conflict wish: task-level detection (pump
 * time, resource-conflicts.ts) prevents *starting* overlapping tasks,
 * but once two tasks run, their steps interleave — step 5 of task A can
 * still write the file step 2 of task B is writing. This is the lock
 * manager: before any write_file/edit_file executes, the worker must
 * hold the resource key; a held key makes the caller wait briefly, then
 * fail honestly rather than silently collide.
 *
 * In-process only — the runtime is single-process, so a Map is the
 * correct primitive (no distributed lock needed). Locks carry a TTL so
 * a crashed worker can't wedge a resource forever.
 */

export interface ResourceLock {
  taskId: string;
  agentId: string;
  ts: number;
}

const locks = new Map<string, ResourceLock>();
const LOCK_TTL_MS = 5 * 60_000;

// Wait-for graph: waiter taskId → set of holder taskIds it's blocked on.
// Edges exist only while acquireResourceLock is polling; removed on
// success/timeout. Cycle in this graph = deadlock — the newest waiter
// (the edge that closed the cycle) is aborted and the cycle is named.
const waitEdges = new Map<string, Set<string>>();

export interface DeadlockInfo {
  /** Task ids in the cycle, waiter first. */
  cycle: string[];
}

function addWaitEdge(waiter: string, holder: string) {
  let s = waitEdges.get(waiter);
  if (!s) { s = new Set(); waitEdges.set(waiter, s); }
  s.add(holder);
}

function removeWaitEdges(waiter: string) {
  waitEdges.delete(waiter);
  for (const s of waitEdges.values()) s.delete(waiter);
}

/** DFS: is there a wait-for path from `from` back to `to`? Returns the
 *  node chain if found (from → ... → to). */
function waitPath(from: string, to: string): string[] | null {
  const seen = new Set<string>();
  const stack: { node: string; path: string[] }[] = [{ node: from, path: [from] }];
  while (stack.length) {
    const { node, path: p } = stack.pop()!;
    if (node === to) return p;
    if (seen.has(node)) continue;
    seen.add(node);
    for (const next of waitEdges.get(node) || []) {
      if (!seen.has(next)) stack.push({ node: next, path: [...p, next] });
    }
  }
  return null;
}

/** After adding edge waiter→holder, check whether holder already waits
 *  (transitively) on waiter — that closes a cycle and makes `waiter` the
 *  newest waiter, which we abort. */
function detectDeadlock(waiter: string, holder: string): DeadlockInfo | null {
  const back = waitPath(holder, waiter);
  if (!back) return null;
  // back runs holder → … → waiter; the new edge waiter → holder closes it.
  return { cycle: [...back, back[0]] };
}

function live(lock: ResourceLock | undefined): lock is ResourceLock {
  return !!lock && Date.now() - lock.ts < LOCK_TTL_MS;
}

function sweep() {
  const now = Date.now();
  for (const [k, l] of locks) if (now - l.ts > LOCK_TTL_MS) locks.delete(k);
}

/** Try to take a lock. Returns the current holder on failure. */
export function tryAcquireResourceLock(
  key: string,
  taskId: string,
  agentId: string,
): { ok: boolean; holder?: ResourceLock } {
  sweep();
  const existing = locks.get(key);
  if (live(existing) && existing!.taskId !== taskId) return { ok: false, holder: existing };
  locks.set(key, { taskId, agentId, ts: Date.now() });
  return { ok: true };
}

/** Acquire with bounded waiting — polls every 250ms up to waitMs.
 *  Re-entrant for the same taskId (a task may write the same file in
 *  sequential steps). Deadlock-aware: while waiting, the task registers
 *  wait-for edges; if its wait would close a cycle it is aborted
 *  immediately as the newest waiter instead of stalling until TTL. */
export async function acquireResourceLock(
  key: string,
  taskId: string,
  agentId: string,
  waitMs = 15_000,
): Promise<{ ok: boolean; holder?: ResourceLock; waitedMs: number; deadlock?: DeadlockInfo }> {
  const t0 = Date.now();
  for (;;) {
    const r = tryAcquireResourceLock(key, taskId, agentId);
    if (r.ok) {
      removeWaitEdges(taskId);
      return { ...r, waitedMs: Date.now() - t0 };
    }
    if (r.holder && r.holder.taskId !== taskId) {
      addWaitEdge(taskId, r.holder.taskId);
      const dl = detectDeadlock(taskId, r.holder.taskId);
      if (dl) {
        removeWaitEdges(taskId);
        return { ok: false, holder: r.holder, waitedMs: Date.now() - t0, deadlock: dl };
      }
    }
    if (Date.now() - t0 >= waitMs) {
      removeWaitEdges(taskId);
      return { ok: false, holder: r.holder, waitedMs: Date.now() - t0 };
    }
    await new Promise((res) => setTimeout(res, 250));
  }
}

/** Multi-resource transaction: acquire a SET of keys atomically-ish —
 *  sorted lexicographic order means cooperative tasks can never form a
 *  hold-and-wait cycle (classic lock ordering). If any key can't be
 *  acquired within the remaining budget, all already-held keys are
 *  released and the failure names the blocker. Caller must release every
 *  key in `acquired` when done. */
export async function acquireResourceLocks(
  keys: string[],
  taskId: string,
  agentId: string,
  waitMs = 15_000,
): Promise<{ ok: boolean; acquired: string[]; holder?: ResourceLock; waitedMs: number; deadlock?: DeadlockInfo }> {
  const unique = [...new Set(keys.filter(Boolean))].sort();
  const t0 = Date.now();
  const held: string[] = [];
  for (const key of unique) {
    const remaining = waitMs - (Date.now() - t0);
    if (remaining <= 0) {
      for (const k of held) releaseResourceLock(k, taskId);
      return { ok: false, acquired: [], waitedMs: Date.now() - t0 };
    }
    const r = await acquireResourceLock(key, taskId, agentId, remaining);
    if (!r.ok) {
      for (const k of held) releaseResourceLock(k, taskId);
      return { ok: false, acquired: [], holder: r.holder, waitedMs: Date.now() - t0, deadlock: r.deadlock };
    }
    held.push(key);
  }
  return { ok: true, acquired: held, waitedMs: Date.now() - t0 };
}

export function releaseResourceLock(key: string, taskId: string) {
  const l = locks.get(key);
  if (l && l.taskId === taskId) locks.delete(key);
}

/** Lease renewal: a live holder extends its TTL so a legitimately long
 *  operation never loses its lock mid-write. No-op for non-owners. */
export function renewResourceLock(key: string, taskId: string): boolean {
  const l = locks.get(key);
  if (!l || l.taskId !== taskId || Date.now() - l.ts >= LOCK_TTL_MS) return false;
  l.ts = Date.now();
  return true;
}

/** Explicit reclamation: drop every lock past its TTL. tryAcquire already
 *  sweeps lazily; this is for watchdogs/diagnostics that want it now. */
export function reclaimStaleResourceLocks(): number {
  const before = locks.size;
  sweep();
  return before - locks.size;
}

/** Snapshot for diagnostics/HUD. */
export function heldResourceLocks(): { key: string; taskId: string; agentId: string; ageMs: number }[] {
  sweep();
  const now = Date.now();
  return [...locks.entries()].map(([key, l]) => ({ key, taskId: l.taskId, agentId: l.agentId, ageMs: now - l.ts }));
}

/** Heartbeat: renew a held set on an interval so long operations keep
 *  their lease. Returns a stop function — always call it in finally. */
export function startLockHeartbeat(keys: string[], taskId: string, intervalMs = 30_000): () => void {
  const t = setInterval(() => { for (const k of keys) renewResourceLock(k, taskId); }, intervalMs);
  (t as any).unref?.();
  return () => clearInterval(t);
}

/** Wait-for graph snapshot: waiter taskId → holder taskIds. Empty edges
 *  are pruned. Used by diagnostics and deadlock forensics. */
export function resourceWaitGraph(): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [w, hs] of waitEdges) {
    const alive = [...hs].filter((h) => {
      // prune edges to holders that no longer hold anything live
      for (const l of locks.values()) if (l.taskId === h && live(l)) return true;
      return false;
    });
    if (alive.length) out[w] = alive;
  }
  return out;
}
