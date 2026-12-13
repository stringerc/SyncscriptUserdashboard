/**
 * symbolic-assert.ts — Neuro-symbolic deterministic assertions (DSPy Assert/Suggest
 * pattern) for generated documents: chronological ordering, day arithmetic,
 * itemized currency/total conservation, and intra-document polarity conflicts.
 *
 * Violations return structured repairHints so SCRIBE can perform targeted
 * backtrack repair on the actual drafted section (`kept`).
 */

export interface ParsedDate {
  raw: string;
  epochMs: number;
  iso: string;
  charIndex: number;
}

export interface SymbolicAssertion {
  id: string;
  severity: 'hard' | 'soft';
  kind: 'date_order' | 'date_math' | 'sum_mismatch' | 'self_contradiction';
  line: number;
  message: string;
  repairHint: string;
}

export interface SymbolicAssertionReport {
  ok: boolean;
  hardFailures: SymbolicAssertion[];
  warnings: SymbolicAssertion[];
  assertions: SymbolicAssertion[];
}

const MONTH_INDEX: Record<string, number> = {
  january: 0, jan: 0, february: 1, feb: 1, march: 2, mar: 2, april: 3, apr: 3,
  may: 4, june: 5, jun: 5, july: 6, jul: 6, august: 7, aug: 7,
  september: 8, sep: 8, sept: 8, october: 9, oct: 9, november: 10, nov: 10, december: 11, dec: 11,
};

const FLEX_DATE_RE = /\b(?:(January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\.?\s+(\d{1,2}),?\s+(\d{4})|(\d{4})-(\d{2})-(\d{2})|(\d{1,2})\/(\d{1,2})\/(\d{2,4}))\b/gi;

function toUtcMs(year: number, monthIdx: number, day: number): number | null {
  if (monthIdx < 0 || monthIdx > 11 || day < 1 || day > 31 || year < 1900 || year > 2100) return null;
  const d = new Date(Date.UTC(year, monthIdx, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== monthIdx || d.getUTCDate() !== day) return null;
  return d.getTime();
}

/** Extract valid calendar dates from text with UTC normalization. */
export function parseFlexibleDates(text: string): ParsedDate[] {
  const out: ParsedDate[] = [];
  for (const m of String(text || '').matchAll(FLEX_DATE_RE)) {
    let ms: number | null = null;
    if (m[1]) {
      const mi = MONTH_INDEX[m[1].toLowerCase()];
      ms = toUtcMs(parseInt(m[3], 10), mi, parseInt(m[2], 10));
    } else if (m[4]) {
      ms = toUtcMs(parseInt(m[4], 10), parseInt(m[5], 10) - 1, parseInt(m[6], 10));
    } else if (m[7]) {
      const yr = m[9].length === 2 ? 2000 + parseInt(m[9], 10) : parseInt(m[9], 10);
      ms = toUtcMs(yr, parseInt(m[7], 10) - 1, parseInt(m[8], 10));
    }
    if (ms !== null) {
      out.push({
        raw: m[0],
        epochMs: ms,
        iso: new Date(ms).toISOString().slice(0, 10),
        charIndex: m.index ?? 0,
      });
    }
  }
  return out;
}

const DAY_MS = 86_400_000;

/** Check explicit day-offset arithmetic and explicit prior/after chronological phrases
 *  when two dates appear within the same line/sentence. */
export function assertDateLogic(markdown: string): SymbolicAssertion[] {
  const findings: SymbolicAssertion[] = [];
  const lines = String(markdown || '').split('\n');

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || /\[UNVERIFIED\]/i.test(line)) continue;
    const dates = parseFlexibleDates(line);
    if (dates.length < 2) continue;

    // Day-offset arithmetic: e.g. "30 days after January 1, 2027 (March 15, 2027)"
    const offsetMatch = line.match(/\b(\d{1,4})\s*-?\s*days?\s+(after|before|from|following|prior to)\b/i);
    if (offsetMatch) {
      const deltaDays = parseInt(offsetMatch[1], 10);
      const dir = /before|prior/i.test(offsetMatch[2]) ? -1 : 1;
      const anchor = dates[0];
      const stated = dates[dates.length - 1];
      if (deltaDays > 0 && anchor && stated && anchor.iso !== stated.iso) {
        const expectedIso = new Date(anchor.epochMs + dir * deltaDays * DAY_MS).toISOString().slice(0, 10);
        const actualDiff = Math.round((stated.epochMs - anchor.epochMs) / DAY_MS);
        const expectedSigned = dir * deltaDays;
        if (Math.abs(actualDiff - expectedSigned) > 2) {
          findings.push({
            id: `date-math-L${i + 1}`,
            severity: 'hard',
            kind: 'date_math',
            line: i + 1,
            message: `Date arithmetic mismatch on L${i + 1}: ${deltaDays} days ${offsetMatch[2]} ${anchor.iso} is ${expectedIso}, not ${stated.iso} (diff ${actualDiff}d)`,
            repairHint: `Recompute ${deltaDays} days ${offsetMatch[2]} ${anchor.iso} (expected ${expectedIso}) or verify the source date.`,
          });
          continue;
        }
      }
    }

    // Direct binary chronology: "D1 ... prior to / before ... D2" vs D1 > D2,
    // or "D1 ... after / following ... D2" vs D1 < D2 (when D1 appears first).
    const first = dates[0];
    const second = dates[1];
    const between = line.slice(first.charIndex + first.raw.length, second.charIndex).toLowerCase();
    if (/\b(?:before|prior to|preceding|due by)\b/.test(between) && !/\bnot before\b/.test(between)) {
      if (first.epochMs > second.epochMs) {
        findings.push({
          id: `date-order-L${i + 1}`,
          severity: 'hard',
          kind: 'date_order',
          line: i + 1,
          message: `Chronological contradiction on L${i + 1}: "${first.iso}" stated before/prior to earlier date "${second.iso}"`,
          repairHint: `Check the order/dates between ${first.raw} and ${second.raw} against the source record.`,
        });
      }
    } else if (/\b(?:after|following)\b/.test(between) && !/\bno later than\b/.test(between)) {
      if (first.epochMs < second.epochMs && !/\bwithin\s+\d+\s+days\s+after\b/.test(between)) {
        findings.push({
          id: `date-order-L${i + 1}`,
          severity: 'hard',
          kind: 'date_order',
          line: i + 1,
          message: `Chronological contradiction on L${i + 1}: "${first.iso}" stated after later date "${second.iso}"`,
          repairHint: `Verify sequence of ${first.raw} and ${second.raw}.`,
        });
      }
    }
  }
  return findings;
}

function parseCurrencyTokens(text: string): number[] {
  const vals: number[] = [];
  for (const m of text.matchAll(/\$\s*(\d[\d,]*(?:\.\d{1,2})?)/g)) {
    const n = Number(m[1].replace(/,/g, ''));
    if (Number.isFinite(n)) vals.push(n);
  }
  return vals;
}

/** Verify itemized currency bullets/rows immediately preceding a "Total / Subtotal / Sum" line. */
export function assertCurrencyTotals(markdown: string): SymbolicAssertion[] {
  const findings: SymbolicAssertion[] = [];
  const lines = String(markdown || '').split('\n');
  let itemAmounts: number[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*#{1,6}\s/.test(line)) {
      itemAmounts = [];
      continue;
    }
    const isTotalLine = /\b(?:total|subtotal|combined total|grand total|sum)\b/i.test(line)
      && !/\b(?:total of \d+ (?:days|hours|pages)|in total isolation)\b/i.test(line);
    const amounts = parseCurrencyTokens(line);

    if (isTotalLine && amounts.length === 1 && itemAmounts.length >= 2) {
      const statedTotal = amounts[0];
      const computedSum = Math.round(itemAmounts.reduce((a, b) => a + b, 0) * 100) / 100;
      if (Math.abs(computedSum - statedTotal) > 0.05) {
        findings.push({
          id: `sum-L${i + 1}`,
          severity: 'hard',
          kind: 'sum_mismatch',
          line: i + 1,
          message: `Currency sum mismatch on L${i + 1}: itemized amounts sum to $${computedSum.toFixed(2)}, but total states $${statedTotal.toFixed(2)}`,
          repairHint: `Reconcile itemized currency figures ($${itemAmounts.join(', $')}) against total $${statedTotal.toFixed(2)}.`,
        });
      }
      itemAmounts = [];
      continue;
    }

    const isItemLine = /^\s*(?:[-*+]|\d+[.)]|\|)/.test(line);
    if (isItemLine && amounts.length === 1) {
      itemAmounts.push(amounts[0]);
    } else if (!line.trim()) {
      // Blank line resets contiguous itemized run unless next line is a total row.
      const next = lines[i + 1] || '';
      if (!/\b(?:total|subtotal|combined|grand total)\b/i.test(next)) itemAmounts = [];
    } else if (!isItemLine && amounts.length !== 1) {
      itemAmounts = [];
    }
  }
  return findings;
}

const ANTONYM_PAIRS: [RegExp, RegExp, string][] = [
  [/\b(?:granted|approved|sustained)\b/i, /\b(?:denied|overruled|rejected)\b/i, 'ruling disposition'],
  [/\b(?:paid in full|zero balance|no arrears|no balance owed)\b/i, /\b(?:owes \$|arrears of \$|unpaid balance of \$)\b/i, 'payment status'],
  [/\b(?:required to|must|ordered to)\b/i, /\b(?:waived|excused from|not required to)\b/i, 'obligation'],
];

const ANCHOR_STOPWORDS = new Set('the and for with from that this into court petitioner respondent order motion hearing dated filed case rule'.split(' '));

/** Detect same-subject opposing polarity assertions inside the same document. */
export function assertNoSelfContradictions(markdown: string): SymbolicAssertion[] {
  const findings: SymbolicAssertion[] = [];
  const lines = String(markdown || '').split('\n');
  const entries: { line: number; text: string; anchors: Set<string> }[] = [];

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (!raw.trim() || /^#{1,6}\s/.test(raw) || /\[UNVERIFIED\]/i.test(raw)) continue;
    const cleaned = raw.replace(/\[Source:[^\]]*\]|\[\[[^\]]*\]\]/g, ' ').trim();
    const words = new Set(
      cleaned
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length >= 4 && !ANCHOR_STOPWORDS.has(w)),
    );
    if (words.size >= 2) entries.push({ line: i + 1, text: cleaned, anchors: words });
  }

  const seenPairs = new Set<string>();
  for (let a = 0; a < entries.length; a++) {
    for (let b = a + 1; b < entries.length; b++) {
      const ea = entries[a];
      const eb = entries[b];
      let shared = 0;
      for (const w of ea.anchors) if (eb.anchors.has(w)) shared++;
      if (shared < 2) continue;
      // Ignore chronological updates like "initially denied ... later granted".
      if (/\b(?:initially|originally|previously|later|subsequently|amended|on appeal)\b/i.test(ea.text + ' ' + eb.text)) continue;

      for (const [posRe, negRe, label] of ANTONYM_PAIRS) {
        const conflict =
          (posRe.test(ea.text) && negRe.test(eb.text)) ||
          (negRe.test(ea.text) && posRe.test(eb.text));
        if (!conflict) continue;
        const key = `${ea.line}-${eb.line}-${label}`;
        if (seenPairs.has(key)) continue;
        seenPairs.add(key);
        findings.push({
          id: `contra-${key}`,
          severity: 'soft',
          kind: 'self_contradiction',
          line: eb.line,
          message: `Potential ${label} conflict between L${ea.line} ("${ea.text.slice(0, 70)}") and L${eb.line} ("${eb.text.slice(0, 70)}")`,
          repairHint: `Clarify timeline/scope or reconcile conflicting ${label} statements on lines ${ea.line} and ${eb.line}.`,
        });
      }
    }
  }
  return findings;
}

/** Run the complete DSPy-style deterministic assertion suite on Markdown content. */
export function runSymbolicAssertions(markdown: string): SymbolicAssertionReport {
  const assertions = [
    ...assertDateLogic(markdown),
    ...assertCurrencyTotals(markdown),
    ...assertNoSelfContradictions(markdown),
  ];
  const hardFailures = assertions.filter((a) => a.severity === 'hard');
  const warnings = assertions.filter((a) => a.severity === 'soft');
  return {
    ok: hardFailures.length === 0,
    hardFailures,
    warnings,
    assertions,
  };
}
