import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { attributeSlo } from '../cortex-agent/resilience';
import { armVeto, holdLibet, listLibetPending, vetoLibet, amendLibet, releaseLibet } from '../cortex-agent/libet-veto';
import { getSystemVitals, liveStateDigest } from '../cortex-agent/system-vitals';

describe('Continuous SLO attribution & vitals surfacing', () => {
  it('classifies HTTP 402 Edge quota failures as external_quota while keeping local failures actionable', () => {
    const ext = attributeSlo({
      name: 'hermes gateway connected',
      target: 'Edge /hermes/health → connected < 8000ms',
      actual: 'http 402: exceed_edge_functions_invocations_quota (75ms)',
      pass: false,
    });
    expect(ext.component).toBe('supabase-edge');
    expect(ext.category).toBe('external_quota');
    expect(ext.actionable).toBe(false);
    expect(ext.rootCause).toContain('hermes gateway connected');

    const local = attributeSlo({
      name: 'episodic tail-read latency',
      target: '< 100ms on live archive',
      actual: '240ms for 500 rows',
      pass: false,
    });
    expect(local.component).toBe('episodic-memory');
    expect(local.category).toBe('memory');
    expect(local.actionable).toBe(true);
    expect(local.remedy).toContain('episodic-memory');
  });

  it('system_vitals exposes failingSlos attribution and treats reports >30m old as stale', () => {
    const rtDir = path.resolve(process.cwd(), '.cortex-runtime');
    const reportPath = path.join(rtDir, 'resilience-report.json');
    const backup = fs.existsSync(reportPath) ? fs.readFileSync(reportPath, 'utf8') : null;
    try {
      fs.mkdirSync(rtDir, { recursive: true });
      fs.writeFileSync(reportPath, JSON.stringify({
        ranAt: Date.now() - 45 * 60_000,
        pass: false,
        slos: [
          { name: 'veto-window decision latency', target: 'p99 < 50ms', actual: 'p99=3ms', pass: true, component: 'libet-veto', category: 'ok' },
          {
            name: 'hermes gateway connected',
            component: 'supabase-edge',
            category: 'external_quota',
            target: 'Edge /hermes/health → connected',
            actual: 'http 402 exceed_edge_functions_invocations_quota',
            rootCause: 'External Supabase Edge quota exceeded',
            remedy: 'Upgrade Supabase plan',
            actionable: false,
            pass: false,
          },
        ],
        experiments: {},
      }));
      const vitals = getSystemVitals() as any;
      expect(vitals.resilience.stale).toBe(true);
      expect(vitals.resilience.slosPassing).toBe(1);
      expect(vitals.resilience.slosTotal).toBe(2);
      expect(vitals.resilience.externalQuotaCount).toBe(1);
      expect(vitals.resilience.localFailingCount).toBe(0);
      expect(vitals.resilience.failingSlos).toHaveLength(1);
      expect(vitals.resilience.failingSlos[0].component).toBe('supabase-edge');
      expect(vitals.resilience.headline).toContain('external_quota');
      // Digest reflects failing attribution too
      const digest = liveStateDigest();
      expect(digest).toContain('SLOs=');
    } finally {
      if (backup !== null) fs.writeFileSync(reportPath, backup, 'utf8');
    }
  });
});

describe('Libet veto deterministic concurrency', () => {
  const origState = process.env.CORTEX_AGENTS_STATE_DIR;
  let tmpDir = '';

  afterEach(() => {
    if (origState === undefined) delete process.env.CORTEX_AGENTS_STATE_DIR;
    else process.env.CORTEX_AGENTS_STATE_DIR = origState;
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = '';
  });

  it('holdLibet reschedules active timer, preserves pending visibility, and blocks early fire', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'libet-test-'));
    process.env.CORTEX_AGENTS_STATE_DIR = tmpDir;

    let fired = 0;
    const id = armVeto({
      agentId: 'resilience-test',
      kind: 'patrol',
      title: 'hold determinism check',
      reason: 'test',
      windowMs: 600,
      fire: () => { fired++; },
    });
    const before = listLibetPending().find((p) => p.id === id);
    expect(before).toBeTruthy();
    expect(holdLibet(id, 2500, 'test')).toBe(true);
    await new Promise((r) => setTimeout(r, 850));
    const after = listLibetPending().find((p) => p.id === id);
    expect(fired).toBe(0);
    expect(after).toBeTruthy();
    expect(after!.fireAt).toBeGreaterThan(before!.fireAt);
    expect(vetoLibet(id, 'cleanup')).toBe(true);
    await new Promise((r) => setTimeout(r, 100));
    expect(fired).toBe(0);

    // Amend + release delivers amended title
    let releasedTitle = '';
    const id2 = armVeto({
      agentId: 'resilience-test',
      kind: 'patrol',
      title: 'initial title',
      reason: 'test',
      windowMs: 2000,
      fire: (intent) => { releasedTitle = intent.title; },
    });
    expect(amendLibet(id2, { title: 'updated title' }, 'test')).toBe(true);
    expect(releaseLibet(id2, 'test')).toBe(true);
    expect(releasedTitle).toBe('updated title');
  });
});
