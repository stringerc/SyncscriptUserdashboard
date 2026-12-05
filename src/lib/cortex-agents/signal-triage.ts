/**
 * signal-triage.ts — Email, iMessage & PDF Document Signal Triage Engine.
 *
 * When high-signal incoming messages arrive (e.g. an email from Trant with
 * a legal motion PDF attached, or an urgent iMessage commitment/request):
 *   1. Extracts text from PDF attachments via docling (if installed) ->
 *      /opt/homebrew/bin/pdftotext -layout -> plain UTF-8 fallback.
 *   2. Parses motion/action type, counterparty, deadlines, and obligations.
 *   3. Saves a grounded analysis & drafted response starter under
 *      `.cortex-runtime/deliverables/`.
 *   4. Declares/upserts a Goal (`mission.ts` + `cortex-goals.ts`), spawns a
 *      prerequisite-gated multi-agent DAG in `plan.ts` (Librarian recall ->
 *      Scout legal/internet research -> Strategist counsel -> Builder draft
 *      response) with a signed ContextPassport, files a Tier-2 approval
 *      proposal (never auto-sends externally), and attaches the sub-goal to
 *      today's DailyMission.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { AgentRuntime } from './runtime';
import { getCortexGoals } from '../cortex-goals';
import { loadMission, saveMission, upsertGoal } from './mission';
import { createPlan, tickPlans } from './plan';
import { createContextPassport, attachContextPassport } from './context-passport';
import type { ContextBundle, ContextSource } from './context-aggregator';
import { fileStrategyProposals } from './strategy-proposals';
import { attachSubGoalToDailyMission, localDayKey } from './daily-mission';

const execFileAsync = promisify(execFile);

export interface SignalAttachment {
  name: string;
  localPath?: string;
  extractedText?: string;
}

export interface IncomingActionSignal {
  source: string;          // 'email' | 'gmail' | 'imessage' | 'sms' | 'webhook'
  ref?: string;            // unique message/thread/event id for dedupe
  from?: string;
  subject?: string;
  title?: string;
  body?: string;
  text?: string;
  attachments?: SignalAttachment[];
  attachmentPaths?: string[];
  receivedAt?: number;
}

export interface ParsedActionSignal {
  isActionable: boolean;
  isLegalMotion: boolean;
  urgency: 'critical' | 'high' | 'medium' | 'low';
  counterparty: string;
  topic: string;
  motionType?: string;
  caseRef?: string;
  deadlines: string[];
  actionItems: string[];
  goalTitle: string;
  why: string;
  combinedExcerpt: string;
}

export interface DocumentPageEntry {
  page: number;
  heading: string;
  charCount: number;
  deadlines: string[];
  citations: string[];
  score: number;
  excerpt: string;
}

export interface DocumentPageIndex {
  totalPages: number;
  totalChars: number;
  topPages: DocumentPageEntry[];
  pages: DocumentPageEntry[];
}

export interface TriageResult {
  ok: boolean;
  deduped?: boolean;
  signalRef: string;
  parsed: ParsedActionSignal;
  goalId?: string;
  planId?: string;
  deliverablePath?: string;
  docIndexPath?: string;
  pageHighlights?: Array<{ page: number; heading: string; excerpt: string; citations: string[] }>;
  proposalFiled?: boolean;
  extractionMethods: Array<{ name: string; method: string; ok: boolean; chars?: number; pages?: number }>;
}

function getStateDir(): string {
  return process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime');
}

function getDeliverablesDir(): string {
  return path.join(getStateDir(), 'deliverables');
}

function getTriageLedgerPath(): string {
  return path.join(getStateDir(), 'triaged-signals.json');
}

interface TriagedEntry {
  ref: string;
  goalId: string;
  planId?: string;
  deliverablePath?: string;
  at: number;
}

function loadTriagedLedger(): TriagedEntry[] {
  try {
    const raw = JSON.parse(fs.readFileSync(getTriageLedgerPath(), 'utf8'));
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

function saveTriagedEntry(entry: TriagedEntry): void {
  try {
    fs.mkdirSync(getStateDir(), { recursive: true });
    const all = loadTriagedLedger().filter((e) => e.ref !== entry.ref).slice(-300);
    all.push(entry);
    const p = getTriageLedgerPath();
    const tmp = `${p}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(all, null, 1));
    fs.renameSync(tmp, p);
  } catch {}
}

const inFlightTriage = new Map<string, Promise<TriageResult>>();

const MAX_DOC_CHARS = 2_000_000;

/**
 * Extract full readable text from a PDF or text attachment (up to 2 MB text)
 * preserving form-feed `\f` page breaks so `indexLargeDocument` can cite exact pages.
 */
export async function extractPdfText(
  filePath: string,
): Promise<{ ok: boolean; method: 'docling' | 'pdftotext' | 'utf8' | 'none'; text: string; pageCount?: number; error?: string }> {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    return { ok: false, method: 'none', text: '', error: `File not found: ${resolved}` };
  }

  const ext = path.extname(resolved).toLowerCase();
  if (ext === '.txt' || ext === '.md' || ext === '.json' || ext === '.csv') {
    const text = fs.readFileSync(resolved, 'utf8').trim();
    return { ok: Boolean(text), method: 'utf8', text: text.slice(0, MAX_DOC_CHARS) };
  }

  // 1. Try docling if installed on machine
  try {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-docling-'));
    try {
      await execFileAsync('docling', [resolved, '--to', 'md', '--output', tmpDir], { timeout: 35_000 });
      const mdFiles = fs.readdirSync(tmpDir).filter((f) => f.endsWith('.md'));
      if (mdFiles.length) {
        const mdText = fs.readFileSync(path.join(tmpDir, mdFiles[0]), 'utf8').trim();
        if (mdText) {
          return { ok: true, method: 'docling', text: mdText.slice(0, MAX_DOC_CHARS) };
        }
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  } catch {
    // docling unavailable or failed — fall through cleanly to pdftotext
  }

  // 2. Try pdftotext (Poppler) — preserve \f form feeds & allow up to 32MB stdout for massive hearing packets
  const pdftotextBins = ['/opt/homebrew/bin/pdftotext', '/usr/local/bin/pdftotext', 'pdftotext'];
  for (const bin of pdftotextBins) {
    if (bin.startsWith('/') && !fs.existsSync(bin)) continue;
    try {
      const { stdout } = await execFileAsync(bin, ['-layout', resolved, '-'], {
        timeout: 30_000,
        maxBuffer: 32 * 1024 * 1024,
      });
      const text = String(stdout || '').replace(/\r/g, '').trim();
      if (text) {
        const pages = text.split('\f').filter((p) => p.trim()).length || 1;
        return { ok: true, method: 'pdftotext', text: text.slice(0, MAX_DOC_CHARS), pageCount: pages };
      }
    } catch {
      // try next binary
    }
  }

  // 3. Fallback: printable ASCII/UTF-8 extraction if non-binary text fixture
  try {
    const raw = fs.readFileSync(resolved, 'utf8');
    if (!raw.startsWith('%PDF-') && raw.trim()) {
      return { ok: true, method: 'utf8', text: raw.trim().slice(0, MAX_DOC_CHARS) };
    }
  } catch {}

  return { ok: false, method: 'none', text: '', error: 'Unable to extract text from document' };
}

const CITATION_RE = /\b(?:(?:Case|Cause|Civil\s+Action|Docket)\s*(?:No\.?|#)\s*[A-Z0-9:-]{4,30}|O\.C\.G\.A\.\s*§?\s*[\d.-]+|F\.R\.C\.P\.?\s*\d+(?:\([a-z0-9]+\))?|U\.S\.C\.?\s*§?\s*[\d.-]+|Exhibit\s+[A-Z0-9-]+)\b/gi;
const LEGAL_SIGNAL_RE = /\b(motion|order|hearing|compel|dismiss|summary\s+judgment|sanctions|continuance|affidavit|testimony|deposition|exhibit|argument|conclusion|relief\s+requested|prayer\s+for\s+relief|objection|breach|damages)\b/gi;

/**
 * Split multi-page PDF/text output by form-feed (`\f`) or synthetic ~3500-char pages,
 * indexing every page's heading, legal citations, deadlines, and relevance score so
 * massive hearing packets (100+ pages) never silently truncate at 40KB.
 */
export function indexLargeDocument(text: string, opts: { maxTopPages?: number } = {}): DocumentPageIndex {
  const cleaned = String(text || '').replace(/\r/g, '');
  let rawPages = cleaned.split('\f').map((p) => p.trim()).filter(Boolean);
  if (rawPages.length <= 1 && cleaned.length > 4500) {
    rawPages = [];
    for (let i = 0; i < cleaned.length; i += 3500) {
      const slice = cleaned.slice(i, i + 3500).trim();
      if (slice) rawPages.push(slice);
    }
  }
  if (!rawPages.length && cleaned.trim()) rawPages = [cleaned.trim()];

  const pages: DocumentPageEntry[] = rawPages.map((pgText, idx) => {
    const lines = pgText.split('\n').map((l) => l.trim()).filter(Boolean);
    const heading = (lines.find((l) => l.length >= 6 && l.length <= 110) || `Page ${idx + 1}`).slice(0, 110);
    const citations = [...new Set((pgText.match(CITATION_RE) || []).map((c) => c.trim()))].slice(0, 6);
    const deadlineMatches = [...new Set(
      pgText.match(/\b(?:due|deadline|by|on\s+or\s+before|hearing\s+(?:set|on))\s+[A-Z]?[a-z]+\s+\d{1,2}(?:,\s*\d{4})?|\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/gi) || [],
    )].slice(0, 4);
    const signalHits = (pgText.match(LEGAL_SIGNAL_RE) || []).length;
    const score = signalHits * 2 + citations.length * 4 + deadlineMatches.length * 5 + (lines.length > 5 ? 1 : 0);
    const excerpt = pgText.replace(/\s+/g, ' ').trim().slice(0, 450);
    return {
      page: idx + 1,
      heading,
      charCount: pgText.length,
      deadlines: deadlineMatches,
      citations,
      score,
      excerpt,
    };
  });

  const maxTop = Math.max(1, opts.maxTopPages ?? 10);
  const topPages = [...pages].sort((a, b) => b.score - a.score || a.page - b.page).slice(0, maxTop);
  return {
    totalPages: pages.length,
    totalChars: cleaned.length,
    topPages,
    pages,
  };
}

export function queryDocumentIndex(index: DocumentPageIndex, query: string, topK = 6): DocumentPageEntry[] {
  const tokens = query.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length >= 3);
  return [...index.pages]
    .map((p) => {
      const hay = `${p.heading} ${p.excerpt} ${p.citations.join(' ')}`.toLowerCase();
      let matchScore = 0;
      for (const tok of tokens) {
        if (hay.includes(tok)) matchScore += 6;
      }
      return { page: p, combined: matchScore + p.score * 0.5 };
    })
    .sort((a, b) => b.combined - a.combined || a.page.page - b.page.page)
    .slice(0, topK)
    .map((x) => x.page);
}

const LEGAL_MOTION_RE = /\b(motion|summary\s+judgment|compel|dismiss|continuance|injunction|tro|subpoena|complaint|opposition|reply\s+brief|docket|court|hearing|deposition|discovery|stipulation|counsel|trant|order\s+to\s+show\s+cause)\b/i;
const ACTIONABLE_RE = /\b(urgent|asap|deadline|due\s+(?:on|by)|respond|reply|review|approve|prepare|file|submit|hearing|motion|contract|invoice|Sign|signature|settlement)\b/i;

export function parseLegalOrActionSignal(
  input: IncomingActionSignal,
  attachmentTexts: Array<{ name: string; text: string }> = [],
): ParsedActionSignal {
  const fromRaw = String(input.from || 'Unknown sender').trim();
  const counterparty = fromRaw.replace(/<[^>]+>/g, '').replace(/"/g, '').trim() || 'Unknown sender';
  const subject = String(input.subject || input.title || '').trim();
  const body = String(input.body || input.text || '').trim();
  const extraAtt = attachmentTexts.map((a) => `[Attachment: ${a.name}]\n${a.text}`).join('\n\n');
  const fullText = [subject, body, extraAtt].filter(Boolean).join('\n\n');

  const isLegalMotion = LEGAL_MOTION_RE.test(`${fromRaw} ${fullText}`);
  const isActionable = isLegalMotion || ACTIONABLE_RE.test(fullText);

  // Extract motion type
  const motionMatch = fullText.match(
    /\b(motion\s+(?:to\s+(?:compel|dismiss|strike|quash|stay|continue|reconsider)|for\s+(?:summary\s+judgment|continuance|sanctions|protective\s+order|reconsideration|extension))[^\n.;]{0,60})/i,
  );
  const motionType = motionMatch?.[1]?.replace(/\s+/g, ' ').trim();

  // Extract case / docket ref
  const caseMatch = fullText.match(/\b((?:Case|Cause|Civil\s+Action|Docket)\s*(?:No\.?|#)\s*[A-Z0-9:-]{4,30})/i);
  const caseRef = caseMatch?.[1]?.trim();

  // Extract deadlines
  const deadlineMatches = new Set<string>();
  const dateRegexes = [
    /\b(?:due|deadline|by|on\s+or\s+before|within|hearing\s+(?:set|scheduled)\s+(?:for|on))\s+([A-Z]?[a-z]+\s+\d{1,2}(?:,\s*\d{4})?|\d{1,2}\/\d{1,2}(?:\/\d{2,4})?|\d{4}-\d{2}-\d{2}|\d+\s+(?:business\s+)?days?)/gi,
  ];
  for (const re of dateRegexes) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(fullText)) !== null) {
      if (m[0]) deadlineMatches.add(m[0].replace(/\s+/g, ' ').trim());
      if (deadlineMatches.size >= 4) break;
    }
  }
  const deadlines = [...deadlineMatches];

  const urgency: ParsedActionSignal['urgency'] =
    /\b(emergency|tro|temporary\s+restraining|sanctions|today|tomorrow|overdue)\b/i.test(fullText)
      ? 'critical'
      : isLegalMotion || deadlines.length > 0 || /\b(urgent|asap|motion)\b/i.test(fullText)
        ? 'high'
        : isActionable
          ? 'medium'
          : 'low';

  const topic = motionType || subject || (body.split(/[.!?\n]/)[0] || '').slice(0, 90) || `Signal from ${counterparty}`;

  const actionItems: string[] = isLegalMotion
    ? [
        `Recall prior correspondence, filings, and commitments with ${counterparty}`,
        `Research governing rules, case law, and factual rebuttal points for ${motionType || topic}`,
        `Analyze procedural posture, deadline (${deadlines[0] || 'verify statutory response window'}), and opposing arguments`,
        `Draft comprehensive response outline to ${motionType || topic} for Chief review (no auto-filing)`,
      ]
    : [
        `Gather context and recent history with ${counterparty}`,
        `Research supporting facts / options regarding "${topic.slice(0, 70)}"`,
        `Recommend response strategy & verify dependencies`,
        `Prepare actionable draft / response for Chief approval`,
      ];

  const goalTitle = isLegalMotion
    ? `Respond to ${counterparty}: ${motionType || topic}`.slice(0, 120)
    : `Handle ${input.source} from ${counterparty}: ${topic}`.slice(0, 120);

  const deadlineNote = deadlines.length ? `Deadlines spotted: ${deadlines.join('; ')}.` : 'Verify response deadline immediately.';
  const attNote = attachmentTexts.length
    ? `Extracted ${attachmentTexts.length} document(s): ${attachmentTexts.map((a) => a.name).join(', ')}.`
    : 'No PDF attachments extracted.';
  const why = `Triggered by ${input.source} from ${counterparty}${subject ? ` ("${subject.slice(0, 80)}")` : ''}. ${deadlineNote} ${attNote}`;

  return {
    isActionable,
    isLegalMotion,
    urgency,
    counterparty,
    topic,
    motionType,
    caseRef,
    deadlines,
    actionItems,
    goalTitle,
    why,
    combinedExcerpt: fullText.replace(/\s+/g, ' ').trim().slice(0, 1400),
  };
}

/**
 * Full pipeline: reads PDFs/attachments -> parses motion/action -> writes
 * deliverable brief -> upserts Goal -> creates 4-step DAG with ContextPassport
 * -> files Tier-2 StrategyProposal -> attaches sub-goal to today's DailyMission.
 */
export async function triageSignalToGoalAndPlan(
  input: IncomingActionSignal,
  opts: { runtime?: AgentRuntime; now?: number; force?: boolean } = {},
): Promise<TriageResult> {
  const now = opts.now ?? Date.now();
  const dayKey = localDayKey(now);
  const rawRef = String(
    input.ref ||
      `${input.source}:${input.from || 'unknown'}:${input.subject || input.title || input.text || ''}`
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .slice(0, 140),
  );

  if (!opts.force) {
    const existing = loadTriagedLedger().find((e) => e.ref === rawRef);
    if (existing) {
      return {
        ok: true,
        deduped: true,
        signalRef: rawRef,
        parsed: parseLegalOrActionSignal(input),
        goalId: existing.goalId,
        planId: existing.planId,
        deliverablePath: existing.deliverablePath,
        proposalFiled: false,
        extractionMethods: [],
      };
    }
    const inflight = inFlightTriage.get(rawRef);
    if (inflight) {
      const res = await inflight;
      return { ...res, deduped: true };
    }
  }

  const runPromise = executeTriageSignal(input, { ...opts, now, dayKey, rawRef });
  if (!opts.force) {
    inFlightTriage.set(rawRef, runPromise);
  }
  try {
    return await runPromise;
  } finally {
    inFlightTriage.delete(rawRef);
  }
}

async function executeTriageSignal(
  input: IncomingActionSignal,
  opts: { runtime?: AgentRuntime; now: number; dayKey: string; rawRef: string; force?: boolean },
): Promise<TriageResult> {
  const { now, dayKey, rawRef } = opts;

  // 1. Extract all attached documents
  const allAtts: SignalAttachment[] = [
    ...(input.attachments || []),
    ...(input.attachmentPaths || []).map((p) => ({ name: path.basename(p), localPath: p })),
  ];
  const attachmentTexts: Array<{ name: string; text: string }> = [];
  const extractionMethods: Array<{ name: string; method: string; ok: boolean; chars?: number; pages?: number }> = [];

  for (const att of allAtts) {
    if (att.extractedText?.trim()) {
      const txt = att.extractedText.trim();
      attachmentTexts.push({ name: att.name, text: txt });
      extractionMethods.push({ name: att.name, method: 'pre-extracted', ok: true, chars: txt.length, pages: txt.split('\f').filter(Boolean).length || 1 });
      continue;
    }
    if (att.localPath) {
      const ext = await extractPdfText(att.localPath);
      extractionMethods.push({ name: att.name, method: ext.method, ok: ext.ok, chars: ext.text.length, pages: ext.pageCount });
      if (ext.ok && ext.text) {
        attachmentTexts.push({ name: att.name, text: ext.text });
      }
    }
  }

  // 2. Parse signal semantics & index large multi-page PDFs cleanly
  const parsed = parseLegalOrActionSignal(input, attachmentTexts);
  const fullCombinedAtt = attachmentTexts.map((a) => `=== ${a.name} ===\n${a.text}`).join('\n\n');
  const queryTerms = `${parsed.counterparty} ${parsed.motionType || ''} ${parsed.topic} ${parsed.caseRef || ''}`.trim();
  const docIndex = fullCombinedAtt ? indexLargeDocument(fullCombinedAtt) : null;
  const queriedHits = docIndex ? queryDocumentIndex(docIndex, queryTerms, 6) : [];
  const pageHighlights = queriedHits.map((h) => ({
    page: h.page,
    heading: h.heading,
    excerpt: h.excerpt,
    citations: h.citations,
  }));

  // 3. Write structured deliverable starter + optional .index.json to .cortex-runtime/deliverables/
  const deliverablesDir = getDeliverablesDir();
  fs.mkdirSync(deliverablesDir, { recursive: true });
  const slug = parsed.goalTitle.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || 'signal';
  const deliverablePath = path.join(deliverablesDir, `${dayKey}-${slug}.md`);

  let docIndexPath: string | undefined;
  if (docIndex && (docIndex.totalPages > 1 || docIndex.totalChars > 10_000)) {
    docIndexPath = path.join(deliverablesDir, `${dayKey}-${slug}.index.json`);
    fs.writeFileSync(docIndexPath, JSON.stringify({ generatedAt: now, ref: rawRef, ...docIndex }, null, 1));
  }

  const deliverableMd = [
    `# ${parsed.goalTitle}`,
    '',
    `- **Generated:** ${new Date(now).toISOString()}`,
    `- **Source:** ${input.source} (${parsed.counterparty})`,
    `- **Urgency:** ${parsed.urgency.toUpperCase()}`,
    ...(parsed.caseRef ? [`- **Case / Docket:** ${parsed.caseRef}`] : []),
    ...(parsed.deadlines.length ? [`- **Deadlines:** ${parsed.deadlines.join(' | ')}`] : []),
    ...(docIndex ? [`- **Document Coverage:** ${docIndex.totalPages} page(s) · ${docIndex.totalChars.toLocaleString()} chars indexed${docIndexPath ? ` (\`${path.basename(docIndexPath)}\`)` : ''}`] : []),
    `- **Governance:** TIER-2 HUMAN APPROVAL REQUIRED — drafted locally only; never auto-sent or filed.`,
    '',
    '## Why This Goal Was Created',
    parsed.why,
    '',
    '## Execution Checklist',
    ...parsed.actionItems.map((item, idx) => `${idx + 1}. [ ] ${item}`),
    '',
    ...(pageHighlights.length
      ? [
          '## High-Signal Page Citations',
          ...pageHighlights.map(
            (h) => `- **Page ${h.page}** (${h.heading})${h.citations.length ? ` [${h.citations.join(', ')}]` : ''}: ${h.excerpt}`,
          ),
          '',
        ]
      : []),
    '## Extracted Source & Document Excerpt',
    parsed.combinedExcerpt || '(No body text available)',
    '',
    ...(attachmentTexts.length
      ? attachmentTexts.flatMap((a) => [`### Document: ${a.name}`, '```', a.text.slice(0, 6000), '```', ''])
      : []),
    '## Draft Response Outline (Ready for Chief + Counsel Review)',
    `1. **Introduction & Procedural Posture:** Reference ${parsed.caseRef || parsed.topic} received from ${parsed.counterparty}.`,
    '2. **Standard of Review & Threshold Objections:** Address timeliness, burden of proof, and procedural compliance.',
    '3. **Factual & Legal Rebuttal:** Populate verified record citations and case law researched by Scout & Strategist.',
    '4. **Prayer for Relief & Proposed Order:** Request denial / tailored relief consistent with Chief direction.',
    '',
  ].join('\n');
  fs.writeFileSync(deliverablePath, deliverableMd);

  // 4. Upsert MissionGoal + LifeGoal
  const missionState = loadMission();
  const goalId = `goal-triage-${slug}-${dayKey}`;
  upsertGoal(missionState, {
    id: goalId,
    title: parsed.goalTitle,
    horizon: parsed.urgency === 'critical' || parsed.urgency === 'high' ? 'this-week' : 'this-month',
    status: 'active',
    description: parsed.why.slice(0, 240),
  });
  saveMission(missionState);

  try {
    const goals = getCortexGoals();
    const existingLife = goals.list().find((g) => g.title.toLowerCase() === parsed.goalTitle.toLowerCase());
    if (!existingLife) {
      goals.declare({
        title: parsed.goalTitle,
        horizon: parsed.urgency === 'critical' || parsed.urgency === 'high' ? 'quarter' : 'year',
        signals: [input.source],
        steps: parsed.actionItems,
      });
    } else {
      goals.recordSignal(existingLife.id, { triaged: 1 });
    }
  } catch {
    // LifeGoals ledger optional
  }

  // 5. Build ContextPassport & spawn 4-step DAG in plan.ts
  const srcList: ContextSource[] = [
    {
      kind: input.source === 'imessage' || input.source === 'sms' ? 'imessage' : 'gmail',
      ref: rawRef,
      label: `${input.source} from ${parsed.counterparty}: ${parsed.topic.slice(0, 80)}`,
      text: parsed.combinedExcerpt.slice(0, 1000),
    },
    ...attachmentTexts.slice(0, 3).map((a) => ({
      kind: 'document',
      ref: a.name,
      label: `Extracted attachment: ${a.name}`,
      text: a.text.slice(0, 1200),
    })),
  ];
  const bundle: ContextBundle = {
    sources: srcList,
    known: new Map(srcList.map((s) => [`${s.kind}:${s.ref}`, s])),
    byKind: { triage: srcList },
    errors: [],
    digest: `${parsed.goalTitle} — ${parsed.why}`,
    elapsedMs: 0,
  };
  const passport = createContextPassport({
    fromAgent: 'signal-triage',
    toAgent: 'librarian',
    contextBundle: bundle,
    needs: [{ kind: 'memory', query: parsed.counterparty }, { kind: 'document', query: parsed.topic }],
  });

  const planRes = createPlan('librarian', parsed.goalTitle, [
    {
      id: 'triage-recall',
      agentId: 'librarian',
      kind: 'recall',
      title: `Recall prior context on ${parsed.counterparty} & ${parsed.topic.slice(0, 50)}`,
      input: attachContextPassport({
        query: `${parsed.counterparty} ${parsed.caseRef || ''} ${parsed.topic}`.trim(),
        signalRef: rawRef,
        deliverablePath,
      }, passport),
    },
    {
      id: 'triage-research',
      agentId: 'scout',
      kind: 'research',
      title: `Research governing rules & response arguments: ${parsed.motionType || parsed.topic.slice(0, 55)}`,
      dependsOn: ['triage-recall'],
      input: attachContextPassport({
        query: `${parsed.motionType || parsed.topic} response requirements precedents ${parsed.caseRef || ''}`.trim().slice(0, 220),
        topic: `${parsed.motionType || parsed.topic} legal response requirements precedents ${parsed.caseRef || ''}`.trim(),
        instruction: `Research legal rules, objections, and response requirements for ${parsed.motionType || parsed.topic}.`,
        counterparty: parsed.counterparty,
        deliverablePath,
      }, passport),
    },
    {
      id: 'triage-counsel',
      agentId: 'strategist',
      kind: 'counsel',
      title: `Analyze arguments, deadlines & counter-moves for ${parsed.counterparty}`,
      dependsOn: ['triage-research'],
      input: attachContextPassport({
        query: `${parsed.counterparty} ${parsed.motionType || parsed.topic}`,
        question: `How should we respond to ${parsed.counterparty}'s ${parsed.motionType || parsed.topic}? Deadlines: ${parsed.deadlines.join(', ') || 'verify'}. Record strongest objections and factual gaps in ${deliverablePath}.`,
        instruction: `Analyze arguments and draft counsel strategy for ${parsed.counterparty} in ${deliverablePath}.`,
        deliverablePath,
      }, passport),
    },
    {
      id: 'triage-draft',
      agentId: 'builder',
      kind: 'task',
      title: `Draft full response outline & evidence checklist in ${path.basename(deliverablePath)}`,
      dependsOn: ['triage-counsel'],
      input: attachContextPassport({
        instruction: `Update ${deliverablePath} with a thorough response brief draft, verified citations from research & counsel steps, and an exact Chief approval checklist. DO NOT send externally.`,
        deliverablePath,
      }, passport),
    },
  ]);

  // 6. File Tier-2 StrategyProposal for human approval before external action
  let proposalFiled = false;
  try {
    const fileRes = fileStrategyProposals({
      planNote: deliverablePath,
      planTaskId: goalId,
      actions: [
        `1. [task] Review drafted response for "${parsed.goalTitle.slice(0, 65)}" — evidence: ${rawRef}, ${path.basename(deliverablePath)} — verify before filing or replying`,
      ],
    });
    proposalFiled = fileRes.filed > 0;
  } catch {}

  // 7. Attach sub-goal to today's DailyMission
  attachSubGoalToDailyMission({
    id: goalId,
    title: parsed.goalTitle,
    source: `${input.source}:${parsed.counterparty}`,
    planId: planRes.plan?.id,
  }, now);

  // 8. Tick plans immediately if live runtime passed
  if (opts.runtime && planRes.plan) {
    try {
      tickPlans(opts.runtime);
    } catch {}
  }

  saveTriagedEntry({
    ref: rawRef,
    goalId,
    planId: planRes.plan?.id,
    deliverablePath,
    at: now,
  });

  return {
    ok: true,
    signalRef: rawRef,
    parsed,
    goalId,
    planId: planRes.plan?.id,
    deliverablePath,
    ...(docIndexPath ? { docIndexPath } : {}),
    ...(pageHighlights.length ? { pageHighlights } : {}),
    proposalFiled,
    extractionMethods,
  };
}
