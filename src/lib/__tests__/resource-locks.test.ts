import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  tryAcquireResourceLock,
  acquireResourceLock,
  releaseResourceLock,
  heldResourceLocks,
} from '../cortex-agents/resource-locks';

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

  it('heldResourceLocks reports live holders for diagnostics', () => {
    tryAcquireResourceLock('file:/x/a.md', 't1', 'builder');
    const held = heldResourceLocks();
    expect(held.some((l) => l.key === 'file:/x/a.md' && l.taskId === 't1')).toBe(true);
    releaseResourceLock('file:/x/a.md', 't1');
    expect(heldResourceLocks().some((l) => l.key === 'file:/x/a.md')).toBe(false);
  });
});
