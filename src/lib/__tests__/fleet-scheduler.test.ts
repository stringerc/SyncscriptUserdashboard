import { describe, it, expect, afterEach } from 'vitest';
import { planTaskDispatch } from '../cortex-agents/fleet-scheduler';
import { registerFleetIntent, clearFleetIntent } from '../cortex-agents/fleet-intents';
import { recordLockEvent } from '../cortex-agents/resource-locks';

const RUN = Date.now().toString(36);
const P = (n: string) => `/fsched-${RUN}/${n}.md`;

function task(paths: string[], extra: Record<string, unknown> = {}) {
  return { id: `t-${Math.random().toString(36).slice(2, 8)}`, kind: 'build', input: { files: paths, ...extra } };
}

afterEach(() => {
  clearFleetIntent('schedHi');
  clearFleetIntent('schedLo');
});

describe('fleet-scheduler — proactive energy rescheduling', () => {
  it('pathless tasks are never deferred — contention cannot add interactive latency', () => {
    const plan = planTaskDispatch({ id: 'chat1', kind: 'chat', input: { instruction: 'hello' } });
    expect(plan.delayMs).toBe(0);
    expect(plan.reasons).toEqual([]);
  });

  it('yields to a higher-priority live intent overlapping 2+ declared paths', () => {
    registerFleetIntent({
      taskId: 'schedHi', agentId: 'a', kind: 'doc', summary: 'h',
      paths: [P('a'), P('b')], priority: 3,
    });
    const plan = planTaskDispatch(task([P('a'), P('b')]));
    expect(plan.delayMs).toBeGreaterThan(0);
    expect(plan.reasons.some((r) => r.startsWith('intent-yield:'))).toBe(true);
  });

  it('does not yield to equal-or-lower-priority intents', () => {
    registerFleetIntent({
      taskId: 'schedLo', agentId: 'a', kind: 'doc', summary: 'l',
      paths: [P('a'), P('b')], priority: 1,
    });
    const plan = planTaskDispatch(task([P('a'), P('b')], { priority: 'high' }));
    expect(plan.reasons.some((r) => r.startsWith('intent-yield:'))).toBe(false);
  });

  it('single-path overlap is not a predicted conflict', () => {
    registerFleetIntent({
      taskId: 'schedHi', agentId: 'a', kind: 'doc', summary: 'h',
      paths: [P('a'), P('z')], priority: 3,
    });
    const plan = planTaskDispatch(task([P('a'), P('b')])); // shares only P('a')
    expect(plan.reasons.some((r) => r.startsWith('intent-yield:'))).toBe(false);
  });

  it('learned contention shifts file work out of measured pressure', () => {
    // 15 waitfail events in the live window → currentScore ≈ 0.5 ≥
    // STAGGER_AT_SCORE. The hour-of-day ledger needs ≥2 days across
    // ≥4 hours before peak/trough hours exist, so this asserts the
    // live-pressure stagger path deterministically.
    for (let i = 0; i < 15; i++) {
      recordLockEvent({ ts: Date.now(), type: 'waitfail', resource: `file:${P('hot')}`, taskId: `hot${i}` });
    }
    const plan = planTaskDispatch(task([P('c')], { priority: 'low' }));
    expect(plan.delayMs).toBeGreaterThanOrEqual(1_000);
    expect(plan.reasons).toContain('contention-stagger');
  });
});
