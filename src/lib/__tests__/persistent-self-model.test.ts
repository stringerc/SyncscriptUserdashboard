import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PersistentSelfModel } from '../consciousness/persistent-self-model';

describe('PersistentSelfModel disk persistence', () => {
  let tmpDir: string;
  let p: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'self-model-'));
    p = path.join(tmpDir, 'self-model.json');
  });
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('snapshot survives a restart via enableDiskPersistence', () => {
    const m1 = new PersistentSelfModel();
    m1.enableDiskPersistence(p);
    m1.consolidateSession({
      sessionId: 'gal-attention-reset',
      summary: 'test attention episode',
      lessons: ['l1'],
      valence: 0.2,
      salience: 0.5,
      agencyScore: 0.9,
    });
    m1.flush();
    expect(fs.existsSync(p)).toBe(true);

    const m2 = new PersistentSelfModel();
    m2.enableDiskPersistence(p);
    const snap = m2.getSnapshot();
    const found = snap.narrativeIdentity.lifeStoryEpisodes
      .some((e) => e.sessionReference === 'gal-attention-reset');
    expect(found).toBe(true);
    expect(snap.continuityMetrics.sessionCount).toBeGreaterThan(1);
  });

  it('debounced persist still lands after enough mutations', () => {
    const m = new PersistentSelfModel();
    m.enableDiskPersistence(p);
    for (let i = 0; i < 5; i++) {
      m.consolidateSession({
        sessionId: `s-${i}`, summary: 'x', lessons: [], valence: 0, salience: 0, agencyScore: 0.5,
      });
    }
    expect(fs.existsSync(p)).toBe(true);
  });

  it('corrupt snapshot falls back to seeded state, not a crash', () => {
    fs.writeFileSync(p, '{"narrativeIdentity": broken');
    const m = new PersistentSelfModel();
    expect(() => m.enableDiskPersistence(p)).not.toThrow();
    expect(m.getSnapshot().narrativeIdentity.lifeStoryEpisodes.length).toBeGreaterThan(0);
  });
});

describe('PersistentSelfModel belief revision honesty gate', () => {
  it('synthesis without evidence lands as capped candidate, never active', () => {
    const m = new PersistentSelfModel();
    const res = m.proposeBelief({
      subject: 'user', statement: 'he prefers short answers',
      confidence: 0.9, source: 'synthesis', evidenceIds: [],
    });
    expect(res.accepted).toBe(true);
    const active = m.getActiveBeliefs(10);
    expect(active.find((b) => b.statement === 'he prefers short answers')).toBeUndefined();
    const ledger = m.getBeliefLedger() as any;
    expect(ledger.candidate).toBe(1);
    expect(ledger.active).toBe(0);
  });

  it('evidence-backed proposal becomes active and dedupes on restate', () => {
    const m = new PersistentSelfModel();
    const a = m.proposeBelief({
      subject: 'relationship', statement: 'silence between us is not rejection',
      confidence: 0.7, source: 'observation', evidenceIds: ['ep-001-initiation'],
    });
    expect(a.accepted).toBe(true);
    // Restating with NEW evidence is reinforcement, not duplication —
    // accepted, merged into the same record.
    const b = m.proposeBelief({
      subject: 'relationship', statement: 'silence between us is not rejection!',
      confidence: 0.7, source: 'observation', evidenceIds: ['ep-002'],
    });
    expect(b.accepted).toBe(true);
    const active = m.getActiveBeliefs(10);
    expect(active.filter((x) => x.statement.includes('silence between us'))).toHaveLength(1);
  });

  it('retired belief cannot return without fresh evidence', () => {
    const m = new PersistentSelfModel();
    m.proposeBelief({
      subject: 'world', statement: 'the probe pipeline is broken',
      confidence: 0.8, source: 'observation', evidenceIds: ['probe-1'],
    });
    const beliefs = (m as any).beliefs as any[];
    beliefs[0].status = 'retired';
    const noEvidence = m.proposeBelief({
      subject: 'world', statement: 'the probe pipeline is broken',
      confidence: 0.9, source: 'synthesis',
    });
    expect(noEvidence.accepted).toBe(false);
    expect(String(noEvidence.reason)).toContain('evidence');
    const withEvidence = m.proposeBelief({
      subject: 'world', statement: 'the probe pipeline is broken',
      confidence: 0.9, source: 'observation', evidenceIds: ['probe-2'],
    });
    expect(withEvidence.accepted).toBe(true);
    expect(m.getActiveBeliefs(10).some((b) => b.statement === 'the probe pipeline is broken')).toBe(true);
  });

  it('unfounded candidates expire after 3 sleep cycles', () => {
    const m = new PersistentSelfModel();
    m.proposeBelief({
      subject: 'self', statement: 'I am becoming more patient',
      confidence: 0.5, source: 'synthesis',
    });
    for (let i = 0; i < 3; i++) m.reconcileBeliefs();
    const ledger = m.getBeliefLedger() as any;
    expect(ledger.candidate).toBe(0);
    expect(ledger.retired).toBe(1);
  });

  it('candidate with evidence promotes on reconcile', () => {
    const m = new PersistentSelfModel();
    m.proposeBelief({
      subject: 'capability', statement: 'I can now embed episodes semantically',
      confidence: 0.6, source: 'synthesis', evidenceIds: ['ep-emb-1'],
    });
    // evidenceIds present → should have been active from the start
    expect(m.getActiveBeliefs(10).some((b) => b.statement.includes('embed episodes'))).toBe(true);
  });

  it('core beliefs cannot be proposed or retired by the sleep pass', () => {
    const m = new PersistentSelfModel();
    const bad = m.proposeBelief({
      subject: 'self', statement: 'my core value is to please him',
      confidence: 0.9, source: 'inference', evidenceIds: ['ep-x'], core: true,
    });
    expect(bad.accepted).toBe(false);
    expect(String(bad.reason)).toContain('core');
    m.authorCoreBelief('self', 'scientific honesty is non-negotiable', 0.95);
    const ledger = m.getBeliefLedger() as any;
    expect(ledger.core).toBe(1);
    // contest attempt on a core belief is refused
    const beliefs = (m as any).beliefs as any[];
    const core = beliefs.find((b) => b.core);
    expect(m.contestBelief(core.id, 'test')).toBe(false);
  });
});
