import { describe, it, expect, beforeEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.hoisted(() => {
  process.env.CORTEX_AGENTS_STATE_DIR = '/tmp/cortex-artifact-gate-test-state';
  process.env.CORTEX_REPO_ROOT = '/tmp/cortex-artifact-gate-repo';
  process.env.OBSIDIAN_VAULT_PATH = '/tmp/cortex-vault-test';
});

import {
  verifyArtifactOnDisk,
  verifyArtifactContent,
  ArtifactVerificationError,
  extractShellWriteTargets,
  collectExpectedArtifacts,
} from '../cortex-agents/workers-shared';
import { AgentRuntime } from '../cortex-agents/runtime';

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

describe('AgentRuntime — fail-closed self-verifying builder gate (no ghost completions)', () => {
  beforeEach(() => {
    fs.rmSync('/tmp/cortex-artifact-gate-test-state', { recursive: true, force: true });
    fs.rmSync('/tmp/cortex-artifact-gate-repo', { recursive: true, force: true });
  });

  it('extracts shell redirect targets and input expectedArtifacts uniformly', () => {
    const targets = extractShellWriteTargets('cat src.md | tee ./OUT.md && echo done >> "logs/run.txt"', tmp);
    expect(targets).toEqual([path.join(tmp, 'OUT.md'), path.join(tmp, 'logs/run.txt')]);
    const collected = collectExpectedArtifacts({
      kind: 'build',
      input: {
        workspace: tmp,
        expectedArtifacts: ['A.md', { path: 'nested/B.json' }],
      },
    });
    expect(collected.map((c) => c.path)).toEqual([path.join(tmp, 'A.md'), path.join(tmp, 'nested/B.json')]);
  });

  it('blocks status=completed and increments tasksFailed when declared outputPath does not exist on disk', async () => {
    const rt = new AgentRuntime();
    const missingOut = path.join(tmp, 'GHOST_PRETRIAL_CHECKLIST.md');
    rt.registerWorker('builder', async () => ({
      stepsExecuted: 2,
      note: 'model claimed done without writing file',
    }));
    const { ok, task } = rt.submitTask('builder', 'doc', 'Ghost checklist regression', {
      outputPath: missingOut,
      workspace: tmp,
      noRetry: true,
    });
    expect(ok).toBe(true);
    await vi.waitFor(() => {
      expect(rt.snapshot().tasks.find((t) => t.id === task!.id)?.status).toBe('failed');
    }, { timeout: 3000 });
    const done = rt.snapshot().tasks.find((t) => t.id === task!.id);
    expect(done?.error).toContain('artifact_verification_failed');
    expect((done?.result as any)?.artifactVerification?.failures?.[0]?.verdict).toBe('missing');
    expect(rt.getAgent('builder')?.tasksCompleted).toBe(0);
    expect(rt.getAgent('builder')?.tasksFailed).toBe(1);
  });

  it('blocks status=completed when worker throws ArtifactVerificationError or returns verified=false', async () => {
    const rt = new AgentRuntime();
    rt.registerWorker('builder', async () => {
      throw new ArtifactVerificationError(
        'artifact_verification_failed: CHECKLIST.md=empty',
        { declared: 1, verified: 0, failures: [{ path: path.join(tmp, 'CHECKLIST.md'), via: 'step:write_file', verdict: 'empty', bytes: 0 }], allVerified: false },
        { stepsExecuted: 1 },
      );
    });
    const { task: t1 } = rt.submitTask('builder', 'build', 'Thrown artifact error', { noRetry: true });
    await vi.waitFor(() => {
      expect(rt.snapshot().tasks.find((t) => t.id === t1!.id)?.status).toBe('failed');
    }, { timeout: 3000 });
    const failed1 = rt.snapshot().tasks.find((t) => t.id === t1!.id);
    expect((failed1?.result as any)?.artifactVerification?.failures?.[0]?.verdict).toBe('empty');
    expect(rt.getAgent('builder')?.tasksCompleted).toBe(0);

    rt.registerWorker('scout', async () => ({ verified: false, outputPath: path.join(tmp, 'MISSING.md') }));
    const { task: t2 } = rt.submitTask('scout', 'research', 'Unverified flag', { noRetry: true });
    await vi.waitFor(() => {
      expect(rt.snapshot().tasks.find((t) => t.id === t2!.id)?.status).toBe('failed');
    }, { timeout: 3000 });
    expect(rt.getAgent('scout')?.tasksCompleted).toBe(0);
  });

  it('marks task completed and increments tasksCompleted ONLY when declared artifact exists and is valid on disk', async () => {
    const rt = new AgentRuntime();
    const realOut = path.join(tmp, 'REAL_CHECKLIST.md');
    rt.registerWorker('builder', async () => {
      fs.writeFileSync(realOut, '# Verified Checklist\n\n- [x] File landed on disk before completion.\n');
      return { outputPath: realOut, verified: true };
    });
    const { task } = rt.submitTask('builder', 'doc', 'Valid checklist deliverable', {
      outputPath: realOut,
      workspace: tmp,
      noRetry: true,
    });
    await vi.waitFor(() => {
      expect(rt.snapshot().tasks.find((t) => t.id === task!.id)?.status).toBe('completed');
    }, { timeout: 3000 });
    expect(rt.getAgent('builder')?.tasksCompleted).toBe(1);
    expect(rt.getAgent('builder')?.tasksFailed).toBe(0);
  });
});
