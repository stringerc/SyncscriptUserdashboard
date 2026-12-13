import { describe, it, expect, afterEach, vi } from 'vitest';

// Hermetic contention ledger — same isolation as resource-locks.test.ts.
vi.hoisted(() => {
  process.env.CORTEX_LOCK_CONTENTION_FILE =
    `${process.env.TMPDIR || '/tmp'}/lock-contention-stress-${Date.now()}-${Math.random().toString(36).slice(2)}.json`;
});

import {
  acquireResourceLocks, acquireSharedResourceLocks,
  releaseResourceLock, releaseSharedResourceLock,
  heldResourceLocks, resourceWaitGraph, pendingYieldRequests,
} from '../cortex-agents/resource-locks';
import { registerFleetIntent, clearFleetIntent } from '../cortex-agents/fleet-intents';

const RUN = Date.now().toString(36);
const F = (n: string) => `/stress-${RUN}/${n}.md`;
const K = (n: string) => `file:${F(n)}`;

/** Release everything a result acquired, both modes. */
function releaseAll(res: { acquired?: string[] }, shared: boolean, taskId: string) {
  for (const k of res.acquired || []) {
    if (shared) releaseSharedResourceLock(k, taskId); else releaseResourceLock(k, taskId);
  }
}

afterEach(() => {
  // Sweep any leaked leases — a failed assertion must never let a
  // 5-minute-TTL lock poison the next test.
  for (const l of heldResourceLocks()) {
    releaseResourceLock(l.key, l.taskId);
    releaseSharedResourceLock(l.key, l.taskId);
  }
  for (const id of ['blkA', 'blkB', 'hiW', 'loI']) clearFleetIntent(id);
});

describe('intent-gate stress — adversarial contention harness', () => {
  it('mixed-priority storm: every acquire settles, deferrals are honest, nothing deadlocks', { timeout: 90_000 }, async () => {
    // Two urgent intents blanket the pool: blkA owns f0-f2, blkB owns f3-f4.
    registerFleetIntent({ taskId: 'blkA', agentId: 'h', kind: 'doc', summary: 'urgent A', paths: [F('f0'), F('f1'), F('f2')], priority: 3 });
    registerFleetIntent({ taskId: 'blkB', agentId: 'h', kind: 'doc', summary: 'urgent B', paths: [F('f3'), F('f4')], priority: 3 });

    // 10 concurrent acquirers: 6 pairs fully inside a blocker blanket
    // (must defer), 2 pairs split across blankets (per-intent 2+ rule:
    // NOT blocked — each intent sees only 1 shared path), 2 touching a
    // single path + an outside file (not blocked).
    const jobs: { taskId: string; keys: string[]; shared: boolean }[] = [
      { taskId: 'w0', keys: [K('f0'), K('f1')], shared: false },
      { taskId: 'w1', keys: [K('f1'), K('f2')], shared: false },
      { taskId: 'w2', keys: [K('f0'), K('f2')], shared: false },
      { taskId: 'w3', keys: [K('f3'), K('f4')], shared: false },
      { taskId: 'w4', keys: [K('f0'), K('f1'), K('f2')], shared: true },
      { taskId: 'w5', keys: [K('f3'), K('f4')], shared: true },
      { taskId: 'w6', keys: [K('f0'), K('f3')], shared: false }, // split: 1+1, not blocked
      { taskId: 'w7', keys: [K('f1'), K('f4')], shared: false }, // split
      { taskId: 'w8', keys: [K('f0'), K('f9')], shared: false }, // single overlap
      { taskId: 'w9', keys: [K('f9'), K('f10')], shared: true }, // outside entirely
    ];

    // Release INSIDE each job — holders must drain as soon as they
    // acquire or waiters behind them starve on the 5min lock TTL.
    const results = await Promise.all(jobs.map(async (j) => {
      const r = await (j.shared
        ? acquireSharedResourceLocks(j.keys, j.taskId, 'agent', 1_800, 1)
        : acquireResourceLocks(j.keys, j.taskId, 'agent', 1_800, 1));
      releaseAll(r, j.shared, j.taskId);
      return r;
    }));

    // Every promise settled (Promise.all resolved — no hang).
    const deferred = results.filter((r) => r.intentConflict);
    const acquired = results.filter((r) => r.ok);
    const otherFails = results.filter((r) => !r.ok && !r.intentConflict);

    // The 6 blanket-covered acquirers must ALL defer honestly.
    expect(deferred.map((r) => r.intentConflict).length).toBe(6);
    // Split/single/outside acquirers are not intent-blocked.
    expect(deferred.every((r) => r.acquired.length === 0)).toBe(true);
    // Nothing else should hard-fail in an uncontended pool.
    expect(otherFails).toEqual([]);
    // The non-blocked four may acquire (w9 shared-read could queue
    // behind nothing — pool is free) — assert at least the outside pair.
    // Non-blocked jobs acquire once real-lock contention drains.
    expect(acquired.length).toBeGreaterThanOrEqual(3);

    // Gate actually waited, not instant-rejected.
    for (const r of deferred) expect(r.waitedMs).toBeGreaterThanOrEqual(1_000);

    // No locks leaked, no wait-for cycles, no pending yields.
    for (const [i, r] of results.entries()) if (r.ok) releaseAll(r, jobs[i].shared, jobs[i].taskId);
    expect(heldResourceLocks().filter((l) => l.taskId.startsWith('w'))).toEqual([]);
    expect(Object.keys(resourceWaitGraph())).toEqual([]);
    expect(pendingYieldRequests()).toEqual([]);

    // Intents drain → the same blocked acquire succeeds immediately.
    clearFleetIntent('blkA'); clearFleetIntent('blkB');
    const t0 = Date.now();
    const res = await acquireResourceLocks([K('f0'), K('f1')], 'w0', 'agent', 5_000, 1);
    expect(res.ok).toBe(true);
    expect(res.intentConflict).toBeUndefined();
    expect(Date.now() - t0).toBeLessThan(2_000);
    releaseAll(res, false, 'w0');
  });

  it('priority direction: a high-priority task is never gated by low-priority intents', { timeout: 30_000 }, async () => {
    // Low-priority intent blankets f0-f1; our task declares priority-3.
    registerFleetIntent({ taskId: 'loI', agentId: 'a', kind: 'doc', summary: 'low', paths: [F('f0'), F('f1')], priority: 1 });
    registerFleetIntent({ taskId: 'hiW', agentId: 'b', kind: 'doc', summary: 'high', paths: [F('f0'), F('f1')], priority: 3 });
    const t0 = Date.now();
    const res = await acquireResourceLocks([K('f0'), K('f1')], 'hiW', 'agent', 5_000, 3);
    // fleetIntentEffectivePriority('hiW')=3 > loI's 1 → not blocked.
    expect(res.ok).toBe(true);
    expect(res.intentConflict).toBeUndefined();
    expect(Date.now() - t0).toBeLessThan(2_000);
    releaseAll(res, false, 'hiW');
  });

  it('sustained pressure: repeated deferrals stay bounded and recover', { timeout: 60_000 }, async () => {
    registerFleetIntent({ taskId: 'blkA', agentId: 'h', kind: 'doc', summary: 'urgent', paths: [F('f0'), F('f1')], priority: 3 });
    // Three sequential attempts — each defers after its own budget.
    for (let i = 0; i < 3; i++) {
      const res = await acquireResourceLocks([K('f0'), K('f1')], `seq${i}`, 'agent', 1_000, 1);
      expect(res.ok).toBe(false);
      expect(res.intentConflict).toBeDefined();
    }
    // Deferred attempts never leaked locks.
    expect(heldResourceLocks().filter((l) => l.taskId.startsWith('seq'))).toEqual([]);
    clearFleetIntent('blkA');
    const res = await acquireResourceLocks([K('f0'), K('f1')], 'seq9', 'agent', 5_000, 1);
    expect(res.ok).toBe(true);
    releaseAll(res, false, 'seq9');
  });
});
