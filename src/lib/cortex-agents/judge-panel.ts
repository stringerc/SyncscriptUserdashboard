/**
 * judge-panel.ts — Proof-Carrying Critic Grounding + Dawid-Skene Multi-Judge
 * Aggregation (mohammadi-hadi/judgepanel) + Conformal Abstention + Stability Audit
 * (adhammomen/judgecheck).
 *
 * Designed to eliminate two structural failure modes observed in code/doc reviews:
 *  1) Confabulated citations & variable names (e.g. invented "Source: 2024-001-A"
 *     or nonexistent symbols appearing only in comments).
 *  2) Single-model Likert noise & truncated-input overconfidence (3/3/3/3/3 or false pass).
 */

export interface MaterialEntry {
  key: string;
  lines: string[];
  /** Non-comment code lines parallel to `lines` so symbol checks detect comment-only artifacts. */
  codeOnlyLines: string[];
  totalLines: number;
  startLine: number;
  endLine: number;
  truncated: boolean;
  isDiff?: boolean;
  diffAddedLines?: Set<number>;
}

export interface ReviewerFinding {
  severity: 'critical' | 'warning' | 'suggestion' | string;
  where: string;
  issue: string;
  fix: string;
}

export interface GroundedReviewCheck {
  validFindings: ReviewerFinding[];
  rejectedFindings: { finding: ReviewerFinding; reason: string }[];
  groundedEvidence: string[];
  ungroundedEvidence: { cite: string; reason: string }[];
  groundingRatio: number;
}

export interface BinaryCriterionVote {
  criterion: string;
  judgeId: string;
  /** 1 = pass / clean, 0 = fail / issue found */
  label: 0 | 1;
}

export interface DawidSkeneItemPosterior {
  itemId: string;
  passProbability: number;
  verdict: 'pass' | 'fail' | 'abstain';
  margin: number;
  entropy: number;
}

export interface DawidSkeneJudgeStats {
  judgeId: string;
  sensitivity: number;
  specificity: number;
  balancedAccuracy: number;
  observations: number;
}

export interface DawidSkeneResult {
  prevalencePass: number;
  judges: DawidSkeneJudgeStats[];
  items: DawidSkeneItemPosterior[];
  abstain: boolean;
  abstainReasons: string[];
  iterations: number;
}

/** Strip line and block comments cleanly enough for TypeScript/JS/Python token grounding. */
export function stripCommentsForTokenCheck(lines: string[]): string[] {
  let inBlock = false;
  return lines.map((line) => {
    let out = '';
    let i = 0;
    while (i < line.length) {
      if (inBlock) {
        const end = line.indexOf('*/', i);
        if (end < 0) {
          i = line.length;
          break;
        }
        inBlock = false;
        i = end + 2;
        continue;
      }
      if (line[i] === '/' && line[i + 1] === '*') {
        inBlock = true;
        i += 2;
        continue;
      }
      if (line[i] === '/' && line[i + 1] === '/') {
        break;
      }
      out += line[i];
      i++;
    }
    return out;
  });
}

/** Build line-numbered material blocks and an exact lookup index for citation verification. */
export function formatNumberedMaterial(
  sources: { key: string; content: string; startLine?: number; capChars?: number }[],
): { text: string; index: Map<string, MaterialEntry>; overallTruncated: boolean } {
  const index = new Map<string, MaterialEntry>();
  const blocks: string[] = [];
  let overallTruncated = false;

  for (const s of sources) {
    const startLine = s.startLine ?? 1;
    const allLines = String(s.content || '').replace(/\r\n/g, '\n').split('\n');
    const cap = s.capChars ?? 40_000;
    let charUsed = 0;
    const keptLines: string[] = [];
    for (let i = 0; i < allLines.length; i++) {
      const formatted = `${startLine + i}: ${allLines[i]}`;
      if (keptLines.length > 0 && charUsed + formatted.length + 1 > cap) break;
      keptLines.push(formatted);
      charUsed += formatted.length + 1;
    }
    const truncated = keptLines.length < allLines.length;
    if (truncated) overallTruncated = true;
    const endLine = startLine + keptLines.length - 1;
    const rawVisible = allLines.slice(0, keptLines.length);
    index.set(s.key, {
      key: s.key,
      lines: rawVisible,
      codeOnlyLines: stripCommentsForTokenCheck(rawVisible),
      totalLines: startLine + allLines.length - 1,
      startLine,
      endLine,
      truncated,
    });
    blocks.push(
      `=== ${s.key} (L${startLine}..L${endLine} of ${startLine + allLines.length - 1}${truncated ? ' TRUNCATED' : ''}) ===\n${keptLines.join('\n')}`,
    );
  }
  return { text: blocks.join('\n\n'), index, overallTruncated };
}

/** Build a MaterialEntry index from unified `git diff` output. */
export function indexUnifiedDiff(diffText: string, sourceKey = 'git diff HEAD'): Map<string, MaterialEntry> {
  const index = new Map<string, MaterialEntry>();
  const lines = String(diffText || '').replace(/\r\n/g, '\n').split('\n');
  let curFile = sourceKey;
  const fileMap = new Map<string, { lines: string[]; added: Set<number>; curNewLine: number }>();

  const getBucket = (f: string) => {
    let b = fileMap.get(f);
    if (!b) {
      b = { lines: [], added: new Set<number>(), curNewLine: 1 };
      fileMap.set(f, b);
    }
    return b;
  };

  for (const l of lines) {
    const plusFile = l.match(/^\+\+\+\s+(?:b\/)?(.+)$/);
    if (plusFile && plusFile[1] !== '/dev/null') {
      curFile = plusFile[1].trim();
      getBucket(curFile);
      continue;
    }
    const hunk = l.match(/^@@\s+-\d+(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/);
    if (hunk) {
      getBucket(curFile).curNewLine = parseInt(hunk[1], 10) || 1;
      continue;
    }
    const b = getBucket(curFile);
    if (l.startsWith('+') && !l.startsWith('+++')) {
      const n = b.curNewLine++;
      b.added.add(n);
      b.lines[n - 1] = l.slice(1);
    } else if (!l.startsWith('-')) {
      const n = b.curNewLine++;
      b.lines[n - 1] = l.startsWith(' ') ? l.slice(1) : l;
    }
  }

  for (const [f, b] of fileMap) {
    const filled = b.lines.map((x) => x ?? '');
    index.set(f, {
      key: f,
      lines: filled,
      codeOnlyLines: stripCommentsForTokenCheck(filled),
      totalLines: Math.max(1, filled.length),
      startLine: 1,
      endLine: Math.max(1, filled.length),
      truncated: false,
      isDiff: true,
      diffAddedLines: b.added,
    });
  }
  if (!index.size) {
    index.set(sourceKey, {
      key: sourceKey,
      lines,
      codeOnlyLines: stripCommentsForTokenCheck(lines),
      totalLines: lines.length,
      startLine: 1,
      endLine: lines.length,
      truncated: false,
      isDiff: true,
    });
  }
  return index;
}

function resolveMaterialEntry(whereOrCite: string, index: Map<string, MaterialEntry>): { entry: MaterialEntry | null; lineStart: number | null; lineEnd: number | null } {
  const clean = String(whereOrCite || '').trim();
  if (!clean) return { entry: null, lineStart: null, lineEnd: null };

  // Parse trailing :line or :lineA-lineB or #L10-L20
  const m = clean.match(/^(.*?)(?::|#L?)(\d+)(?:\s*[-–]\s*L?(\d+))?\b/);
  const filePart = (m ? m[1] : clean.split(/\s+/)[0]).replace(/^`+|`+$/g, '').trim();
  const lineStart = m ? parseInt(m[2], 10) : null;
  const lineEnd = m && m[3] ? parseInt(m[3], 10) : lineStart;

  if (!filePart && lineStart !== null && index.size === 1) {
    const only = [...index.values()][0];
    return { entry: only, lineStart, lineEnd };
  }
  // Bare line reference "L120" when reviewing a single file
  if (/^L?\d+(?:-L?\d+)?$/i.test(filePart) && index.size === 1) {
    const bare = filePart.match(/(\d+)(?:-L?(\d+))?/i);
    const only = [...index.values()][0];
    return {
      entry: only,
      lineStart: bare ? parseInt(bare[1], 10) : lineStart,
      lineEnd: bare?.[2] ? parseInt(bare[2], 10) : (bare ? parseInt(bare[1], 10) : lineEnd),
    };
  }

  const targetLow = filePart.replace(/\\/g, '/').toLowerCase();
  const targetBase = (targetLow.split('/').pop() || targetLow);
  for (const [k, entry] of index) {
    const kn = k.replace(/\\/g, '/').toLowerCase();
    const kb = kn.split('/').pop() || kn;
    if (kn === targetLow || kn.endsWith('/' + targetLow) || (targetBase && kb === targetBase)) {
      return { entry, lineStart, lineEnd };
    }
  }
  return { entry: null, lineStart, lineEnd };
}

function tokenInCodeLines(entry: MaterialEntry, token: string): { inAll: boolean; inCodeOnly: boolean } {
  const esc = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const wordRe = /^[A-Za-z_][A-Za-z0-9_]*$/.test(token)
    ? new RegExp(`\\b${esc}\\b`)
    : new RegExp(esc);
  const inAll = entry.lines.some((l) => wordRe.test(l));
  const inCodeOnly = entry.codeOnlyLines.some((l) => wordRe.test(l));
  return { inAll, inCodeOnly };
}

/**
 * Deterministically validate every finding's `where` (`file:line`), quoted
 * code identifiers (`\`foo\``), and `scorecard.evidence` citations against the
 * indexed material. Automatically drops confabulated citations/symbols!
 */
export function verifyReviewerClaims(
  findings: ReviewerFinding[],
  evidenceCites: string[],
  index: Map<string, MaterialEntry>,
): GroundedReviewCheck {
  const validFindings: ReviewerFinding[] = [];
  const rejectedFindings: { finding: ReviewerFinding; reason: string }[] = [];
  const groundedEvidence: string[] = [];
  const ungroundedEvidence: { cite: string; reason: string }[] = [];

  for (const f of findings) {
    const where = String(f?.where || '').trim();
    const issue = String(f?.issue || '').trim();
    if (!where) {
      rejectedFindings.push({ finding: f, reason: 'missing file:line location' });
      continue;
    }
    const resolved = resolveMaterialEntry(where, index);
    if (!resolved.entry) {
      rejectedFindings.push({ finding: f, reason: `cited path "${where}" does not exist in reviewed material` });
      continue;
    }
    const entry = resolved.entry;
    if (resolved.lineStart !== null && (resolved.lineStart < 1 || resolved.lineStart > entry.endLine)) {
      rejectedFindings.push({
        finding: f,
        reason: `line ${resolved.lineStart} outside visible material L${entry.startLine}..L${entry.endLine}`,
      });
      continue;
    }

    // Check backticked identifier tokens (`sym`) referenced in issue description:
    // if an issue names an explicit variable/symbol bug ("`caught` variable never assigned")
    // verify the symbol exists in real code lines (not absent or comment-only).
    const syms = [...issue.matchAll(/`([A-Za-z_][A-Za-z0-9_]{2,})`/g)].map((m) => m[1]);
    let badSymReason = '';
    const isCodeSymBug = /\b(?:variable|function|method|symbol|property|field|parameter|never assigned|unused|undefined|referenced)\b/i.test(issue);
    for (const sym of syms) {
      const check = tokenInCodeLines(entry, sym);
      if (!check.inAll) {
        badSymReason = `identifier \`${sym}\` does not appear anywhere in ${entry.key}`;
        break;
      }
      if (isCodeSymBug && !check.inCodeOnly) {
        badSymReason = `identifier \`${sym}\` appears only inside comments in ${entry.key}, not executable code`;
        break;
      }
    }
    if (!badSymReason && syms.length === 0) {
      const proseSym = issue.match(/\b(?:variable|identifier|function|method)\s+([a-z_][a-zA-Z0-9_]{2,})\b/i)?.[1];
      if (proseSym && !['that', 'this', 'name', 'with', 'from', 'body'].includes(proseSym.toLowerCase())) {
        const check = tokenInCodeLines(entry, proseSym);
        if (!check.inAll) {
          badSymReason = `named identifier "${proseSym}" absent from ${entry.key}`;
        } else if (isCodeSymBug && !check.inCodeOnly) {
          badSymReason = `named identifier "${proseSym}" exists only in comments, not code`;
        }
      }
    }
    if (badSymReason) {
      rejectedFindings.push({ finding: f, reason: badSymReason });
      continue;
    }

    validFindings.push(f);
  }

  const allEntries = [...index.values()];
  for (const rawCite of evidenceCites) {
    const cite = String(rawCite || '').trim();
    if (!cite) continue;
    const resolved = resolveMaterialEntry(cite, index);
    if (resolved.entry) {
      if (resolved.lineStart !== null && (resolved.lineStart < 1 || resolved.lineStart > resolved.entry.endLine)) {
        ungroundedEvidence.push({ cite, reason: `line ${resolved.lineStart} out of range (max ${resolved.entry.endLine})` });
      } else {
        groundedEvidence.push(cite);
      }
      continue;
    }
    // Check quoted snippet verbatim inside any reviewed material file.
    const quoted = cite.match(/[`"']([^`"']{6,})[`"']/)?.[1] || cite;
    const matchedQuote = quoted.length >= 6 && allEntries.some((e) => e.lines.some((l) => l.includes(quoted)));
    if (matchedQuote) {
      groundedEvidence.push(cite);
    } else {
      ungroundedEvidence.push({ cite, reason: 'citation does not resolve to any reviewed file, line, or substring' });
    }
  }

  const totalChecked = findings.length + evidenceCites.length;
  const totalGrounded = validFindings.length + groundedEvidence.length;
  const groundingRatio = totalChecked > 0 ? Math.round((totalGrounded / totalChecked) * 1000) / 1000 : 1;

  return {
    validFindings,
    rejectedFindings,
    groundedEvidence,
    ungroundedEvidence,
    groundingRatio,
  };
}

// ── Dawid-Skene (1979) Expectation-Maximization Judge Panel Aggregation ─────

function shannonEntropyBinary(p: number): number {
  const c = Math.max(1e-9, Math.min(1 - 1e-9, p));
  return -(c * Math.log2(c) + (1 - c) * Math.log2(1 - c));
}

/**
 * Estimate latent true pass probabilities and per-judge sensitivity/specificity
 * from multi-judge binary votes (`mohammadi-hadi/judgepanel` algorithm).
 * Includes conformal abstention when mean margin < threshold or material coverage < 1.
 */
export function dawidSkeneAggregate(
  votes: BinaryCriterionVote[],
  opts: {
    abstainMargin?: number;
    materialCoverage?: number;
    priorPass?: number;
    maxIter?: number;
  } = {},
): DawidSkeneResult {
  const abstainMargin = opts.abstainMargin ?? 0.3;
  const coverage = opts.materialCoverage ?? 1;
  const maxIter = opts.maxIter ?? 25;

  const itemIds = [...new Set(votes.map((v) => v.criterion))];
  const judgeIds = [...new Set(votes.map((v) => v.judgeId))];
  if (!itemIds.length || !judgeIds.length) {
    return {
      prevalencePass: opts.priorPass ?? 0.5,
      judges: [],
      items: [],
      abstain: true,
      abstainReasons: ['no criterion votes supplied'],
      iterations: 0,
    };
  }

  // Group votes per item
  const byItem = new Map<string, BinaryCriterionVote[]>();
  for (const id of itemIds) byItem.set(id, []);
  for (const v of votes) byItem.get(v.criterion)?.push(v);

  // Initialize posterior per item using raw vote mean clipped away from 0/1.
  const posterior = new Map<string, number>();
  for (const id of itemIds) {
    const iv = byItem.get(id)!;
    const avg = iv.reduce((s, x) => s + x.label, 0) / iv.length;
    posterior.set(id, 0.1 + 0.8 * avg);
  }

  // Per-judge confusion params: alpha = P(1 | true=1), beta = P(0 | true=0)
  const alpha = new Map<string, number>();
  const beta = new Map<string, number>();
  let pi = opts.priorPass ?? 0.5;
  let iterations = 0;

  for (let iter = 0; iter < maxIter; iter++) {
    iterations++;
    // M-step: prevalence + per-judge confusion rates with Beta(2, 1) gentle prior smoothing.
    let sumP = 0;
    for (const p of posterior.values()) sumP += p;
    pi = Math.max(0.05, Math.min(0.95, sumP / itemIds.length));

    for (const j of judgeIds) {
      let tp = 1.6, pMass = 2.0; // prior alpha ~0.8
      let tn = 1.6, nMass = 2.0; // prior beta ~0.8
      for (const v of votes) {
        if (v.judgeId !== j) continue;
        const p = posterior.get(v.criterion)!;
        pMass += p;
        nMass += 1 - p;
        if (v.label === 1) tp += p;
        else tn += 1 - p;
      }
      alpha.set(j, Math.max(0.02, Math.min(0.98, tp / pMass)));
      beta.set(j, Math.max(0.02, Math.min(0.98, tn / nMass)));
    }

    // E-step: Bayesian update of P(Y_i = 1 | votes_i)
    let maxDelta = 0;
    for (const id of itemIds) {
      let ll1 = Math.log(pi);
      let ll0 = Math.log(1 - pi);
      for (const v of byItem.get(id)!) {
        const a = alpha.get(v.judgeId)!;
        const b = beta.get(v.judgeId)!;
        if (v.label === 1) {
          ll1 += Math.log(a);
          ll0 += Math.log(1 - b);
        } else {
          ll1 += Math.log(1 - a);
          ll0 += Math.log(b);
        }
      }
      const m = Math.max(ll1, ll0);
      const p1 = Math.exp(ll1 - m) / (Math.exp(ll1 - m) + Math.exp(ll0 - m));
      maxDelta = Math.max(maxDelta, Math.abs(p1 - (posterior.get(id) || 0)));
      posterior.set(id, p1);
    }
    if (maxDelta < 1e-5) break;
  }

  const items: DawidSkeneItemPosterior[] = itemIds.map((itemId) => {
    const p = posterior.get(itemId)!;
    const margin = Math.abs(p - 0.5) * 2;
    const entropy = shannonEntropyBinary(p);
    const verdict: DawidSkeneItemPosterior['verdict'] =
      margin < abstainMargin ? 'abstain' : p >= 0.5 ? 'pass' : 'fail';
    return {
      itemId,
      passProbability: Math.round(p * 1000) / 1000,
      verdict,
      margin: Math.round(margin * 1000) / 1000,
      entropy: Math.round(entropy * 1000) / 1000,
    };
  });

  const judges: DawidSkeneJudgeStats[] = judgeIds.map((judgeId) => {
    const sens = alpha.get(judgeId) ?? 0.5;
    const spec = beta.get(judgeId) ?? 0.5;
    return {
      judgeId,
      sensitivity: Math.round(sens * 1000) / 1000,
      specificity: Math.round(spec * 1000) / 1000,
      balancedAccuracy: Math.round(((sens + spec) / 2) * 1000) / 1000,
      observations: votes.filter((v) => v.judgeId === judgeId).length,
    };
  });

  const abstainReasons: string[] = [];
  const uncertainItems = items.filter((i) => i.verdict === 'abstain').map((i) => i.itemId);
  if (uncertainItems.length > 0 && uncertainItems.length >= Math.ceil(items.length / 2)) {
    abstainReasons.push(`panel disagreement / low margin on criteria: ${uncertainItems.join(', ')}`);
  }
  if (coverage < 0.75) {
    abstainReasons.push(`material coverage below threshold (${Math.round(coverage * 100)}% < 75%)`);
  }

  return {
    prevalencePass: Math.round(pi * 1000) / 1000,
    judges,
    items,
    abstain: abstainReasons.length > 0,
    abstainReasons,
    iterations,
  };
}

/**
 * Offline Judge Stability & Bias Audit (adhammomen/judgecheck pattern):
 * quantifies run-to-run flip rate across repeated trials or prompt orderings
 * plus false-positive rate on verified clean controls.
 */
export function auditJudgeStability(
  trials: { caseId: string; expectedPass: boolean; verdicts: ('pass' | 'fail' | 'warn' | 'abstain')[] }[],
): { casesEvaluated: number; flipRate: number; falsePositiveRate: number; accuracy: number } {
  if (!trials.length) return { casesEvaluated: 0, flipRate: 0, falsePositiveRate: 0, accuracy: 0 };
  let flips = 0;
  let cleanCases = 0;
  let falsePositives = 0;
  let correct = 0;

  for (const t of trials) {
    const norm = t.verdicts.map((v) => (v === 'pass' ? 'pass' : v === 'abstain' ? 'abstain' : 'fail'));
    const distinct = new Set(norm);
    if (distinct.size > 1) flips++;
    const passCount = norm.filter((v) => v === 'pass').length;
    const majorityPass = passCount >= Math.ceil(norm.length / 2);
    if (t.expectedPass) {
      cleanCases++;
      if (!majorityPass) falsePositives++;
    }
    if (majorityPass === t.expectedPass) correct++;
  }

  return {
    casesEvaluated: trials.length,
    flipRate: Math.round((flips / trials.length) * 1000) / 1000,
    falsePositiveRate: cleanCases ? Math.round((falsePositives / cleanCases) * 1000) / 1000 : 0,
    accuracy: Math.round((correct / trials.length) * 1000) / 1000,
  };
}

export interface ParsedReviewerPayload {
  scorecard: Record<string, unknown>;
  verdict: string;
  findingsList: ReviewerFinding[];
  binaryRubric: Record<string, boolean> | null;
}

function repairJsonEscapes(text: string): string {
  return text.replace(/\\(u[0-9a-fA-F]{4}|.)/g, (m, g1) => (g1.length === 5 || /^["\\/bfnrt]$/.test(g1) ? m : `\\\\${g1}`));
}

function tryParseJsonCandidate(slice: string): Record<string, unknown> | null {
  for (const cand of [slice, repairJsonEscapes(slice)]) {
    try {
      const obj = JSON.parse(cand);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj as Record<string, unknown>;
    } catch { /* fall through */ }
  }
  return null;
}

function tryParseBalancedOrRepairedJson(s: string, firstBrace: number): Record<string, unknown> | null {
  let inStr = false;
  let escaped = false;
  const stack: ('}' | ']')[] = [];
  for (let i = firstBrace; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') stack.push('}');
    else if (ch === '[') stack.push(']');
    else if ((ch === '}' || ch === ']') && stack.length && stack[stack.length - 1] === ch) {
      stack.pop();
      if (stack.length === 0) {
        const parsed = tryParseJsonCandidate(s.slice(firstBrace, i + 1));
        if (parsed) return parsed;
      }
    }
  }
  if (!inStr && stack.length > 0 && stack.length <= 4) {
    const parsed = tryParseJsonCandidate(s.slice(firstBrace) + stack.reverse().join(''));
    if (parsed) return parsed;
  }
  return null;
}

/**
 * Parse a reviewer LLM JSON response robustly across flat payloads, missing
 * outer closing braces, or models nesting verdict/binaryRubric/findings inside scorecard.
 */
export function parseReviewerPayload(raw: string): ParsedReviewerPayload | null {
  const s = String(raw || '').trim();
  if (!s) return null;

  let parsed: Record<string, unknown> | null = null;
  let pos = s.indexOf('{');
  for (let tries = 0; pos >= 0 && tries < 8; tries++) {
    parsed = tryParseBalancedOrRepairedJson(s, pos);
    if (parsed && (parsed.scorecard || typeof parsed.accuracy === 'number')) break;
    parsed = null;
    pos = s.indexOf('{', pos + 1);
  }
  if (!parsed) return null;

  const rawCard = parsed.scorecard && typeof parsed.scorecard === 'object' && !Array.isArray(parsed.scorecard)
    ? (parsed.scorecard as Record<string, unknown>)
    : (typeof parsed.accuracy === 'number' ? parsed : null);
  if (!rawCard) return null;

  const verdictRaw = parsed.verdict ?? rawCard.verdict ?? 'unknown';
  const findingsRaw = Array.isArray(parsed.findings)
    ? parsed.findings
    : Array.isArray(rawCard.findings)
      ? rawCard.findings
      : [];
  const rubricCandidate = parsed.binaryRubric ?? rawCard.binaryRubric;
  const binaryRubric = rubricCandidate && typeof rubricCandidate === 'object' && !Array.isArray(rubricCandidate)
    ? Object.fromEntries(
        Object.entries(rubricCandidate as Record<string, unknown>).filter(([, v]) => typeof v === 'boolean'),
      ) as Record<string, boolean>
    : null;

  const SCORECARD_KEYS = ['accuracy', 'completeness', 'clarity', 'actionability', 'conciseness', 'evidence'] as const;
  const scorecard: Record<string, unknown> = {};
  for (const k of SCORECARD_KEYS) {
    if (rawCard[k] !== undefined) scorecard[k] = rawCard[k];
  }

  return {
    scorecard,
    verdict: String(verdictRaw || 'unknown').toLowerCase(),
    findingsList: (findingsRaw as ReviewerFinding[]).slice(0, 20),
    binaryRubric: binaryRubric && Object.keys(binaryRubric).length ? binaryRubric : null,
  };
}
