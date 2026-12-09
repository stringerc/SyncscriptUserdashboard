import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { verifyArtifactOnDisk, verifyArtifactContent } from '../cortex-agents/workers-shared';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-verify-'));
const NOW = Date.now();

function write(rel: string, content: string) {
  const p = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  return p;
}

beforeEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
});

describe('verifyArtifactOnDisk — builder self-verification', () => {
  it('missing file → missing', () => {
    expect(verifyArtifactOnDisk(path.join(tmp, 'nope.md'), 'step:write_file', NOW).verdict).toBe('missing');
  });

  it('empty file → empty', () => {
    const p = write('empty.md', '');
    expect(verifyArtifactOnDisk(p, 'step:write_file', NOW).verdict).toBe('empty');
  });

  it('directory → not-a-file', () => {
    fs.mkdirSync(path.join(tmp, 'adir.md'), { recursive: true });
    expect(verifyArtifactOnDisk(path.join(tmp, 'adir.md'), 'step:write_file', NOW).verdict).toBe('not-a-file');
  });

  it('substantive markdown → verified', () => {
    const p = write('doc.md', '# Title\n\n' + 'real content line. '.repeat(10));
    expect(verifyArtifactOnDisk(p, 'step:write_file', NOW).verdict).toBe('verified');
  });

  it('tiny markdown stub → stub', () => {
    const p = write('stub.md', 'ok');
    expect(verifyArtifactOnDisk(p, 'step:write_file', NOW).verdict).toBe('stub');
  });

  it('small but structured artifact → verified (3-line grocery list is real)', () => {
    const p = write('list.md', 'Chicken breast\nBroccoli\nRice\n');
    expect(verifyArtifactOnDisk(p, 'step:write_file', NOW).verdict).toBe('verified');
  });

  it('valid JSON → verified; malformed JSON → invalid-json', () => {
    const good = write('data.json', '{"a":1}');
    const bad = write('bad.json', '{"a":');
    expect(verifyArtifactOnDisk(good, 'step:write_file', NOW).verdict).toBe('verified');
    expect(verifyArtifactOnDisk(bad, 'step:write_file', NOW).verdict).toBe('invalid-json');
  });

  it('edit_file on untouched file → not-modified; fresh edit → verified', () => {
    const stale = write('old.ts', 'const x = 1;\n'.repeat(10));
    const old = new Date(NOW - 60_000);
    fs.utimesSync(stale, old, old);
    expect(verifyArtifactOnDisk(stale, 'step:edit_file', NOW).verdict).toBe('not-modified');

    const fresh = write('new.ts', 'const y = 2;\n'.repeat(10));
    expect(verifyArtifactOnDisk(fresh, 'step:edit_file', NOW).verdict).toBe('verified');
  });

  it('write_file on old file still verifies — write claims need existence, not freshness', () => {
    const p = write('w.ts', 'const z = 3;\n'.repeat(10));
    const old = new Date(NOW - 60_000);
    fs.utimesSync(p, old, old);
    expect(verifyArtifactOnDisk(p, 'step:write_file', NOW).verdict).toBe('verified');
  });
});

describe('verifyArtifactContent — content correctness, not just existence', () => {
  const INSTR = 'Create a pretrial checklist covering discovery deadlines and witness lists for the custody hearing';

  it('placeholder prose → placeholder-content', () => {
    const p = write('ph.md', '# Checklist\n\nContent goes here.\n\n[lorem ipsum dolor sit amet]\n');
    expect(verifyArtifactContent(p, INSTR).verdict).toBe('placeholder-content');
  });

  it('repeated-line stub → repetitive-content', () => {
    const p = write('rep.md', Array.from({ length: 30 }, (_, i) => `Deadline item number ${i % 3} pending review`).join('\n'));
    expect(verifyArtifactContent(p, INSTR).verdict).toBe('repetitive-content');
  });

  it('real prose with instruction vocabulary → verified', () => {
    const p = write('real.md', '# Pretrial Checklist\n\nDiscovery deadline: responses due before the custody hearing.\nWitness list: three custodians, one clerk.\n' + 'Additional procedural detail follows. '.repeat(8));
    const r = verifyArtifactContent(p, INSTR);
    expect(r.verdict).toBe('verified');
  });

  it('syntactically broken JS → syntax-error; valid JS → verified', () => {
    const bad = write('bad.js', 'function x( { return ;');
    const good = write('good.js', 'function x() { return 1; }\nmodule.exports = x;\n');
    expect(verifyArtifactContent(bad, 'write a helper module').verdict).toBe('syntax-error');
    expect(verifyArtifactContent(good, 'write a helper module').verdict).toBe('verified');
  });

  it('broken Python → syntax-error', () => {
    const p = write('bad.py', 'def foo(:\n    pass\n');
    expect(verifyArtifactContent(p, 'write a script').verdict).toBe('syntax-error');
  });

  it('unrelated content → verified verdict with off-topic note (soft signal)', () => {
    const p = write('alien.md', '# Banana Bread\n\nPreheat oven to 350. Mix flour, sugar, eggs.\n' + 'Fold in walnuts gently. '.repeat(10));
    const r = verifyArtifactContent(p, INSTR);
    expect(r.verdict).toBe('verified');
    expect(r.note).toMatch(/unrelated/);
  });

  it('non-text artifacts skip prose heuristics', () => {
    const p = write('cfg.yaml', 'key: value\nother: 123\n');
    expect(verifyArtifactContent(p, INSTR).verdict).toBe('verified');
  });
});
