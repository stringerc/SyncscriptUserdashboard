import { describe, it, expect, afterEach, vi } from 'vitest';

// Hermetic contention ledger — same isolation as fleet-scheduler.test.ts:
// forecastAgentSaturation reads the learned hour-of-day profile, and a
// live dev server's real lock events could move the numbers. Empty
// ledger → hourlyAvg null → forecast degrades to live intent/utilization
// signals, which the tests control directly via registerFleetIntent.
vi.hoisted(() => {
  process.env.CORTEX_LOCK_CONTENTION_FILE =
    `${process.env.TMPDIR || '/tmp'}/lock-contention-handoff-${Date.now()}-${Math.random().toString(36).slice(2)}.json`;
});

import {
  scanHandoffOpportunities, listHandoffProposals, resolveHandoffProposal,
  markHandoffExecuted, recordHandoffOutcome, getHandoffProposal,
  _resetHandoffsForTest, type HandoffWorld, type HandoffAgentView, type HandoffTaskView,
} from '../cortex-agents/fleet-handoff';
import { registerFleetIntent, clearFleetIntent } from '../cortex-agents/fleet-intents';

const RUN = Date.now().toString(36);
const P = (n: string) => `/fhandoff-${RUN}/${n}.md`;

function agent(id: string, over: Partial<HandoffAgentView> = {}): HandoffAgentView {
  return {
    id, name: id, role: 'builder', blurb: 'builds code and docs',
    concurrency: 2, status: 'idle', running: 0, queued: 0, ...over,
  };
}

function task(id: string, agentId: string, over: Partial<HandoffTaskView> = {}): HandoffTaskView {
  return {
    id, agentId, kind: 'build', title: `task ${id}`,
    input: { instruction: 'write a report' }, status: 'queued', ...over,
  };
}

function world(agents: HandoffAgentView[], queued: HandoffTaskView[]): HandoffWorld {
  return { agents, queued, kindAvgMs: {}, kindMedianMs: {} };
}

/** Give `agentId` n live intents — each raises its intentLoad and
 *  therefore its projected saturation (the "cresting" signal). Paths
 *  stay non-overlapping so dependencyBonus doesn't fire accidentally. */
function crest(agentId: string, n: number, taskPrefix: string) {
  for (let i = 0; i < n; i++) {
    registerFleetIntent({
      taskId: `${taskPrefix}-${i}`, agentId, kind: 'build',
      summary: `crest work ${i}`, paths: [P(`${taskPrefix}-${i}`)], priority: 1,
    });
  }
}

afterEach(() => {
  _resetHandoffsForTest();
  for (const id of ['crestA-0','crestA-1','crestA-2','depT0']) clearFleetIntent(id);
});

describe('fleet-handoff — cross-team predictive load balancing', () => {
  it('proposes a crest→trough move when forecasts diverge', () => {
    const a = agent('agentA', { queued: 1 });
    const b = agent('agentB', { role: 'scribe', blurb: 'writes reports and documents', name: 'scribe' });
    crest('agentA', 3, 'crestA');           // A is cresting
    const t = task('t1', 'agentA', {
      kind: 'doc',
      title: 'write the quarterly report document',
      input: { instruction: 'write a detailed report document' },
    });
    const props = scanHandoffOpportunities(world([a, b], [t]));
    expect(props).toHaveLength(1);
    expect(props[0].fromAgentId).toBe('agentA');
    expect(props[0].toAgentId).toBe('agentB');
    expect(props[0].status).toBe('pending');
    expect(props[0].reasons.join(' ')).toMatch(/forecast|peak-eta/);
  });

  it('never proposes for deep-work or urgent tasks — protected classes', () => {
    const a = agent('agentA', { queued: 2 });
    const b = agent('agentB');
    crest('agentA', 3, 'crestA');
    const deep = task('deep1', 'agentA', { input: { instruction: 'report', deepWork: true } });
    const urgent = task('urg1', 'agentA', { input: { instruction: 'report', priority: 'urgent' } });
    const props = scanHandoffOpportunities(world([a, b], [deep, urgent]));
    expect(props).toHaveLength(0);
  });

  it('penalizes targets whose queue already holds path-overlapping work', () => {
    const a = agent('agentA', { queued: 2 });
    const b = agent('agentB', { queued: 1 });
    crest('agentA', 3, 'crestA');
    const shared = P('contended');
    const t = task('t2', 'agentA', { input: { files: [shared], instruction: 'report' } });
    const blocker = task('t3', 'agentB', { input: { files: [shared], instruction: 'other' } });
    const props = scanHandoffOpportunities(world([a, b], [t, blocker]));
    // The conflict penalty (-0.30) should push the composite below threshold.
    expect(props.find((p) => p.taskId === 't2')).toBeUndefined();
  });

  it('rewards shared-context dependency: task paths overlap target intents', () => {
    const a = agent('agentA', { queued: 1 });
    const b = agent('agentB', { queued: 0 });
    crest('agentA', 3, 'crestA');
    // B holds a live intent on the same file the task will touch.
    registerFleetIntent({
      taskId: 'depT0', agentId: 'agentB', kind: 'build',
      summary: 'dependent upstream work', paths: [P('shared-dep')], priority: 1,
    });
    const t = task('t4', 'agentA', { input: { files: [P('shared-dep')], instruction: 'report' } });
    const props = scanHandoffOpportunities(world([a, b], [t]));
    expect(props).toHaveLength(1);
    expect(props[0].toAgentId).toBe('agentB');
    expect(props[0].reasons.join(' ')).toContain('shared-context');
  });

  it('boosts velocity: a faster agent on this kind scores higher', () => {
    const a = agent('agentA', { queued: 1 });
    const b = agent('agentB', { queued: 0 });
    const c = agent('agentC', { queued: 0 });
    crest('agentA', 3, 'crestA');
    // No forecast divergence between B and C (both calm) — velocity is
    // the tiebreaker. B averages 10s on 'build', C averages 100s.
    const w = world([a, b, c], [task('t5', 'agentA')]);
    w.kindAvgMs['agentB|build'] = 10_000;
    w.kindAvgMs['agentC|build'] = 100_000;
    w.kindMedianMs['build'] = 50_000;
    const props = scanHandoffOpportunities(w);
    expect(props).toHaveLength(1);
    expect(props[0].toAgentId).toBe('agentB');
    expect(props[0].reasons.join(' ')).toContain('velocity');
  });

  it('consent gate: proposals sit pending until approve/reject', () => {
    const a = agent('agentA', { queued: 1 });
    const b = agent('agentB');
    crest('agentA', 3, 'crestA');
    scanHandoffOpportunities(world([a, b], [task('t6', 'agentA')]));
    const p = getHandoffProposal('t6');
    expect(p?.status).toBe('pending');
    expect(resolveHandoffProposal('t6', 'approve')?.status).toBe('approved');
    // Approved proposals can't be re-resolved.
    expect(resolveHandoffProposal('t6', 'reject')).toBeNull();
    markHandoffExecuted('t6');
    expect(getHandoffProposal('t6')?.status).toBe('executed');
    expect(listHandoffProposals('executed')).toHaveLength(1);
  });

  it('collaboration yield: outcomes land on the proposal record', () => {
    const a = agent('agentA', { queued: 1 });
    const b = agent('agentB');
    crest('agentA', 3, 'crestA');
    scanHandoffOpportunities(world([a, b], [task('t7', 'agentA')]));
    recordHandoffOutcome('t7', true, 42_000);
    expect(getHandoffProposal('t7')?.outcome).toEqual({ ok: true, durationMs: 42_000 });
  });

  it('no proposal when forecasts are symmetric — honest null', () => {
    const a = agent('agentA', { queued: 1 });
    const b = agent('agentB');
    // Neither side cresting, no velocity/skill/dependency edge → the
    // scanner must NOT invent a reason to move work.
    const props = scanHandoffOpportunities(world([a, b], [task('t8', 'agentA')]));
    expect(props).toHaveLength(0);
  });

  it('retired and offline agents can never receive handoffs', () => {
    const a = agent('agentA', { queued: 1 });
    const dead = agent('agentDead', { status: 'retired' });
    const off = agent('agentOff', { status: 'offline' });
    crest('agentA', 3, 'crestA');
    const props = scanHandoffOpportunities(world([a, dead, off], [task('t9', 'agentA')]));
    expect(props).toHaveLength(0);
  });
});
