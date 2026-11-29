import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Point the investigation state file at a throwaway dir BEFORE import.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-investigate-'));
process.env.CORTEX_AGENTS_STATE_DIR = tmp;

const { selfInvestigationTick, getRecentInvestigations, getInvestigationState, collectAnomalies, recordRemediationOutcome, healClassSuppressed, claimGapProbe } = await import('./self-investigate');

const STATE_FILE = path.join(tmp, 'self-investigations.json');

function fakeRuntime(tasks: any[] = []) {
  const submitted: any[] = [];
  return {
    submitted,
    snapshot: () => ({ agents: [], models: [], tasks, matrix: {}, proposals: [], routines: [], runtime: {} }),
    submitTask: (agentId: string, kind: string, title: string, input: any) => {
      const task = { id: `t-${submitted.length + 1}`, agentId, kind, title, input, status: 'queued', progress: null, createdAt: Date.now() };
      submitted.push(task);
      return { ok: true, task };
    },
  } as any;
}

const syntheticAnomaly = {
  signature: 'test-anomaly',
  detail: 'synthetic',
  dispatch: () => [{ agentId: 'runner', kind: 'host_diagnostic', title: 'test diag', input: { investigation: 'test-anomaly' } }],
};

describe('self-investigate (notice→investigate arc)', () => {
  beforeAll(() => {
    fs.rmSync(STATE_FILE, { force: true });
  });

  it('collectAnomalies returns a list (smoke — real vitals may be quiet)', () => {
    expect(Array.isArray(collectAnomalies())).toBe(true);
  });

  it('dispatches anomalies as governed tasks and enforces cooldown', () => {
    const rt = fakeRuntime();
    const first = selfInvestigationTick(rt as any, [syntheticAnomaly]);
    expect(first.dispatched.length).toBe(1);
    expect(first.dispatched[0].agentId).toBe('runner');
    expect(rt.submitted[0].input.investigation).toBe('test-anomaly');

    // Immediate second tick: same signature is inside its 20h cooldown.
    const second = selfInvestigationTick(rt as any, [syntheticAnomaly]);
    expect(second.dispatched.length).toBe(0);
    expect(rt.submitted.length).toBe(1);
  });

  it('enforces the daily dispatch cap', () => {
    fs.writeFileSync(STATE_FILE, JSON.stringify({
      dispatched: {}, dayStart: Date.now(), todayCount: 2, open: [], findings: [],
    }));
    const rt = fakeRuntime();
    const r = selfInvestigationTick(rt as any, [syntheticAnomaly]);
    expect(r.dispatched.length).toBe(0);
    expect(rt.submitted.length).toBe(0);
  });

  it('resolves finished tasks into speakable findings', () => {
    fs.writeFileSync(STATE_FILE, JSON.stringify({
      dispatched: { 'test-anomaly': Date.now() },
      dayStart: Date.now(), todayCount: 1,
      open: [{ signature: 'test-anomaly', taskId: 't-done', agentId: 'runner', kind: 'host_diagnostic', title: 'x', dispatchedAt: Date.now() }],
      findings: [],
    }));
    const doneTask = {
      id: 't-done', agentId: 'runner', kind: 'host_diagnostic', title: 'x',
      input: {}, status: 'completed', progress: 1, createdAt: Date.now(),
      result: { ok: true, summary: 'Top consumer is node at 14GB; memory_pressure shows 9% free.' },
    };
    const rt = fakeRuntime([doneTask]);
    const r = selfInvestigationTick(rt as any, []);
    expect(r.resolved).toBe(1);
    const findings = getRecentInvestigations(5);
    expect(findings.length).toBe(1);
    expect(findings[0].signature).toBe('test-anomaly');
    expect(findings[0].ok).toBe(true);
    expect(findings[0].summary).toContain('node');
    expect(getInvestigationState().open.length).toBe(0);
  });

  it('remediation learning: 3 failed heals suppress the class, a success keeps it live', () => {
    recordRemediationOutcome('test-class-fail', 'antigravity', 0);
    recordRemediationOutcome('test-class-fail', 'antigravity', 0);
    expect(healClassSuppressed('test-class-fail')).toBe(false);
    recordRemediationOutcome('test-class-fail', 'antigravity', 0);
    expect(healClassSuppressed('test-class-fail')).toBe(true);

    recordRemediationOutcome('test-class-ok', 'antigravity', 1);
    recordRemediationOutcome('test-class-ok', 'antigravity', 0);
    recordRemediationOutcome('test-class-ok', 'antigravity', 0);
    expect(healClassSuppressed('test-class-ok')).toBe(false); // 1 success ≠ suppression
  });

  it('gap probes claim once per 7-day cooldown per gap key', () => {
    expect(claimGapProbe('gap:test-want')).toBe(true);
    expect(claimGapProbe('gap:test-want')).toBe(false);
    expect(claimGapProbe('gap:other-want')).toBe(true);
  });
});
