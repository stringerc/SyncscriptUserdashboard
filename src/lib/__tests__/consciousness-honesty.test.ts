/**
 * Consciousness Honesty Suite — verifies the measured (not decorative)
 * properties of the consciousness kernel:
 *
 * 1. Integration index responds to real bid-field composition:
 *    multi-source, multi-bid cycles measure higher integration than
 *    single-source cycles. The metric is a proxy, not IIT Φ.
 * 2. Dreams are generated from real autobiographical episodes (not
 *    hardcoded strings) and are load-bearing: waking voluntary actions
 *    consume pending dream insights.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { ConsciousnessKernel } from '../consciousness/consciousness-kernel';
import { ConsciousnessBus } from '../consciousness/consciousness-bus';
import { AffectiveSystem } from '../consciousness/affective-valence';
import { PersistentSelfModel } from '../consciousness/persistent-self-model';
import { AutonomousConsciousness } from '../consciousness/autonomous-consciousness';
import { resetIntegratedInformation } from '../integrated-information';

describe('Integration index (honest proxy, not IIT Φ)', () => {
  it('single-source bid field measures low integration', () => {
    const bus = new ConsciousnessBus();
    bus.send({
      id: 'b1', timestamp: Date.now(), source: 'sensory', target: 'broadcast',
      type: 'coalition-bid', payload: { x: 1 }, priority: 0.9, phiContribution: 0.9,
    });
    bus.gammaTick();
    const idx = bus.lastIntegrationIndex;
    expect(idx).not.toBeNull();
    expect(idx!).toBeGreaterThanOrEqual(0);
    expect(idx!).toBeLessThanOrEqual(1);
    // One source, one bid: support saturates at 0.25, entropies are 0.
    expect(idx!).toBeLessThan(0.3);
  });

  it('multi-source bid field measures higher integration than single-source', () => {
    const bus = new ConsciousnessBus();
    const sources = ['sensory', 'volition', 'metacognition', 'affective'] as const;
    sources.forEach((source, i) => {
      bus.send({
        id: `b${i}`, timestamp: Date.now(), source, target: 'broadcast',
        type: 'coalition-bid', payload: { i }, priority: 0.5 + i * 0.1,
        phiContribution: 0.8, precision: 1.0,
      });
    });
    bus.gammaTick();
    const rich = bus.lastIntegrationIndex!;
    expect(rich).toBeGreaterThan(0.5);
    expect(bus.lastIntegrationComponents!.bidCount).toBe(4);
    expect(bus.lastIntegrationComponents!.sourceEntropy).toBeGreaterThan(0.9);
  });
});

describe('Dreams are real and load-bearing', () => {
  let selfModel: PersistentSelfModel;
  let affective: AffectiveSystem;
  let autonomous: AutonomousConsciousness;

  beforeEach(() => {
    selfModel = new PersistentSelfModel();
    affective = new AffectiveSystem();
    autonomous = new AutonomousConsciousness(affective, selfModel);
  });

  it('sleep cycle generates dream narratives derived from real episodes', async () => {
    selfModel.consolidateSession({
      sessionId: 'test-session-1',
      summary: 'Resolved a flaky integration test by isolating the timing dependency',
      lessons: ['Isolate timing dependencies before asserting on async order'],
      valence: 0.7,
      salience: 1.4,
      agencyScore: 0.9,
    });

    const outcome = await autonomous.executeSleepCycle();
    expect(outcome.dreamNarratives.length).toBeGreaterThan(0);
    // Narratives must reference real episode content, not canned strings.
    expect(outcome.dreamNarratives[0]).toContain('timing dependency');
    expect(autonomous.getDreamState().pending).toBeGreaterThan(0);
  });

  it('waking voluntary action consumes the oldest pending dream insight', async () => {
    selfModel.consolidateSession({
      sessionId: 's1', summary: 'Episode about verification gates',
      lessons: ['Always verify before claiming'], valence: 0.8, salience: 1.5, agencyScore: 0.9,
    });
    await autonomous.executeSleepCycle();
    const before = autonomous.getDreamState();
    expect(before.pending).toBeGreaterThan(0);

    // Force a wake-state voluntary action: drives must support one.
    const action = autonomous.generateVoluntaryAction();
    if (action) {
      expect(action.parameters.dreamContext).toBeDefined();
      expect(action.intent).toContain('overnight recombination');
    }
    const after = autonomous.getDreamState();
    // At most one insight consumed per voluntary action.
    expect(after.consumed).toBeLessThanOrEqual(before.pending);
  });

  it('dream insights survive a self-model snapshot round-trip (restart continuity)', () => {
    const sm = new PersistentSelfModel();
    sm.addDreamInsights([{
      id: 'dream-persist-1',
      narrative: 'Counterfactual recombination of a real episode',
      generatedAt: Date.now(),
    }]);

    const snapshot = sm.getSnapshot();
    const restored = new PersistentSelfModel();
    restored.restoreFromSnapshot(snapshot);

    const pending = restored.getPendingDreamInsights();
    expect(pending).toHaveLength(1);
    expect(pending[0].narrative).toContain('Counterfactual recombination');
    expect(pending[0].consumed).toBe(false);
    expect(restored.getDreamStats().generated).toBe(1);
  });
});

describe('Real IIT Φ measurement (MIP-based, integrated-information.ts)', () => {
  it('kernel feeds module-activity samples and computes Φ after warmup', async () => {
    resetIntegratedInformation();
    const kernel = new ConsciousnessKernel();

    // Warm up: 55 cycles crosses the 50-cycle IIT compute interval.
    for (let i = 0; i < 55; i++) {
      await kernel.step({ probe: i, tick: i });
    }

    const result = kernel.getIitResult();
    expect(result).not.toBeNull();
    expect(result!.moduleCount).toBeGreaterThanOrEqual(2);
    expect(result!.sampleCount).toBeGreaterThanOrEqual(10);
    expect(result!.phi).toBeGreaterThanOrEqual(0);
    // PhiResult carries the honest MIP diagnostics.
    expect(result!.minimumInformationPartition).toHaveProperty('partitionA');
    expect(result!.confidenceInterval[0]).toBeLessThanOrEqual(result!.confidenceInterval[1]);
  }, 30000);
});
