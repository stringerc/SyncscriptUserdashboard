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

/** Sections whose content is meta-commentary, not claims. */
function isMetaSection(header: string): boolean {
  return /gaps|verification report|not verified/i.test(header);
}

/**
 * Extract atomic claim units from assembled markdown. A claim line is a
 * bullet or sentence carrying a citation marker, an [UNVERIFIED] flag,
 * or enough substance (≥6 words) to be an assertion. Headings, blank
 * lines, and meta-sections (Gaps / Verification report) are excluded.
 */
export function extractClaims(markdown: string): DocClaim[] {
  const claims: DocClaim[] = [];
  const lines = String(markdown || '').split('\n');
  let inMeta = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^##\s+/.test(line)) { inMeta = isMetaSection(line); continue; }
    if (inMeta || SKIP_LINE.test(line)) continue;
    const citations: string[] = [];
    for (const m of line.matchAll(SOURCE_RE)) {
      const name = (m[1] || m[2] || '').trim();
      if (name) citations.push(name);
    }
    const unverified = /\[UNVERIFIED\]/i.test(line);
    const substantive = line.replace(BULLET, '').trim().split(/\s+/).filter(Boolean).length >= 6;
    const isBullet = BULLET.test(line);
    if (!citations.length && !unverified && !(isBullet && substantive)) continue;
    claims.push({
      text: line.replace(SOURCE_RE, '').replace(/\[UNVERIFIED\]/gi, '').trim(),
      citations,
      unverified,
      line: i + 1,
    });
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
}

/**
 * Score one claim against the text of its cited sources.
 *  - 'unverified' marker → honest gap, never a failure
 *  - no citations → 'uncited' (critic/gates handle separately)
 *  - numbers in claim absent from ALL cited sources → unsupported
 *    (a date or dollar amount that isn't in the record is fabrication)
 *  - content-word overlap below threshold on a substantive claim → unsupported
 */
export function scoreClaimAgainstSources(claim: DocClaim, sourceText: string): ClaimVerdict {
  if (claim.unverified) return { claim, status: 'unverified', score: 1 };
  if (!claim.citations.length) return { claim, status: 'uncited', score: 0 };
  if (!sourceText) return { claim, status: 'unsupported', score: 0 };

  const srcNums = new Set(claimNumbers(sourceText));
  const claimNums = claimNumbers(claim.text);
  const missingNums = claimNums.filter((n) => !srcNums.has(n));
  // A claim whose every number IS in the source is supported on the
  // strongest signal available — dates and amounts are what matter most.
  if (claimNums.length && missingNums.length === 0) {
    return { claim, status: 'supported', score: 0.9 };
  }
  if (claimNums.length && missingNums.length > 0) {
    // Partial numeric support still counts if words overlap well.
    const cw = contentWords(claim.text);
    const sw = contentWords(sourceText);
    let inter = 0;
    for (const w of cw) if (sw.has(w)) inter++;
    const overlap = cw.size ? inter / cw.size : 0;
    if (overlap >= 0.34 && missingNums.length <= Math.ceil(claimNums.length / 2)) {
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
  // Threshold tuned for terse checklist-style claims against verbose
  // sources: below ~0.18 the claim shares almost nothing with its cite.
  return { claim, status: overlap >= 0.18 ? 'supported' : 'unsupported', score: overlap };
}

/**
 * Resolve a citation name to gathered evidence text. Evidence is stored
 * per-source basename; matching is suffix-tolerant like the citation gate.
 */
export function resolveCitationSource(citation: string, evidenceBySource: Map<string, string>): string {
  const base = (citation.split('/').pop() || citation).toLowerCase();
  for (const [name, text] of evidenceBySource) {
    const n = name.toLowerCase();
    if (n === base || n.endsWith(base) || base.endsWith(n)) return text;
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
  const anchors: string[] = [];
  for (const n of claimNumbers(claimText)) {
    const norm = n.replace(/[$,%]/g, '');
    if (norm.length >= 2) anchors.push(norm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  }
  const dateMatches = claimText.match(DATE_RE) || [];
  for (const d of dateMatches) anchors.push(d.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const cw = [...contentWords(claimText)].filter((w) => w.length >= 5).slice(0, 6);
  anchors.push(...cw.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  // No usable anchors → the claim shares no numbers, dates, or key terms
  // with anything extractable. Returning the head slice would present
  // unrelated text as "relevant context" and invite a false support
  // verdict; an honest marker is the signal.
  const NO_MATCH = '(no claim-relevant passages found in this source — nothing shares the claim\'s numbers, dates, or key terms)';
  if (!anchors.length) return NO_MATCH;
  const re = new RegExp(anchors.join('|'), 'gi');
  const windows: { start: number; end: number; text: string }[] = [];
  let m: RegExpExecArray | null;
  let guard = 0;
  while ((m = re.exec(src)) && guard++ < 40) {
    const start = Math.max(0, m.index - 350);
    const end = Math.min(src.length, m.index + 350);
    if (windows.length && start <= windows[windows.length - 1].end) {
      windows[windows.length - 1].end = end;
      windows[windows.length - 1].text = src.slice(windows[windows.length - 1].start, end);
    } else {
      windows.push({ start, end, text: src.slice(start, end) });
    }
    if (windows.length >= 6) break;
  }
  if (!windows.length) return NO_MATCH;
  let out = '';
  for (const w of windows) {
    if (out.length + w.text.length > cap) break;
    out += (out ? '\n[…]\n' : '') + w.text;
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
  const confirmed = new Set(entailment.unsupported.map((s) => s.trim().toLowerCase()));
  const borderlineKeys = new Set(base.borderline.map((s) => s.trim().toLowerCase()));
  let supported = base.supported;
  const unsupported: string[] = [];
  for (const b of base.borderline) {
    if (!entailment.ran || confirmed.has(b.trim().toLowerCase())) unsupported.push(b);
    else supported++;
  }
  // Full-coverage mode: entailment also judged lexical-supported claims.
  // A flagged claim outside the borderline set is a paraphrase
  // fabrication lexical scoring missed — subtract it from supported.
  if (entailment.ran) {
    for (const f of entailment.unsupported) {
      const key = f.trim().toLowerCase();
      if (borderlineKeys.has(key)) continue; // already counted above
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
  for (const line of String(text || '').split('\n')) {
    if (out.length >= cap) break;
    if (/^#{1,6}\s/.test(line)) continue;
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
  const origTexts = new Set(origClaims.map((c) => c.text.toLowerCase().replace(/\s+/g, ' ').slice(0, 100)));
  const offenders: string[] = [];
  for (const c of extractClaims(revised)) {
    if (c.unverified || c.citations.length) continue;
    const key = c.text.toLowerCase().replace(/\s+/g, ' ').slice(0, 100);
    if (origTexts.has(key)) continue;
    // Fuzzy containment either direction counts as "same claim".
    const isDuplicate = [...origTexts].some((o) => o.includes(key.slice(0, 60)) || key.includes(o.slice(0, 60)));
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
