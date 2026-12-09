import { describe, it, expect, beforeEach } from 'vitest';
import os from 'node:os';
import path from 'node:path';

// The outcomes file path is fixed at module load — point it at a tmp
// file BEFORE importing the module under test.
process.env.CORTEX_FLEET_OUTCOMES_FILE = path.join(
  os.tmpdir(), `fleet-outcomes-test-${Date.now()}-${Math.random().toString(36).slice(2)}.json`,
);

const {
  observeProtectCycle, protectCycleActive, noteTaskStarted, noteTaskCompleted,
  noteScheduleDeferral, adaptiveThresholds, fleetRhythm,
  _resetFleetOutcomesForTest, _injectCycleForTest,
} = await import('../cortex-agents/fleet-outcomes');

const settled = (over: Record<string, unknown> = {}) => ({
  startedAt: Date.now() - 120_000,
  endedAt: Date.now(),
  deepWorkQueued: 2,
  deepWorkCompleted: 1,
  contextSwitches: 0,
  deferrals: 3,
  ...over,
});

beforeEach(() => _resetFleetOutcomesForTest());

describe('fleet-outcomes — closed-loop protect cycles', () => {
  it('opens a cycle on protect posture and closes it on normal', () => {
    expect(protectCycleActive()).toBe(false);
    observeProtectCycle(true, 2);
    expect(protectCycleActive()).toBe(true);
    observeProtectCycle(false, 0);
    expect(protectCycleActive()).toBe(false);
    const r = fleetRhythm();
    expect(r.cycles).toBe(1);
    expect(r.active).toBe(false);
  });

  it('counts context switches, deep-work completions, and deferrals inside the window', () => {
    observeProtectCycle(true, 2);
    noteTaskStarted(false); // interrupt dispatched during crest = switch
    noteTaskStarted(false);
    noteTaskStarted(true);  // deep work starting is NOT a switch
    noteTaskCompleted(true); // deep work landing = the outcome signal
    noteTaskCompleted(false); // non-deep completion doesn't count
    noteScheduleDeferral();
    observeProtectCycle(false, 0);
    const last = fleetRhythm().lastCycle;
    expect(last).not.toBeNull();
    expect(last!.deepWorkQueued).toBe(2);
    expect(last!.contextSwitches).toBe(2);
    expect(last!.deepWorkCompleted).toBe(1);
    expect(last!.deferrals).toBe(1);
  });

  it('events outside a protect window are ignored', () => {
    noteTaskStarted(false);
    noteTaskCompleted(true);
    noteScheduleDeferral();
    const r = fleetRhythm();
    expect(r.cycles).toBe(0);
    expect(r.avgContextSwitches).toBeNull();
  });

  it('adapts thresholds tighter when interrupts leak through protect windows', () => {
    const before = adaptiveThresholds();
    expect(before.focusThreshold).toBe(0.7);
    expect(before.forecastLeadMin).toBe(180);
    // 5 settled cycles, each with 3 context switches — the shield is
    // failing, so the fleet should protect sooner and wider.
    for (let i = 0; i < 5; i++) _injectCycleForTest(settled({ contextSwitches: 3, deepWorkCompleted: 0 }));
    const after = adaptiveThresholds();
    expect(after.focusThreshold).toBeLessThan(before.focusThreshold);
    expect(after.forecastLeadMin).toBeGreaterThan(before.forecastLeadMin);
    expect(fleetRhythm().adapting).toBe(true);
  });

  it('relaxes thresholds when protect windows are clean and productive', () => {
    // Clean cycles (0 switches, real deep-work completions) mean the
    // shield is working — the fleet should protect LESS eagerly:
    // higher saturation bar, shorter forecast lead.
    for (let i = 0; i < 5; i++) _injectCycleForTest(settled({ contextSwitches: 0, deepWorkCompleted: 2 }));
    const after = adaptiveThresholds();
    expect(after.focusThreshold).toBeGreaterThan(0.7);
    expect(after.forecastLeadMin).toBeLessThan(180);
  });

  it('does not adapt on fewer than 5 settled cycles', () => {
    for (let i = 0; i < 4; i++) _injectCycleForTest(settled({ contextSwitches: 9, deepWorkCompleted: 0 }));
    const t = adaptiveThresholds();
    expect(t.focusThreshold).toBe(0.7);
    expect(t.forecastLeadMin).toBe(180);
    expect(fleetRhythm().adapting).toBe(false);
  });

  it('ignores sub-60s cycles for adaptation (blips are not rhythm)', () => {
    const now = Date.now();
    for (let i = 0; i < 6; i++) {
      _injectCycleForTest({
        startedAt: now - 5_000, endedAt: now,
        deepWorkQueued: 0, deepWorkCompleted: 0,
        contextSwitches: 9, deferrals: 0,
      });
    }
    const t = adaptiveThresholds();
    expect(t.focusThreshold).toBe(0.7);
    expect(t.forecastLeadMin).toBe(180);
  });
});
