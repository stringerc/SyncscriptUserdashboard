/**
 * scribe-verify.test.ts — planted-defect eval for SCRIBE's verification
 * layer. The Exalted-AI rule: if the checker can't catch a seeded defect,
 * the checker is decoration. Every test below plants a known failure and
 * asserts the gate catches it — plus positive controls that must pass.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  extractClaims,
  verifyClaims,
  mergeEntailmentVerdicts,
  normalizeCriteria,
  checkAcceptanceCriteria,
  revisionIntroducesUnsupportedClaims,
  loadWorkspaceStandard,
  parseCritiqueVerdict,
} from '../cortex-agents/scribe-verify';

const EVIDENCE = new Map<string, string>([
  ['DOCKET_SNAPSHOT.md', 'Hearing set for February 22, 2027 at 8:30 AM before Judge Ellis. Petitioner shall pay $3,000.00 by January 15, 2027.'],
  ['MEMORY.md', 'Community service: 40 hours remaining, deadline January 13, 2027.'],
]);

describe('extractClaims', () => {
  it('finds cited claims and skips headings/meta sections', () => {
    const doc = [
      '# Title',
      '## Deadlines',
      '- Hearing is February 22, 2027 [Source: DOCKET_SNAPSHOT.md]',
      '## Gaps / not verified',
      '- Something unverified happened [Source: MEMORY.md]',
    ].join('\n');
    const claims = extractClaims(doc);
    expect(claims).toHaveLength(1);
    expect(claims[0].citations).toContain('DOCKET_SNAPSHOT.md');
    expect(claims[0].line).toBe(3);
  });

  it('marks [UNVERIFIED] claims honestly', () => {
    const doc = '- Judge name unknown [UNVERIFIED]';
    const claims = extractClaims(doc);
    expect(claims[0].unverified).toBe(true);
  });
});

describe('verifyClaims — planted defects', () => {
  it('supports a claim whose numbers exist in the cited source', () => {
    const doc = '- Hearing set for February 22, 2027 [Source: DOCKET_SNAPSHOT.md]';
    const r = verifyClaims(doc, EVIDENCE);
    expect(r.checked).toBe(1);
    expect(r.supported).toBe(1);
    expect(r.borderline).toHaveLength(0);
  });

  it('flags a fabricated date — number absent from cited source', () => {
    // PLANTED DEFECT: a deadline that sounds plausible but isn't in the record.
    const doc = '- Payment of $9,999.00 due March 3, 2027 [Source: DOCKET_SNAPSHOT.md]';
    const r = verifyClaims(doc, EVIDENCE);
    expect(r.borderline.length).toBeGreaterThan(0);
  });

  it('flags a claim citing a source that does not contain it', () => {
    // PLANTED DEFECT: real citation, wrong source — MEMORY.md has no hearing date.
    const doc = '- Hearing set for February 22, 2027 [Source: MEMORY.md]';
    const r = verifyClaims(doc, EVIDENCE);
    // "February 22, 2027" numbers ARE absent from MEMORY.md → borderline.
    expect(r.borderline.length).toBeGreaterThan(0);
  });

  it('does not fail honestly-marked unverified claims', () => {
    const doc = '- Judge assignment pending [UNVERIFIED]';
    const r = verifyClaims(doc, EVIDENCE);
    expect(r.unverified).toBe(1);
    expect(r.borderline).toHaveLength(0);
  });

  it('counts uncited substantive claims separately', () => {
    const doc = '- The petitioner will definitely win at trial';
    const r = verifyClaims(doc, EVIDENCE);
    expect(r.uncited).toBe(1);
  });
});

describe('mergeEntailmentVerdicts', () => {
  const base = {
    checked: 3, supported: 2,
    borderline: ['Payment of $9,999 due March 3 [Source: X]'],
    borderlineClaims: [{ text: 'Payment of $9,999 due March 3 [Source: X]', citations: ['X'] }],
    uncited: 0, unverified: 0,
  };

  it('rescues borderline claims entailment cleared', () => {
    const m = mergeEntailmentVerdicts(base, { ran: true, unsupported: [] });
    expect(m.supported).toBe(3);
    expect(m.unsupported).toHaveLength(0);
  });

  it('keeps entailment-confirmed fabrications unsupported', () => {
    const m = mergeEntailmentVerdicts(base, { ran: true, unsupported: base.borderline });
    expect(m.supported).toBe(2);
    expect(m.unsupported).toHaveLength(1);
  });

  it('stays conservative when entailment never ran', () => {
    const m = mergeEntailmentVerdicts(base, { ran: false, unsupported: [] });
    expect(m.unsupported).toHaveLength(1);
  });
});

describe('acceptance criteria — spec-anchored conformance', () => {
  const criteria = normalizeCriteria({
    requiredSections: ['Deadlines', 'Witnesses'],
    requireGapsSection: true,
    requireSourceMarkers: true,
    minWords: 50,
  })!;

  it('passes a conforming document', () => {
    const doc = [
      '## Deadlines', 'word '.repeat(60),
      '## Witnesses', 'more words here [Source: MEMORY.md]',
      '## Gaps / not verified', 'nothing',
    ].join('\n');
    const r = checkAcceptanceCriteria(doc, criteria);
    expect(r.failed).toHaveLength(0);
  });

  it('fails when a required section is missing', () => {
    // PLANTED DEFECT: contract requires Witnesses; doc omits it.
    const doc = '## Deadlines\n' + 'word '.repeat(60) + '\n## Gaps / not verified\nx [Source: MEMORY.md]';
    const r = checkAcceptanceCriteria(doc, criteria);
    expect(r.failed.some((f) => f.includes('Witnesses'))).toBe(true);
  });

  it('fails when Gaps section is absent despite contract', () => {
    const doc = '## Deadlines\n' + 'word '.repeat(60) + '\n## Witnesses\nx [Source: MEMORY.md]';
    const r = checkAcceptanceCriteria(doc, criteria);
    expect(r.failed.some((f) => f.includes('Gaps'))).toBe(true);
  });

  it('fails a stub under minWords', () => {
    const doc = '## Deadlines\nshort\n## Witnesses\nx [Source: MEMORY.md]\n## Gaps / not verified\nx';
    const r = checkAcceptanceCriteria(doc, criteria);
    expect(r.failed.some((f) => f.includes('minimum length'))).toBe(true);
  });

  it('normalizes array-form criteria into notes', () => {
    const c = normalizeCriteria(['Every deadline cites a file', 'Flag NY notaries']);
    expect(c?.notes).toHaveLength(2);
  });
});

describe('revisionIntroducesUnsupportedClaims — evidence-locked gate', () => {
  const original = '- Hearing is February 22, 2027 [Source: DOCKET_SNAPSHOT.md]\n- Pay $3,000 by January 15 [Source: DOCKET_SNAPSHOT.md]';

  it('passes a revision that only clarifies cited claims', () => {
    const revised = '- Hearing is set for February 22, 2027 at 8:30 AM [Source: DOCKET_SNAPSHOT.md]\n- Pay $3,000.00 by January 15, 2027 [Source: DOCKET_SNAPSHOT.md]';
    expect(revisionIntroducesUnsupportedClaims(original, revised)).toHaveLength(0);
  });

  it('blocks a revision smuggling in a new uncited claim', () => {
    // PLANTED DEFECT: revision adds a fabricated obligation with no marker.
    const revised = original + '\n- Petitioner must also surrender passport within 10 days';
    const bad = revisionIntroducesUnsupportedClaims(original, revised);
    expect(bad.length).toBeGreaterThan(0);
    expect(bad[0]).toContain('passport');
  });

  it('allows new claims that carry citations', () => {
    const revised = original + '\n- Community service deadline is January 13, 2027 [Source: MEMORY.md]';
    expect(revisionIntroducesUnsupportedClaims(original, revised)).toHaveLength(0);
  });
});

describe('parseCritiqueVerdict — critic contract', () => {
  it('parses PASS', () => {
    expect(parseCritiqueVerdict('VERDICT: PASS').revise).toBe(false);
  });
  it('parses REVISE with issues', () => {
    const v = parseCritiqueVerdict('VERDICT: REVISE\nISSUES:\n- Claim lacks citation\n- Stale date anchor');
    expect(v.revise).toBe(true);
    expect(v.issues).toHaveLength(2);
  });
  it('treats malformed output as pass (never blocks pipeline)', () => {
    expect(parseCritiqueVerdict('I think this looks fine honestly').revise).toBe(false);
    expect(parseCritiqueVerdict('').revise).toBe(false);
  });
});

describe('loadWorkspaceStandard', () => {
  it('loads AGENTS.md and .cursor/rules from a workspace', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scribe-ws-'));
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# Workspace Rules\nELITE STANDARD: cite everything.');
    fs.mkdirSync(path.join(dir, '.cursor', 'rules'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.cursor', 'rules', 'custody.mdc'), 'record before narrative');
    const std = loadWorkspaceStandard(dir);
    expect(std).toContain('ELITE STANDARD');
    expect(std).toContain('record before narrative');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('returns empty for missing workspace', () => {
    expect(loadWorkspaceStandard('/nonexistent/path/xyz')).toBe('');
    expect(loadWorkspaceStandard('')).toBe('');
  });
});
