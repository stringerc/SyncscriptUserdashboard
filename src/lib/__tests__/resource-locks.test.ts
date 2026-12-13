import { describe, it, expect, vi, afterEach } from 'vitest';

// Hermetic contention ledger — test lock events must not pollute the
// live fleet's hour-of-day contention profile (and vice versa).
// (vi.hoisted runs pre-import — no node imports available inside.)
vi.hoisted(() => {
  process.env.CORTEX_LOCK_CONTENTION_FILE =
    `${process.env.TMPDIR || '/tmp'}/lock-contention-test-${Date.now()}-${Math.random().toString(36).slice(2)}.json`;
});

import {
  tryAcquireResourceLock,
  tryAcquireSharedResourceLock,
  acquireSharedResourceLock,
  acquireSharedResourceLocks,
  releaseSharedResourceLock,
  acquireResourceLock,
  acquireResourceLocks,
  releaseResourceLock,
  renewResourceLock,
  reclaimStaleResourceLocks,
  recordLockEvent,
  startLockHeartbeat,
  heldResourceLocks,
  resourceWaitGraph,
  lockTelemetry,
  predictLockDeadlock,
  learnedLockOrder,
  planResourceLockOrder,
  recordLearnedOrder,
  intentOrderingRisks,
} from '../cortex-agents/resource-locks';
import { registerFleetIntent, clearFleetIntent } from '../cortex-agents/fleet-intents';
import { taskLockPriority } from '../cortex-agents/workers-shared';

// Learned lock-order persists across runs (.cortex-runtime/lock-order.json)
// — deadlock-scenario tests must use run-unique keys or immunity from a
// previous run legitimately prevents the cycle they assert on.
const RUN = Date.now().toString(36);

afterEach(() => {
  vi.useRealTimers();
});

describe('resource-locks', () => {
  it('exclusive: second task is blocked while first holds', () => {
    const a = tryAcquireResourceLock('file:/x/a.md', 't1', 'builder');
    expect(a.ok).toBe(true);
    const b = tryAcquireResourceLock('file:/x/a.md', 't2', 'reviewer');
    expect(b.ok).toBe(false);
    expect(b.holder?.taskId).toBe('t1');
    // different resource is unaffected
    expect(tryAcquireResourceLock('file:/x/b.md', 't2', 'reviewer').ok).toBe(true);
    releaseResourceLock('file:/x/a.md', 't1');
    releaseResourceLock('file:/x/b.md', 't2');
  });

  it('re-entrant: same taskId can re-acquire its own lock', () => {
    tryAcquireResourceLock('file:/x/a.md', 't1', 'builder');
    expect(tryAcquireResourceLock('file:/x/a.md', 't1', 'builder').ok).toBe(true);
    releaseResourceLock('file:/x/a.md', 't1');
    // released — now another task can take it
    expect(tryAcquireResourceLock('file:/x/a.md', 't2', 'reviewer').ok).toBe(true);
    releaseResourceLock('file:/x/a.md', 't2');
  });

  it('release is owner-only: wrong taskId cannot free the lock', () => {
    tryAcquireResourceLock('file:/x/a.md', 't1', 'builder');
    releaseResourceLock('file:/x/a.md', 't2');
    expect(tryAcquireResourceLock('file:/x/a.md', 't3', 'reviewer').ok).toBe(false);
    releaseResourceLock('file:/x/a.md', 't1');
  });

  it('stale locks expire after TTL', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    tryAcquireResourceLock('file:/x/a.md', 't1', 'builder');
    vi.setSystemTime(new Date('2026-01-01T00:06:00Z')); // 6min > 5min TTL
    expect(tryAcquireResourceLock('file:/x/a.md', 't2', 'reviewer').ok).toBe(true);
    releaseResourceLock('file:/x/a.md', 't2');
  });

  it('acquireResourceLock waits for the holder to release', async () => {
    tryAcquireResourceLock('file:/x/a.md', 't1', 'builder');
    setTimeout(() => releaseResourceLock('file:/x/a.md', 't1'), 400);
    const r = await acquireResourceLock('file:/x/a.md', 't2', 'reviewer', 5_000);
    expect(r.ok).toBe(true);
    expect(r.waitedMs).toBeGreaterThanOrEqual(300);
    releaseResourceLock('file:/x/a.md', 't2');
  });

  it('acquireResourceLock fails honestly after waitMs', async () => {
    tryAcquireResourceLock('file:/x/a.md', 't1', 'builder');
    const r = await acquireResourceLock('file:/x/a.md', 't2', 'reviewer', 600);
    expect(r.ok).toBe(false);
    expect(r.holder?.taskId).toBe('t1');
    releaseResourceLock('file:/x/a.md', 't1');
  });

  it('deadlock: wait-for cycle aborts the newest waiter and names the cycle', async () => {
    // t1 holds A, t2 holds B; then t1 waits on B and t2 waits on A.
    // Run-unique keys: persisted learned order would legitimately
    // refuse the out-of-order acquire before a cycle could form.
    const A = `file:/x/a-${RUN}.md`, B = `file:/x/b-${RUN}.md`;
    tryAcquireResourceLock(A, 't1', 'builder');
    tryAcquireResourceLock(B, 't2', 'reviewer');
    const p1 = acquireResourceLock(B, 't1', 'builder', 10_000);
    const p2 = acquireResourceLock(A, 't2', 'reviewer', 10_000);
    // Release the held locks shortly after both wait-edges register — the
    // deadlock-aborted waiter returns immediately; the survivor then
    // acquires honestly instead of stalling to its timeout.
    setTimeout(() => {
      releaseResourceLock(A, 't1');
      releaseResourceLock(B, 't2');
    }, 800);
    const [r1, r2] = await Promise.all([p1, p2]);
    const deadlocked = [r1, r2].filter((r) => r.deadlock);
    expect(deadlocked.length).toBeGreaterThanOrEqual(1);
    const cycle = deadlocked[0].deadlock!.cycle;
    expect(cycle).toContain('t1');
    expect(cycle).toContain('t2');
    // At least one waiter is deadlock-aborted; any survivor resolves ok
    // once the held locks release — never a silent stall. (Both can abort
    // if they detect in the same poll window — still honest.)
    const aborted = [r1, r2].filter((r) => !r.ok && r.deadlock);
    expect(aborted.length).toBeGreaterThanOrEqual(1);
    for (const r of [r1, r2]) expect(r.ok === true || r.deadlock !== undefined).toBe(true);
    // Clean up: a surviving acquire may still hold a lock.
    releaseResourceLock(A, 't1');
    releaseResourceLock(A, 't2');
    releaseResourceLock(B, 't1');
    releaseResourceLock(B, 't2');
  });

  it('wait-for graph reports who is blocking whom', async () => {
    tryAcquireResourceLock('file:/x/a.md', 't1', 'builder');
    const p = acquireResourceLock('file:/x/a.md', 't2', 'reviewer', 2_000);
    await new Promise((r) => setTimeout(r, 400));
    const g = resourceWaitGraph();
    expect(g['t2']).toContain('t1');
    releaseResourceLock('file:/x/a.md', 't1');
    await p;
    expect(resourceWaitGraph()['t2']).toBeUndefined();
    releaseResourceLock('file:/x/a.md', 't2'); // p succeeded — t2 now holds it
  });

  it('multi-acquire: sorted set all held, caller releases each', async () => {
    const r = await acquireResourceLocks(['file:/x/b.md', 'file:/x/a.md', 'file:/x/a.md'], 't1', 'builder', 2_000);
    expect(r.ok).toBe(true);
    expect(r.acquired.sort()).toEqual(['file:/x/a.md', 'file:/x/b.md']);
    expect(tryAcquireResourceLock('file:/x/a.md', 't2', 'reviewer').ok).toBe(false);
    for (const k of r.acquired) releaseResourceLock(k, 't1');
    expect(tryAcquireResourceLock('file:/x/a.md', 't2', 'reviewer').ok).toBe(true);
    releaseResourceLock('file:/x/a.md', 't2');
  });

  it('multi-acquire: partial failure rolls back already-held keys', async () => {
    tryAcquireResourceLock('file:/x/b.md', 't2', 'reviewer'); // blocker
    const r = await acquireResourceLocks(['file:/x/a.md', 'file:/x/b.md'], 't1', 'builder', 600);
    expect(r.ok).toBe(false);
    expect(r.holder?.taskId).toBe('t2');
    // 'a' was acquired before 'b' failed — must have been rolled back.
    expect(tryAcquireResourceLock('file:/x/a.md', 't3', 'sentinel').ok).toBe(true);
    releaseResourceLock('file:/x/a.md', 't3');
    releaseResourceLock('file:/x/b.md', 't2');
  });

  it('multi-acquire: lock ordering serializes overlapping sets without deadlock', async () => {
    // t1 takes {A,B}; t2 wants {A,C} — sorted order means t2 waits on A
    // holding nothing, so no cycle can form.
    const r1 = await acquireResourceLocks(['file:/x/b.md', 'file:/x/a.md'], 't1', 'builder', 2_000);
    expect(r1.ok).toBe(true);
    const p2 = acquireResourceLocks(['file:/x/c.md', 'file:/x/a.md'], 't2', 'reviewer', 8_000);
    setTimeout(() => { for (const k of r1.acquired) releaseResourceLock(k, 't1'); }, 600);
    const r2 = await p2;
    expect(r2.ok).toBe(true);
    for (const k of r2.acquired) releaseResourceLock(k, 't2');
  });

  it('lease: renewal extends TTL so long holds survive', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    tryAcquireResourceLock('file:/x/a.md', 't1', 'builder');
    vi.setSystemTime(new Date('2026-01-01T00:04:00Z')); // 4min in
    expect(renewResourceLock('file:/x/a.md', 't1')).toBe(true);
    vi.setSystemTime(new Date('2026-01-01T00:07:00Z')); // 3min post-renew < 5min TTL
    expect(tryAcquireResourceLock('file:/x/a.md', 't2', 'reviewer').ok).toBe(false);
    vi.setSystemTime(new Date('2026-01-01T00:09:30Z')); // now >5min since renew
    expect(tryAcquireResourceLock('file:/x/a.md', 't2', 'reviewer').ok).toBe(true);
    releaseResourceLock('file:/x/a.md', 't2');
  });

  it('lease: renewal is owner-only and refuses expired locks', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    tryAcquireResourceLock('file:/x/a.md', 't1', 'builder');
    expect(renewResourceLock('file:/x/a.md', 't2')).toBe(false); // not owner
    vi.setSystemTime(new Date('2026-01-01T00:06:00Z')); // expired
    expect(renewResourceLock('file:/x/a.md', 't1')).toBe(false); // too late
    expect(tryAcquireResourceLock('file:/x/a.md', 't2', 'reviewer').ok).toBe(true);
    releaseResourceLock('file:/x/a.md', 't2');
  });

  it('reclaim: explicit sweep drops stale locks and reports count', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    tryAcquireResourceLock('file:/x/a.md', 't1', 'builder');
    tryAcquireResourceLock('file:/x/b.md', 't2', 'reviewer');
    vi.setSystemTime(new Date('2026-01-01T00:06:00Z'));
    expect(reclaimStaleResourceLocks()).toBe(2);
    expect(heldResourceLocks()).toEqual([]);
    tryAcquireResourceLock('file:/x/c.md', 't3', 'sentinel'); // fresh lock survives
    expect(heldResourceLocks().map((l) => l.key)).toEqual(['file:/x/c.md']);
    releaseResourceLock('file:/x/c.md', 't3');
  });

  it('heartbeat: interval renews held locks until stopped', async () => {
    vi.useFakeTimers();
    tryAcquireResourceLock('file:/x/a.md', 't1', 'builder');
    const stop = startLockHeartbeat(['file:/x/a.md'], 't1', 1_000);
    await vi.advanceTimersByTimeAsync(240_000); // 4min — heartbeat kept lease fresh
    expect(tryAcquireResourceLock('file:/x/a.md', 't2', 'reviewer').ok).toBe(false);
    stop();
    await vi.advanceTimersByTimeAsync(400_000); // 6min16s post-stop — lease expires
    expect(tryAcquireResourceLock('file:/x/a.md', 't2', 'reviewer').ok).toBe(true);
    releaseResourceLock('file:/x/a.md', 't2');
  });

  it('telemetry: aggregates transitions into per-resource contention stats', async () => {
    const K = 'file:/telemetry/hot.md';
    tryAcquireResourceLock(K, 'holder', 'builder'); // sync — no telemetry by design
    const fail = await acquireResourceLock(K, 'waiter', 'reviewer', 500);
    expect(fail.ok).toBe(false);
    releaseResourceLock(K, 'holder');
    const ok = await acquireResourceLock(K, 'waiter', 'reviewer', 2_000);
    expect(ok.ok).toBe(true);
    renewResourceLock(K, 'waiter');
    releaseResourceLock(K, 'waiter');

    const t = lockTelemetry();
    expect(t.acquired).toBeGreaterThanOrEqual(1);
    expect(t.waitfails).toBeGreaterThanOrEqual(1);
    expect(t.releases).toBeGreaterThanOrEqual(2);
    expect(t.renewals).toBeGreaterThanOrEqual(1);
    const res = t.resources.find((r) => r.resource === K);
    expect(res).toBeDefined();
    expect(res!.acquires).toBeGreaterThanOrEqual(1);
    expect(res!.contentionWaits).toBeGreaterThanOrEqual(1);
    expect(res!.p99WaitMs).toBeGreaterThanOrEqual(res!.p50WaitMs);
    expect(t.topContention.length).toBeGreaterThan(0);
  });

  it('telemetry: deadlock and reclaim events are counted', async () => {
    const A = `file:/telemetry/dl-a-${RUN}.md`;
    const B = `file:/telemetry/dl-b-${RUN}.md`;
    tryAcquireResourceLock(A, 't1', 'builder');
    tryAcquireResourceLock(B, 't2', 'reviewer');
    const p1 = acquireResourceLock(B, 't1', 'builder', 10_000);
    const p2 = acquireResourceLock(A, 't2', 'reviewer', 10_000);
    setTimeout(() => {
      releaseResourceLock(A, 't1');
      releaseResourceLock(A, 't2');
      releaseResourceLock(B, 't1');
      releaseResourceLock(B, 't2');
    }, 800);
    await Promise.all([p1, p2]);
    const t = lockTelemetry();
    expect(t.deadlocks).toBeGreaterThanOrEqual(1);
  });

  it('adaptive: hot resources get short leases, quiet ones keep the base TTL', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-02-01T00:00:00Z'));
    const HOT = 'file:/adapt/hot.md';
    const QUIET = 'file:/adapt/quiet.md';
    // Plant contention: 3 waitfails with 15s waits → hot → 60s lease.
    for (let i = 0; i < 3; i++) {
      recordLockEvent({ ts: Date.now(), type: 'waitfail', resource: HOT, taskId: `w${i}`, durationMs: 15_000 });
    }
    tryAcquireResourceLock(HOT, 't1', 'builder');
    tryAcquireResourceLock(QUIET, 't2', 'reviewer');
    vi.setSystemTime(new Date('2026-02-01T00:01:30Z')); // 90s later
    // Hot lease (60s) expired; quiet lease (300s) still live.
    expect(tryAcquireResourceLock(HOT, 't3', 'sentinel').ok).toBe(true);
    expect(tryAcquireResourceLock(QUIET, 't4', 'sentinel').ok).toBe(false);
    releaseResourceLock(HOT, 't3');
    releaseResourceLock(QUIET, 't2');
  });

  it('rw: shared readers coexist', () => {
    expect(tryAcquireSharedResourceLock('file:/rw/a.md', 'r1', 'builder').ok).toBe(true);
    expect(tryAcquireSharedResourceLock('file:/rw/a.md', 'r2', 'reviewer').ok).toBe(true);
    releaseSharedResourceLock('file:/rw/a.md', 'r1');
    releaseSharedResourceLock('file:/rw/a.md', 'r2');
  });

  it('rw: writer waits for readers to drain, then proceeds', async () => {
    tryAcquireSharedResourceLock('file:/rw/b.md', 'r1', 'builder');
    tryAcquireSharedResourceLock('file:/rw/b.md', 'r2', 'reviewer');
    expect(tryAcquireResourceLock('file:/rw/b.md', 'w1', 'sentinel').ok).toBe(false);
    const p = acquireResourceLock('file:/rw/b.md', 'w1', 'sentinel', 5_000);
    setTimeout(() => {
      releaseSharedResourceLock('file:/rw/b.md', 'r1');
      releaseSharedResourceLock('file:/rw/b.md', 'r2');
    }, 500);
    const r = await p;
    expect(r.ok).toBe(true);
    releaseResourceLock('file:/rw/b.md', 'w1');
  });

  it('rw: writer preference — queued writer blocks new readers', async () => {
    tryAcquireSharedResourceLock('file:/rw/c.md', 'r1', 'builder'); // reader holds
    const wp = acquireResourceLock('file:/rw/c.md', 'w1', 'sentinel', 5_000); // writer queues
    await new Promise((r) => setTimeout(r, 400)); // let writer register as waiter
    // New reader must NOT barge in front of the queued writer.
    expect(tryAcquireSharedResourceLock('file:/rw/c.md', 'r2', 'reviewer').ok).toBe(false);
    releaseSharedResourceLock('file:/rw/c.md', 'r1');
    const wr = await wp;
    expect(wr.ok).toBe(true);
    releaseResourceLock('file:/rw/c.md', 'w1');
    // After writer drains, readers flow again.
    expect(tryAcquireSharedResourceLock('file:/rw/c.md', 'r2', 'reviewer').ok).toBe(true);
    releaseSharedResourceLock('file:/rw/c.md', 'r2');
  });

  it('rw: no upgrades — read holder cannot take the write lease', () => {
    tryAcquireSharedResourceLock('file:/rw/d.md', 't1', 'builder');
    const w = tryAcquireResourceLock('file:/rw/d.md', 't1', 'builder');
    expect(w.ok).toBe(false); // own read lease blocks the upgrade
    releaseSharedResourceLock('file:/rw/d.md', 't1');
    expect(tryAcquireResourceLock('file:/rw/d.md', 't1', 'builder').ok).toBe(true);
    releaseResourceLock('file:/rw/d.md', 't1');
  });

  it('rw: heldResourceLocks tags read vs write mode', () => {
    tryAcquireSharedResourceLock('file:/rw/e.md', 'r1', 'builder');
    tryAcquireResourceLock('file:/rw/f.md', 'w1', 'sentinel');
    const held = heldResourceLocks();
    expect(held.find((l) => l.key === 'file:/rw/e.md')?.mode).toBe('read');
    expect(held.find((l) => l.key === 'file:/rw/f.md')?.mode).toBe('write');
    releaseSharedResourceLock('file:/rw/e.md', 'r1');
    releaseResourceLock('file:/rw/f.md', 'w1');
  });

  it('heldResourceLocks reports live holders for diagnostics', () => {
    tryAcquireResourceLock('file:/x/a.md', 't1', 'builder');
    const held = heldResourceLocks();
    expect(held.some((l) => l.key === 'file:/x/a.md' && l.taskId === 't1')).toBe(true);
    releaseResourceLock('file:/x/a.md', 't1');
    expect(heldResourceLocks().some((l) => l.key === 'file:/x/a.md')).toBe(false);
  });

  it('priority: urgent writer queued behind readers beats a later normal writer', async () => {
    const key = 'file:/prio/a.md';
    tryAcquireSharedResourceLock(key, 'reader', 'builder');
    // urgent writer queues (blocked by the reader); normal writer queues too
    const urgentP = acquireResourceLock(key, 'urgent-task', 'builder', 3_000, 3);
    await new Promise((r) => setTimeout(r, 50)); // let it register as waiter
    const normalP = acquireResourceLock(key, 'normal-task', 'builder', 800, 1);
    releaseSharedResourceLock(key, 'reader');
    const urgent = await urgentP;
    expect(urgent.ok).toBe(true); // won the drain race via priority
    const normal = await normalP;
    expect(normal.ok).toBe(false); // timed out while urgent held — no cut-in
    releaseResourceLock(key, 'urgent-task');
  });

  it('priority: urgent reader barges a queued normal writer; equal priority queues', async () => {
    const key = 'file:/prio/b.md';
    tryAcquireResourceLock(key, 'holder', 'builder');
    // normal writer queues behind the held write lock
    const writerP = acquireResourceLock(key, 'queued-writer', 'builder', 1_200, 1);
    await new Promise((r) => setTimeout(r, 50));
    // still blocked by the held writer regardless of reader priority
    expect(tryAcquireSharedResourceLock(key, 'urgent-reader', 'builder', 3).ok).toBe(false);
    releaseResourceLock(key, 'holder');
    // now the queued normal writer is the only writer waiter — urgent
    // reader (3) outranks it (1) and barges in
    expect(tryAcquireSharedResourceLock(key, 'urgent-reader', 'builder', 3).ok).toBe(true);
    // equal-priority reader still queues behind the waiting writer
    expect(tryAcquireSharedResourceLock(key, 'normal-reader', 'builder', 1).ok).toBe(false);
    releaseSharedResourceLock(key, 'urgent-reader');
    const writer = await writerP;
    expect(writer.ok).toBe(true); // proceeds once the barging reader releases
    releaseResourceLock(key, 'queued-writer');
  });

  it('predictive deadlock: multi-key acquire sees the cycle before taking any lock', async () => {
    const k1 = 'file:/pred/k1.md', k2 = 'file:/pred/k2.md', k3 = 'file:/pred/k3.md';
    // We hold k3; task A holds k1 and is waiting on k3 (edge A→us exists).
    tryAcquireResourceLock(k3, 'us', 'builder');
    tryAcquireResourceLock(k1, 'A', 'builder');
    const aWait = acquireResourceLock(k3, 'A', 'builder', 3_000);
    await new Promise((r) => setTimeout(r, 50)); // let A register its wait edge
    // Acquiring {k1,k2} would make us wait on A — who waits on us. Predict it.
    const dl = predictLockDeadlock([{ key: k1, mode: 'write' }, { key: k2, mode: 'write' }], 'us', 'builder', 1);
    expect(dl).not.toBeNull();
    expect(dl!.cycle).toContain('us');
    expect(dl!.cycle).toContain('A');
    // The transaction API refuses up front — no partial acquisition.
    const tx = await acquireResourceLocks([k1, k2], 'us', 'builder', 500);
    expect(tx.ok).toBe(false);
    expect(tx.deadlock).not.toBeNull();
    expect(tx.acquired).toEqual([]);
    // Cleanup: release k3 → A proceeds → release A's locks.
    releaseResourceLock(k3, 'us');
    const aRes = await aWait;
    expect(aRes.ok).toBe(true);
    releaseResourceLock(k3, 'A');
    releaseResourceLock(k1, 'A');
  });

  it('predictive deadlock: clean wait sets predict no cycle', () => {
    const k1 = 'file:/pred2/k1.md', k2 = 'file:/pred2/k2.md';
    tryAcquireResourceLock(k1, 'holder', 'builder');
    const dl = predictLockDeadlock([{ key: k1, mode: 'write' }, { key: k2, mode: 'write' }], 'us', 'builder', 1);
    expect(dl).toBeNull(); // holder waits on nothing — no cycle possible
    releaseResourceLock(k1, 'holder');
  });

  it('priority: taskLockPriority maps dispatch priority to 0-3', () => {
    expect(taskLockPriority({ input: { priority: 'urgent' } })).toBe(3);
    expect(taskLockPriority({ input: { priority: 'high' } })).toBe(2);
    expect(taskLockPriority({ input: {} })).toBe(1);
    expect(taskLockPriority({ input: { priority: 'low' } })).toBe(0);
    expect(taskLockPriority({ input: { urgent: true } })).toBe(3);
    expect(taskLockPriority(undefined)).toBe(1);
  });

  it('deadlock arbitration: lowest-priority cycle member yields, others proceed', { timeout: 20_000 }, async () => {
    // taskB holds k2 at priority 3; taskA's transaction holds k1 and
    // waits k2 at priority 1; taskB then waits k1 — cycle taskA↔taskB.
    // Arbitration must pick taskA (priority 1) as yield victim: its
    // transaction aborts, releases k1, and taskB proceeds on its own.
    const k1 = `file:/arb1-${RUN}/k1.md`, k2 = `file:/arb1-${RUN}/k2.md`;
    const bHold = await acquireResourceLock(k2, 'taskB', 'agentB', 2_000, 3);
    expect(bHold.ok).toBe(true);
    const aTx = acquireResourceLocks([k1, k2], 'taskA', 'agentA', 3_000, 1);
    await new Promise((r) => setTimeout(r, 400)); // let taskA take k1 first
    const bWait = acquireResourceLock(k1, 'taskB', 'agentB', 8_000, 3);
    const [aRes, bRes] = await Promise.all([aTx, bWait]);
    expect(bRes.ok).toBe(true);
    expect(aRes.ok).toBe(false);
    expect(aRes.deadlock?.cycle).toEqual(expect.arrayContaining(['taskA', 'taskB']));
    releaseResourceLock(k2, 'taskB');
    releaseResourceLock(k1, 'taskA');
    releaseResourceLock(k2, 'taskA');
  });

  it('automatic healing: yielded transaction retries reordered and succeeds silently', { timeout: 20_000 }, async () => {
    // Same ABBA cycle, but taskB frees its holds once it wins k1 —
    // taskA's heal-retry must complete the transaction with ok:true and
    // NO deadlock surfaced to the caller.
    const k1 = `file:/heal1-${RUN}/k1.md`, k2 = `file:/heal1-${RUN}/k2.md`;
    const bHold = await acquireResourceLock(k2, 'taskB3', 'agentB', 2_000, 3);
    expect(bHold.ok).toBe(true);
    const aTx = acquireResourceLocks([k1, k2], 'taskA3', 'agentA', 6_000, 1);
    await new Promise((r) => setTimeout(r, 400));
    const bRes = await acquireResourceLock(k1, 'taskB3', 'agentB', 8_000, 3);
    expect(bRes.ok).toBe(true);
    // taskB3 now holds k1+k2 — release both so taskA3's heal attempt lands.
    releaseResourceLock(k1, 'taskB3');
    releaseResourceLock(k2, 'taskB3');
    const aRes = await aTx;
    expect(aRes.ok).toBe(true);
    expect(aRes.deadlock).toBeUndefined();
    releaseResourceLock(k1, 'taskA3');
    releaseResourceLock(k2, 'taskA3');
  });

  it('shared batch acquire: readers coexist across multi-key transactions', async () => {
    const k1 = 'file:/shr1/a.md', k2 = 'file:/shr1/b.md';
    const [r1, r2] = await Promise.all([
      acquireSharedResourceLocks([k1, k2], 'rd1', 'agent', 2_000, 1),
      acquireSharedResourceLocks([k1, k2], 'rd2', 'agent', 2_000, 1),
    ]);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(r1.acquired.sort()).toEqual([k1, k2].sort());
    for (const k of [k1, k2]) { releaseSharedResourceLock(k, 'rd1'); releaseSharedResourceLock(k, 'rd2'); }
  });

  it('deadlock arbitration: caller yields when it is the lowest priority', { timeout: 20_000 }, async () => {
    // Same ABBA shape, priorities flipped: taskB (priority 1) waits on
    // taskA's transaction (priority 3). taskB must yield — as caller or
    // via flag — then taskA completes once taskB's held k2 is freed.
    const k1 = `file:/arb2-${RUN}/k1.md`, k2 = `file:/arb2-${RUN}/k2.md`;
    const bHold = await acquireResourceLock(k2, 'taskB2', 'agentB', 2_000, 1);
    expect(bHold.ok).toBe(true);
    const aTx = acquireResourceLocks([k1, k2], 'taskA2', 'agentA', 8_000, 3);
    await new Promise((r) => setTimeout(r, 400));
    const bRes = await acquireResourceLock(k1, 'taskB2', 'agentB', 8_000, 1);
    expect(bRes.ok).toBe(false);
    expect(bRes.deadlock).toBeDefined();
    // taskB2 still holds k2 from its first acquire — free it so taskA2's
    // transaction can finish.
    releaseResourceLock(k2, 'taskB2');
    const aRes = await aTx;
    expect(aRes.ok).toBe(true);
    releaseResourceLock(k1, 'taskA2');
    releaseResourceLock(k2, 'taskA2');
  });

  it('deadlock immunity: healed cycle permanently learns the safe key order', { timeout: 20_000 }, async () => {
    // Same ABBA yield as the arbitration test, unique keys. Victim
    // taskA4 waits k2 while holding k1 → the fleet must learn
    // "k2 before k1" and planResourceLockOrder must honor it even
    // though k1 sorts first lexicographically.
    const k1 = `file:/imm1-${RUN}/k1.md`, k2 = `file:/imm1-${RUN}/k2.md`;
    const bHold = await acquireResourceLock(k2, 'taskB4', 'agentB', 2_000, 3);
    expect(bHold.ok).toBe(true);
    const aTx = acquireResourceLocks([k1, k2], 'taskA4', 'agentA', 3_000, 1);
    await new Promise((r) => setTimeout(r, 400));
    const bRes = await acquireResourceLock(k1, 'taskB4', 'agentB', 8_000, 3);
    expect(bRes.ok).toBe(true);
    const aRes = await aTx;
    expect(aRes.ok).toBe(false);
    const learned = learnedLockOrder().filter((e) => e.before === k2 && e.after === k1);
    expect(learned.length).toBe(1);
    expect(planResourceLockOrder([k1, k2])).toEqual([k2, k1]);
    // Unrelated keys keep lexicographic order — immunity is surgical.
    expect(planResourceLockOrder(['file:/imm1/z.md', 'file:/imm1/a.md'])).toEqual(['file:/imm1/a.md', 'file:/imm1/z.md']);
    releaseResourceLock(k1, 'taskB4');
    releaseResourceLock(k2, 'taskB4');
    releaseResourceLock(k1, 'taskA4');
    releaseResourceLock(k2, 'taskA4');
  });

  it('self-tuning gate: order conflict weakens the weakest learned edge and proceeds', { timeout: 20_000 }, async () => {
    // A→B, B→C, C→A is a cycle no ordering can satisfy. The gate must
    // NOT reject forever: it weakens the least-supported edge on the
    // learned cycle, re-plans, and lets the transaction through — the
    // fleet permanently adjusts its canonical memory.
    const a = `file:/gate1-${RUN}/a.md`, b = `file:/gate1-${RUN}/b.md`, c = `file:/gate1-${RUN}/c.md`;
    recordLearnedOrder(a, b);
    recordLearnedOrder(b, c);
    recordLearnedOrder(c, a);
    const res = await acquireResourceLocks([a, b, c], 'gateT', 'agent', 2_000, 1);
    expect(res.ok).toBe(true);
    expect(res.acquired.sort()).toEqual([a, b, c].sort());
    // The learned graph lost at least one edge — memory self-corrected.
    const remaining = learnedLockOrder().filter((e) => [a, b, c].includes(e.before) && [a, b, c].includes(e.after));
    expect(remaining.length).toBeLessThan(3);
    for (const k of res.acquired) releaseResourceLock(k, 'gateT');
    const sres = await acquireSharedResourceLocks([a, b, c], 'gateT2', 'agent', 2_000, 1);
    expect(sres.ok).toBe(true);
    for (const k of sres.acquired) releaseSharedResourceLock(k, 'gateT2');
  });

  it('sequential order gate: well-validated learned rule refuses out-of-order acquire', { timeout: 20_000 }, async () => {
    // Learned: k before h, observed twice = enforced. Holding h while
    // asking for k is the hold-and-wait pattern — refuse honestly.
    const k = `file:/seq-${RUN}/k.md`, h = `file:/seq-${RUN}/h.md`;
    recordLearnedOrder(k, h);
    recordLearnedOrder(k, h);
    expect(tryAcquireResourceLock(h, 'seqT', 'agent').ok).toBe(true);
    const r = await acquireResourceLock(k, 'seqT', 'agent', 1_000, 1);
    expect(r.ok).toBe(false);
    expect(r.orderConflict).toEqual([k, h]);
    releaseResourceLock(h, 'seqT');
    // Enforcement is about holds, not keys — once h is free, k acquires.
    const r2 = await acquireResourceLock(k, 'seqT', 'agent', 1_000, 1);
    expect(r2.ok).toBe(true);
    releaseResourceLock(k, 'seqT');
  });

  it('sequential order gate: single-observation rules stay advisory', { timeout: 20_000 }, async () => {
    const k = `file:/seq1-${RUN}/k.md`, h = `file:/seq1-${RUN}/h.md`;
    recordLearnedOrder(k, h); // weight 1 — below the enforcement threshold
    tryAcquireResourceLock(h, 'seqT2', 'agent');
    const r = await acquireResourceLock(k, 'seqT2', 'agent', 1_000, 1);
    expect(r.ok).toBe(true);
    releaseResourceLock(h, 'seqT2');
    releaseResourceLock(k, 'seqT2');
  });

  it('intent ordering risks: overlapping live intents surface as predicted conflicts', () => {
    registerFleetIntent({ taskId: 'irA', agentId: 'a', kind: 'doc', summary: 'a', paths: ['/w/x.md', '/w/y.md'], priority: 1 });
    registerFleetIntent({ taskId: 'irB', agentId: 'b', kind: 'doc', summary: 'b', paths: ['/w/x.md', '/w/y.md', '/w/z.md'], priority: 3 });
    registerFleetIntent({ taskId: 'irC', agentId: 'c', kind: 'doc', summary: 'c', paths: ['/w/other.md'], priority: 1 });
    const risks = intentOrderingRisks().filter((r) => r.taskA === 'irA' || r.taskB === 'irA' || r.taskA === 'irB' || r.taskB === 'irB');
    expect(risks.length).toBe(1);
    expect(risks[0].sharedPaths.sort()).toEqual(['/w/x.md', '/w/y.md']);
    expect(risks[0].priorityB).toBe(3);
    clearFleetIntent('irA');
    clearFleetIntent('irB');
    clearFleetIntent('irC');
  });

  it('intent reschedule: gate timeout defers instead of proceeding into the predicted collision', { timeout: 20_000 }, async () => {
    // A priority-3 intent declares both files we're about to lock. Our
    // priority-1 transaction waits out the predicted conflict BEFORE
    // requesting any lock — and when the 8s-budgeted gate expires with
    // the urgent intent STILL live, the acquire defers honestly
    // (ok:false + intentConflict) rather than racing into the collision.
    // The worker's retry/deferred-step path is the prevention outcome.
    const k1 = `file:/rs-${RUN}/a.md`, k2 = `file:/rs-${RUN}/b.md`;
    const p1 = k1.replace(/^file:/, ''), p2 = k2.replace(/^file:/, '');
    registerFleetIntent({ taskId: 'hiT', agentId: 'h', kind: 'doc', summary: 'h', paths: [p1, p2], priority: 3 });
    const t0 = Date.now();
    const res = await acquireResourceLocks([k1, k2], 'lowT', 'agent', 1_500, 1);
    expect(res.ok).toBe(false);
    expect(res.intentConflict).toEqual([...new Set([k1, k2])].sort());
    expect(res.acquired).toEqual([]);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(1_000); // deferred the full gate budget
    // No lock was ever requested — prevention, not contention.
    expect(heldResourceLocks().filter((l) => l.taskId === 'lowT')).toEqual([]);
    clearFleetIntent('hiT');
    const t1 = Date.now();
    const res2 = await acquireResourceLocks([k1, k2], 'lowT', 'agent', 1_500, 1);
    expect(res2.ok).toBe(true);
    expect(Date.now() - t1).toBeLessThan(1_000);
    for (const k of res2.acquired) releaseResourceLock(k, 'lowT');
  });

  it('intent gate: shared-read acquires defer on the same predicted conflict', { timeout: 20_000 }, async () => {
    const k1 = `file:/rs-${RUN}/c.md`, k2 = `file:/rs-${RUN}/d.md`;
    const p1 = k1.replace(/^file:/, ''), p2 = k2.replace(/^file:/, '');
    registerFleetIntent({ taskId: 'hiS', agentId: 'h', kind: 'doc', summary: 'h', paths: [p1, p2], priority: 3 });
    const res = await acquireSharedResourceLocks([k1, k2], 'lowS', 'agent', 1_200, 1);
    expect(res.ok).toBe(false);
    expect(res.intentConflict).toEqual([...new Set([k1, k2])].sort());
    clearFleetIntent('hiS');
  });
});
