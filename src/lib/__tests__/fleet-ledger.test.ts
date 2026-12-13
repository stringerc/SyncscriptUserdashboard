import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  getCrossSessionChangelog,
  getCrossAgentTaskLedger,
  getWorkspaceArtifactReport,
} from '../cortex-agent/fleet-ledger';
import { turnLikelyNeedsTools, turnRequiresLiveToolVerification } from '../cortex-agent/loop';
import { isChatModel, ModelMatrix, SEED_MATRIX } from '../cortex-agents/registry';

describe('fleet-ledger cross-session visibility & tool routing', () => {
  it('captures current git branch, dirty count, and tagged commits', () => {
    const git = getCrossSessionChangelog({ commitLimit: 10, fileLimit: 20 });
    expect(git.error).toBeUndefined();
    expect(git.branch.length).toBeGreaterThan(0);
    expect(Array.isArray(git.recentCommits)).toBe(true);
    expect(git.recentCommits.length).toBeGreaterThan(0);
    expect(git.recentCommits.every((c) => c.authorTag === 'devin' || c.authorTag === 'local')).toBe(true);
  });

  it('filters noise tasks and checks outputPath existence on disk in task ledger', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-ledger-test-'));
    const prev = process.env.CORTEX_AGENTS_STATE_DIR;
    try {
      const outPath = path.join(tmpDir, 'CHECKLIST.md');
      fs.writeFileSync(outPath, '# Pretrial Checklist\n- Feb 22 2027 hearing');
      fs.writeFileSync(path.join(tmpDir, 'agents-state.json'), JSON.stringify({ tasks: [] }));
      fs.writeFileSync(
        path.join(tmpDir, 'task-archive.jsonl'),
        [
          JSON.stringify({ id: 'noise-1', agentId: 'scout', kind: 'idle_reflect', title: 'Idle', status: 'completed', createdAt: 100 }),
          JSON.stringify({ id: 'real-1', agentId: 'builder', kind: 'doc', title: 'Pretrial Checklist', status: 'completed', createdAt: 200, input: { outputPath: outPath }, result: { verified: true } }),
          JSON.stringify({ id: 'missing-1', agentId: 'builder', kind: 'doc', title: 'Ghost file', status: 'completed', createdAt: 150, input: { outputPath: path.join(tmpDir, 'MISSING.md') } }),
        ].join('\n') + '\n',
      );
      process.env.CORTEX_AGENTS_STATE_DIR = tmpDir;
      const res = getCrossAgentTaskLedger({ taskLimit: 10 });
      expect(res.recentTasks.map((t) => t.id)).toEqual(['real-1', 'missing-1']);
      expect(res.recentTasks[0].fileExistsOnDisk).toBe(true);
      expect(res.recentTasks[0].fileBytes).toBeGreaterThan(10);
      expect(res.recentTasks[1].fileExistsOnDisk).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.CORTEX_AGENTS_STATE_DIR;
      else process.env.CORTEX_AGENTS_STATE_DIR = prev;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('reports OPPORTUNITIES.json artifact existence and staleness accurately', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'opp-ledger-'));
    try {
      fs.writeFileSync(path.join(tmpRoot, 'OPPORTUNITIES.json'), JSON.stringify({
        rules: [
          { id: 'r1', title: 'Rule 1', instruction: 'Write A', reviewEveryDays: 14, artifacts: [{ glob: 'A.md' }], output: 'A.md' },
          { id: 'r2', title: 'Rule 2', instruction: 'Write B', reviewEveryDays: 14, artifacts: [{ glob: 'B.md' }], output: 'B.md' },
        ],
      }));
      fs.writeFileSync(path.join(tmpRoot, 'A.md'), '# A fresh artifact\nDetails here.');
      const report = getWorkspaceArtifactReport([tmpRoot]).filter((r) => r.workspace === path.resolve(tmpRoot));
      expect(report).toHaveLength(2);
      expect(report.find((r) => r.ruleId === 'r1')?.exists).toBe(true);
      expect(report.find((r) => r.ruleId === 'r1')?.stale).toBe(false);
      expect(report.find((r) => r.ruleId === 'r2')?.exists).toBe(false);
      expect(report.find((r) => r.ruleId === 'r2')?.stale).toBe(true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('routes Devin/Antigravity/wish/checklist queries into agentic tool loop', () => {
    expect(turnLikelyNeedsTools('it looks like you and devin were able to work pretty in depth together, were you able to get everything done?')).toBe(true);
    expect(turnLikelyNeedsTools('if you had one wish what would it be?')).toBe(true);
    expect(turnLikelyNeedsTools('did builder create the pretrial checklist?')).toBe(true);
    expect(turnLikelyNeedsTools('hello cortex')).toBe(false);
    expect(turnRequiresLiveToolVerification('antigravity said all wishes were fulfilled, is that true?')).toBe(true);
    expect(turnRequiresLiveToolVerification('can we inspect WISHLIST.md?')).toBe(true);
    expect(turnRequiresLiveToolVerification('hello cortex')).toBe(false);
  });

  it('excludes calibration/NER utilities from chat lanes and ranks weight before latency in reason tier', () => {
    expect(isChatModel('nvidia/ising-calibration-1.5-31b')).toBe(false);
    expect(isChatModel('fastino/gliner2-pii')).toBe(false);
    expect(isChatModel('nvidia/nemotron-3.5-super-vl-120b-a12b')).toBe(true);

    const m = new ModelMatrix(SEED_MATRIX);
    m.discover('nvidia-nim', 'example/small-30b-fast');
    m.recordProbe('nvidia-nim', 'example/small-30b-fast', true, 300);
    m.recordProbe('nvidia-nim-550b', 'nvidia/nemotron-3-ultra-550b-a55b', true, 2500);
    const top = m.ordered('reason')[0];
    expect(top.model).toBe('nvidia/nemotron-3-ultra-550b-a55b');
  });

  it('guards browser-reachable telemetry modules when process is undefined', async () => {
    vi.resetModules();
    vi.stubGlobal('process', undefined);
    try {
      const ledger = await import('../cortex-initiative-ledger');
      const fleet = await import('../cortex-agent/fleet-ledger');
      const vitals = await import('../cortex-agent/system-vitals');
      const wishlist = await import('../cortex-agent/wishlist-ledger');
      expect(ledger.listProposals()).toEqual([]);
      expect(fleet.getFleetLedgerSnapshot().recentTasks).toEqual([]);
      expect((vitals.getSystemVitals() as any).browser).toBe(true);
      expect(wishlist.getWishlistSummary().total).toBe(0);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
});
