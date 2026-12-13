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
  process.env.CORTEX_LOCK_CONTENTION_FILE = `${process.env.TMPDIR || '/tmp'}/lock-contention-rc-${Date.now()}.json`;
});

import { resonancePosture, resonanceDispatchOverlay, resetResonanceControllerCache, resonanceControlStatus } from '../cortex-agents/resonance-controller';
import { planTaskDispatch } from '../cortex-agents/fleet-scheduler';
import { clearFleetIntent } from '../cortex-agents/fleet-intents';

const SNAP = process.env.CORTEX_RESONANCE_SNAPSHOT_FILE!;
const ACT = process.env.CORTEX_RESONANCE_ACTUATIONS_FILE!;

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
    resetResonanceControllerCache();
  });
  afterEach(() => {
    fs.rmSync(SNAP, { force: true });
    fs.rmSync(ACT, { force: true });
    resetResonanceControllerCache();
    clearFleetIntent();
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
  });
});
