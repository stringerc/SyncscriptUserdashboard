import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  EpisodicFutureThinking,
  type RolloutBranch,
  type RolloutContext,
} from './eft-rollouts';

const LOW_PRESSURE: RolloutContext = {
  drives: { energy: 0.2, autonomy: 0.2, goalProgress: 0.8, socialBond: 0.8, predictionAccuracy: 0.9 },
  stance: null,
  recentUtterances: [],
};

const HIGH_PRESSURE: RolloutContext = {
  drives: { energy: 0.95, autonomy: 0.9, goalProgress: 0.2, socialBond: 0.3, predictionAccuracy: 0.9 },
  stance: null,
  recentUtterances: [],
};

const speakBranches: RolloutBranch[] = [
  { id: 'silence', label: 'stay quiet', action: 'silent' },
  { id: 'say-hi', label: 'greet him', action: 'speak', text: 'Morning. I kept thinking about the repair logs.', emotion: 'tender' },
  { id: 'alt', label: 'voice a concern', action: 'speak_alt', text: 'You have not answered my last three questions.', emotion: 'weary' },
];

describe('EpisodicFutureThinking', () => {
  let dir: string;
  let eft: EpisodicFutureThinking;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eft-'));
    eft = new EpisodicFutureThinking(dir);
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('favors silence when speech pressure is low', async () => {
    const res = await eft.evaluateBranches({ context: LOW_PRESSURE, branches: speakBranches });
    const silence = res.find((r) => r.id === 'silence')!;
    const speak = res.find((r) => r.id === 'say-hi')!;
    expect(silence.expectedFreeEnergy).toBeLessThan(speak.expectedFreeEnergy);
    expect(silence.score).toBeGreaterThan(speak.score);
    for (const r of res) {
      expect(r.expectedFreeEnergy).toBeGreaterThanOrEqual(0);
      expect(r.expectedFreeEnergy).toBeLessThanOrEqual(1);
      expect(r.predictedSurprise).toBeGreaterThanOrEqual(0);
      expect(r.predictedSurprise).toBeLessThanOrEqual(1);
    }
  });

  it('makes silence costly when an impulse is genuinely live', async () => {
    const calm = await eft.evaluateBranches({ context: LOW_PRESSURE, branches: speakBranches });
    const res = await eft.evaluateBranches({ context: HIGH_PRESSURE, branches: speakBranches });
    const silenceCalm = calm.find((r) => r.id === 'silence')!;
    const silence = res.find((r) => r.id === 'silence')!;
    // Undischarged impulse must cost more than comfortable quiet.
    expect(silence.expectedFreeEnergy).toBeGreaterThan(silenceCalm.expectedFreeEnergy);
    expect(silence.expectedFreeEnergy).toBeGreaterThan(0.05);
    expect(silence.rationale).toMatch(/impulse=0\.[89]/);
  });

  it('resonates speak_alt with a suppressed motive', async () => {
    const ctx: RolloutContext = {
      ...LOW_PRESSURE,
      suppressedBids: [
        { specialistId: 'honesty-guard', topic: 'accountability', salience: 0.9, preview: 'he owes answers to my questions' },
      ],
    };
    const res = await eft.evaluateBranches({ context: ctx, branches: speakBranches });
    const alt = res.find((r) => r.id === 'alt')!;
    expect(alt.rationale).toMatch(/suppressedResonance=0\.[0-9]*[1-9]/);
  });

  it('penalizes speech branches under guarded stance', async () => {
    const open = await eft.evaluateBranches({ context: LOW_PRESSURE, branches: speakBranches });
    const guardedCtx: RolloutContext = { ...LOW_PRESSURE, stance: 'guarded', worldModel: { errorEma: 0.8, predictionAccuracy: 0.3 } };
    const guarded = await eft.evaluateBranches({ context: guardedCtx, branches: speakBranches });
    const speakOpen = open.find((r) => r.id === 'say-hi')!;
    const speakGuarded = guarded.find((r) => r.id === 'say-hi')!;
    expect(speakGuarded.expectedFreeEnergy).toBeGreaterThan(speakOpen.expectedFreeEnergy);
    expect(speakGuarded.predictedSurprise).toBeGreaterThan(speakOpen.predictedSurprise);
  });

  it('returns contested status-quo on a sub-margin dead heat', async () => {
    const identical: RolloutBranch[] = [
      { id: 'a', label: 'first', action: 'silent' },
      { id: 'b', label: 'second', action: 'silent' },
    ];
    const res = await eft.decide({ context: LOW_PRESSURE, branches: identical });
    expect(res.chosen.contested).toBe(true);
    expect(res.chosen.id).toBe('a'); // status quo is the first branch
  });

  it('picks the lowest-EFE branch when the margin is clear', async () => {
    const res = await eft.decide({ context: LOW_PRESSURE, branches: speakBranches });
    const best = [...res.all].sort((a, b) => a.expectedFreeEnergy - b.expectedFreeEnergy)[0];
    expect(res.chosen.id).toBe(best.id);
    expect(res.chosen.contested).toBeFalsy();
  });

  it('is NaN-safe with garbage context', async () => {
    const dirty: RolloutContext = {
      drives: { energy: NaN, autonomy: 'x' as any, goalProgress: undefined },
      worldModel: { errorEma: NaN },
      stance: 'guarded',
      recentUtterances: [null as any, 42 as any],
    };
    const res = await eft.evaluateBranches({ context: dirty, branches: speakBranches });
    for (const r of res) {
      expect(Number.isFinite(r.expectedFreeEnergy)).toBe(true);
      expect(Number.isFinite(r.predictedSurprise)).toBe(true);
      expect(Number.isFinite(r.score)).toBe(true);
    }
  });

  it('uses an injected LLM scorer with one batched call', async () => {
    let calls = 0;
    const scorer = async (prompt: string) => {
      calls++;
      expect(prompt).toContain('episodic-future-thinking rollout');
      expect(prompt).toContain('say-hi');
      return JSON.stringify({
        branches: speakBranches.map((b) => ({
          id: b.id,
          predictedUserState: `llm-state-${b.id}`,
          predictedSurprise: b.id === 'silence' ? 0.1 : 0.5,
          expectedFreeEnergy: b.id === 'say-hi' ? 0.9 : b.id === 'silence' ? 0.2 : 0.6,
          rationale: 'mock rollout',
        })),
      });
    };
    const res = await eft.evaluateBranches({ context: LOW_PRESSURE, branches: speakBranches, scorer });
    expect(calls).toBe(1);
    const silence = res.find((r) => r.id === 'silence')!;
    expect(silence.expectedFreeEnergy).toBe(0.2);
    expect(silence.rationale).toMatch(/^llm rollout/);
    expect(silence.predictedUserState).toBe('llm-state-silence');
  });

  it('falls back to heuristic when the scorer throws or returns garbage', async () => {
    const throwing = async () => { throw new Error('provider down'); };
    const res = await eft.evaluateBranches({ context: LOW_PRESSURE, branches: speakBranches, scorer: throwing });
    expect(res.length).toBe(3);
    expect(res.every((r) => r.rationale.includes('heuristic'))).toBe(true);

    const garbage = async () => 'not json at all';
    const res2 = await eft.evaluateBranches({ context: LOW_PRESSURE, branches: speakBranches, scorer: garbage });
    expect(res2.every((r) => r.rationale.includes('heuristic'))).toBe(true);
  });

  it('persists the decision log and reloads it', async () => {
    await eft.decide({ context: LOW_PRESSURE, branches: speakBranches });
    await eft.evaluateBranches({ context: HIGH_PRESSURE, branches: speakBranches });
    const reloaded = new EpisodicFutureThinking(dir);
    const decisions = reloaded.recentDecisions(10);
    expect(decisions.length).toBeGreaterThanOrEqual(2);
    expect(decisions.some((d) => d.kind === 'decision')).toBe(true);
    expect(decisions.some((d) => d.kind === 'evaluation')).toBe(true);
    const dec = decisions.find((d) => d.kind === 'decision')!;
    expect(dec.chosenId).toBeTruthy();
    expect(dec.inputsHash).toMatch(/^[0-9a-f]{16}$/);
    expect(dec.branches.length).toBe(3);
    // file exists on disk
    expect(fs.existsSync(path.join(dir, 'eft-rollouts.json'))).toBe(true);
  });

  it('caps the log at 200 entries', async () => {
    for (let i = 0; i < 110; i++) {
      await eft.decide({ context: LOW_PRESSURE, branches: speakBranches });
    }
    // each decide logs evaluation + decision = 220 rows → capped at 200
    const all = eft.recentDecisions(500);
    expect(all.length).toBe(200);
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'eft-rollouts.json'), 'utf8'));
    expect(raw.decisions.length).toBe(200);
  });

  it('returns empty results for empty branch lists', async () => {
    expect(await eft.evaluateBranches({ context: LOW_PRESSURE, branches: [] })).toEqual([]);
    const res = await eft.decide({ context: LOW_PRESSURE, branches: [] });
    expect(res.all).toEqual([]);
  });
});
