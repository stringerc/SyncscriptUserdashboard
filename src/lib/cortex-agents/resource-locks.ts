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
 *  sequential steps). */
export async function acquireResourceLock(
  key: string,
  taskId: string,
  agentId: string,
  waitMs = 15_000,
): Promise<{ ok: boolean; holder?: ResourceLock; waitedMs: number }> {
  const t0 = Date.now();
  for (;;) {
    const r = tryAcquireResourceLock(key, taskId, agentId);
    if (r.ok) return { ...r, waitedMs: Date.now() - t0 };
    if (Date.now() - t0 >= waitMs) return { ok: false, holder: r.holder, waitedMs: Date.now() - t0 };
    await new Promise((res) => setTimeout(res, 250));
  }
}

export function releaseResourceLock(key: string, taskId: string) {
  const l = locks.get(key);
  if (l && l.taskId === taskId) locks.delete(key);
}

/** Snapshot for diagnostics/HUD. */
export function heldResourceLocks(): { key: string; taskId: string; agentId: string; ageMs: number }[] {
  sweep();
  const now = Date.now();
  return [...locks.entries()].map(([key, l]) => ({ key, taskId: l.taskId, agentId: l.agentId, ageMs: now - l.ts }));
}
