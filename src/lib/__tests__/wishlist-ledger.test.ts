import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  addWish,
  getWishlistPaths,
  getWishlistSummary,
  loadWishlist,
  recordTaskWishOutcome,
  updateWish,
} from '../cortex-agent/wishlist-ledger';

describe('wishlist-ledger — first-class WISHLIST.md & fail-closed fulfillment gate', () => {
  let tmpRoot: string;
  let stateDir: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wishlist-repo-'));
    stateDir = path.join(tmpRoot, '.cortex-runtime');
    fs.mkdirSync(stateDir, { recursive: true });
    vi.stubEnv('CORTEX_REPO_ROOT', tmpRoot);
    vi.stubEnv('CORTEX_AGENTS_STATE_DIR', stateDir);
    vi.stubEnv('OBSIDIAN_VAULT_PATH', path.join(tmpRoot, 'vault'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('seeds wishlist.json and generates WISHLIST.md with criteria & verdict tables', () => {
    const doc = loadWishlist({ repoRoot: tmpRoot, stateDir });
    expect(doc.wishes.length).toBeGreaterThanOrEqual(8);
    const { jsonPath, markdownPath } = getWishlistPaths({ repoRoot: tmpRoot, stateDir });
    expect(fs.existsSync(jsonPath)).toBe(true);
    expect(fs.existsSync(markdownPath)).toBe(true);
    const md = fs.readFileSync(markdownPath, 'utf8');
    expect(md).toContain('# CORTEX WISHLIST & FULFILLMENT LEDGER');
    expect(md).toContain('WISH-009');
    expect(md).toContain('## Verdict Log'.slice(3)); // "Verdict Log" section header/list item
  });

  it('adds a wish and updates WISHLIST.md + Obsidian vault mirror when vault exists', () => {
    fs.mkdirSync(path.join(tmpRoot, 'vault'), { recursive: true });
    const res = addWish(
      {
        wishStatement: 'Detect dangling citations before debrief renders',
        origin: 'unit-test round',
        assignedAgent: 'reviewer',
        acceptanceCriteria: ['Flag unlinked sources', 'Block silent publish'],
      },
      { repoRoot: tmpRoot, stateDir },
    );
    expect(res.ok).toBe(true);
    expect(res.wish?.id).toMatch(/^WISH-\d+$/);
    expect(res.wish?.acceptanceCriteria).toHaveLength(2);
    const md = fs.readFileSync(res.paths!.markdownPath, 'utf8');
    expect(md).toContain('Detect dangling citations before debrief renders');
    expect(fs.existsSync(path.join(tmpRoot, 'vault', 'Projects', 'WISHLIST.md'))).toBe(true);
  });

  it('refuses fulfilled status without verified file evidence and all criteria met', () => {
    const added = addWish(
      {
        id: 'WISH-TEST-1',
        wishStatement: 'Self-verifying builder output check',
        origin: 'test',
        assignedAgent: 'builder',
        acceptanceCriteria: [{ id: 'AC-1', text: 'Artifact exists on disk' }],
      },
      { repoRoot: tmpRoot, stateDir },
    );
    expect(added.ok).toBe(true);

    // 1) No evidence -> refused
    const noEv = updateWish('WISH-TEST-1', { status: 'fulfilled', actor: 'builder' }, { repoRoot: tmpRoot, stateDir });
    expect(noEv.ok).toBe(false);
    expect(noEv.error).toMatch(/fulfillment_gate_failed/);

    // 2) Missing file evidence -> refused even if criterion toggled
    const missingFile = updateWish(
      'WISH-TEST-1',
      {
        status: 'fulfilled',
        actor: 'builder',
        criteriaUpdates: [{ id: 'AC-1', met: true }],
        addEvidence: [{ kind: 'file', ref: 'MISSING_DELIVERABLE.md', detail: 'pretend written' }],
      },
      { repoRoot: tmpRoot, stateDir },
    );
    expect(missingFile.ok).toBe(false);
    expect(missingFile.missingEvidence?.some((m) => m.includes('MISSING_DELIVERABLE.md'))).toBe(true);

    // 3) Real non-empty file on disk + met criteria -> succeeds cleanly
    const realFile = path.join(tmpRoot, 'DELIVERABLE.md');
    fs.writeFileSync(realFile, '# Verified Deliverable\n\nComplete non-empty body with citations.\n');
    const fulfilled = updateWish(
      'WISH-TEST-1',
      {
        status: 'fulfilled',
        actor: 'builder',
        note: 'Verified deliverable present on disk.',
        criteriaUpdates: [{ id: 'AC-1', met: true, evidence: 'DELIVERABLE.md' }],
        addEvidence: [{ kind: 'file', ref: 'DELIVERABLE.md', detail: 'Verified deliverable on disk' }],
      },
      { repoRoot: tmpRoot, stateDir },
    );
    expect(fulfilled.ok).toBe(true);
    expect(fulfilled.wish?.status).toBe('fulfilled');
    const md = fs.readFileSync(fulfilled.paths!.markdownPath, 'utf8');
    expect(md).toContain('[ON_DISK');
    expect(md).toContain('rejected_fulfilled');
  });

  it('records runtime task outcomes onto linked wishes without false fulfillment', () => {
    const added = addWish(
      {
        id: 'WISH-LINK-1',
        wishStatement: 'Linked builder deliverable',
        origin: 'test',
        assignedAgent: 'builder',
      },
      { repoRoot: tmpRoot, stateDir },
    );
    expect(added.ok).toBe(true);

    recordTaskWishOutcome(
      {
        id: 't-fail-1',
        agentId: 'builder',
        status: 'failed',
        title: 'Build missing doc',
        error: 'artifact_verification_failed: missing output',
        input: { wishId: 'WISH-LINK-1', outputPath: path.join(tmpRoot, 'NOPE.md') },
      },
      { repoRoot: tmpRoot, stateDir },
    );
    const afterFail = loadWishlist({ repoRoot: tmpRoot, stateDir }).wishes.find((w) => w.id === 'WISH-LINK-1');
    expect(afterFail?.status).toBe('failed');
    expect(afterFail?.verdictLog.some((v) => v.verdict === 'failed')).toBe(true);
  });

  it('guards browser imports when process is undefined', async () => {
    vi.resetModules();
    vi.stubGlobal('process', undefined);
    try {
      const mod = await import('../cortex-agent/wishlist-ledger');
      expect(mod.getWishlistSummary().total).toBe(0);
      expect(mod.loadWishlist().wishes).toEqual([]);
      expect(mod.addWish({ wishStatement: 'x', origin: 'y' }).ok).toBe(false);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
});
