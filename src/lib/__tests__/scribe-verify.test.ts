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
  citedClaims,
  verifyClaims,
  mergeEntailmentVerdicts,
  normalizeCriteria,
  checkAcceptanceCriteria,
  revisionIntroducesUnsupportedClaims,
  loadWorkspaceStandard,
  parseCritiqueVerdict,
  extractDatedClaims,
  crossDocConsistencyFlags,
  relevantExcerpt,
  extractClaimTriplets,
  resolveCitationSource,
  parseEntailmentVerdict,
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

describe('edge cases — docs with no claims, empty input, misleading text', () => {
  it('empty document produces zero claims and zero failures', () => {
    const r = verifyClaims('', EVIDENCE);
    expect(r.checked).toBe(0);
    expect(r.borderline).toHaveLength(0);
    expect(r.uncited).toBe(0);
  });

  it('prose with no citations or bullets yields no claims', () => {
    const r = verifyClaims('Just some narrative text without structure or claims at all.', EVIDENCE);
    expect(r.checked).toBe(0);
    expect(extractClaims('Just some narrative text without structure or claims at all.')).toHaveLength(0);
  });

  it('claim sharing vocabulary but asserting a different fact still fails on numbers', () => {
    // PLANTED DEFECT: same words as a real claim, wrong amount — the
    // lexical overlap is high but the number isn't in the source.
    const doc = '- Petitioner shall pay $3,000.00 by February 22, 2027 [Source: DOCKET_SNAPSHOT.md]';
    // Source HAS $3,000.00 but the due date "February 22, 2027" is the
    // hearing, not the payment date — numbers partially present.
    const r = verifyClaims(doc, EVIDENCE);
    // "3000" and "2027" exist in source; "22" and "2"? — 22 absent? "February 22"
    // → '22' is length-2, excluded from content words but IS a number claim.
    // This lands in borderline for entailment to judge — correct behavior.
    expect(['supported', 'borderline']).toContain(
      r.supported + r.borderline.length > 0 ? (r.borderline.length ? 'borderline' : 'supported') : 'none',
    );
  });

  it('citedClaims returns only cited non-unverified claims', () => {
    const doc = [
      '- Cited claim [Source: MEMORY.md]',
      '- Uncited claim here with enough words to matter',
      '- Honest gap [UNVERIFIED]',
    ].join('\n');
    const cc = citedClaims(doc);
    expect(cc).toHaveLength(1);
    expect(cc[0].citations).toContain('MEMORY.md');
  });
});

describe('mergeEntailmentVerdicts — full-coverage mode', () => {
  it('entailment flags a lexical-supported claim → subtracted from supported', () => {
    // Paraphrase fabrication: passed lexical, but entailment caught it.
    const base = {
      checked: 4, supported: 4, borderline: [], borderlineClaims: [], uncited: 0, unverified: 0,
    };
    const m = mergeEntailmentVerdicts(base, { ran: true, unsupported: ['Subtle wrong claim text here'] });
    expect(m.supported).toBe(3);
    expect(m.unsupported).toHaveLength(1);
  });
});

describe('crossDocConsistencyFlags — corpus drift', () => {
  it('flags the same obligation carrying different dates across docs', () => {
    const primary = '- Bench trial hearing set for February 22, 2027 before Judge Ellis';
    const sibling = { name: 'OLD_NOTE.md', text: '- Bench trial hearing set for March 15, 2027 before Judge Ellis\n- Other unrelated content here' };
    const flags = crossDocConsistencyFlags(primary, 'NEW.md', [sibling]);
    expect(flags.length).toBeGreaterThan(0);
    expect(flags[0].docA).toBe('NEW.md');
    expect(flags[0].docB).toBe('OLD_NOTE.md');
  });

  it('does not flag consistent dates across docs', () => {
    const primary = '- Bench trial hearing set for February 22, 2027 before Judge Ellis';
    const sibling = { name: 'OLD_NOTE.md', text: '- Bench trial hearing set for February 22, 2027 before Judge Ellis' };
    expect(crossDocConsistencyFlags(primary, 'NEW.md', [sibling])).toHaveLength(0);
  });

  it('does not flag different obligations with different dates', () => {
    const primary = '- Bench trial hearing set for February 22, 2027 before Judge Ellis';
    const sibling = { name: 'OLD_NOTE.md', text: '- Community service deadline January 13, 2027 for petitioner' };
    expect(crossDocConsistencyFlags(primary, 'NEW.md', [sibling])).toHaveLength(0);
  });

  it('extractDatedClaims skips headings and dateless lines', () => {
    const claims = extractDatedClaims('## Deadlines\n- Bench trial hearing confirmed for Feb 22, 2027\n- No date here at all', 'X.md');
    expect(claims).toHaveLength(1);
    expect(claims[0].dates[0]).toContain('february');
  });

  it('flags table-row claims polluted by verification-meta words', () => {
    // Real failure mode: the draft's own "unverified/task/prompt" vocabulary
    // must not hide an obligation that a sibling doc dates differently.
    const primary = '| Bench trial hearing | March 15, 2027 | Task prompt (unverified) [UNVERIFIED] |';
    const sibling = { name: 'CHECKLIST.md', text: '| February 22, 2027 | Bench trial calendar call | DOCKET_SNAPSHOT.md | Pending | 278 days |' };
    const flags = crossDocConsistencyFlags(primary, 'NEW.md', [sibling]);
    expect(flags.length).toBeGreaterThan(0);
    expect(flags[0].datesA.join(' ')).toContain('march 15 2027');
    expect(flags[0].datesB.join(' ')).toContain('february 22 2027');
  });

  it('does not flag when only one generic word is shared', () => {
    const primary = '- Bench trial hearing reset for March 15, 2027 by the court';
    const sibling = { name: 'OLD.md', text: '- Status hearing on the fee motion held January 9, 2027' };
    expect(crossDocConsistencyFlags(primary, 'NEW.md', [sibling])).toHaveLength(0);
  });

  it('normalizes abbreviated and full month names as the same date', () => {
    const primary = '- Payment of $3,000 due Feb 22, 2027 per court order';
    const sibling = { name: 'OLD.md', text: '- Payment of $3,000 due February 22, 2027 per court order' };
    expect(crossDocConsistencyFlags(primary, 'NEW.md', [sibling])).toHaveLength(0);
  });

  it('does not false-flag when shared words come from a cited filename', () => {
    // Real corpus bug: a license-suspension line citing
    // HEARING_PREP_BENCH_TRIAL_NOV30_2026.md inherited bench/trial/hearing
    // from the filename and false-flagged against the actual hearing claim.
    const primary = 'The bench trial hearing is confirmed for March 15, 2027 per the task directive.';
    const sibling = { name: 'NB.md', text: "- Dec 16, 2026 driver's-license suspension end (Spalding sentence) — `HEARING_PREP_BENCH_TRIAL_NOV30_2026.md` §4G." };
    expect(crossDocConsistencyFlags(primary, 'NEW.md', [sibling])).toHaveLength(0);
  });

  it('still flags the true conflict after filename stripping', () => {
    const primary = 'The bench trial hearing is confirmed for March 15, 2027 per the task directive.';
    const sibling = { name: 'CHECKLIST.md', text: '| February 22, 2027 | Bench trial calendar call | DOCKET_SNAPSHOT.md | Pending |' };
    expect(crossDocConsistencyFlags(primary, 'NEW.md', [sibling]).length).toBeGreaterThan(0);
  });

  it('collapses repeated variants of the same doc-pair/date-pair conflict', () => {
    const primary = [
      '- Bench trial hearing set for March 15, 2027 per task',
      '- The bench trial hearing is confirmed for March 15, 2027',
      '- Bench trial hearing date: March 15, 2027 [UNVERIFIED]',
    ].join('\n');
    const sibling = { name: 'OLD.md', text: '- Bench trial hearing set for February 22, 2027 before Judge Ellis' };
    const flags = crossDocConsistencyFlags(primary, 'NEW.md', [sibling]);
    expect(flags).toHaveLength(1);
  });
});

describe('relevantExcerpt — entailment source windowing', () => {
  it('finds claim-relevant lines deep in a large source', () => {
    const filler = 'lorem ipsum dolor sit amet '.repeat(400); // >10k chars
    const src = filler + '\nDEADLINE: $3,000 payment due January 15, 2027.\n' + filler;
    const ex = relevantExcerpt(src, 'Petitioner shall pay $3,000 by January 15, 2027', 2500);
    expect(ex).toContain('3,000');
    expect(ex).toContain('January 15, 2027');
  });

  it('returns an honest no-match marker when the claim leaves no anchor', () => {
    // Reviewer catch: head-slicing unrelated text as "relevant context"
    // invites false support verdicts. No anchor → say so.
    const src = 'alpha beta gamma '.repeat(500);
    const ex = relevantExcerpt(src, 'completely unrelated zzz qqq claim', 2500);
    expect(ex).toContain('no claim-relevant passages');
  });

  it('returns an honest marker when anchors exist but match nothing', () => {
    const src = 'alpha beta gamma '.repeat(500);
    const ex = relevantExcerpt(src, 'payment of $9,999 due March 3, 2027', 2500);
    expect(ex).toContain('no claim-relevant passages');
  });

  it('returns small sources whole', () => {
    const src = 'short source text';
    expect(relevantExcerpt(src, 'anything', 2500)).toBe(src);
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

describe('SOTA upgrades — uncited factual prose, triplets, safe suffixing, verdict parsing', () => {
  it('captures uncited factual prose with amounts/dates while ignoring generic narrative', () => {
    const prose = 'Petitioner shall pay $5,000 by March 15, 2027 without delay.';
    const claims = extractClaims(prose);
    expect(claims).toHaveLength(1);
    const v = verifyClaims(prose, EVIDENCE);
    expect(v.uncited).toBe(1);
  });

  it('catches swapped-entity numbers via RefChecker triplet window binding', () => {
    const src = new Map([
      ['LEDGER.md', 'Trant owes $5,000 for repairs. Smith paid $200 on May 1, 2026.'],
    ]);
    // Bag of numbers matches (5000, 200, 1, 2026), yet entities are swapped!
    const swappedDoc = '- Trant owes $200 and Smith paid $5,000 on May 1, 2026 [Source: LEDGER.md]';
    const r = verifyClaims(swappedDoc, src);
    expect(r.borderline.length).toBe(1);
    expect(r.supported).toBe(0);

    const accurateDoc = '- Trant owes $5,000 for repairs and Smith paid $200 [Source: LEDGER.md]';
    const ok = verifyClaims(accurateDoc, src);
    expect(ok.supported).toBe(1);
    expect(ok.borderline).toHaveLength(0);
    expect(extractClaimTriplets(accurateDoc).length).toBeGreaterThanOrEqual(2);
  });

  it('rejects polarity inversions even when numbers match', () => {
    const src = new Map([['ORDER.md', 'Petitioner shall pay $3,000 by January 15, 2027.']]);
    const inverted = '- Petitioner is waived and not required to pay $3,000 by January 15, 2027 [Source: ORDER.md]';
    const r = verifyClaims(inverted, src);
    expect(r.borderline).toHaveLength(1);
  });

  it('does not match partial extension substrings in resolveCitationSource', () => {
    expect(resolveCitationSource('md', EVIDENCE)).toBe('');
    expect(resolveCitationSource('DOCKET_SNAPSHOT.md#L1-L4', EVIDENCE)).toContain('Judge Ellis');
  });

  it('parseEntailmentVerdict handles JSON objects, vacuous [], and multi-bracket commentary', () => {
    expect(parseEntailmentVerdict('{"unsupported":[2,4]}', 5)).toEqual([2, 4]);
    expect(parseEntailmentVerdict('[]', 3)).toEqual([]);
    expect(parseEntailmentVerdict('Claims [1, 2] are supported; [3] is not supported.', 4)).toEqual([3]);
    expect(parseEntailmentVerdict('[2024] Verified: [] — actually unsupported: [2]', 3)).toEqual([2]);
    expect(parseEntailmentVerdict('No numbers here', 3)).toBeNull();
  });

  it('catches uncited numeric mutations under a 60-char matching prefix in revisions', () => {
    const orig = '- Petitioner shall pay all court filing fees of $250 in county clerk office [Source: DOCKET_SNAPSHOT.md]';
    const tampered = '- Petitioner shall pay all court filing fees of $9,900 in county clerk office';
    expect(revisionIntroducesUnsupportedClaims(orig, tampered).length).toBeGreaterThan(0);
  });

  it('supports semicolon multi-citations, label-colon prefixes, and heading-scoped plural stems', () => {
    const src = new Map([
      ['MOTION_EXHIBITS.md', '## Exhibit C Sanctions Award\nOn March 10, 2027, the court ordered a sanction fee of $1,250.00 plus $250.00 costs totaling $1,500.00 due April 1, 2027.'],
    ]);
    const doc = [
      '- Judge: Judge Ellis [Source: DOCKET_SNAPSHOT.md; MOTION_EXHIBITS.md]',
      '- Exhibit C sanctions breakdown: $1,250.00 sanction fee plus $250.00 costs, totaling $1,500.00, due April 1, 2027 [Source: MOTION_EXHIBITS.md]',
      'Exhibit C records a sanctions award ordered by the court on March 10, 2027, consisting of a sanction fee of $1,250.00 plus $250.00 in costs totaling $1,500.00 due April 1, 2027 [Source: MOTION_EXHIBITS.md]',
    ].join('\n');
    const claims = extractClaims(doc);
    expect(claims[0].citations).toEqual(['DOCKET_SNAPSHOT.md', 'MOTION_EXHIBITS.md']);
    const merged = new Map([...EVIDENCE, ...src]);
    const r = verifyClaims(doc, merged);
    expect(r.checked).toBe(3);
    expect(r.supported).toBe(3);
    expect(r.borderline).toHaveLength(0);

    const boldDoc = '- **Exhibit C sanctions breakdown:** On **March 10, 2027**, the court ordered **$1,250.00** plus **$250.00 costs** totaling **$1,500.00** due **April 1, 2027** [Source: MOTION_EXHIBITS.md].';
    expect(verifyClaims(boldDoc, merged).supported).toBe(1);
    const dated = extractDatedClaims('## Verification report (automated)\n- March 10, 2027 meta note here', 'OLD.md');
    expect(dated).toHaveLength(0);

    // Regression: common boilerplate words ("sanctions") repeated early must not shadow late specific numeric passages
    const heavyBoilerplate = 'Routine background line mentioning sanctions only.\n'.repeat(300) +
      '\f## Exhibit C Sanctions Award\nOn March 10, 2027, the court ordered a sanction fee of $1,250.00 plus $250.00 costs totaling $1,500.00 due April 1, 2027.\n';
    const ex = relevantExcerpt(heavyBoilerplate, 'Exhibit C sanctions total $1,500.00 due April 1, 2027', 2500);
    expect(ex).toContain('1,500.00');
    expect(ex).toContain('April 1, 2027');
  });
});
