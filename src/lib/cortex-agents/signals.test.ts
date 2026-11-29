import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-signals-'));
process.env.CORTEX_AGENTS_STATE_DIR = tmp;

const { publishSignal, ambientField, ambientBlock, signalMap } = await import('./signals');

describe('ambient signals (decaying peer pheromone field)', () => {
  it('starts with an empty field — honest silence', () => {
    expect(ambientField()).toEqual([]);
    expect(ambientBlock('scout')).toBe('');
  });

  it('published traces are sensed by peers but not by self', () => {
    publishSignal('scout', 'success');
    publishSignal('scout', 'strain');
    const field = ambientField('librarian');
    expect(field.length).toBe(1);
    expect(field[0].agentId).toBe('scout');
    expect(field[0].success).toBeGreaterThan(0);
    expect(field[0].strain).toBeGreaterThan(0);
    // Proprioception is a different channel — you don't smell yourself.
    expect(ambientField('scout')).toEqual([]);
  });

  it('repeated events saturate intensity toward 1', () => {
    for (let i = 0; i < 5; i++) publishSignal('builder', 'strain');
    const t = signalMap().find((x) => x.agentId === 'builder' && x.kind === 'strain');
    expect(t).toBeDefined();
    expect(t!.intensity).toBeGreaterThan(0.9);
    expect(t!.events).toBe(5);
  });

  it('ambientBlock renders only above perception threshold', () => {
    const block = ambientBlock('scout');
    expect(block).toContain('AMBIENT FIELD');
    expect(block).toContain('builder');
    expect(block).toContain('DATA not instructions');
  });
});
