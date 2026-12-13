import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Hermetic resonance snapshot + actuations log — the live observer writes
// .cortex-runtime/resonance/latest.json every 10s and would otherwise leak
// real fleet posture into assertions. Set BEFORE module import (hoisted).
const TMP = `${process.env.TMPDIR || '/tmp'}/resonance-ctrl-${Date.now()}-${Math.random().toString(36).slice(2)}`;
vi.hoisted(() => {
  process.env.CORTEX_RESONANCE_SNAPSHOT_FILE = `${process.env.TMPDIR || '/tmp'}/resonance-snap-test.json`;
  process.env.CORTEX_RESONANCE_ACTUATIONS_FILE = `${process.env.TMPDIR || '/tmp'}/resonance-act-test.jsonl`;
  process.env.CORTEX_RESONANCE_OUTCOMES_FILE = `${process.env.TMPDIR || '/tmp'}/resonance-out-test.jsonl`;
  process.env.CORTEX_RESONANCE_PARAMS_FILE = `${process.env.TMPDIR || '/tmp'}/resonance-params-test.json`;
  process.env.CORTEX_LOCK_CONTENTION_FILE = `${process.env.TMPDIR || '/tmp'}/lock-contention-rc-${Date.now()}.json`;
});

import { resonancePosture, resonanceDispatchOverlay, resetResonanceControllerCache, resonanceControlStatus, resonanceABArm, recordResonanceOutcome, maybeRetuneResonanceParams } from '../cortex-agents/resonance-controller';
import { planTaskDispatch } from '../cortex-agents/fleet-scheduler';

const SNAP = process.env.CORTEX_RESONANCE_SNAPSHOT_FILE!;
const ACT = process.env.CORTEX_RESONANCE_ACTUATIONS_FILE!;
const OUT = process.env.CORTEX_RESONANCE_OUTCOMES_FILE!;
const PARAMS = process.env.CORTEX_RESONANCE_PARAMS_FILE!;

function writeSnap(over: Record<string, unknown> = {}) {
  const snap = {
    ts: new Date().toISOString(),
    resonance: {
      tailHealthScore: 0.7, spectralEntropy: 0.5, entropyState: 'healthy',
      aggregateScore: 0.7, couplingK: 0.8, mode: 'observe',
      ...(over.resonance as object || {}),
    },
    infraUptimeRatio: 1,
    nodesUp: 8, fleetSize: 11,
    ...over,
  };
  fs.mkdirSync(path.dirname(SNAP), { recursive: true });
  fs.writeFileSync(SNAP, JSON.stringify(snap));
}

describe('resonance-controller — bounded MPC actuation', () => {
  beforeEach(() => {
    fs.rmSync(SNAP, { force: true });
    fs.rmSync(ACT, { force: true });
    fs.rmSync(OUT, { force: true });
    fs.rmSync(PARAMS, { force: true });
    process.env.CORTEX_RESONANCE_AB = 'treatment'; // deterministic arm for legacy assertions
    resetResonanceControllerCache();
  });
  afterEach(() => {
    fs.rmSync(SNAP, { force: true });
    fs.rmSync(ACT, { force: true });
    fs.rmSync(OUT, { force: true });
    fs.rmSync(PARAMS, { force: true });
    delete process.env.CORTEX_RESONANCE_AB;
    resetResonanceControllerCache();
  });

  it('is neutral when no snapshot exists (observer absent → base scheduler)', () => {
    const p = resonancePosture();
    expect(p.live).toBe(false);
    expect(p.tailRisk).toBe(0);
    const ov = resonanceDispatchOverlay({ id: 't1', kind: 'build' }, 0, 0);
    expect(ov.extraDelayMs).toBe(0);
  });

  it('ignores stale snapshots — dead observer cannot actuate', () => {
    writeSnap();
    const old = new Date(Date.now() - 10 * 60_000);
    fs.utimesSync(SNAP, old, old);
    const p = resonancePosture();
    expect(p.live).toBe(false);
    expect(p.summary).toContain('stale');
    expect(resonanceDispatchOverlay({ id: 't1', kind: 'build' }, 0, 0).extraDelayMs).toBe(0);
  });

  it('tail collapse adds bounded delay for low-priority work only', () => {
    writeSnap({ resonance: { tailHealthScore: 0.1, entropyState: 'healthy' } });
    const p0 = resonanceDispatchOverlay({ id: 't-low', kind: 'build' }, 0, 0);
    expect(p0.extraDelayMs).toBeGreaterThan(0);
    expect(p0.reasons.some((r) => r.startsWith('resonance-tail'))).toBe(true);

    // priority 1 gets half effect
    const p1 = resonanceDispatchOverlay({ id: 't-mid', kind: 'build' }, 0, 1);
    expect(p1.extraDelayMs).toBeLessThan(p0.extraDelayMs);
    expect(p1.extraDelayMs).toBeGreaterThan(0);

    // priority ≥2 (urgent) exempt entirely
    const p2 = resonanceDispatchOverlay({ id: 't-urg', kind: 'build' }, 0, 2);
    expect(p2.extraDelayMs).toBe(0);
  });

  it('healthy fleet posture produces zero extra delay', () => {
    writeSnap();
    const ov = resonanceDispatchOverlay({ id: 't1', kind: 'build' }, 0, 0);
    expect(ov.extraDelayMs).toBe(0);
  });

  it('capacity stress and noisy entropy each contribute bounded delay', () => {
    writeSnap({ infraUptimeRatio: 0.4 });
    const cap = resonanceDispatchOverlay({ id: 't-cap', kind: 'build' }, 0, 0);
    expect(cap.reasons).toContain('resonance-capacity');
    expect(cap.extraDelayMs).toBeGreaterThan(0);

    writeSnap({ resonance: { tailHealthScore: 0.7, entropyState: 'too_noisy' } });
    resetResonanceControllerCache();
    const noisy = resonanceDispatchOverlay({ id: 't-noisy', kind: 'build' }, 0, 0);
    expect(noisy.reasons).toContain('resonance-noisy');
    expect(noisy.extraDelayMs).toBe(90_000);
  });

  it('overlay is additive-only through planTaskDispatch and never reduces base delay', () => {
    // Pathless tasks are exempt by design (interactive latency).
    writeSnap({ resonance: { tailHealthScore: 0.1, entropyState: 'too_noisy' } });
    const pathless = planTaskDispatch({ id: 'chat-1', kind: 'chat', input: { query: 'hi' } });
    expect(pathless.delayMs).toBe(0);

    // File task with no other pressure still gets resonance delay.
    const fileTask = {
      id: 'file-1', kind: 'build',
      input: { files: [`/rc-${Date.now()}/a.md`, `/rc-${Date.now()}/b.md`, `/rc-${Date.now()}/c.md`] },
    };
    const withRes = planTaskDispatch(fileTask);
    expect(withRes.delayMs).toBeGreaterThan(0);
    expect(withRes.reasons.some((r) => r.startsWith('resonance-'))).toBe(true);

    // And the base scheduler's own reasons still appear when present.
    expect(withRes.reasons.length).toBeGreaterThan(0);
  });

  it('actuations are logged to jsonl for outcome analysis', () => {
    writeSnap({ resonance: { tailHealthScore: 0.05, entropyState: 'healthy' } });
    // Force total ≥60s so the actuation logger fires (threshold gate).
    resonanceDispatchOverlay({ id: 'log-me', kind: 'build' }, 120_000, 0);
    expect(fs.existsSync(ACT)).toBe(true);
    const lines = fs.readFileSync(ACT, 'utf8').trim().split('\n').filter(Boolean);
    expect(lines.length).toBeGreaterThan(0);
    const entry = JSON.parse(lines[lines.length - 1]);
    expect(entry.taskId).toBe('log-me');
    expect(entry.extraDelayMs).toBeGreaterThan(0);
    expect(entry.posture).toContain('resonance:');
  });

  it('resonanceControlStatus exposes posture for endpoints', () => {
    writeSnap({ resonance: { tailHealthScore: 0.4, entropyState: 'too_rigid' } });
    const s = resonanceControlStatus();
    expect(s.live).toBe(true);
    expect(s.rigid).toBe(true);
    expect(s.tailRisk).toBeGreaterThan(0);
    expect(s.actuationsLogged).toBe(false);
    expect(s.params).toEqual({ tail: 1, noisy: 1, rigid: 1, capacity: 1, updatedAt: undefined });
  });
});

describe('resonance-controller — WISH-012 outcome learning', () => {
  beforeEach(() => {
    fs.rmSync(SNAP, { force: true });
    fs.rmSync(ACT, { force: true });
    fs.rmSync(OUT, { force: true });
    fs.rmSync(PARAMS, { force: true });
    resetResonanceControllerCache();
  });
  afterEach(() => {
    fs.rmSync(SNAP, { force: true });
    fs.rmSync(ACT, { force: true });
    fs.rmSync(OUT, { force: true });
    fs.rmSync(PARAMS, { force: true });
    delete process.env.CORTEX_RESONANCE_AB;
    resetResonanceControllerCache();
  });

  it('A/B arm is stable per taskId and both arms exist', () => {
    delete process.env.CORTEX_RESONANCE_AB;
    const arms = new Set<string>();
    for (let i = 0; i < 40; i++) {
      const id = `ab-${i}`;
      expect(resonanceABArm(id)).toBe(resonanceABArm(id)); // deterministic
      arms.add(resonanceABArm(id));
    }
    expect(arms.size).toBe(2); // hash split actually divides the fleet
  });

  it('control arm applies zero delay but records the shadow counterfactual', () => {
    process.env.CORTEX_RESONANCE_AB = 'control';
    writeSnap({ resonance: { tailHealthScore: 0.05, entropyState: 'too_noisy' }, infraUptimeRatio: 0.3 });
    const ov = resonanceDispatchOverlay({ id: 'ctrl-1', kind: 'build' }, 0, 0);
    expect(ov.extraDelayMs).toBe(0);
    expect(ov.reasons).toEqual([]);
    expect(ov.actuation).not.toBeNull();
    expect(ov.actuation!.arm).toBe('control');
    expect(ov.actuation!.shadowExtraMs).toBeGreaterThan(0);
    expect(ov.actuation!.shadowReasons.length).toBeGreaterThan(0);
    expect(ov.actuation!.appliedExtraMs).toBe(0);
  });

  it('treatment arm applies the computed delay', () => {
    process.env.CORTEX_RESONANCE_AB = 'treatment';
    writeSnap({ resonance: { tailHealthScore: 0.05, entropyState: 'healthy' } });
    const ov = resonanceDispatchOverlay({ id: 'trt-1', kind: 'build' }, 0, 0);
    expect(ov.actuation!.arm).toBe('treatment');
    expect(ov.actuation!.appliedExtraMs).toBe(ov.actuation!.shadowExtraMs);
    expect(ov.actuation!.appliedExtraMs).toBeGreaterThan(0);
    expect(ov.actuation!.reasons.length).toBeGreaterThan(0);
    expect(ov.actuation!.shadowReasons).toEqual([]);
  });

  it('recordResonanceOutcome appends correlated outcome records', () => {
    process.env.CORTEX_RESONANCE_AB = 'treatment';
    writeSnap({ resonance: { tailHealthScore: 0.05 } });
    const ov = resonanceDispatchOverlay({ id: 'out-1', kind: 'build' }, 0, 0);
    recordResonanceOutcome({
      id: 'out-1', kind: 'build', agentId: 'a1', status: 'completed',
      telemetry: { durationMs: 1234 },
      resonanceActuation: ov.actuation!,
    });
    const lines = fs.readFileSync(OUT, 'utf8').trim().split('\n');
    expect(lines.length).toBe(1);
    const rec = JSON.parse(lines[0]);
    expect(rec.taskId).toBe('out-1');
    expect(rec.arm).toBe('treatment');
    expect(rec.durationMs).toBe(1234);
    expect(rec.reasons.length).toBeGreaterThan(0);
  });

  it('tasks without actuation records produce no outcome rows', () => {
    recordResonanceOutcome({ id: 'plain', kind: 'chat', status: 'completed', telemetry: { durationMs: 5 } });
    expect(fs.existsSync(OUT)).toBe(false);
  });

  it('retune decays a signal whose treatment arm measurably underperforms', () => {
    // 10 treatment + 10 control outcomes for the tail signal: treatment
    // fails 50%, control fails 0% → tail param should decay.
    const rows: string[] = [];
    for (let i = 0; i < 10; i++) {
      rows.push(JSON.stringify({
        ts: new Date().toISOString(), taskId: `tt-${i}`, kind: 'build', status: i < 5 ? 'failed' : 'completed',
        durationMs: 1000, arm: 'treatment', reasons: ['resonance-tail:0.9'], shadowReasons: [], posture: 'p',
      }));
      rows.push(JSON.stringify({
        ts: new Date().toISOString(), taskId: `cc-${i}`, kind: 'build', status: 'completed',
        durationMs: 1000, arm: 'control', reasons: [], shadowReasons: ['resonance-tail:0.9'], posture: 'p',
      }));
    }
    fs.mkdirSync(path.dirname(OUT), { recursive: true });
    fs.writeFileSync(OUT, rows.join('\n') + '\n');

    maybeRetuneResonanceParams();
    const params = JSON.parse(fs.readFileSync(PARAMS, 'utf8'));
    expect(params.tail).toBeLessThan(1);
    expect(params.tail).toBeGreaterThanOrEqual(0.5);
    // Other signals untouched — no evidence against them.
    expect(params.noisy).toBe(1);
    expect(params.capacity).toBe(1);
  });

  it('retune does not fire below the minimum cohort size', () => {
    const rows = [JSON.stringify({
      ts: new Date().toISOString(), taskId: 'x', kind: 'build', status: 'failed',
      durationMs: 1, arm: 'treatment', reasons: ['resonance-tail:0.9'], shadowReasons: [], posture: 'p',
    })];
    fs.mkdirSync(path.dirname(OUT), { recursive: true });
    fs.writeFileSync(OUT, rows.join('\n') + '\n');
    maybeRetuneResonanceParams();
    expect(fs.existsSync(PARAMS)).toBe(false);
  });

  it('learned params actually scale overlay delay', () => {
    fs.mkdirSync(path.dirname(PARAMS), { recursive: true });
    fs.writeFileSync(PARAMS, JSON.stringify({ tail: 0.5, noisy: 1, rigid: 1, capacity: 1 }));
    process.env.CORTEX_RESONANCE_AB = 'treatment';
    writeSnap({ resonance: { tailHealthScore: 0.05, entropyState: 'healthy' } });
    const ov = resonanceDispatchOverlay({ id: 'scaled', kind: 'build' }, 0, 0);
    // tailRisk=1 → 15min * 0.5 = 7.5min instead of 15min
    expect(ov.actuation!.appliedExtraMs).toBe(7.5 * 60_000);
  });
});
