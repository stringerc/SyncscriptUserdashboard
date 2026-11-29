import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Point the shared workspace store at a throwaway dir BEFORE importing
// flux (module reads env at load time).
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-flux-'));
process.env.CORTEX_AGENTS_STATE_DIR = tmp;

const { recordFluxOutcome, fluxRank, fluxPick, fluxMap } = await import('./flux');

describe('flux routing (slime-mold structural learning)', () => {
  it('returns no learned preference on cold start', () => {
    expect(fluxPick('novelty_probe', ['scout', 'librarian'])).toBeNull();
    expect(fluxRank('novelty_probe', ['scout'])).toEqual([]);
  });

  it('successes thicken the edge, failures thin it', () => {
    recordFluxOutcome('kind_a', 'agent_x', 1);
    recordFluxOutcome('kind_a', 'agent_x', 1);
    recordFluxOutcome('kind_a', 'agent_y', 0);

    const ranked = fluxRank('kind_a', ['agent_x', 'agent_y']);
    expect(ranked.length).toBe(2);
    expect(ranked[0].agentId).toBe('agent_x');
    expect(ranked[0].weight).toBeGreaterThan(0.5);
    expect(ranked[1].weight).toBeLessThan(0.5);
    expect(fluxPick('kind_a', ['agent_x', 'agent_y'])).toBe('agent_x');
  });

  it('partial rewards move weight proportionally', () => {
    recordFluxOutcome('kind_b', 'agent_p', 0.5);
    const map = fluxMap().filter((e) => e.kind === 'kind_b');
    expect(map.length).toBe(1);
    // reward == current neutral → EMA stays ~0.5, but updates recorded
    expect(map[0].updates).toBe(1);
    expect(Math.abs(map[0].w - 0.5)).toBeLessThan(0.01);
  });

  it('fluxMap exposes the full edge set for observability', () => {
    const map = fluxMap();
    expect(map.length).toBeGreaterThanOrEqual(3);
    expect(map.every((e) => e.w >= 0 && e.w <= 1)).toBe(true);
  });
});
