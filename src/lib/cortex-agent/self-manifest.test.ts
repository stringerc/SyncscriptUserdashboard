import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { buildSelfManifest, selfManifestDiff, maintainSelfManifest, type SelfManifestSnapshot } from './self-manifest';

const ENV = 'CORTEX_SELF_MANIFEST_FILE';
let tmpDir: string;
let manifestFile: string;

function snap(partial: Partial<SelfManifestSnapshot>): SelfManifestSnapshot {
  return {
    ts: Date.now(), commit: 'aaaa1111', provider: 'p', model: 'm', protocol: 'openai',
    turnsServed: 1, toolCount: 53, agentModules: 88, fleetModules: 92,
    learnedSkills: 5, capabilitiesCovered: 10, fleetHealthy: 8, fleetTotal: 39,
    calibrationRate: 0.9, sloPassing: 14, sloTotal: 15, learnedActions: 6,
    ...partial,
  };
}

describe('self-manifest versioning + diff', () => {
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'selfmanifest-'));
    manifestFile = path.join(tmpDir, 'manifest.jsonl');
    process.env[ENV] = manifestFile;
  });
  afterEach(() => {
    delete process.env[ENV];
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('buildSelfManifest measures live state with honest nulls', () => {
    const s = buildSelfManifest();
    expect(s).not.toBeNull();
    expect(s!.commit).toBeTruthy();
    expect(s!.agentModules).toBeGreaterThan(0);
    expect(s!.toolCount === null || typeof s!.toolCount === 'number').toBe(true);
  });

  it('diff reports field-level transitions between snapshots', () => {
    fs.writeFileSync(manifestFile,
      JSON.stringify(snap({ ts: 1000, commit: 'aaaa1111', provider: 'groq#old' })) + '\n' +
      JSON.stringify(snap({ ts: 2000, commit: 'bbbb2222', provider: 'nvidia#new', learnedSkills: 6 })) + '\n');
    const d = selfManifestDiff()!;
    expect(d.snapshots).toBe(2);
    const fields = d.changes.map((c) => c.field);
    expect(fields).toContain('commit');
    expect(fields).toContain('provider');
    expect(fields).toContain('learnedSkills');
    expect(fields).not.toContain('fleetTotal'); // unchanged — not noise
    const commitChange = d.changes.find((c) => c.field === 'commit')!;
    expect(commitChange.from).toBe('aaaa1111');
    expect(commitChange.to).toBe('bbbb2222');
  });

  it('diff on single snapshot reports zero changes honestly', () => {
    fs.writeFileSync(manifestFile, JSON.stringify(snap({ ts: Date.now() })) + '\n');
    const d = selfManifestDiff()!;
    expect(d.snapshots).toBe(1);
    expect(d.changes).toEqual([]);
  });

  it('empty manifest reports honest empty state', () => {
    const d = selfManifestDiff()!;
    expect(d.snapshots).toBe(0);
    expect(d.lastSnapshotAt).toBeNull();
  });
});
