import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  registerFleetIntent,
  heartbeatFleetIntent,
  noteFleetIntentPaths,
  clearFleetIntent,
  activeFleetIntents,
  relatedFleetIntents,
  fleetIntentPulseBlock,
  intentKeywords,
  fleetIntentBoost,
} from '../cortex-agents/fleet-intents';
import { effectiveTaskLockPriority, taskLockPriority } from '../cortex-agents/workers-shared';

afterEach(() => {
  vi.useRealTimers();
  for (const i of activeFleetIntents()) clearFleetIntent(i.taskId);
});

describe('fleet-intents', () => {
  it('registers and lists live intents, excluding self', () => {
    registerFleetIntent({ taskId: 't1', agentId: 'builder', kind: 'build', summary: 'fix auth', keywords: ['auth', 'login'] });
    registerFleetIntent({ taskId: 't2', agentId: 'scribe', kind: 'doc', summary: 'write auth doc', keywords: ['auth'] });
    expect(activeFleetIntents().length).toBe(2);
    expect(activeFleetIntents('t1').map((i) => i.taskId)).toEqual(['t2']);
  });

  it('re-registering same taskId refreshes instead of duplicating', () => {
    registerFleetIntent({ taskId: 't1', agentId: 'builder', kind: 'build', summary: 'first' });
    registerFleetIntent({ taskId: 't1', agentId: 'builder', kind: 'build', summary: 'second', keywords: ['x'] });
    const all = activeFleetIntents();
    expect(all.length).toBe(1);
    expect(all[0].summary).toBe('second');
    expect(all[0].keywords).toContain('x');
  });

  it('expires intents past the TTL', () => {
    vi.useFakeTimers();
    registerFleetIntent({ taskId: 't1', agentId: 'builder', kind: 'build', summary: 'stale' });
    vi.advanceTimersByTime(5 * 60_000);
    expect(activeFleetIntents().length).toBe(0);
  });

  it('heartbeat keeps an intent alive past the TTL', () => {
    vi.useFakeTimers();
    registerFleetIntent({ taskId: 't1', agentId: 'builder', kind: 'build', summary: 'long task' });
    vi.advanceTimersByTime(3 * 60_000);
    heartbeatFleetIntent('t1');
    vi.advanceTimersByTime(3 * 60_000);
    expect(activeFleetIntents().length).toBe(1);
  });

  it('noteFleetIntentPaths strips file: prefixes into paths', () => {
    registerFleetIntent({ taskId: 't1', agentId: 'builder', kind: 'build', summary: 'edit' });
    noteFleetIntentPaths('t1', ['file:/repo/src/a.ts', 'file:/repo/src/b.ts']);
    const i = activeFleetIntents()[0];
    expect(i.paths).toEqual(['/repo/src/a.ts', '/repo/src/b.ts']);
  });

  it('relatedFleetIntents scores path overlap above keyword overlap', () => {
    registerFleetIntent({ taskId: 't1', agentId: 'builder', kind: 'build', summary: 'auth refactor', keywords: ['auth'], paths: ['/repo/src/auth.ts'] });
    registerFleetIntent({ taskId: 't2', agentId: 'scribe', kind: 'doc', summary: 'unrelated docs', keywords: ['auth', 'docs'], paths: ['/repo/docs/x.md'] });
    const rel = relatedFleetIntents({ taskId: 't3', keywords: ['auth'], paths: ['/repo/src/auth.ts'] });
    expect(rel[0].taskId).toBe('t1'); // path hit (3) + keyword (1) = 4 > t2's 2 keywords
    expect(rel[0].sharedPaths).toContain('/repo/src/auth.ts');
  });

  it('pulse block names overlapping live work and stays silent when fleet is idle', () => {
    expect(fleetIntentPulseBlock({ taskId: 't1', keywords: ['nothing'] })).toBe('');
    registerFleetIntent({ taskId: 't2', agentId: 'builder', kind: 'build', summary: 'refactor auth module', keywords: ['auth', 'refactor'], paths: ['/repo/src/auth.ts'] });
    const block = fleetIntentPulseBlock({ taskId: 't1', keywords: ['auth'], paths: ['/repo/src/auth.ts'] });
    expect(block).toContain('FLEET PULSE');
    expect(block).toContain('builder/build');
    expect(block).toContain('refactor auth module');
    expect(block).toContain('/repo/src/auth.ts');
  });

  it('pulse block reports unrelated live agents without overlap framing', () => {
    registerFleetIntent({ taskId: 't2', agentId: 'scribe', kind: 'doc', summary: 'custody brief', keywords: ['custody'] });
    const block = fleetIntentPulseBlock({ taskId: 't1', keywords: ['auth', 'login'] });
    expect(block).toContain('FLEET PULSE');
    expect(block).toContain('none overlap');
  });

  it('intentKeywords extracts meaningful terms only', () => {
    const kw = intentKeywords('Fix the AUTH module and the login-flow redirect bug');
    expect(kw).toContain('auth');
    expect(kw).toContain('login-flow');
    expect(kw).not.toContain('the');
    expect(kw.length).toBeLessThanOrEqual(40);
  });

  it('priority inheritance: overlapping urgent intent boosts dependent lower-priority intent', () => {
    registerFleetIntent({ taskId: 'low', agentId: 'builder', kind: 'build', summary: 'refactor auth', keywords: ['auth'], paths: ['/repo/src/auth.ts'], priority: 1 });
    expect(fleetIntentBoost('low')).toBe(0);
    registerFleetIntent({ taskId: 'high', agentId: 'sentinel', kind: 'verify', summary: 'urgent auth audit', keywords: ['auth'], paths: ['/repo/src/auth.ts'], priority: 3 });
    expect(fleetIntentBoost('low')).toBe(3); // overlap → inherits urgent priority
    expect(fleetIntentBoost('high')).toBe(0); // top of chain, nothing to inherit
    // effective lock priority reflects the boost (declared side comes
    // from task input — same source registerFleetIntent reads)
    expect(effectiveTaskLockPriority({ id: 'low', input: {} })).toBe(3);
    expect(effectiveTaskLockPriority({ id: 'high', input: { priority: 'urgent' } })).toBe(3);
  });

  it('priority inheritance: non-overlapping intents do not boost', () => {
    registerFleetIntent({ taskId: 'low', agentId: 'builder', kind: 'build', summary: 'docs work', keywords: ['docs'], paths: ['/repo/docs'], priority: 1 });
    registerFleetIntent({ taskId: 'high', agentId: 'sentinel', kind: 'verify', summary: 'urgent auth audit', keywords: ['auth'], paths: ['/repo/src/auth.ts'], priority: 3 });
    expect(fleetIntentBoost('low')).toBe(0);
    expect(effectiveTaskLockPriority({ id: 'low', input: {} })).toBe(1);
  });

  it('priority inheritance: boost decays when the urgent intent clears', () => {
    registerFleetIntent({ taskId: 'low', agentId: 'builder', kind: 'build', summary: 'refactor auth', keywords: ['auth'], priority: 1 });
    registerFleetIntent({ taskId: 'high', agentId: 'sentinel', kind: 'verify', summary: 'urgent auth audit', keywords: ['auth'], priority: 3 });
    expect(fleetIntentBoost('low')).toBe(3);
    clearFleetIntent('high');
    expect(fleetIntentBoost('low')).toBe(0);
    expect(effectiveTaskLockPriority({ id: 'low', input: {} })).toBe(1);
  });

  it('effectiveTaskLockPriority: declared urgent beats boost math', () => {
    expect(effectiveTaskLockPriority({ id: 'x', input: { priority: 'urgent' } })).toBe(3);
    expect(effectiveTaskLockPriority({ id: 'x', input: { priority: 'low' } })).toBe(0);
    expect(taskLockPriority({ input: { priority: 'high' } })).toBe(2);
  });
});
