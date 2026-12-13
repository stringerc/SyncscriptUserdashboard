import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ModelMatrix, isChatModel } from '../cortex-agents/registry';
import { ModelSentinel } from '../cortex-agents/sentinel';
import { CortexObsidianMemory } from '../cortex-obsidian-memory';

describe('Model fleet self-healing & probation drain', () => {
  it('immediately retires non-chat catalog models including :batch SKUs without probing', () => {
    const m = new ModelMatrix();
    expect(isChatModel('moonshotai/kimi-k3:batch')).toBe(false);
    expect(m.discover('openrouter', 'moonshotai/kimi-k3:batch')).toBe(true);
    const h = m.healthOf('openrouter', 'moonshotai/kimi-k3:batch');
    expect(h?.status).toBe('retired');
    expect(h?.retireReason).toBe('non-chat capability filter');
    expect(m.isUsable(h)).toBe(false);
  });

  it('retires catalog models after permanent failure while keeping matrix seeds recoverable', () => {
    const m = new ModelMatrix();
    m.discover('nvidia-nim', 'example/removed-model');
    const hCat = m.recordProbe('nvidia-nim', 'example/removed-model', false, undefined, true, 'http 404');
    expect(hCat.status).toBe('retired');
    expect(m.isUsable(hCat)).toBe(false);

    const seed = m.laneMembers('fast')[0];
    for (let i = 0; i < 4; i++) m.recordProbe(seed.provider, seed.model, false, undefined, true, 'http 403');
    expect(m.healthOf(seed.provider, seed.model)?.status).toBe('down');
    // Recovery once reachable
    const rec = m.recordProbe(seed.provider, seed.model, true, 180);
    expect(rec.status).toBe('healthy');
  });

  it('rehabilitationTargets skips cooled-down and recently-checked healthy models', () => {
    const m = new ModelMatrix();
    const fast0 = m.laneMembers('fast')[0];
    const reason0 = m.laneMembers('reason')[0];
    m.recordProbe(fast0.provider, fast0.model, true, 100);
    // Cool down reason0
    m.recordProbe(reason0.provider, reason0.model, false, undefined, true, 'http 429');
    const targets = m.rehabilitationTargets(Date.now()).map((c) => `${c.provider}:${c.model}`);
    expect(targets).not.toContain(`${fast0.provider}:${fast0.model}`);
    expect(targets).not.toContain(`${reason0.provider}:${reason0.model}`);
  });

  it('drainProbation quarantines 402-exhausted paid catalog entries while vetting :free and NIM models', async () => {
    const m = new ModelMatrix();
    // Mark all matrix lane members recently healthy so probe batch focuses cleanly
    for (const tier of ['fast', 'reason', 'deep'] as const) {
      for (const c of m.laneMembers(tier)) m.recordProbe(c.provider, c.model, true, 90);
    }

    for (let i = 0; i < 20; i++) m.discover('openrouter', `paid/model-${i}`);
    m.discover('openrouter', 'free/stealth-model:free');
    m.discover('nvidia-nim', 'meta/llama-4-maverick');

    const probed: string[] = [];
    const s = new ModelSentinel(m, () => {}, [], (provider, model) => async () => {
      probed.push(`${provider}:${model}`);
      if (provider === 'openrouter' && !model.endsWith(':free')) {
        const err: any = new Error('probe http 402');
        err.status = 402;
        throw err;
      }
      return { latencyMs: 120 };
    });

    const res = await s.drainProbation(4, 25);
    expect(res.retired).toBeGreaterThanOrEqual(20);
    expect(res.quarantined.openrouter).toBeGreaterThan(0);
    expect(res.remainingUnprobed).toBe(0);
    // Should not burn 20 separate HTTP 402 requests when circuit breaks at 3
    const paidProbes = probed.filter((p) => p.startsWith('openrouter:paid/'));
    expect(paidProbes.length).toBeLessThan(12);
    expect(m.healthOf('openrouter', 'free/stealth-model:free')?.status).toBe('healthy');
    expect(m.healthOf('nvidia-nim', 'meta/llama-4-maverick')?.status).toBe('healthy');
    // Promoted catalog models entered routable lanes
    expect(m.laneCandidates('reason').some((c) => c.model === 'meta/llama-4-maverick')).toBe(true);
  });

  it('restoreSnapshot preserves retired & promoted catalog models across restarts', () => {
    const m1 = new ModelMatrix();
    m1.discover('nvidia-nim', 'nim/healthy-promoted');
    m1.recordProbe('nvidia-nim', 'nim/healthy-promoted', true, 210);
    m1.discover('openrouter', 'or/dead-402');
    m1.retireModel('openrouter', 'or/dead-402', 'provider billing exhausted (http 402)');

    const m2 = new ModelMatrix();
    m2.restoreSnapshot(Date.now(), m1.allHealth());
    expect(m2.healthOf('nvidia-nim', 'nim/healthy-promoted')?.status).toBe('healthy');
    expect(m2.laneMembers('reason').some((c) => c.model === 'nim/healthy-promoted')).toBe(true);
    expect(m2.healthOf('openrouter', 'or/dead-402')?.status).toBe('retired');
  });
});

describe('Obsidian getVaultGraph scalability', () => {
  it('bounds bulk Learnings/Rules dirs while preserving curated project notes rapidly', () => {
    const tmpVault = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-vault-scale-'));
    try {
      const mem = new CortexObsidianMemory(tmpVault);
      mem.ensureVaultInitialized();
      mem.writeNote('02 - Projects', 'Case Plan', '# Case Plan\nLinked to [[VAULT-INDEX]] #legal');
      const learningsDir = path.join(tmpVault, '03 - Learnings');
      fs.mkdirSync(learningsDir, { recursive: true });
      for (let i = 0; i < 600; i++) {
        fs.writeFileSync(path.join(learningsDir, `learn-${i}.md`), `# Learning ${i}\nNote ${i}`, 'utf8');
      }

      const started = Date.now();
      const graph = mem.getVaultGraph();
      const elapsed = Date.now() - started;
      expect(graph.ok).toBe(true);
      expect(graph.truncated).toBe(true);
      expect(graph.totalDiskNotes).toBeGreaterThanOrEqual(600);
      expect(graph.totalNotes).toBeLessThan(150);
      expect(graph.nodes.some((n) => n.title === 'Case Plan')).toBe(true);
      expect(elapsed).toBeLessThan(1000);
    } finally {
      fs.rmSync(tmpVault, { recursive: true, force: true });
    }
  });
});
