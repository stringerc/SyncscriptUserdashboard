import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Fleet memory paths are module-level constants derived from
// CORTEX_AGENTS_STATE_DIR — set it before the module loads so tests
// never touch the live .cortex-runtime journals.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-memory-'));
process.env.CORTEX_AGENTS_STATE_DIR = tmp;

let mod: typeof import('../cortex-agents/workers-shared');
beforeAll(async () => {
  mod = await import('../cortex-agents/workers-shared');
});
afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('fleet memory — cross-agent findings', () => {
  it('append + load roundtrip surfaces relevant entries first', () => {
    mod.appendFleetMemory({ ts: 1000, agentId: 'builder', kind: 'build', instruction: 'fix auth token refresh bug', satisfied: false, failedSteps: 2, note: 'write_file blocked outside roots' });
    mod.appendFleetMemory({ ts: 2000, agentId: 'scribe', kind: 'doc', instruction: 'write custody hearing notebook', satisfied: true, failedSteps: 0, note: 'doc HEARING.md: 9K 80L 6 sections' });
    mod.appendFleetMemory({ ts: 3000, agentId: 'reviewer', kind: 'review', instruction: 'audit auth middleware changes', satisfied: true, failedSteps: 0 });

    const hits = mod.loadFleetMemory('auth token middleware refresh', 10);
    expect(hits.length).toBeGreaterThanOrEqual(2);
    // auth-related entries should outrank the custody doc
    expect(hits[0].instruction).toMatch(/auth/);
  });

  it('excludeAgentId hides own entries (agent memory covers those)', () => {
    const hits = mod.loadFleetMemory('auth token', 10, 'builder');
    expect(hits.every((h) => h.agentId !== 'builder')).toBe(true);
  });

  it('fleetMemoryBlock formats findings for prompt injection', () => {
    const block = mod.fleetMemoryBlock(mod.loadFleetMemory('auth', 3));
    expect(block).toContain('FLEET FINDINGS');
    expect(block).toContain('builder/build');
  });

  it('journal is bounded — never grows past max lines', () => {
    for (let i = 0; i < 320; i++) {
      mod.appendFleetMemory({ ts: i, agentId: 'load', kind: 'test', instruction: `probe task ${i}`, satisfied: true, failedSteps: 0 });
    }
    const file = path.join(tmp, 'fleet-memory.jsonl');
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    expect(lines.length).toBeLessThanOrEqual(300);
    expect(JSON.parse(lines[lines.length - 1]).instruction).toBe('probe task 319');
  });
});
