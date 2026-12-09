import { describe, it, expect, afterEach, vi } from 'vitest';

// Hermetic contention ledger: the live dev server writes real lock
// events into .cortex-runtime/lock-contention.json, and a burst in one
// UTC hour can normalize hourlyAvg enough to move the forecast peak
// outside the test's 180min assertion window. Point the ledger at a
// tmp file BEFORE any module import so seeds fully determine the
// hour-of-day profile. (vi.hoisted runs pre-import — no node imports.)
vi.hoisted(() => {
  process.env.CORTEX_LOCK_CONTENTION_FILE =
    `${process.env.TMPDIR || '/tmp'}/lock-contention-test-${Date.now()}-${Math.random().toString(36).slice(2)}.json`;
});

import { planTaskDispatch, fleetFocusSnapshot, forecastSaturation } from '../cortex-agents/fleet-scheduler';
import { registerFleetIntent, clearFleetIntent } from '../cortex-agents/fleet-intents';
import { recordLockEvent } from '../cortex-agents/resource-locks';
import { taskLockPriority } from '../cortex-agents/workers-shared';

const RUN = Date.now().toString(36);
const P = (n: string) => `/fsched-${RUN}/${n}.md`;

function task(paths: string[], extra: Record<string, unknown> = {}) {
  return { id: `t-${Math.random().toString(36).slice(2, 8)}`, kind: 'build', input: { files: paths, ...extra } };
}

/** Seed 2 days of hourly contention — even UTC hours heavy, odd light.
 *  A peak boundary then lands within ~2h at ANY wall-clock time. All
 *  timestamps are >24h old: they feed the durable hour buckets but
 *  never the live currentScore window. Idempotent — extra seeds only
 *  strengthen the same contrast. */
function seedEvenOddLedger() {
  const day = 86_400_000, hour = 3_600_000;
  const todayMidnight = Math.floor(Date.now() / day) * day;
  for (const back of [1, 2]) {
    for (let h = 0; h < 24; h++) {
      const ts = todayMidnight - back * day + h * hour;
      const n = h % 2 === 0 ? 15 : 1;
      for (let i = 0; i < n; i++) {
        recordLockEvent({ ts, type: 'waitfail', resource: `file:${P('seed')}`, taskId: `seed-${h}` });
      }
    }
  }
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

  it('predictive saturation: forecast sees the peak coming and shields interrupts early', () => {
    // Seed 2 days of hourly contention — even UTC hours heavy, odd
    // light. A peak boundary lands within ~2h at ANY wall-clock time.
    seedEvenOddLedger();
    // Two live intents lift the utilization/intent components so the
    // projected even-hour saturation crosses the 0.75 peak line.
    registerFleetIntent({ taskId: 'fcA', agentId: 'a', kind: 'k', summary: 's', paths: [`/fc-${RUN}-a.md`], priority: 1 });
    registerFleetIntent({ taskId: 'fcB', agentId: 'a', kind: 'k', summary: 's', paths: [`/fc-${RUN}-b.md`], priority: 1 });
    try {
      const fleet = { running: 4, capacity: 4, queued: 0 };
      const fc = forecastSaturation(fleet);
      expect(fc.in15m).toBeGreaterThanOrEqual(0);
      expect(fc.in15m).toBeLessThanOrEqual(1);
      expect(fc.peakEtaMin).not.toBeNull();
      expect(fc.peakEtaMin!).toBeLessThanOrEqual(180);
      // Odd hours are the learned troughs — the first calm window after
      // the coming even-hour crest is the next odd boundary: peak ETA
      // (≤120min) plus at most one hour boundary.
      expect(fc.postPeakTroughInMin).not.toBeNull();
      expect(fc.postPeakTroughInMin!).toBeLessThanOrEqual(190);
      // satNow ≈ 0.625 — below the reactive 0.7 threshold but inside the
      // forecast lead window → the interrupt is shielded EARLY.
      const plan = planTaskDispatch({ id: 'mf', kind: 'message_flush', input: {} }, fleet);
      expect(plan.delayMs).toBeGreaterThan(0);
      expect(plan.reasons).toContain('focus-forecast');
    } finally {
      clearFleetIntent('fcA');
      clearFleetIntent('fcB');
    }
  });

  it('forecast shift: non-critical file work is rescheduled past the predicted peak', () => {
    seedEvenOddLedger();
    // A low-priority file task must be moved to the post-peak trough —
    // reason 'forecast-shift' — while urgent work is exempt.
    registerFleetIntent({ taskId: 'fsA', agentId: 'a', kind: 'k', summary: 's', paths: [`/fs-${RUN}-a.md`], priority: 1 });
    registerFleetIntent({ taskId: 'fsB', agentId: 'a', kind: 'k', summary: 's', paths: [`/fs-${RUN}-b.md`], priority: 1 });
    try {
      const fleet = { running: 4, capacity: 4, queued: 0 };
      const low = planTaskDispatch(task([P('batch')], { priority: 'low' }), fleet);
      expect(low.reasons).toContain('forecast-shift');
      expect(low.delayMs).toBeGreaterThan(0);
      const urgent = planTaskDispatch(task([P('batch2')], { priority: 'urgent' }), fleet);
      expect(urgent.reasons).not.toContain('forecast-shift');
    } finally {
      clearFleetIntent('fsA');
      clearFleetIntent('fsB');
    }
  });

  it('deep work is the protected class — the fleet aligns around it, never moves it', () => {
    seedEvenOddLedger();
    // A priority-3 intent overlapping both declared paths would yield
    // AND forecast-shift an ordinary low-priority task — deepWork
    // exempts it from every scheduler branch.
    registerFleetIntent({
      taskId: 'dwHi', agentId: 'a', kind: 'doc', summary: 'h',
      paths: [P('a'), P('b')], priority: 3,
    });
    // Second intent lifts projected saturation over the peak line so
    // the forecast branch is actually exercised (matches the
    // forecast-shift test's two-intent setup).
    registerFleetIntent({
      taskId: 'dwLo', agentId: 'a', kind: 'k', summary: 's',
      paths: [P('lift')], priority: 1,
    });
    try {
      const fleet = { running: 4, capacity: 4, queued: 0 };
      const deep = planTaskDispatch(task([P('a'), P('b')], { priority: 'low', deepWork: true }), fleet);
      expect(deep.delayMs).toBe(0);
      expect(deep.reasons).toEqual([]);
      // Control: the identical task without the flag IS rescheduled.
      const plain = planTaskDispatch(task([P('c'), P('d')], { priority: 'low' }), fleet);
      expect(plain.delayMs).toBeGreaterThan(0);
      expect(plain.reasons.some((r) => r === 'forecast-shift' || r.startsWith('intent-yield:'))).toBe(true);
    } finally {
      clearFleetIntent('dwHi');
      clearFleetIntent('dwLo');
    }
  });

  it('deepWork floors lock priority at 2 so arbitration protects it', () => {
    expect(taskLockPriority({ input: { priority: 'low', deepWork: true } })).toBe(2);
    expect(taskLockPriority({ input: { priority: 'urgent', deepWork: true } })).toBe(3);
    expect(taskLockPriority({ input: { deep_work: true, priority: 'background' } })).toBe(2);
    expect(taskLockPriority({ input: { priority: 'low' } })).toBe(0);
  });

  it('fleetFocusSnapshot reports protect posture and the protected deep-work count', () => {
    for (let i = 0; i < 6; i++) {
      registerFleetIntent({ taskId: `fw${i}`, agentId: 'a', kind: 'k', summary: 's', paths: [`/fw-${RUN}-${i}.md`], priority: 1 });
    }
    try {
      const f = fleetFocusSnapshot({ running: 4, capacity: 4, queued: 3, deepWorkQueued: 2 });
      expect(f.saturation).toBeGreaterThanOrEqual(0.7);
      expect(f.posture).toBe('protect');
      expect(f.deepWorkQueued).toBe(2);
    } finally {
      for (let i = 0; i < 6; i++) clearFleetIntent(`fw${i}`);
    }
  });

  it('cross-team deep work: siblings yield to a live deep-work window on overlapping paths', () => {
    registerFleetIntent({
      taskId: 'dwX', agentId: 'other-agent', kind: 'build', summary: 'focus',
      paths: [P('a'), P('b')], priority: 2, deepWork: true,
    });
    try {
      // A high-priority sibling overlapping both paths routes around
      // the window — the fleet sees it, not just the owner's queue.
      const sib = planTaskDispatch(task([P('a'), P('b')], { priority: 'high' }));
      expect(sib.reasons.some((r) => r.startsWith('deep-work-yield:'))).toBe(true);
      expect(sib.delayMs).toBeGreaterThan(0);
      // Urgent work is exempt — emergencies still dispatch.
      const urg = planTaskDispatch(task([P('a'), P('b')], { priority: 'urgent' }));
      expect(urg.reasons.some((r) => r.startsWith('deep-work-yield:'))).toBe(false);
      // Non-overlapping work is untouched.
      const free = planTaskDispatch(task([P('x'), P('y')], { priority: 'high' }));
      expect(free.reasons.some((r) => r.startsWith('deep-work-yield:'))).toBe(false);
      // The deep-work task itself never yields to its own window.
      const self = planTaskDispatch(
        { id: 'dwX', kind: 'build', input: { files: [P('a'), P('b')], deepWork: true } },
      );
      expect(self.delayMs).toBe(0);
    } finally {
      clearFleetIntent('dwX');
    }
  });

  it('a live deep-work window flips fleet posture to protect', () => {
    registerFleetIntent({
      taskId: 'dwY', agentId: 'a', kind: 'build', summary: 's',
      paths: [P('d1')], priority: 2, deepWork: true,
    });
    try {
      const f = fleetFocusSnapshot({ running: 1, capacity: 4, queued: 0 });
      expect(f.deepWorkActive).toBe(1);
      expect(f.posture).toBe('protect');
    } finally {
      clearFleetIntent('dwY');
    }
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

  it('focus shield: housekeeping yields when the whole fleet is saturated', () => {
    // 6 live intents + full utilization + residual contention → sat ≈ 0.85.
    for (let i = 0; i < 6; i++) {
      registerFleetIntent({ taskId: `fu${i}`, agentId: 'a', kind: 'k', summary: 's', paths: [`/fu-${RUN}-${i}.md`], priority: 1 });
    }
    const fleet = { running: 4, capacity: 4, queued: 3 };
    const interrupt = planTaskDispatch({ id: 'm1', kind: 'message_flush', input: {} }, fleet);
    expect(interrupt.delayMs).toBeGreaterThan(0);
    expect(interrupt.reasons).toContain('focus-shield');
    // Deep work is never shielded — it IS the work being protected.
    const deep = planTaskDispatch(task([P('deep')]), fleet);
    expect(deep.reasons).not.toContain('focus-shield');
    for (let i = 0; i < 6; i++) clearFleetIntent(`fu${i}`);
  });

  it('no shield when the fleet is calm', () => {
    const plan = planTaskDispatch({ id: 'm2', kind: 'message_flush', input: {} }, { running: 1, capacity: 4, queued: 0 });
    expect(plan.delayMs).toBe(0);
  });

  it('fleetFocusSnapshot exposes the team energy level with components', () => {
    for (let i = 0; i < 6; i++) {
      registerFleetIntent({ taskId: `ff${i}`, agentId: 'a', kind: 'k', summary: 's', paths: [`/ff-${RUN}-${i}.md`], priority: 1 });
    }
    const f = fleetFocusSnapshot({ running: 4, capacity: 4, queued: 2 });
    expect(f.level).toBe('peak');
    expect(f.saturation).toBeGreaterThan(0.75);
    expect(f.liveIntents).toBeGreaterThanOrEqual(6);
    for (let i = 0; i < 6; i++) clearFleetIntent(`ff${i}`);
  });
});
