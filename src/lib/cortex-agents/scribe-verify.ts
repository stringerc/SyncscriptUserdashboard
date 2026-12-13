/**
 * scribe-verify.ts — deterministic + bounded-LLM verification primitives
 * for the SCRIBE doc pipeline. Pure functions where possible so the
 * planted-defect eval harness can exercise them without an LLM.
 *
 * Layers implemented here:
 *  - claim extraction: atomic claim units with their citation markers
 *  - lexical support scoring: does the cited source text actually contain
 *    the claim's content words / numbers?
 *  - acceptance-criteria conformance: spec-anchored checks from
 *    OPPORTUNITIES.json (required sections, Gaps, markers, word floor)
 *  - evidence-locked revision gate: a revision may not introduce new
 *    substantive claims without citation markers (Paper Pilot rule)
 *  - workspace standard loader: a workspace's own rules (.cursor/rules,
 *    AGENTS.md) become the critic's standard — domain specialist overlay
 */
import fs from 'node:fs';
import path from 'node:path';

const IS_NODE = typeof process !== 'undefined' && !!process?.versions?.node;

// ── Claim extraction ────────────────────────────────────────────────

export interface DocClaim {
  text: string;
  citations: string[];
  unverified: boolean;
  line: number;
}

const SKIP_LINE = /^#{1,6}\s|^\s*$/;
const BULLET = /^\s*(?:[-*+]|\d+[.)])\s+/;
const SOURCE_RE = /\[Source:\s*([^\]\|]+?)\s*\]|\[\[([^\]\|:]+)(?::[^\]]*)?\]\]/g;
const FACTUAL_PROSE_SIGNAL_RE = /(?:\$\s*\d|\b\d+(?:\.\d+)?%|\b(?:January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\.?\s+\d{1,2},?\s+\d{4}|\b\d{4}-\d{2}-\d{2}\b|\b(?:shall|must|ordered|sentenced|owes|owed|paid|due on|deadline|granted|denied|revoked|suspended|required to)\b)/i;

/** Sections whose content is meta-commentary, not claims. */
function isMetaSection(header: string): boolean {
  return /gaps|verification report|not verified/i.test(header);
}

function parseSourceCitations(line: string): string[] {
  const citations: string[] = [];
  for (const m of line.matchAll(SOURCE_RE)) {
    const raw = (m[1] || m[2] || '').trim();
    if (!raw) continue;
    for (const part of raw.split(/\s*;\s*/)) {
      const clean = part.trim();
      if (clean) citations.push(clean);
    }
  }
  return citations;
}

const ABBREV_END_RE = /\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|No|vs|v|Ex|Sec|Inc|Ltd|Co|Corp|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec|U\.S|a\.m|p\.m)\.$/i;

function splitCitedSentences(line: string): string[] {
  const s = String(line || '').trim();
  const cites = parseSourceCitations(s);
  if (cites.length < 2) return [s];
  const parts: string[] = [];
  let start = 0;
  // Split at sentence boundaries when multiple citations exist on one line so
  // each sentence is checked against its own [Source: ...] rather than smeared.
  const boundaryRe = /([.!?])\s+(?=[A-Z"$([])/g;
  let m: RegExpExecArray | null;
  while ((m = boundaryRe.exec(s)) !== null) {
    const endIdx = m.index + m[1].length;
    const prefix = s.slice(start, endIdx);
    const tail = s.slice(endIdx).trim();
    if (ABBREV_END_RE.test(prefix)) continue;
    // Avoid splitting an inline citation that immediately follows a period (".[Source:]").
    if (/^\[(?:Source:|\[)/i.test(tail)) continue;
    if (parseSourceCitations(prefix).length > 0 && parseSourceCitations(tail).length > 0) {
      parts.push(prefix.trim());
      start = m.index + m[0].length;
    }
  }
  const rest = s.slice(start).trim();
  if (rest) parts.push(rest);
  return parts.length ? parts : [s];
}

/** Canonical comparison prefix shared by verifyClaims(), workers-doc, and mergeEntailmentVerdicts(). */
export function claimComparisonKey(text: string): string {
  return String(text || '').trim().toLowerCase().slice(0, 140);
}

/**
 * Extract atomic claim units from assembled markdown. A claim unit is a
 * cited sentence/bullet, an [UNVERIFIED] line, a substantive bullet (>=6 words),
 * OR uncited factual prose carrying concrete dates, amounts, or obligations.
 * Headings, blank lines, and meta-sections are excluded.
 */
export function extractClaims(markdown: string): DocClaim[] {
  const claims: DocClaim[] = [];
  const lines = String(markdown || '').split('\n');
  let inMeta = false;
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    if (/^##\s+/.test(rawLine)) { inMeta = isMetaSection(rawLine); continue; }
    if (inMeta || SKIP_LINE.test(rawLine)) continue;
    for (const unit of splitCitedSentences(rawLine)) {
      const citations = parseSourceCitations(unit);
      const unverified = /\[UNVERIFIED\]/i.test(unit);
      const words = unit.replace(BULLET, '').trim().split(/\s+/).filter(Boolean).length;
      const substantive = words >= 6;
      const isBullet = BULLET.test(unit);
      const isFactualProse = substantive && FACTUAL_PROSE_SIGNAL_RE.test(unit);
      if (!citations.length && !unverified && !(isBullet && substantive) && !isFactualProse) continue;
      const cleanedText = unit
        .replace(SOURCE_RE, '')
        .replace(/\[UNVERIFIED\]/gi, '')
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/__([^_]+)__/g, '$1')
        .trim();
      claims.push({
        text: cleanedText,
        citations,
        unverified,
        line: i + 1,
      });
    }
  }
  return claims;
}

// ── Lexical support scoring ─────────────────────────────────────────

const STOPWORDS = new Set(
  ('the a an and or of to in for on at by with from as is are was were be been being ' +
   'this that these those it its their his her our your my we you he she they them ' +
   'not no yes do does did done have has had will would can could should may might must ' +
   'each every any all some per via into over under between about after before during ' +
   'what when where which who whom whose why how').split(' '),
);

export function contentWords(text: string): Set<string> {
  const out = new Set<string>();
  for (const w of text.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/)) {
    if (w.length > 2 && !STOPWORDS.has(w)) out.add(w);
  }
  return out;
}

const NUM_RE = /\$?\d[\d,]*(?:\.\d+)?%?/g;

/** Numbers/dates/amounts are the highest-stakes claims — extract them. */
export function claimNumbers(text: string): string[] {
  return (text.match(NUM_RE) || []).map((n) => n.replace(/[$,%]/g, ''));
}

export interface ClaimVerdict {
  claim: DocClaim;
  status: 'supported' | 'unsupported' | 'uncited' | 'unverified';
  score: number;
  tripletMismatch?: boolean;
}

const NEGATION_RE = /\b(?:not|never|no|none|neither|nor|without|waived|excused|denied|overruled|dismissed|failed to|did not|shall not|must not)\b/i;

export interface ClaimTriplet {
  raw: string;
  subjectWords: string[];
  predicateWords: string[];
  numbers: string[];
  negated: boolean;
}

const RELATION_VERBS = new Set(
  'is are was were set due owe owes owed pay paid pays ordered granted denied filed suspended completed must shall has have had remains remaining'.split(' '),
);

function splitPropositions(text: string): string[] {
  const baseChunks = String(text || '')
    .split(/\n{2,}/)
    .flatMap((para) =>
      para
        .split(/\n/)
        .flatMap((line) => line.split(/(?<=[.;])\s+|;\s+/)),
    )
    .map((s) => s.trim())
    .filter(Boolean);

  const out: string[] = [];
  for (const chunk of baseChunks) {
    // Split compound conjunctions (", and a hearing is set...", "Trant owes $5,000 and Smith paid $200")
    // ONLY when both halves carry a relation verb or number so shared compound
    // subjects ("Judge A and Judge B met Feb 22", "sanctions and costs") stay intact.
    const parts = chunk.split(/\s*,\s*(?:and|but|whereas|while)\s+(?=[A-Za-z0-9$])|\s+(?:and|but|whereas|while)\s+(?=[A-Z0-9$])/);
    if (parts.length <= 1) {
      out.push(chunk);
      continue;
    }
    const merged: string[] = [parts[0]];
    const hasPropSignal = (s: string) => {
      const toks = s.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/);
      return /\d/.test(s) || toks.some((w) => RELATION_VERBS.has(w));
    };
    for (let i = 1; i < parts.length; i++) {
      const prev = merged[merged.length - 1];
      if (hasPropSignal(prev) && hasPropSignal(parts[i])) {
        merged.push(parts[i]);
      } else {
        merged[merged.length - 1] = `${prev} and ${parts[i]}`;
      }
    }
    out.push(...merged.map((s) => s.trim()).filter(Boolean));
  }
  return out;
}

function stemToken(w: string): string {
  if (w.length <= 4) return w;
  return w.replace(/(?:ings|ing|ed|es|s)$/i, '');
}

/** Strip leading markdown key/label prefixes ("Judge: Judge Ellis", "Exhibit C breakdown: ...")
 *  without mangling time literals like "at 8:30 AM" or URLs. */
function stripLabelPrefix(clause: string): string {
  const m = clause.match(/^([A-Za-z][A-Za-z0-9\s/()'-]{1,42}):\s+(.{4,})$/);
  if (m && !/^(?:https?|note)$/i.test(m[1].trim())) {
    return m[2].trim();
  }
  return clause;
}

/**
 * Decompose a compound sentence/claim into clause-level <subject, predicate, object>
 * structures (RefChecker pattern) so entity-number swaps ("Trant owes $200 vs $5,000")
 * are caught within local windows instead of matching global bags of numbers.
 */
export function extractClaimTriplets(text: string): ClaimTriplet[] {
  const clean = String(text || '')
    .replace(BULLET, '')
    .replace(SOURCE_RE, '')
    .replace(/\[UNVERIFIED\]/gi, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .trim();
  if (!clean) return [];
  const clauses = splitPropositions(clean).filter((c) => c.length >= 4);

  return (clauses.length ? clauses : [clean]).map((rawClause) => {
    const clause = stripLabelPrefix(rawClause);
    const words = [...contentWords(clause)];
    const verbIdx = clause
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .findIndex((w) => RELATION_VERBS.has(w));
    const rawTokens = clause.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean);
    const headLimit = verbIdx > 0 ? verbIdx : Math.max(1, Math.floor(rawTokens.length / 2));
    const subjectTokens = rawTokens.slice(0, headLimit).filter((w) => w.length > 2 && !STOPWORDS.has(w));
    const predicateTokens = words.filter((w) => !subjectTokens.includes(w));
    return {
      raw: clause,
      subjectWords: subjectTokens.length ? subjectTokens : words.slice(0, 2),
      predicateWords: predicateTokens,
      numbers: claimNumbers(clause),
      negated: NEGATION_RE.test(clause),
    };
  });
}

function sourceSegments(sourceText: string): string[] {
  // Strip form-feed page breaks cleanly so headings right after \f are recognized,
  // and attach enclosing headings onto child paragraphs without merging body sentences.
  const lines = String(sourceText || '').replace(/\r\n/g, '\n').replace(/\f+/g, '\n').split('\n');
  let activeHeading = '';
  const enrichedLines: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      enrichedLines.push('');
      continue;
    }
    if (/^#{1,6}\s+/.test(trimmed)) {
      activeHeading = trimmed.replace(/^#+\s+/, '');
      enrichedLines.push(trimmed);
    } else if (/^\[\[.*\]\]$/.test(trimmed)) {
      continue;
    } else {
      const props = splitPropositions(trimmed);
      for (const p of props) {
        enrichedLines.push(activeHeading ? `${activeHeading} — ${p}` : p);
      }
    }
  }
  const blocks = enrichedLines.filter(Boolean);
  return blocks.length ? blocks : [String(sourceText || '')];
}

function tripletSupportedInSegment(t: ClaimTriplet, seg: string): boolean {
  const segLow = seg.toLowerCase();
  const segNums = new Set(claimNumbers(seg));
  if (t.numbers.some((n) => !segNums.has(n))) return false;
  if (t.negated !== NEGATION_RE.test(segLow)) return false;

  const segWords = contentWords(seg);
  const segStems = new Set([...segWords].map(stemToken));
  const subjectsNeeded = t.subjectWords.filter((w) => w.length >= 3);
  if (subjectsNeeded.length > 0) {
    const subHits = subjectsNeeded.filter((w) => segWords.has(w) || segStems.has(stemToken(w))).length;
    if (subHits === 0) return false;
  }
  const allTripletWords = [...new Set([...t.subjectWords, ...t.predicateWords])];
  if (allTripletWords.length > 0) {
    const hits = allTripletWords.filter((w) => segWords.has(w) || segStems.has(stemToken(w))).length;
    if (hits / allTripletWords.length < 0.28) return false;
  }
  return true;
}

/**
 * Score one claim against the text of its cited sources.
 *  - 'unverified' marker → honest gap, never a failure
 *  - no citations → 'uncited'
 *  - numbers in claim absent from ALL cited sources → unsupported
 *  - triplet binding check ensures entities/numbers co-occur in the same
 *    source sentence/line with matching polarity (kills swapped-entity/date bags)
 */
export function scoreClaimAgainstSources(claim: DocClaim, sourceText: string): ClaimVerdict {
  if (claim.unverified) return { claim, status: 'unverified', score: 1 };
  if (!claim.citations.length) return { claim, status: 'uncited', score: 0 };
  if (!sourceText) return { claim, status: 'unsupported', score: 0 };

  const srcNums = new Set(claimNumbers(sourceText));
  const claimNums = claimNumbers(claim.text);
  const missingNums = claimNums.filter((n) => !srcNums.has(n));
  const triplets = extractClaimTriplets(claim.text);
  const segments = sourceSegments(sourceText);

  if (claimNums.length && missingNums.length === 0) {
    const allTripletsBound = triplets.length > 0 && triplets.every((t) =>
      segments.some((seg) => tripletSupportedInSegment(t, seg)),
    );
    if (allTripletsBound) {
      return { claim, status: 'supported', score: 0.92 };
    }
    const cw = contentWords(claim.text);
    const sw = contentWords(sourceText);
    let inter = 0;
    for (const w of cw) if (sw.has(w)) inter++;
    const overlap = cw.size ? inter / cw.size : 0;
    return { claim, status: 'unsupported', score: Math.min(0.49, overlap), tripletMismatch: true };
  }

  if (claimNums.length && missingNums.length > 0) {
    // Missing numbers still fail conservative lexical gating unless triplets match without lost numbers;
    // any partial/date discrepancy routes to borderline for semantic NLI/entailment judging.
    const cw = contentWords(claim.text);
    const sw = contentWords(sourceText);
    let inter = 0;
    for (const w of cw) if (sw.has(w)) inter++;
    const overlap = cw.size ? inter / cw.size : 0;
    const samePolarity = triplets.every((t) =>
      segments.some((seg) => t.negated === NEGATION_RE.test(seg)),
    );
    if (samePolarity && overlap >= 0.5 && missingNums.length === 1 && claimNums.length >= 3) {
      return { claim, status: 'supported', score: overlap };
    }
    return { claim, status: 'unsupported', score: overlap };
  }

  const cw = contentWords(claim.text);
  const sw = contentWords(sourceText);
  if (!cw.size) return { claim, status: 'uncited', score: 0 };
  let inter = 0;
  for (const w of cw) if (sw.has(w)) inter++;
  const overlap = inter / cw.size;
  const polarityOk = !triplets.length || triplets.some((t) =>
    segments.some((seg) => t.negated === NEGATION_RE.test(seg) && [...contentWords(t.raw)].some((w) => contentWords(seg).has(w))),
  );
  return { claim, status: polarityOk && overlap >= 0.18 ? 'supported' : 'unsupported', score: overlap };
}

/**
 * Resolve a citation name (stripping optional #L or @offset pins) to gathered
 * evidence text without allowing unsafe substring suffix collisions like "md".
 */
export function resolveCitationSource(citation: string, evidenceBySource: Map<string, string>): string {
  const withoutPin = String(citation || '').trim().split(/[#@]/)[0].replace(/\\/g, '/').replace(/^\.\//, '');
  if (!withoutPin) return '';
  const targetLow = withoutPin.toLowerCase();
  const base = (withoutPin.split('/').pop() || withoutPin).toLowerCase();
  for (const [name, text] of evidenceBySource) {
    const norm = name.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
    const normBase = (norm.split('/').pop() || norm).toLowerCase();
    if (
      norm === targetLow ||
      norm.endsWith('/' + targetLow) ||
      targetLow.endsWith('/' + norm) ||
      normBase === base
    ) {
      return text;
    }
  }
  return '';
}

/**
 * Relevant-window excerpt of a source for a claim. Sources run to 40KB;
 * handing an entailment judge the head slice means deadline lines deeper
 * in the document look "unsupported" when they're simply unseen. Anchor
 * windows on the claim's numbers/dates first (highest-stakes tokens),
 * then its rarest content words; fall back to the head when nothing
 * matches — a fabricated claim leaves no anchor, which is itself signal.
 */
export function relevantExcerpt(sourceText: string, claimText: string, cap = 2500): string {
  const src = String(sourceText || '');
  if (src.length <= cap) return src;
  const numAnchors: string[] = [];
  for (const n of claimNumbers(claimText)) {
    const norm = n.replace(/[$,%]/g, '');
    if (norm.length >= 2) numAnchors.push(norm);
  }
  const dateAnchors = (claimText.match(DATE_RE) || []).map((d) => d.trim());
  const wordAnchors = [...contentWords(claimText)].filter((w) => w.length >= 5).slice(0, 6);
  const allAnchors = [...numAnchors, ...dateAnchors, ...wordAnchors];
  const NO_MATCH = '(no claim-relevant passages found in this source — nothing shares the claim\'s numbers, dates, or key terms)';
  if (!allAnchors.length) return NO_MATCH;

  // Score overlapping 700-char source chunks by specificity (numbers/dates >> keywords)
  // so high-signal late passages are selected over repetitive boilerplate earlier in the doc.
  const STEP = 450;
  const WIN = 750;
  const scoredWindows: { start: number; end: number; score: number }[] = [];
  for (let start = 0; start < src.length; start += STEP) {
    const end = Math.min(src.length, start + WIN);
    const chunk = src.slice(start, end);
    const chunkLow = chunk.toLowerCase();
    const chunkNums = new Set(claimNumbers(chunk));
    let score = 0;
    for (const n of numAnchors) if (chunkNums.has(n) || chunkLow.includes(n.toLowerCase())) score += 10;
    for (const d of dateAnchors) if (chunkLow.includes(d.toLowerCase())) score += 10;
    for (const w of wordAnchors) if (chunkLow.includes(w.toLowerCase())) score += 2;
    if (score > 0) scoredWindows.push({ start, end, score });
  }
  if (!scoredWindows.length) return NO_MATCH;

  scoredWindows.sort((a, b) => b.score - a.score || a.start - b.start);
  const picked: { start: number; end: number; score: number }[] = [];
  let used = 0;
  for (const w of scoredWindows) {
    if (picked.length >= 6) break;
    // Skip chunks heavily overlapping an already-selected higher-scoring window
    if (picked.some((p) => Math.max(p.start, w.start) < Math.min(p.end, w.end) - 200)) continue;
    const len = w.end - w.start;
    const sep = picked.length > 0 ? 6 : 0;
    if (used + len + sep > cap && picked.length > 0) continue;
    picked.push({ start: w.start, end: w.end, score: w.score });
    used += Math.min(len, cap) + sep;
  }
  picked.sort((a, b) => a.start - b.start);
  const merged: { start: number; end: number }[] = [];
  for (const w of picked) {
    if (merged.length && w.start <= merged[merged.length - 1].end) {
      merged[merged.length - 1].end = Math.max(merged[merged.length - 1].end, w.end);
    } else {
      merged.push({ start: w.start, end: w.end });
    }
  }
  let out = '';
  for (const m of merged) {
    const slice = src.slice(m.start, m.end);
    const remain = cap - out.length - (out ? 6 : 0);
    if (remain <= 40) break;
    const chunk = slice.length > remain ? slice.slice(0, remain) : slice;
    out += (out ? '\n[…]\n' : '') + chunk;
  }
  return out || NO_MATCH;
}

export interface ClaimVerificationResult {
  checked: number;
  supported: number;
  /** Lexical misses — paraphrases may still be supported; caller may run
   *  an entailment pass and subtract rescued claims. */
  borderline: string[];
  /** Same claims with their citations intact — needed to fetch the source
   *  excerpts an entailment pass must judge against. */
  borderlineClaims: { text: string; citations: string[] }[];
  uncited: number;
  unverified: number;
}

/**
 * Score every cited claim against the gathered evidence it cites.
 * Lexical-'unsupported' verdicts land in `borderline` — the worker sends
 * them through a bounded entailment pass before treating them as failures.
 */
export function verifyClaims(
  markdown: string,
  evidenceBySource: Map<string, string>,
): ClaimVerificationResult {
  const claims = extractClaims(markdown);
  const res: ClaimVerificationResult = { checked: 0, supported: 0, borderline: [], borderlineClaims: [], uncited: 0, unverified: 0 };
  for (const c of claims) {
    if (c.unverified) { res.unverified++; continue; }
    if (!c.citations.length) { res.uncited++; continue; }
    res.checked++;
    const srcText = c.citations.map((cit) => resolveCitationSource(cit, evidenceBySource)).filter(Boolean).join('\n\n');
    const v = scoreClaimAgainstSources(c, srcText);
    if (v.status === 'supported') res.supported++;
    else if (v.status === 'unsupported') {
      res.borderline.push(c.text.slice(0, 140));
      res.borderlineClaims.push({ text: c.text.slice(0, 140), citations: c.citations });
    } else res.supported++; // 'uncited' status can't occur (citations exist); defensive
  }
  return res;
}

/**
 * Merge entailment verdicts into the lexical pass. `ran` distinguishes
 * "entailment checked and cleared it" (borderline → supported) from
 * "entailment never ran" (borderline stays unsupported — conservative).
 */
export function mergeEntailmentVerdicts(
  base: ClaimVerificationResult,
  entailment: { ran: boolean; unsupported: string[] },
): { supported: number; unsupported: string[] } {
  const confirmed = new Set(entailment.unsupported.map(claimComparisonKey));
  const borderlineKeys = new Set(base.borderline.map(claimComparisonKey));
  let supported = base.supported;
  const unsupported: string[] = [];
  for (const b of base.borderline) {
    if (!entailment.ran || confirmed.has(claimComparisonKey(b))) unsupported.push(b);
    else supported++;
  }
  // Full-coverage mode: entailment also judged lexical-supported claims.
  // A flagged claim outside the borderline set is a paraphrase
  // fabrication lexical scoring missed — subtract it from supported.
  if (entailment.ran) {
    const seenExtra = new Set<string>();
    for (const f of entailment.unsupported) {
      const key = claimComparisonKey(f);
      if (borderlineKeys.has(key) || seenExtra.has(key)) continue; // already counted above
      seenExtra.add(key);
      unsupported.push(f);
      if (supported > 0) supported--;
    }
  }
  return { supported, unsupported };
}

/** Cited, non-unverified claims — the entailment pass's full target set. */
export function citedClaims(markdown: string): DocClaim[] {
  return extractClaims(markdown).filter((c) => c.citations.length > 0 && !c.unverified);
}

// ── Cross-document consistency ──────────────────────────────────────
// Corpus-level check: the same obligation must not carry different dates
// in different workspace artifacts. Heuristic by design — dated claim
// lines are compared by content-word similarity; report-only, never
// blocking, because sibling docs legitimately describe different aspects.

const MONTH = '(?:January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\\.?';
const DATE_RE = new RegExp(`${MONTH}\\s+\\d{1,2},?\\s+\\d{4}|\\d{4}-\\d{2}-\\d{2}|\\d{1,2}\\/\\d{1,2}\\/\\d{2,4}`, 'gi');

export interface DatedClaim {
  doc: string;
  text: string;
  dates: string[];
  words: Set<string>;
}

const MONTH_ABBREV: Record<string, string> = {
  jan: 'january', feb: 'february', mar: 'march', apr: 'april', jun: 'june',
  jul: 'july', aug: 'august', sep: 'september', sept: 'september', oct: 'october',
  nov: 'november', dec: 'december', may: 'may',
};

/** Normalize a date string so "Feb 22, 2027" == "February 22 2027". */
function normalizeDate(d: string): string {
  const cleaned = d.toLowerCase().replace(/[,./-]/g, ' ').replace(/\s+/g, ' ').trim();
  const first = cleaned.split(' ')[0];
  const full = MONTH_ABBREV[first] || first;
  return [full, ...cleaned.split(' ').slice(1)].join(' ');
}

// Meta/document vocabulary — words that describe the *act of verifying*
// rather than the obligation itself. Left in, every unverifiable claim
// line carries "unverified/source/gathered/task" noise that destroys
// cross-doc similarity. Domain terms (hearing, trial, custody, payment)
// must survive; only verification-meta words are stripped.
const DATED_META_WORDS = new Set(
  ('unverified verified verification verify verifies source sources material materials ' +
   'gathered gathering gather task tasks prompt description document documents doc docs ' +
   'stated states stating state claim claims claiming including cannot cant only against ' +
   'appears appear audit audited identified identify supported supporting support supports ' +
   'located locate file files test testing note notes see based using use used new also ' +
   'per via within without across into onto upon over under again further then once ' +
   'here there when where while during before after above below out off up down').split(' '),
);

/** Content words for dated-claim matching: citations, brackets, and
 * provenance stripped, meta words removed. Filename references
 * (`HEARING_PREP_BENCH_TRIAL_NOV30_2026.md`) inject the *cited doc's*
 * vocabulary into the claim — a license-suspension line that cites the
 * hearing notebook would otherwise "share" bench/trial/hearing and
 * false-flag against the real hearing claim. */
function datedClaimWords(line: string): Set<string> {
  const noProvenance = line
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/`[^`]*`/g, ' ')
    .replace(/[\w.\-/]+\.(?:md|txt|markdown|pdf)\b/gi, ' ');
  const out = new Set<string>();
  for (const w of contentWords(noProvenance)) {
    if (!DATED_META_WORDS.has(w)) out.add(w);
  }
  return out;
}

export function extractDatedClaims(text: string, docName: string, cap = 40): DatedClaim[] {
  const out: DatedClaim[] = [];
  let inMeta = false;
  for (const line of String(text || '').split('\n')) {
    if (out.length >= cap) break;
    if (/^##\s+/.test(line)) { inMeta = isMetaSection(line); continue; }
    if (inMeta || /^#{1,6}\s/.test(line)) continue;
    const dates = [...new Set((line.match(DATE_RE) || []).map(normalizeDate))];
    if (!dates.length) continue;
    const words = datedClaimWords(line.replace(DATE_RE, ' '));
    if (words.size < 2) continue;
    out.push({ doc: docName, text: line.trim().slice(0, 160), dates: [...new Set(dates)], words });
  }
  return out;
}

/** Szymkiewicz–Simpson overlap: |A∩B| / min(|A|,|B|). Claims describing the
 * same obligation often appear as a table row in one doc and a sentence
 * in another — the shorter claim's words are largely contained in the
 * longer one's, which Jaccard punishes but overlap rewards. */
function wordOverlap(a: Set<string>, b: Set<string>): { score: number; shared: string[] } {
  const shared: string[] = [];
  for (const w of a) if (b.has(w)) shared.push(w);
  const score = shared.length / Math.max(1, Math.min(a.size, b.size));
  return { score, shared };
}

export interface CrossDocFlag {
  claimA: string;
  docA: string;
  claimB: string;
  docB: string;
  datesA: string[];
  datesB: string[];
}

/**
 * Compare dated claims in `primary` against sibling workspace docs.
 * Two claims describing the same obligation (≥2 shared content anchors,
 * ≥40% containment of the shorter claim) but carrying disjoint date
 * sets are flagged — "hearing Feb 22" vs
 * "hearing March 15" across artifacts is exactly the drift that ships
 * wrong deadlines to court.
 */
export function crossDocConsistencyFlags(
  primary: string,
  primaryName: string,
  siblings: { name: string; text: string }[],
): CrossDocFlag[] {
  const primaryClaims = extractDatedClaims(primary, primaryName);
  // Coarse key per doc-pair + date-pair: a draft repeats the same
  // obligation across sections, and each variant would otherwise emit
  // its own flag. Keep only the highest-overlap claim pair per conflict.
  const best = new Map<string, { flag: CrossDocFlag; score: number }>();
  for (const sib of siblings.slice(0, 8)) {
    for (const sc of extractDatedClaims(sib.text, sib.name)) {
      for (const pc of primaryClaims) {
        const { score, shared } = wordOverlap(pc.words, sc.words);
        // Same obligation needs ≥2 shared content anchors and ≥40%
        // containment of the shorter claim — table rows vs prose describe
        // the same deadline with different surrounding vocabulary, so a
        // strict majority threshold loses true matches. One shared word
        // ("hearing") is still too generic to call two dated lines the
        // same obligation.
        if (shared.length < 2 || score < 0.4) continue;
        const disjoint = !pc.dates.some((d) => sc.dates.includes(d));
        if (!disjoint) continue;
        const key = [pc.doc, sc.doc, [...pc.dates].sort().join(','), [...sc.dates].sort().join(',')].join('|');
        const prev = best.get(key);
        if (!prev || score > prev.score) {
          best.set(key, {
            score,
            flag: {
              claimA: pc.text, docA: pc.doc, datesA: pc.dates,
              claimB: sc.text, docB: sc.doc, datesB: sc.dates,
            },
          });
        }
      }
    }
  }
  return [...best.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, 10)
    .map((b) => b.flag);
}

// ── Acceptance criteria (spec-anchored conformance) ─────────────────

export interface AcceptanceCriteria {
  requiredSections?: string[];
  requireGapsSection?: boolean;
  requireSourceMarkers?: boolean;
  minWords?: number;
  notes?: string[];
}

export function normalizeCriteria(raw: unknown): AcceptanceCriteria | null {
  if (!raw) return null;
  if (Array.isArray(raw)) {
    const notes = raw.map((x) => String(x)).filter(Boolean).slice(0, 12);
    return notes.length ? { notes } : null;
  }
  if (typeof raw === 'object') {
    const o = raw as Record<string, unknown>;
    const out: AcceptanceCriteria = {};
    if (Array.isArray(o.requiredSections)) out.requiredSections = o.requiredSections.map(String).filter(Boolean).slice(0, 12);
    if (o.requireGapsSection) out.requireGapsSection = true;
    if (o.requireSourceMarkers) out.requireSourceMarkers = true;
    if (typeof o.minWords === 'number' && o.minWords > 0) out.minWords = Math.floor(o.minWords);
    if (Array.isArray(o.notes)) out.notes = o.notes.map(String).filter(Boolean).slice(0, 12);
    return Object.keys(out).length ? out : null;
  }
  if (typeof raw === 'string' && raw.trim()) return { notes: [raw.trim()] };
  return null;
}

export interface CriteriaResult {
  passed: string[];
  failed: string[];
}

/** Deterministic conformance checks — the spec the workspace declared. */
export function checkAcceptanceCriteria(markdown: string, criteria: AcceptanceCriteria): CriteriaResult {
  const content = String(markdown || '');
  const res: CriteriaResult = { passed: [], failed: [] };
  const headings = [...content.matchAll(/^##\s+(.+)$/gm)].map((m) => m[1].toLowerCase());

  for (const req of criteria.requiredSections || []) {
    const needle = req.toLowerCase();
    const ok = headings.some((h) => h.includes(needle) || needle.includes(h));
    (ok ? res.passed : res.failed).push(`required section "${req}"`);
  }
  if (criteria.requireGapsSection) {
    const ok = /^##\s+.*gaps/im.test(content) || /gaps\s*\/\s*not verified/i.test(content);
    (ok ? res.passed : res.failed).push('Gaps / not verified section');
  }
  if (criteria.requireSourceMarkers) {
    const markers = (content.match(/\[Source:|\[\[/g) || []).length;
    const ok = markers > 0;
    (ok ? res.passed : res.failed).push(`source citation markers (found ${markers})`);
  }
  if (criteria.minWords) {
    const words = content.split(/\s+/).filter(Boolean).length;
    const ok = words >= criteria.minWords;
    (ok ? res.passed : res.failed).push(`minimum length ${criteria.minWords} words (found ${words})`);
  }
  return res;
}

// ── Evidence-locked revision gate (Paper Pilot rule) ────────────────

/**
 * A revision may improve clarity but must not introduce NEW substantive
 * claims without citation markers. Compares claim lines in `revised`
 * that have no near-match in `original`; each new claim must carry a
 * citation or [UNVERIFIED] marker. Returns the offending new claims.
 */
export function revisionIntroducesUnsupportedClaims(original: string, revised: string): string[] {
  const origClaims = extractClaims(original);
  const origEntries = origClaims.map((c) => ({
    key: c.text.toLowerCase().replace(/\s+/g, ' ').slice(0, 120),
    nums: new Set(claimNumbers(c.text)),
    negated: NEGATION_RE.test(c.text),
  }));
  const offenders: string[] = [];
  for (const c of extractClaims(revised)) {
    if (c.unverified || c.citations.length) continue;
    const key = c.text.toLowerCase().replace(/\s+/g, ' ').slice(0, 120);
    const revNums = claimNumbers(c.text);
    const revNeg = NEGATION_RE.test(c.text);
    const isDuplicate = origEntries.some((o) => {
      const textNear = o.key === key || o.key.includes(key.slice(0, 60)) || key.includes(o.key.slice(0, 60));
      if (!textNear) return false;
      const newNumSmuggled = revNums.some((n) => !o.nums.has(n));
      return !newNumSmuggled && o.negated === revNeg;
    });
    if (!isDuplicate) offenders.push(c.text.slice(0, 120));
  }
  return offenders.slice(0, 8);
}

// ── Workspace standard overlay (domain-specialist critic) ───────────

const STANDARD_FILES = ['AGENTS.md', 'CLAUDE.md'];
const RULES_DIR = path.join('.cursor', 'rules');
const STANDARD_CAP = 3000;

/**
 * Load a workspace's own written standard — the elite-counsel rules,
 * coding conventions, citation disciplines — and return a bounded block
 * for the critic prompt. Any workspace with AGENTS.md/CLAUDE.md or
 * .cursor/rules gets its own specialist reviewer for free.
 */
export function loadWorkspaceStandard(workspace?: string): string {
  if (!IS_NODE || !workspace) return '';
  const root = path.resolve(workspace);
  const chunks: string[] = [];
  let budget = STANDARD_CAP;

  const take = (label: string, file: string) => {
    if (budget <= 0) return;
    try {
      if (!fs.existsSync(file)) return;
      const stat = fs.statSync(file);
      if (!stat.isFile() || stat.size > 200_000) return;
      const head = fs.readFileSync(file, 'utf8').slice(0, Math.min(2500, budget));
      chunks.push(`--- ${label} ---\n${head}`);
      budget -= head.length;
    } catch { /* unreadable → skip */ }
  };

  for (const f of STANDARD_FILES) take(f, path.join(root, f));
  const rulesDir = path.join(root, RULES_DIR);
  try {
    if (fs.existsSync(rulesDir)) {
      for (const e of fs.readdirSync(rulesDir).filter((n) => /\.(mdc|md)$/i.test(n)).slice(0, 4)) {
        take(`rule:${e}`, path.join(rulesDir, e));
      }
    }
  } catch { /* no rules dir */ }

  return chunks.join('\n\n').slice(0, STANDARD_CAP);
}

// ── Critique verdict parsing (exported for planted-defect tests) ────

export interface CritiqueVerdict {
  revise: boolean;
  issues: string[];
}

export function parseCritiqueVerdict(text: string): CritiqueVerdict {
  const t = String(text || '');
  const revise = /VERDICT:\s*REVISE/i.test(t);
  const issues = t.split('\n')
    .filter((l) => /^\s*-\s+/.test(l))
    .map((l) => l.replace(/^\s*-\s+/, '').trim())
    .filter(Boolean)
    .slice(0, 6);
  return { revise, issues };
}

/**
 * Parse an entailment batch verdict robustly:
 *  1) Structured JSON object {"unsupported":[...]} takes highest priority.
 *  2) Pure bare array output ("[]" or "[1,3]").
 *  3) Contextual scoring over candidate arrays so inline prose ("Claims [1, 2]
 *     are supported; [3] is not") or vacuous "[]" never shadow the real verdict.
 */
export function parseEntailmentVerdict(output: string, batchLength: number): number[] | null {
  const raw = String(output || '').trim();
  if (!raw || batchLength <= 0) return null;

  const isInRangeArray = (arr: unknown): arr is number[] =>
    Array.isArray(arr) && arr.every((n) => Number.isInteger(n) && n >= 1 && n <= batchLength);

  // 1) Structured JSON object {"unsupported": [...]}
  const objMatch = raw.match(/\{[\s\S]*?"unsupported"\s*:\s*\[[\d\s,]*\][\s\S]*?\}/i);
  if (objMatch) {
    try {
      const obj = JSON.parse(objMatch[0]);
      const unsup: unknown = obj?.unsupported;
      if (isInRangeArray(unsup)) return [...new Set(unsup)];
    } catch { /* fall through */ }
  }

  // 2) Pure array response (exact JSON array or stripped markdown fence)
  const stripped = raw.replace(/^```(?:json)?\s*|\s*```$/gi, '').trim();
  if (/^\[[\d\s,]*\]$/.test(stripped)) {
    try {
      const parsed = JSON.parse(stripped);
      if (isInRangeArray(parsed)) return [...new Set(parsed)];
    } catch { /* fall through */ }
  }

  // 3) Contextual disambiguation across multiple candidate bracket groups
  const candidates: { arr: number[]; score: number; index: number }[] = [];
  for (const m of raw.matchAll(/\[[\d\s,]*\]/g)) {
    try {
      const parsed = JSON.parse(m[0]);
      if (!isInRangeArray(parsed)) continue;
      const idx = m.index ?? 0;
      const before = raw.slice(Math.max(0, idx - 48), idx).toLowerCase();
      const after = raw.slice(idx + m[0].length, Math.min(raw.length, idx + m[0].length + 48)).toLowerCase();
      let score = 0;
      if (/\b(?:unsupported|not supported|invalid|flagged|failed)\s*:?\s*$/.test(before)) score += 6;
      if (/^\s*(?:is|are)\s+(?:unsupported|not supported|invalid|false)/.test(after)) score += 6;
      if (/^\s*(?:is|are)\s+supported\b/.test(after) || /\bclaims?\s+$/.test(before)) score -= 5;
      if (/^\s*(?:note on|regarding)\b/.test(before)) score -= 3;
      if (parsed.length === 0) score -= 2; // prevent vacuous [] from shadowing non-empty verdict
      if (idx === 0 || raw[idx - 1] === '\n') score += 1;
      candidates.push({ arr: [...new Set(parsed)], score, index: idx });
    } catch { /* ignore non-JSON bracket pairs */ }
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => b.score - a.score || b.index - a.index);
  return candidates[0].arr;
}
