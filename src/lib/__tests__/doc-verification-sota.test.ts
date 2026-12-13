/**
 * doc-verification-sota.test.ts — Adversarial tests covering all SOTA verification modules:
 *  - doc-provenance (raw extraction, collision-safe paths, PageIndex section trees, LangExtract offsets)
 *  - symbolic-assert (chronology, day arithmetic, currency sums, self-contradictions)
 *  - judge-panel (proof-carrying citation/symbol gate, Dawid-Skene EM, conformal abstention, judgecheck)
 *  - nli-verifier (hybrid triplet + optional neural NLI + structured escalation)
 *  - cortex-llm-routes buildProxyChatMessages system-role preservation
 *  - opportunity-sensor multi-artifact staleness check
 */

import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  extractRawSourceText,
  SourceRegistry,
  parseDocumentStructure,
  selectRelevantSections,
  findExactProvenanceAnchor,
} from '../cortex-agents/doc-provenance';
import { runSymbolicAssertions, parseFlexibleDates } from '../cortex-agents/symbolic-assert';
import { verifyEntailmentBatch } from '../cortex-agents/nli-verifier';
import {
  formatNumberedMaterial,
  indexUnifiedDiff,
  verifyReviewerClaims,
  dawidSkeneAggregate,
  auditJudgeStability,
  parseReviewerPayload,
} from '../cortex-agents/judge-panel';
import { buildProxyChatMessages } from '../../server/cortex-llm-routes';
import { collectOpportunityGaps, evaluateRuleFreshness } from '../cortex-agent/opportunity-sensor';
import { docAssemblyWorker } from '../cortex-agents/workers-doc';
import {
  extractClaims,
  verifyClaims,
  mergeEntailmentVerdicts,
  claimComparisonKey,
} from '../cortex-agents/scribe-verify';

describe('doc-provenance (PageIndex + LangExtract)', () => {
  it('extracts clean text from tool output without JSON wrapping metadata', () => {
    const out = extractRawSourceText('read_file', {
      ok: true,
      totalLines: 400,
      durationMs: 12,
      content: 'Line 1\nLine 2\nSettlement amount is $4,500.',
    });
    expect(out).not.toContain('durationMs');
    expect(out).not.toContain('400');
    expect(out).toContain('Line 1\nLine 2');
  });

  it('prevents basename collisions across subdirectories', () => {
    const reg = new SourceRegistry();
    reg.add('case-a/NOTES.md', 'Hearing on May 1, 2027');
    reg.add('case-b/NOTES.md', 'Mediation on June 9, 2027');

    const a = reg.resolve('case-a/NOTES.md');
    expect(a.key).toBe('case-a/NOTES.md');
    expect(a.ambiguous).toHaveLength(0);
    expect(a.text).toContain('May 1, 2027');

    const amb = reg.resolve('NOTES.md');
    expect(amb.ambiguous).toHaveLength(2);
  });

  it('selects relevant deep sections instead of cutting off past 16k chars', () => {
    const filler = '# Background\n' + 'routine procedural noise paragraph. '.repeat(600) + '\n\f';
    const tail = '# Exhibit C Sanctions Order\nDefendant shall pay $12,500 sanctions by July 14, 2027.\n';
    const doc = parseDocumentStructure('motion.pdf', filler + tail);
    expect(doc.pageCount).toBe(2);
    const sel = selectRelevantSections(doc, 'What sanctions order applies in Exhibit C?', 2500);
    expect(sel.rendered).toContain('DOCUMENT TREE');
    expect(sel.rendered).toContain('$12,500 sanctions');
    expect(sel.rendered).toContain('July 14, 2027');

    const anchor = findExactProvenanceAnchor(doc, 'Defendant shall pay $12,500 sanctions by July 14, 2027');
    expect(anchor).not.toBeNull();
    expect(anchor!.pageStart).toBe(2);
    expect(doc.rawText.slice(anchor!.charStart, anchor!.charEnd)).toContain('$12,500');
  });
});

describe('symbolic-assert (DSPy Assert/Suggest invariants)', () => {
  it('flags day-offset arithmetic errors and chronological inversions', () => {
    const md = [
      '- Notice served 30 days after January 1, 2027, making response due March 15, 2027.',
      '- Reply filed on January 25, 2027 prior to service on January 20, 2027.',
    ].join('\n');
    const report = runSymbolicAssertions(md);
    expect(report.ok).toBe(false);
    expect(report.hardFailures.map((f) => f.kind)).toContain('date_math');
    expect(report.hardFailures.map((f) => f.kind)).toContain('date_order');

    const validOrder = '- Reply filed on January 10, 2027 prior to hearing on January 20, 2027.';
    expect(runSymbolicAssertions(validOrder).hardFailures).toHaveLength(0);
  });

  it('flags itemized currency sum mismatches while passing exact totals', () => {
    const bad = [
      '## Damages',
      '- Filing fee: $400.00',
      '- Attorney fees: $3,200.00',
      '- Service costs: $150.00',
      '- Total damages claimed: $5,000.00',
    ].join('\n');
    const badRep = runSymbolicAssertions(bad);
    expect(badRep.ok).toBe(false);
    expect(badRep.hardFailures[0].kind).toBe('sum_mismatch');

    const good = bad.replace('$5,000.00', '$3,750.00');
    expect(runSymbolicAssertions(good).hardFailures).toHaveLength(0);
  });

  it('flags same-subject granted vs denied self-contradictions', () => {
    const md = [
      '- Emergency discovery sanction motion was granted as to petitioner records.',
      '- Emergency discovery sanction motion was denied regarding petitioner records.',
    ].join('\n');
    const rep = runSymbolicAssertions(md);
    expect(rep.warnings.some((w) => w.kind === 'self_contradiction')).toBe(true);
    expect(parseFlexibleDates('Feb 22, 2027 and 2027-03-01')[1].iso).toBe('2027-03-01');
  });
});

describe('judge-panel (Proof-Carrying Critic + Dawid-Skene + Abstention)', () => {
  const sampleCode = [
    'export function processOrder(amount: number) {',
    '  // ensure all contradictions are caught early',
    '  if (amount <= 0) return null;',
    '  return amount * 2;',
    '}',
  ].join('\n');

  it('strips confabulated filenames, out-of-range lines, and comment-only symbol claims', () => {
    const { index } = formatNumberedMaterial([{ key: 'src/order.ts', content: sampleCode }]);
    const findings = [
      { severity: 'critical', where: 'Source: 2024-001-A:12', issue: 'Fabricated source', fix: 'none' },
      { severity: 'suggestion', where: 'src/order.ts:2', issue: 'The `caught` variable is never assigned', fix: 'remove' },
      { severity: 'warning', where: 'src/order.ts:999', issue: 'Out of range line', fix: 'check' },
      { severity: 'warning', where: 'src/order.ts:3', issue: '`amount` zero guard returns null silently', fix: 'throw' },
    ];
    const res = verifyReviewerClaims(findings, ['src/order.ts:3', 'missing.ts:10'], index);
    expect(res.rejectedFindings).toHaveLength(3);
    expect(res.validFindings).toHaveLength(1);
    expect(res.validFindings[0].where).toBe('src/order.ts:3');
    expect(res.groundedEvidence).toEqual(['src/order.ts:3']);
    expect(res.ungroundedEvidence).toHaveLength(1);
  });

  it('indexes git diff hunks and validates added-line citations', () => {
    const diff = [
      '+++ b/src/foo.ts',
      '@@ -10,0 +11,3 @@',
      '+const realVar = 42;',
      '+// ghostVar in comment',
      '+return realVar;',
    ].join('\n');
    const idx = indexUnifiedDiff(diff);
    const check = verifyReviewerClaims(
      [
        { severity: 'warning', where: 'src/foo.ts:11', issue: 'Check `realVar` magic constant', fix: 'extract const' },
        { severity: 'suggestion', where: 'src/foo.ts:12', issue: '`ghostVar` variable unused', fix: 'drop' },
      ],
      [],
      idx,
    );
    expect(check.validFindings).toHaveLength(1);
    expect(check.rejectedFindings).toHaveLength(1);
  });

  it('Dawid-Skene downweights noisy judge and abstains under truncated coverage', () => {
    const votes = [
      // 2 reliable judges agree item A fails, items B/C pass; 1 adversarial judge flips.
      { criterion: 'A', judgeId: 'sym', label: 0 as const },
      { criterion: 'A', judgeId: 'det', label: 0 as const },
      { criterion: 'A', judgeId: 'noisy', label: 1 as const },
      { criterion: 'B', judgeId: 'sym', label: 1 as const },
      { criterion: 'B', judgeId: 'det', label: 1 as const },
      { criterion: 'B', judgeId: 'noisy', label: 0 as const },
      { criterion: 'C', judgeId: 'sym', label: 1 as const },
      { criterion: 'C', judgeId: 'det', label: 1 as const },
      { criterion: 'C', judgeId: 'noisy', label: 0 as const },
    ];
    const cleanPanel = dawidSkeneAggregate(votes, { materialCoverage: 1.0 });
    expect(cleanPanel.abstain).toBe(false);
    expect(cleanPanel.items.find((i) => i.itemId === 'A')?.verdict).toBe('fail');
    expect(cleanPanel.items.find((i) => i.itemId === 'B')?.verdict).toBe('pass');
    const noisyJudge = cleanPanel.judges.find((j) => j.judgeId === 'noisy')!;
    const symJudge = cleanPanel.judges.find((j) => j.judgeId === 'sym')!;
    expect(symJudge.balancedAccuracy).toBeGreaterThan(noisyJudge.balancedAccuracy);

    const truncatedPanel = dawidSkeneAggregate(votes, { materialCoverage: 0.45 });
    expect(truncatedPanel.abstain).toBe(true);
    expect(truncatedPanel.abstainReasons[0]).toContain('45%');
  });

  it('computes judge stability flip rate and false positive rate (judgecheck)', () => {
    const stats = auditJudgeStability([
      { caseId: 'c1', expectedPass: true, verdicts: ['pass', 'pass', 'pass'] },
      { caseId: 'c2', expectedPass: false, verdicts: ['fail', 'pass', 'fail'] },
    ]);
    expect(stats.accuracy).toBe(1);
    expect(stats.flipRate).toBe(0.5);
    expect(stats.falsePositiveRate).toBe(0);
  });
});

describe('nli-verifier & LLM route system-role integrity', () => {
  it('rejects swapped-entity claim deterministically before calling LLM', async () => {
    const llm = vi.fn(async () => '{"unsupported":[]}');
    const res = await verifyEntailmentBatch(
      [{
        id: 1,
        claimText: 'Trant owes $200 and Smith paid $5,000.',
        sourceExcerpt: 'Trant owes $5,000 and Smith paid $200.',
      }],
      { neuralMode: 'off', llm },
    );
    expect(res.unsupportedTexts).toContain('Trant owes $200 and Smith paid $5,000.');
    expect(llm).not.toHaveBeenCalled();
  });

  it('escalates uncertain paraphrase and parses structured JSON unsupported indexes', async () => {
    const llm = vi.fn(async () => '{"unsupported":[2]}');
    const res = await verifyEntailmentBatch(
      [
        { id: 1, claimText: 'Court confirmed hearing date', sourceExcerpt: 'Hearing set for February 22, 2027.' },
        { id: 2, claimText: 'Petitioner won summary judgment outright', sourceExcerpt: 'Motion to continue denied.' },
      ],
      { neuralMode: 'off', llm },
    );
    expect(llm).toHaveBeenCalledTimes(1);
    expect(res.unsupportedTexts).toContain('Petitioner won summary judgment outright');
    expect(res.unsupportedTexts).not.toContain('Court confirmed hearing date');
  });

  it('preserves inline system instructions in buildProxyChatMessages for both OpenAI and Anthropic', () => {
    const built = buildProxyChatMessages(
      [
        { role: 'system', content: 'You are REVIEWER' },
        { role: 'user', content: 'Inspect foo.ts' },
      ],
      'Explicit system rule',
      'Defense prefix',
    );
    expect(built.chatMessages.map((m) => m.role)).toEqual(['system', 'system', 'system', 'user']);
    expect(built.anthropicSystem).toContain('Defense prefix');
    expect(built.anthropicSystem).toContain('Explicit system rule');
    expect(built.anthropicSystem).toContain('You are REVIEWER');
    expect(built.anthropicMessages).toEqual([{ role: 'user', content: 'Inspect foo.ts' }]);
  });
});

describe('opportunity-sensor multi-artifact staleness & workers-doc revision memory', () => {
  it('flags a stale second artifact even when a sibling spec was just modified', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sensor-multi-'));
    try {
      const freshFile = path.join(tmpDir, 'FRESH.md');
      const staleFile = path.join(tmpDir, 'STALE.md');
      fs.writeFileSync(freshFile, '# fresh');
      fs.writeFileSync(staleFile, '# stale');
      const oldSec = (Date.now() - 45 * 86400_000) / 1000;
      fs.utimesSync(staleFile, oldSec, oldSec);

      const res = evaluateRuleFreshness(tmpDir, {
        reviewEveryDays: 14,
        artifacts: [{ glob: 'FRESH.md' }, { glob: 'STALE.md' }],
      });
      expect(typeof collectOpportunityGaps).toBe('function');
      expect(res.stale).toBe(true);
      expect(res.staleSpecs).toEqual(['STALE.md']);
      expect(res.missing).toHaveLength(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('workers-doc passes kept section draft to revision prompt and preserves telemetry', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-revise-'));
    const outFile = path.join(tmpDir, 'OUT.md');
    const seenMessages: { role: string; content: string }[][] = [];
    const fetchMock = vi.fn(async (_url: unknown, init: any) => {
      const parsed = JSON.parse(String(init?.body || '{}'));
      if (parsed.tool === 'write_file') {
        fs.writeFileSync(String(parsed.args.path), String(parsed.args.content));
        return { ok: true, json: async () => ({ ok: true }) } as any;
      }
      if (parsed.tool === 'read_file') {
        const content = fs.readFileSync(String(parsed.args.path), 'utf8');
        return { ok: true, json: async () => ({ ok: true, content }) } as any;
      }
      return { ok: false, json: async () => ({ ok: false }) } as any;
    });
    const prevFetch = globalThis.fetch;
    (globalThis as any).fetch = fetchMock;
    try {
      fs.writeFileSync(path.join(tmpDir, 'FACTS.md'), 'Hearing set for February 22, 2027. Payment due $3,000 by January 15, 2027.');
      let draftCall = 0;
      const result: any = await docAssemblyWorker({
        task: {
          id: 'doc-test-1',
          agentId: 'builder',
          kind: 'doc',
          title: 'Doc revise check',
          input: {
            instruction: `Summarize ${path.join(tmpDir, 'FACTS.md')} carefully.`,
            outputPath: outFile,
            workspace: tmpDir,
          },
          status: 'running',
          progress: 0,
          createdAt: Date.now(),
        },
        signal: new AbortController().signal,
        telemetry: { llmCalls: 0, tokensIn: 0, tokensOut: 0, llmMs: 0, toolCalls: 0, toolFailures: 0 },
        progress: () => {},
        emit: () => {},
        llm: async (opts) => {
          seenMessages.push(opts.messages);
          const sys = opts.messages.find((m) => m.role === 'system')?.content || '';
          const userJoined = opts.messages.map((m) => m.content).join('\n');
          if (sys.includes("SCRIBE's gatherer")) {
            return JSON.stringify([{ tool: 'read_file', args: { path: path.join(tmpDir, 'FACTS.md') }, why: 'source facts' }]);
          }
          if (sys.includes('Break this document task')) {
            return JSON.stringify(['Facts']);
          }
          if (sys.includes("SCRIBE's reviewer")) {
            return 'VERDICT: REVISE\nISSUES:\n- Add full citation marker on payment sentence';
          }
          if (userJoined.includes('Revise your draft above')) {
            return '- Hearing is set for February 22, 2027 [Source: FACTS.md].\n- Payment due $3,000 by January 15, 2027 [Source: FACTS.md].\n\n' + 'word '.repeat(25);
          }
          if (sys.includes('legal-grade fact checker')) {
            return '{"unsupported":[]}';
          }
          if (sys.includes('Update this running document summary')) {
            return 'Hearing Feb 22 2027; payment $3,000 due Jan 15 2027.';
          }
          draftCall++;
          return '- UNIQUE_DRAFT_MARKER: Hearing set for February 22, 2027 [Source: FACTS.md].\n- Payment due $3,000 by January 15, 2027.\n\n' + 'word '.repeat(25);
        },
      });
      const reviseMsgs = seenMessages.find((ms) => ms.some((m) => m.content.includes('Revise your draft above')));
      expect(reviseMsgs).toBeDefined();
      expect(reviseMsgs!.some((m) => m.role === 'assistant' && m.content.includes('UNIQUE_DRAFT_MARKER'))).toBe(true);
      expect(draftCall).toBe(1);
      expect(result.verified).toBe(true);
      expect(result.critique.revised).toBe(1);
    } finally {
      (globalThis as any).fetch = prevFetch;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('splits multi-citation paragraphs and verifies ", and lowercase" compound clauses accurately', () => {
    const doc = [
      '## Summary',
      'Petitioner Trant must pay $3,000.00 by January 15, 2027 [Source: docket.md], and a hearing is set for February 22, 2027 at 8:30 AM before Judge Ellis [Source: docket.md]. Separately, Exhibit C records a sanction of $1,250.00 plus $250.00 costs totaling $1,500.00 ordered March 10, 2027 due April 1, 2027 [Source: motion.md].',
    ].join('\n');
    const evidence = new Map<string, string>([
      ['docket.md', 'Hearing set for February 22, 2027 at 8:30 AM before Judge Ellis.\nPetitioner Trant shall pay $3,000.00 by January 15, 2027.'],
      ['motion.md', 'Exhibit C awards $1,250.00 sanctions plus $250.00 costs (total $1,500.00) ordered March 10, 2027, due April 1, 2027.'],
    ]);
    const claims = extractClaims(doc);
    expect(claims).toHaveLength(2);
    expect(claims[0].citations).toEqual(['docket.md', 'docket.md']);
    expect(claims[1].citations).toEqual(['motion.md']);

    const cv = verifyClaims(doc, evidence);
    expect(cv.checked).toBe(2);
    expect(cv.supported).toBe(2);
    expect(cv.borderline).toHaveLength(0);

    const longA = 'Petitioner Trant owes a court-ordered civil sanction of $9,999.00 on March 30, 2028 according to the supplemental motion filing and extended docket index '.repeat(1) + 'extra detail.';
    const fakeBase = {
      checked: 2,
      supported: 1,
      borderline: [claimComparisonKey(longA)],
      borderlineClaims: [{ text: claimComparisonKey(longA), citations: ['docket.md'] }],
      uncited: 0,
      unverified: 0,
    };
    const merged = mergeEntailmentVerdicts(fakeBase, { ran: true, unsupported: [longA] });
    expect(merged.supported).toBe(1);
    expect(merged.unsupported).toHaveLength(1);
  });

  it('parseReviewerPayload recovers nested verdict/binaryRubric and missing outer closing brace', () => {
    const truncated = '{"scorecard":{"accuracy":4,"completeness":3,"clarity":4,"actionability":4,"conciseness":4,"evidence":["src/lib/cortex-agents/workers-doc.ts:228"]},"binaryRubric":{"no_runtime_bugs":true,"error_paths_safe":true,"trust_boundaries_enforced":true,"types_aligned":true,"no_dead_code":true,"evidence_verified":true},"verdict":"pass","findings":[]';
    const parsedTrunc = parseReviewerPayload(truncated);
    expect(parsedTrunc).not.toBeNull();
    expect(parsedTrunc!.verdict).toBe('pass');
    expect(parsedTrunc!.binaryRubric?.no_runtime_bugs).toBe(true);

    const nested = '{"scorecard":{"accuracy":5,"completeness":4,"clarity":5,"actionability":4,"conciseness":5,"evidence":["scribe-verify.ts:56"],"binaryRubric":{"no_runtime_bugs":true},"verdict":"pass","findings":[{"severity":"suggestion","where":"workers-doc.ts:229","issue":"lookahead `(?=(\\\\n)##+\\s|$)` check \\users \\u0041","fix":"ok"}]}';
    const parsedNested = parseReviewerPayload(nested);
    expect(parsedNested).not.toBeNull();
    expect(parsedNested!.verdict).toBe('pass');
    expect(parsedNested!.binaryRubric?.no_runtime_bugs).toBe(true);
    expect((parsedNested!.scorecard as any).verdict).toBeUndefined();
    expect(parsedNested!.findingsList).toHaveLength(1);
    expect(parsedNested!.findingsList[0].issue).toContain('A');

    const flat = '{"accuracy":4,"completeness":4,"clarity":4,"actionability":4,"conciseness":4,"verdict":"warn","extraProp":123}';
    const parsedFlat = parseReviewerPayload(flat);
    expect(parsedFlat!.verdict).toBe('warn');
    expect((parsedFlat!.scorecard as any).extraProp).toBeUndefined();
  });

  it('workers-doc performs 2-hop directory discovery and normalizes required Gaps section', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-2hop-'));
    const memDir = path.join(tmpDir, 'memory');
    fs.mkdirSync(memDir, { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'DOCKET_SNAPSHOT.md'), 'See memory/2026-11-30.md for hearing continuance.');
    fs.writeFileSync(path.join(memDir, '2026-11-30.md'), 'Bench trial continued to February 22, 2027; 40 community service hours remaining.');
    const outFile = path.join(tmpDir, 'CHECKLIST.md');
    const prevFetch = globalThis.fetch;
    const readPaths: string[] = [];
    (globalThis as any).fetch = vi.fn(async (_url: unknown, init: any) => {
      const parsed = JSON.parse(String(init?.body || '{}'));
      if (parsed.tool === 'read_file') {
        const p = String(parsed.args.path);
        readPaths.push(p);
        return { ok: true, json: async () => ({ ok: true, content: fs.readFileSync(p, 'utf8') }) } as any;
      }
      if (parsed.tool === 'write_file') {
        fs.writeFileSync(String(parsed.args.path), String(parsed.args.content));
        return { ok: true, json: async () => ({ ok: true }) } as any;
      }
      return { ok: false, json: async () => ({ ok: false }) } as any;
    });
    try {
      const res: any = await docAssemblyWorker({
        task: {
          id: 'doc-2hop-test',
          agentId: 'builder',
          kind: 'doc',
          title: '2-hop checklist test',
          input: {
            instruction: `Read ${path.join(tmpDir, 'DOCKET_SNAPSHOT.md')} and memory/ continuance notes.`,
            workspace: tmpDir,
            outputPath: outFile,
            acceptanceCriteria: { requiredSections: ['Deadline', 'Gaps'], requireGapsSection: true },
          },
          status: 'running',
          progress: 0,
          createdAt: Date.now(),
        },
        signal: new AbortController().signal,
        telemetry: { llmCalls: 0, tokensIn: 0, tokensOut: 0, llmMs: 0, toolCalls: 0, toolFailures: 0 },
        progress: () => {},
        emit: () => {},
        llm: async (opts) => {
          const sys = opts.messages.find((m) => m.role === 'system')?.content || '';
          if (sys.includes("SCRIBE's gatherer")) {
            return JSON.stringify([{ tool: 'read_file', args: { path: path.join(tmpDir, 'DOCKET_SNAPSHOT.md') }, why: 'docket' }]);
          }
          if (sys.includes('Break this document task')) {
            return JSON.stringify(['Deadline Obligations', 'Unverified — confirm with clerk']);
          }
          if (sys.includes("SCRIBE's reviewer")) return 'VERDICT: PASS';
          if (sys.includes('legal-grade fact checker')) return '{"unsupported":[]}';
          if (sys.includes('Update this running document summary')) return 'Feb 22 2027 bench trial; 40 hours service.';
          return '| Item | Cite |\n| --- | --- |\n| Bench trial Feb 22, 2027; 40 hours remaining | [Source: memory/2026-11-30.md] |\n';
        },
      });
      expect(readPaths.some((p) => p.endsWith(path.join('memory', '2026-11-30.md')))).toBe(true);
      const written = fs.readFileSync(outFile, 'utf8');
      expect(written).toMatch(/^## .*Gaps/m);
      expect(res.verification.acceptanceCriteria.failed).toEqual([]);
    } finally {
      (globalThis as any).fetch = prevFetch;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
