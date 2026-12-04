import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let coach: typeof import('../cortex-agents/execution-coach');
let graph: typeof import('../cortex-agents/recipient-graph');
let tmpDir: string;

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coach-test-'));
  process.env.CORTEX_AGENTS_STATE_DIR = tmpDir;
  coach = await import('../cortex-agents/execution-coach');
  graph = await import('../cortex-agents/recipient-graph');
});

afterAll(() => {
  delete process.env.CORTEX_AGENTS_STATE_DIR;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const llmOk = async () => JSON.stringify({
  reception: { stance: 'neutral', confidence: 0.7, reasoning: 'test reception', personas: ['skeptic'] },
  findings: [{ kind: 'recipient_fit', severity: 'caution', claim: 'test finding', evidence: [{ kind: 'artifact', ref: 'draft' }] }],
});

describe('recipient-graph', () => {
  it('normalizes refs and round-trips profiles', () => {
    expect(graph.normalizeRecipientRef('Dana Smith')).toBe('dana-smith');
    expect(graph.normalizeRecipientRef('Dana@Firm.COM')).toBe('dana@firm.com');
    const p = graph.touchRecipient('dana@firm.com', { name: 'Dana' })!;
    expect(p.ref).toBe('dana@firm.com');
    expect(graph.getRecipient('DANA@FIRM.COM')?.name).toBe('Dana');
  });

  it('records outbound/inbound and computes median latency', () => {
    graph.recordOutbound('bob@test.com', { kind: 'call' });
    graph.recordInbound('bob@test.com', { latencyMs: 48 * 3600_000, stance: 'positive' });
    graph.recordInbound('bob@test.com', { latencyMs: 72 * 3600_000, stance: 'neutral' });
    const p = graph.getRecipient('bob@test.com')!;
    expect(p.outboundCount).toBe(1);
    expect(p.inboundCount).toBe(2);
    expect(graph.medianReplyLatency(p)).toBe(72 * 3600_000);
  });

  it('aliases resolve to the same profile', () => {
    graph.touchRecipient('carol@test.com', { alias: 'carol.n@test.com' });
    expect(graph.getRecipient('carol.n@test.com')?.ref).toBe('carol@test.com');
  });
});

describe('coachAction', () => {
  it('returns proceed for a clean artifact to a cold recipient', async () => {
    const v = await coach.coachAction(
      { kind: 'message', content: 'Hi — following up on Tuesday\'s note, no rush.', recipient: { ref: 'nobody@test.com' } },
      { llm: llmOk, searchMemory: async () => '', fetchInbox: async () => null },
    );
    // LLM injected a caution finding → revise. Deterministic missing_context is info only.
    expect(['proceed', 'revise']).toContain(v.verdict);
    expect(v.findings.length).toBeGreaterThan(0);
    expect(v.reception.stance).toBe('neutral');
  });

  it('drops zero-evidence LLM findings (evidence contract)', async () => {
    const badLlm = async () => JSON.stringify({
      reception: { stance: 'hostile', confidence: 0.9, reasoning: 'x', personas: [] },
      findings: [
        { kind: 'recipient_fit', severity: 'block', claim: 'no evidence here', evidence: [] },
        { kind: 'timing', severity: 'caution', claim: 'real one', evidence: [{ kind: 'profile', ref: 'responseLatencySamples' }] },
      ],
    });
    const v = await coach.coachAction(
      { kind: 'email', content: 'test', recipient: { ref: 'eve@test.com' } },
      { llm: badLlm, searchMemory: async () => '', fetchInbox: async () => null },
    );
    expect(v.findings.find((f) => f.claim === 'no evidence here')).toBeUndefined();
    expect(v.findings.find((f) => f.claim === 'real one')).toBeDefined();
    expect(v.verdict).toBe('revise'); // caution → revise, not hold (block finding was dropped)
  });

  it('hold verdict when a block finding survives with evidence', async () => {
    const blockLlm = async () => JSON.stringify({
      reception: { stance: 'hostile', confidence: 0.95, reasoning: 'x', personas: [] },
      findings: [{ kind: 'relationship_risk', severity: 'block', claim: 'legally risky', evidence: [{ kind: 'gmail', ref: 'thread-1' }] }],
    });
    const v = await coach.coachAction(
      { kind: 'email', content: 'test', recipient: { ref: 'frank@test.com' } },
      { llm: blockLlm, searchMemory: async () => '', fetchInbox: async () => null },
    );
    expect(v.verdict).toBe('hold');
  });

  it('deterministic timing finding fires on urgency + slow replier', async () => {
    graph.recordInbound('slow@test.com', { latencyMs: 96 * 3600_000 });
    graph.recordInbound('slow@test.com', { latencyMs: 120 * 3600_000 });
    graph.touchRecipient('slow@test.com');
    const v = await coach.coachAction(
      { kind: 'message', content: 'This is URGENT — need an answer ASAP today.', recipient: { ref: 'slow@test.com' } },
      { llm: async () => JSON.stringify({ reception: { stance: 'unknown', confidence: 0, reasoning: '', personas: [] }, findings: [] }), searchMemory: async () => '', fetchInbox: async () => null },
    );
    const timing = v.findings.find((f) => f.kind === 'timing');
    expect(timing).toBeDefined();
    expect(timing!.severity).toBe('caution');
    expect(v.verdict).toBe('revise');
  });

  it('LLM failure degrades to deterministic-only, never throws', async () => {
    const v = await coach.coachAction(
      { kind: 'call', content: 'script', recipient: { ref: 'down@test.com' } },
      { llm: async () => { throw new Error('llm down'); }, searchMemory: async () => '', fetchInbox: async () => null },
    );
    expect(v.verdict).toBe('proceed'); // cold recipient → only info finding
    expect(v.findings.some((f) => f.claim.includes('unavailable'))).toBe(true);
  });

  it('empty recipient/content short-circuits', async () => {
    const v = await coach.coachAction(
      { kind: 'message', content: '', recipient: { ref: '' } },
      { llm: llmOk },
    );
    expect(v.verdict).toBe('proceed');
    expect(v.error).toBeTruthy();
  });

  it('writes verdict log readable by recentCoachVerdicts', async () => {
    await coach.coachAction(
      { kind: 'message', content: 'hello', recipient: { ref: 'log@test.com' } },
      { llm: llmOk, searchMemory: async () => '', fetchInbox: async () => null },
    );
    const recent = coach.recentCoachVerdicts(10);
    expect(recent.length).toBeGreaterThan(0);
    expect(recent[0].recipient).toBe('log@test.com');
    expect(recent[0].verdict).toBeDefined();
  });
});

describe('coach calibration', () => {
  it('markCoachOutcome resolves the newest eligible verdict for a ref', async () => {
    // Seed two verdicts for same recipient — older neutral, newer hostile.
    await coach.coachAction(
      { kind: 'email', content: 'first', recipient: { ref: 'cal@test.com' } },
      { llm: async () => JSON.stringify({ reception: { stance: 'neutral', confidence: 0.6, reasoning: '', personas: [] }, findings: [] }), searchMemory: async () => '', fetchInbox: async () => null },
    );
    await coach.coachAction(
      { kind: 'email', content: 'second', recipient: { ref: 'cal@test.com' } },
      { llm: async () => JSON.stringify({ reception: { stance: 'hostile', confidence: 0.9, reasoning: '', personas: [] }, findings: [] }), searchMemory: async () => '', fetchInbox: async () => null },
    );
    const r = coach.markCoachOutcome('cal@test.com', { latencyMs: 3600_000 });
    expect(r.resolved).toBe(true);
    // Second call resolves nothing new — verdict already consumed.
    const r2 = coach.markCoachOutcome('cal@test.com', {});
    expect(r2.resolved).toBe(true); // resolves the older neutral verdict
  });

  it('hold verdicts are excluded from outcome tracking', async () => {
    await coach.coachAction(
      { kind: 'email', content: 'risky', recipient: { ref: 'hold@test.com' } },
      { llm: async () => JSON.stringify({ reception: { stance: 'hostile', confidence: 0.9, reasoning: '', personas: [] }, findings: [{ kind: 'x', severity: 'block', claim: 'bad', evidence: [{ kind: 'a', ref: 'b' }] }] }), searchMemory: async () => '', fetchInbox: async () => null },
    );
    // The only verdict is 'hold' → not eligible → nothing to resolve.
    const before = coach.coachCalibrationReport().resolved;
    const r = coach.markCoachOutcome('hold@test.com', {});
    // No eligible verdict → resolved:false (or resolves an older eligible one — none exist for this ref)
    expect(r.resolved).toBe(false);
    expect(coach.coachCalibrationReport().resolved).toBe(before);
  });

  it('calibration report buckets stances and flags uncalibrated honestly', async () => {
    const rep = coach.coachCalibrationReport();
    expect(rep).toHaveProperty('bands');
    expect(rep).toHaveProperty('uncalibrated');
    expect(rep.pending).toBeGreaterThanOrEqual(0);
    // With few resolved outcomes it must say uncalibrated, not imply accuracy.
    if (rep.resolved < 5) expect(rep.uncalibrated).toBe(true);
  });
});

describe('revise-and-recheck', () => {
  it('revisionOf reports stance delta vs the prior logged verdict', async () => {
    // First pass: hostile reception → revise verdict.
    const v1 = await coach.coachAction(
      { kind: 'email', content: 'draft one', recipient: { ref: 'recheck@test.com' } },
      { llm: async () => JSON.stringify({ reception: { stance: 'hostile', confidence: 0.9, reasoning: '', personas: [] }, findings: [] }), searchMemory: async () => '', fetchInbox: async () => null },
    );
    const priorTs = (coach.recentCoachVerdicts(50).find((v: any) => v.ref === 'recheck@test.com') as any)?.ts;
    expect(priorTs).toBeDefined();

    // Recheck with revised draft → receptive. Delta should show improvement.
    const v2 = await coach.coachAction(
      { kind: 'email', content: 'revised draft', recipient: { ref: 'recheck@test.com' }, revisionOf: priorTs },
      { llm: async () => JSON.stringify({ reception: { stance: 'receptive', confidence: 0.8, reasoning: '', personas: [] }, findings: [] }), searchMemory: async () => '', fetchInbox: async () => null },
    );
    expect(v2.revision).toBeDefined();
    expect(v2.revision!.of).toBe(priorTs);
    expect(v2.revision!.stanceBefore).toBe('hostile');
    expect(v2.revision!.stanceAfter).toBe('receptive');
    expect(v2.revision!.improved).toBe(true);
  });

  it('parses panel deliberation and reception score from the LLM payload', async () => {
    const v = await coach.coachAction(
      { kind: 'email', content: 'panel test', recipient: { ref: 'panel@test.com' } },
      {
        llm: async () => JSON.stringify({
          deliberation: [
            { persona: 'impatient-reader', position: 'Too long, will skim.' },
            { persona: 'data-skeptic', position: 'Claims need a source.' },
          ],
          reception: { stance: 'skeptical', confidence: 0.7, score: 42, reasoning: 'panel split', personas: ['impatient-reader', 'data-skeptic'] },
          findings: [],
        }),
        searchMemory: async () => '', fetchInbox: async () => null,
      },
    );
    expect(v.deliberation?.length).toBe(2);
    expect(v.deliberation![0].persona).toBe('impatient-reader');
    expect(v.reception.score).toBe(42);
    expect(v.reception.stance).toBe('skeptical');
  });

  it('revisionOf with unknown prior stance reports improved=null honestly', async () => {
    const v = await coach.coachAction(
      { kind: 'message', content: 'hi', recipient: { ref: 'ghost@test.com' }, revisionOf: 1 },
      { llm: async () => JSON.stringify({ reception: { stance: 'neutral', confidence: 0.5, reasoning: '', personas: [] }, findings: [] }), searchMemory: async () => '', fetchInbox: async () => null },
    );
    expect(v.revision).toBeDefined();
    expect(v.revision!.improved).toBeNull();
  });
});

describe('coachGate enforcement', () => {
  const verdict = (v: string, score?: number) => ({
    action: 'email' as const, recipient: 'x', verdict: v as any,
    reception: { stance: 'neutral', confidence: 0.5, score, reasoning: '', personas: [] },
    findings: [], durationMs: 1,
  });

  it('advisory modes never block', () => {
    for (const mode of ['off', 'log', 'revise']) {
      process.env.COACH_ENFORCE = mode;
      expect(coach.coachGate(verdict('hold', 10)).blocked).toBe(false);
    }
    delete process.env.COACH_ENFORCE;
  });

  it('hold mode blocks hold verdicts and low scores, not high scores', () => {
    process.env.COACH_ENFORCE = 'hold';
    process.env.COACH_MIN_SCORE = '40';
    expect(coach.coachGate(verdict('hold', 90)).blocked).toBe(true);
    expect(coach.coachGate(verdict('proceed', 20)).blocked).toBe(true);
    expect(coach.coachGate(verdict('proceed', 85)).blocked).toBe(false);
    expect(coach.coachGate(verdict('revise', 55)).blocked).toBe(false);
    // Missing score is unknown, not zero — never blocks alone.
    expect(coach.coachGate(verdict('proceed')).blocked).toBe(false);
    delete process.env.COACH_ENFORCE;
    delete process.env.COACH_MIN_SCORE;
  });

  it('strict mode also blocks revise verdicts', () => {
    process.env.COACH_ENFORCE = 'strict';
    expect(coach.coachGate(verdict('revise', 90)).blocked).toBe(true);
    expect(coach.coachGate(verdict('proceed', 90)).blocked).toBe(false);
    delete process.env.COACH_ENFORCE;
  });

  it('auto mode stays advisory until calibration earns enforcement, then activates', async () => {
    process.env.COACH_ENFORCE = 'auto';
    process.env.COACH_AUTO_MIN_RESOLVED = '3';
    const deps = { llm: async () => JSON.stringify({ reception: { stance: 'neutral', confidence: 0.6, score: 80, reasoning: '', personas: [] }, findings: [] }), searchMemory: async () => '', fetchInbox: async () => null };
    // Advisory while resolved outcomes are thin.
    expect(coach.coachGate(verdict('hold', 10)).blocked).toBe(false);
    // Seed resolved outcomes until the report clears the threshold.
    for (const ref of ['auto1@t.com', 'auto2@t.com', 'auto3@t.com', 'auto4@t.com']) {
      await coach.coachAction({ kind: 'email', content: 'seed', recipient: { ref } }, deps);
      coach.markCoachOutcome(ref, {});
    }
    // Now enforcement should be live — a hold verdict blocks.
    expect(coach.coachGate(verdict('hold', 10)).blocked).toBe(true);
    expect(coach.coachGate(verdict('proceed', 90)).blocked).toBe(false);
    delete process.env.COACH_ENFORCE;
    delete process.env.COACH_AUTO_MIN_RESOLVED;
  });
});

describe('full deliberation mode', () => {
  it('COACH_DELIBERATION=full runs positions pass then synthesis', async () => {
    process.env.COACH_DELIBERATION = 'full';
    const calls: string[] = [];
    const llm = async (sys: string, user: string) => {
      calls.push(sys.slice(0, 40));
      if (sys.includes('reception-panel rehearsal')) {
        return JSON.stringify({ deliberation: [{ persona: 'skeptic', position: 'Needs receipts.' }] });
      }
      return JSON.stringify({ reception: { stance: 'skeptical', confidence: 0.7, score: 45, reasoning: '', personas: ['skeptic'] }, findings: [] });
    };
    const v = await coach.coachAction(
      { kind: 'email', content: 'full mode', recipient: { ref: 'full@test.com' } },
      { llm, searchMemory: async () => '', fetchInbox: async () => null },
    );
    expect(calls.length).toBe(2);
    expect(v.deliberation?.[0].persona).toBe('skeptic');
    expect(v.reception.score).toBe(45);
    delete process.env.COACH_DELIBERATION;
  });
});
