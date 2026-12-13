/**
 * custody-synthesizer.ts — WISH-010: Custody-case-aware evidence synthesizer.
 *
 * Deterministically ingests the four verified Custody deliverables:
 *   1. PRETRIAL_CHECKLIST.md
 *   2. GATEKEEPING_EVIDENCE_COMPILATION.md
 *   3. WITNESS_EXAMINATION_OUTLINES.md
 *   4. HEARING_NOTEBOOK_FEB22_2027.md (or HEARING_NOTEBOOK_<DATE>.md)
 * cross-references them against live DOCKET_SNAPSHOT.md, memory/*.md logs,
 * and master_custody_text/ inventory, reuses scribe-verify + symbolic-assert +
 * resource-locks + workers-shared to emit a single trial-ready brief per
 * hearing date with:
 *   - Unified Deadline & Compliance Ledger (with live days-remaining)
 *   - Documented Parenting-Time Refusals (§ 19-9-3(a)(3)(N))
 *   - Witness Examination & Notarization Readiness Matrix
 *   - Pending Motions, Financial Support & Parallel Tracks
 *   - Cross-Document Contradiction & Citation Integrity Audit
 *   - Consolidated Gaps / Not Verified (mandatory)
 *   - Auditable Verdict Log (court/counsel & CI inspectable)
 */
import fs from 'node:fs';
import path from 'node:path';
import type { WorkerHandler } from './runtime';
import { acquireResourceLock, releaseResourceLock, startLockHeartbeat } from './resource-locks';
import {
  ArtifactVerificationError,
  resolveArtifactPath,
  str,
  verifyArtifactContent,
  verifyArtifactOnDisk,
} from './workers-shared';
import {
  checkAcceptanceCriteria,
  crossDocConsistencyFlags,
  verifyClaims,
  type CrossDocFlag,
} from './scribe-verify';
import { parseDocumentStructure } from './doc-provenance';
import { parseFlexibleDates, runSymbolicAssertions } from './symbolic-assert';
import { recordFleetTrace } from '../cortex-agent/fleet-trace';

export const DEFAULT_CUSTODY_WORKSPACE = '/Users/Apple/Legal/Custody';
export const DEFAULT_HEARING_DATE_ISO = '2027-02-22';

export interface SynthesizeCustodyOptions {
  workspace?: string;
  hearingDate?: string;
  asOfIso?: string;
  outputPath?: string;
  taskId?: string;
  agentId?: string;
}

export interface IngestedDocStats {
  name: string;
  absPath: string;
  exists: boolean;
  bytes: number;
  lines: number;
  sections: number;
  mtimeIso: string | null;
}

export interface SynthesizedDeadlineRow {
  obligation: string;
  dateStr: string;
  daysRemaining: string;
  status: string;
  source: string;
}

export interface SynthesizedRefusalRow {
  number: string;
  era: string;
  title: string;
  dateHint: string;
  source: string;
}

export interface SynthesizedWitnessRow {
  side: 'Petitioner' | 'Opposing / Unaffiliated' | 'Respondent';
  name: string;
  affidavitState: string;
  notaryOrRiskFlag: string;
  source: string;
}

export interface CitationAuditReport {
  totalRefsChecked: number;
  resolvedInWorkspace: number;
  externalRefs: string[];
  missingRefs: string[];
}

export interface VerdictAuditRow {
  tsIso: string;
  gate: string;
  verdict: 'PASS' | 'WARN' | 'FAIL';
  metric: string;
  detail: string;
}

export interface CustodySynthesisResult {
  ok: boolean;
  hearingDate: string;
  asOfIso: string;
  workspace: string;
  outputPath: string;
  bytes: number;
  lines: number;
  ingestedDocs: IngestedDocStats[];
  missingCoreDocs: string[];
  deadlines: SynthesizedDeadlineRow[];
  refusalEvents: SynthesizedRefusalRow[];
  witnesses: SynthesizedWitnessRow[];
  crossDocFlags: CrossDocFlag[];
  citationAudit: CitationAuditReport;
  claimVerification: {
    checked: number;
    supported: number;
    borderlineCount: number;
    uncited: number;
    unverifiedCount: number;
  };
  symbolicAudit: {
    ok: boolean;
    hardFailureCount: number;
    warningCount: number;
  };
  consolidatedGaps: string[];
  verdictLog: VerdictAuditRow[];
  briefPreview: string;
}

const MONTHS_SHORT = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

export function hearingDateSlug(hearingDateIso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(hearingDateIso || '').trim());
  if (!m) {
    return String(hearingDateIso || 'UNKNOWN').replace(/[^a-zA-Z0-9]+/g, '_').toUpperCase();
  }
  const monthIdx = Math.max(0, Math.min(11, Number(m[2]) - 1));
  return `${MONTHS_SHORT[monthIdx]}${Number(m[3])}_${m[1]}`;
}

function daysBetweenIso(fromIso: string, targetDateStr: string): string {
  const mFrom = /^(\d{4})-(\d{2})-(\d{2})$/.exec(fromIso);
  if (!mFrom) return 'Unknown';
  const fromUtc = Date.UTC(Number(mFrom[1]), Number(mFrom[2]) - 1, Number(mFrom[3]));

  const clean = String(targetDateStr || '').trim();
  const isoMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(clean);
  if (isoMatch) {
    const tgtUtc = Date.UTC(Number(isoMatch[1]), Number(isoMatch[2]) - 1, Number(isoMatch[3]));
    return String(Math.round((tgtUtc - fromUtc) / 86_400_000));
  }
  const monYear = /^(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(\d{1,2}),?\s+(\d{4})$/i.exec(clean);
  if (monYear) {
    const map: Record<string, number> = {
      jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
      jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
    };
    const mIdx = map[monYear[1].slice(0, 3).toLowerCase()];
    const tgtUtc = Date.UTC(Number(monYear[3]), mIdx, Number(monYear[2]));
    return String(Math.round((tgtUtc - fromUtc) / 86_400_000));
  }
  if (/^\d{4}-\d{2}-XX$/i.test(clean) || /^January\s+2027$/i.test(clean)) {
    return 'Exact day unverified (Jan 2027)';
  }
  return 'N/A';
}

function escapePipe(v: string): string {
  return String(v || '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

function cleanCell(v: string): string {
  return String(v || '').replace(/\*\*/g, '').replace(/\[Source:[^\]]*\]/gi, '').replace(/\[UNVERIFIED\]/gi, '').trim();
}

function safeTruncate(v: string, maxLen: number): string {
  const clean = String(v || '').replace(/\r?\n/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  let cut = clean.slice(0, maxLen).trimEnd();
  // Avoid broken trailing inline-code spans when truncating markdown strings.
  const backticks = (cut.match(/`/g) || []).length;
  if (backticks % 2 === 1) {
    const lastBt = cut.lastIndexOf('`');
    if (lastBt >= 0) cut = cut.slice(0, lastBt).trimEnd();
  }
  return `${cut}…`;
}

function normalizeOcrText(v: string): string {
  return String(v || '').replace(/Jul[^\w\n]{2,}y/gi, 'July').replace(/\u00a0+/g, ' ').trim();
}

function buildWorkspaceFileIndex(workspace: string): { byBasename: Map<string, string>; allRel: Set<string> } {
  const byBasename = new Map<string, string>();
  const allRel = new Set<string>();
  const MAX_FILES = 2500;
  const MAX_DEPTH = 4;

  const walk = (absDir: string, relDir: string, depth: number) => {
    if (depth > MAX_DEPTH || allRel.size >= MAX_FILES) return;
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(absDir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (allRel.size >= MAX_FILES) break;
      const name = ent.name;
      if (name === '.git' || name === 'node_modules' || name.startsWith('.venv')) continue;
      const rel = relDir ? `${relDir}/${name}` : name;
      if (ent.isDirectory()) {
        walk(path.join(absDir, name), rel, depth + 1);
      } else if (ent.isFile()) {
        allRel.add(rel);
        if (!byBasename.has(name)) byBasename.set(name, rel);
      }
    }
  };
  walk(workspace, '', 0);
  return { byBasename, allRel };
}

function parseDeadlines(
  docs: Map<string, string>,
  asOfIso: string,
  hearingDateIso: string,
): SynthesizedDeadlineRow[] {
  const rows: SynthesizedDeadlineRow[] = [];
  const seen = new Set<string>();
  const addRow = (row: SynthesizedDeadlineRow) => {
    const key = `${row.obligation.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 28)}|${row.dateStr.toLowerCase()}`;
    if (seen.has(key) || !row.obligation) return;
    seen.add(key);
    rows.push(row);
  };

  // 1) PRETRIAL_CHECKLIST.md rows (prioritize pending/future obligations first)
  const pt = docs.get('PRETRIAL_CHECKLIST.md') || '';
  for (const line of pt.split('\n')) {
    if (!line.trim().startsWith('|') || /^\|\s*-+/.test(line)) continue;
    const cols = line.split('|').slice(1, -1).map((c) => c.trim());
    if (cols.length < 4) continue;
    const c0 = cleanCell(cols[0]);
    const c1 = cleanCell(cols[1]);
    if (/^(obligation|date)$/i.test(c0)) continue;
    const dateIsFirst = /^\d{4}-\d{2}/.test(c0);
    const obligation = dateIsFirst ? c1 : c0;
    const dateStr = dateIsFirst ? c0 : c1;
    const status = cleanCell(cols[3] || 'pending').toLowerCase();
    const unverified = /\[UNVERIFIED\]/i.test(line);
    const computedDays = daysBetweenIso(asOfIso, dateStr);
    addRow({
      obligation,
      dateStr,
      daysRemaining: computedDays,
      status: status || 'pending',
      source: unverified ? 'PRETRIAL_CHECKLIST.md ([UNVERIFIED] exact day)' : 'PRETRIAL_CHECKLIST.md',
    });
  }

  // 2) HEARING_NOTEBOOK_FEB22_2027.md Section 2 Deadlines Ledger
  for (const [name, text] of docs.entries()) {
    if (!name.startsWith('HEARING_NOTEBOOK_')) continue;
    const sec2 = text.match(/##\s*2\.\s*DEADLINES LEDGER[\s\S]*?(?=\n---|\n##\s*3\.)/i)?.[0] || '';
    for (const line of sec2.split('\n')) {
      if (!line.trim().startsWith('|') || /^\|\s*-+/.test(line)) continue;
      const cols = line.split('|').slice(1, -1).map((c) => c.trim());
      if (cols.length < 2) continue;
      const dateRaw = cleanCell(cols[0]);
      const obRaw = cleanCell(cols[1]);
      if (/^date$/i.test(dateRaw) || !obRaw) continue;
      const dateNorm = /feb\s*22,?\s*2027/i.test(dateRaw) ? hearingDateIso : dateRaw;
      addRow({
        obligation: obRaw.slice(0, 120),
        dateStr: dateNorm,
        daysRemaining: daysBetweenIso(asOfIso, dateNorm),
        status: 'pending',
        source: name,
      });
    }
  }

  // Ensure the target hearing date row is explicitly present
  addRow({
    obligation: 'Next Gwinnett Superior hearing (25-A-05494-5)',
    dateStr: hearingDateIso,
    daysRemaining: daysBetweenIso(asOfIso, hearingDateIso),
    status: 'pending',
    source: 'DOCKET_SNAPSHOT.md',
  });

  // Order upcoming / pending items cleanly before completed past items
  return rows.sort((a, b) => {
    const ap = a.status === 'pending' ? 0 : 1;
    const bp = b.status === 'pending' ? 0 : 1;
    if (ap !== bp) return ap - bp;
    return a.dateStr.localeCompare(b.dateStr);
  });
}

function parseRefusalEvents(compilationMd: string): SynthesizedRefusalRow[] {
  const out: SynthesizedRefusalRow[] = [];
  if (!compilationMd) return out;
  let currentEra = 'General';
  for (const line of compilationMd.split('\n')) {
    const eraM = /^##\s+(ERA\s+\d+[^#\n]*)/i.exec(line.trim());
    if (eraM) {
      currentEra = normalizeOcrText(eraM[1]);
      continue;
    }
    const itemM = /^###\s+(\d+)\.\s+(.+)$/.exec(line.trim());
    if (itemM) {
      const fullTitle = normalizeOcrText(itemM[2]);
      const parts = fullTitle.split(/\s+—\s+/);
      out.push({
        number: itemM[1],
        era: currentEra,
        title: safeTruncate(parts[0].trim(), 120),
        dateHint: safeTruncate((parts[1] || 'See compilation').trim(), 80),
        source: 'GATEKEEPING_EVIDENCE_COMPILATION.md',
      });
    }
  }
  return out;
}

function witnessSectionWindow(lines: string[], startIdx: number, maxLines = 24): string {
  const chunk: string[] = [lines[startIdx] || ''];
  for (let k = startIdx + 1; k < Math.min(lines.length, startIdx + maxLines); k++) {
    if (/^#{1,2}\s+/.test(lines[k].trim())) break;
    chunk.push(lines[k]);
  }
  return chunk.join(' ');
}

function parseWitnessMatrix(outlinesMd: string): SynthesizedWitnessRow[] {
  const out: SynthesizedWitnessRow[] = [];
  if (!outlinesMd) return out;
  let mode: 'Petitioner' | 'Opposing / Unaffiliated' | 'Respondent' = 'Petitioner';
  const seenNames = new Set<string>();
  const lines = outlinesMd.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (/^#\s+PART B/i.test(trimmed)) { mode = 'Opposing / Unaffiliated'; continue; }
    if (/^#\s+PART C/i.test(trimmed)) { mode = 'Respondent'; continue; }
    if (/^#\s+GAPS/i.test(trimmed)) break;

    const wPet = /^##\s+(WITNESS\s+\d+\s+—\s+.+)$/i.exec(trimmed);
    if (wPet) {
      const title = wPet[1].replace(/^WITNESS\s+\d+\s+—\s+/i, '').trim();
      const shortKey = title.split(/[—(]/)[0].trim().toLowerCase();
      seenNames.add(shortKey);
      const window = witnessSectionWindow(lines, i);
      const noAff = /no\s+affidavit/i.test(window);
      const nyNotary = /New York|Kaya Thompson/i.test(window);
      const ocr = /OCR|image-only/i.test(window);
      const blank = /template|unfilled/i.test(window);
      out.push({
        side: mode,
        name: safeTruncate(title, 110),
        affidavitState: noAff ? 'NO AFFIDAVIT — interview/subpoena needed' : 'Affidavit on file (March 2 withdrawn batch)',
        notaryOrRiskFlag: [nyNotary ? 'NY notary flag' : '', ocr ? 'OCR verify against PDF' : '', blank ? 'Largely unfilled template' : ''].filter(Boolean).join('; ') || 'Re-present / notice for Feb 22',
        source: 'WITNESS_EXAMINATION_OUTLINES.md',
      });
      continue;
    }

    const wPartB = /^##\s+((?:Catherine|Gretchen|Gabbie)\s+.+)$/i.exec(trimmed);
    if (wPartB && mode === 'Opposing / Unaffiliated') {
      const title = wPartB[1].trim();
      const shortKey = title.split(/[—(]/)[0].trim().toLowerCase();
      if (seenNames.has(shortKey)) continue;
      seenNames.add(shortKey);
      const window = witnessSectionWindow(lines, i);
      out.push({
        side: 'Opposing / Unaffiliated',
        name: safeTruncate(title, 110),
        affidavitState: /NOT A WITNESS|blank|unfilled template/i.test(window) ? 'Blank template — do not call' : /OPPOSING-SIDE/i.test(window) ? 'Opposing witness (cross-exam / USCR 24.5 objection)' : 'No affidavit',
        notaryOrRiskFlag: /transcript/i.test(window) ? 'Locate TPO admission transcript' : 'Check disclosure status',
        source: 'WITNESS_EXAMINATION_OUTLINES.md',
      });
      continue;
    }

    const wResp = /^##\s+(C-\d+\.\s+.+)$/i.exec(trimmed);
    if (wResp) {
      const title = wResp[1].trim();
      const window = witnessSectionWindow(lines, i);
      const missingInRepo = /AFFIDAVIT CONTENT NOT IN REPO|not present in/i.test(window);
      const boardComplaint = /Board complaint/i.test(window);
      const formTemplate = /same template|same notary/i.test(window);
      out.push({
        side: 'Respondent',
        name: safeTruncate(title, 110),
        affidavitState: missingInRepo ? 'AFFIDAVIT TEXT MISSING IN REPO' : 'Respondent USCR 24.5 notice (Feb 27/28, 2026)',
        notaryOrRiskFlag: missingInRepo
          ? 'Pull original Feb 27 PDF for missing Lacy pages'
          : ([boardComplaint ? 'Board complaint + hearsay / dual relationship' : '', formTemplate ? 'Form-letter template / shared notary check' : ''].filter(Boolean).join('; ') || 'Cross-exam bank prepared; re-notice unverified'),
        source: 'WITNESS_EXAMINATION_OUTLINES.md',
      });
    }
  }
  return out;
}

function extractPostureAndMotions(
  docs: Map<string, string>,
  notebookName: string,
): Array<{ label: string; detail: string; source: string }> {
  const items: Array<{ label: string; detail: string; source: string }> = [];
  const seen = new Set<string>();
  const add = (label: string, detail: string, source: string) => {
    const d = safeTruncate(cleanCell(detail), 340);
    const key = `${label.toLowerCase()}|${d.toLowerCase().slice(0, 48)}`;
    if (!d || seen.has(key)) return;
    seen.add(key);
    items.push({ label: cleanCell(label), detail: d, source });
  };

  const cleanDetail = (v: string) => cleanCell(v).replace(/\s+\./g, '.').replace(/\.+$/, '');
  const nb = docs.get(notebookName) || '';
  if (nb) {
    // Section 1.2 / 1.3 bullets and Section 3 Pending Motions table rows
    const sec1 = nb.match(/##\s*1\.\s*CASE POSTURE[\s\S]*?(?=\n##\s+\d+\.|\n---|$)/i)?.[0] || '';
    for (const line of sec1.split('\n')) {
      const bm = /^-\s+\*\*([^*]+):\*\*\s*(.+)$/.exec(line.trim());
      if (bm && !/recording sweep/i.test(bm[1])) {
        add(bm[1], cleanDetail(bm[2]), notebookName);
      }
    }
    const sec3 = nb.match(/##\s*3\.\s*PENDING MOTIONS[\s\S]*?(?=\n##\s+\d+\.|\n---|$)/i)?.[0] || '';
    for (const line of sec3.split('\n')) {
      if (line.trim().startsWith('|') && !/^\|\s*-+/.test(line)) {
        const cols = line.split('|').slice(1, -1).map((c) => c.trim());
        const headCell = cleanCell(cols[0]);
        if (cols.length >= 3 && !/^(?:motion\s*\/\s*item|item)$/i.test(headCell)) {
          add(headCell, `Filed ${cleanCell(cols[1])} — ${cleanDetail(cols[2])}`, notebookName);
        }
      } else {
        const bm = /^-\s+\*\*([^*]+)\*\*[:\s]+(.+)$/.exec(line.trim());
        if (bm) add(bm[1], cleanDetail(bm[2]), notebookName);
      }
    }
  }

  const docket = docs.get('DOCKET_SNAPSHOT.md') || '';
  if (docket) {
    const coa = docket.match(/\*\*Georgia Court of Appeals[\s\S]*?\n\n/i)?.[0];
    if (coa) add('Court of Appeals', coa.replace(/\n/g, ' ').slice(0, 220), 'DOCKET_SNAPSHOT.md');
    const spalding = docket.match(/###\s*Parallel docket[\s\S]*?(?=\n---|$)/i)?.[0] || '';
    for (const line of spalding.split('\n')) {
      if (!line.trim().startsWith('|') || /^\|\s*-+/.test(line)) continue;
      const cols = line.split('|').slice(1, -1).map((c) => c.trim());
      if (cols.length >= 2 && !/^approx/i.test(cleanCell(cols[0]))) {
        add(`Spalding ${cleanCell(cols[0])}`, cleanCell(cols[1]), 'DOCKET_SNAPSHOT.md');
      }
    }
  }
  return items.slice(0, 20);
}

function collectGapsFromDocs(docs: Map<string, string>): string[] {
  const gaps: string[] = [];
  const seen = new Set<string>();
  const addGap = (docName: string, rawText: string) => {
    const clean = rawText
      .replace(/^[-*]\s*/, '')
      .replace(/^\d+\.\s*/, '')
      .trim();
    if (!clean || clean.length < 12) return;
    const key = clean.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 56);
    if (seen.has(key)) return;
    seen.add(key);
    gaps.push(`${clean} [Source: ${docName}]`);
  };

  for (const [docName, md] of docs.entries()) {
    const gapSection = md.match(/(?:^|\n)#{1,2}\s*(?:7\.\s*)?(?:⚠\s*)?GAPS\s*\/\s*(?:NOT\s+)?VERIFIED[^\n]*\n([\s\S]*)$/i)?.[1]
      || md.match(/(?:^|\n)#{1,2}\s*Unverified[^\n]*\n([\s\S]*)$/i)?.[1]
      || '';
    if (!gapSection) continue;
    for (const line of gapSection.split('\n')) {
      const t = line.trim();
      if (/^(\d+\.|-|\*)\s+/.test(t)) addGap(docName, t);
    }
  }
  return gaps;
}

function auditCitedFiles(
  docs: Map<string, string>,
  fileIndex: { byBasename: Map<string, string>; allRel: Set<string> },
  workspace: string,
): CitationAuditReport {
  const refs = new Set<string>();
  const REF_RE = /(?:\[Source:\s*([^\]]+)\]|`((?:~\/|\/Users\/)?(?:[\w./,\-]+\/)*[\w./,\-]+\.(?:txt|md|csv|pdf|docx))`)/gi;

  for (const md of docs.values()) {
    REF_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = REF_RE.exec(md)) !== null) {
      const raw = (m[1] || m[2] || '').trim();
      if (!raw || /\*/.test(raw) || /<|>/.test(raw) || raw.length > 220) continue;
      // Split only on semicolons or comma+space separator — never split commas
      // inside filenames like `Motion_to_Modify,_Set_Aside,_Supplemental_DFF30F79.txt`.
      for (const part of raw.split(/;\s*|,\s+(?=(?:~\/|\/Users\/|[a-zA-Z0-9_.\-/]+\.(?:txt|md|csv|pdf|docx)))/)) {
        const p = part.trim().replace(/^`|`$/g, '');
        if (/\.(txt|md|csv|pdf|docx)$/i.test(p)) refs.add(p);
      }
    }
  }

  let resolvedInWorkspace = 0;
  const externalRefs: string[] = [];
  const missingRefs: string[] = [];

  for (const ref of refs) {
    if (ref.startsWith('/Users/') || ref.startsWith('~/')) {
      const expanded = ref.startsWith('~/') ? path.join(process.env.HOME || '', ref.slice(2)) : ref;
      if (fs.existsSync(expanded)) resolvedInWorkspace++;
      else externalRefs.push(ref);
      continue;
    }
    const base = path.basename(ref);
    const directAbs = path.join(workspace, ref);
    if (fs.existsSync(directAbs) || fileIndex.allRel.has(ref) || fileIndex.byBasename.has(base)) {
      resolvedInWorkspace++;
    } else {
      missingRefs.push(ref);
    }
  }

  return {
    totalRefsChecked: refs.size,
    resolvedInWorkspace,
    externalRefs: externalRefs.sort(),
    missingRefs: missingRefs.sort(),
  };
}

export async function synthesizeCustodyTrialBrief(
  opts: SynthesizeCustodyOptions = {},
): Promise<CustodySynthesisResult> {
  const startMs = Date.now();
  const workspace = path.resolve(opts.workspace || DEFAULT_CUSTODY_WORKSPACE);
  const hearingDate = String(opts.hearingDate || DEFAULT_HEARING_DATE_ISO).trim() || DEFAULT_HEARING_DATE_ISO;
  const asOfIso = String(opts.asOfIso || new Date().toISOString().slice(0, 10)).trim();
  const slug = hearingDateSlug(hearingDate);
  const outputPath = opts.outputPath
    ? resolveArtifactPath(opts.outputPath, workspace)
    : path.join(workspace, `TRIAL_BRIEF_${slug}.md`);

  const coreNames = [
    'PRETRIAL_CHECKLIST.md',
    'GATEKEEPING_EVIDENCE_COMPILATION.md',
    'WITNESS_EXAMINATION_OUTLINES.md',
    fs.existsSync(path.join(workspace, `HEARING_NOTEBOOK_${slug}.md`))
      ? `HEARING_NOTEBOOK_${slug}.md`
      : 'HEARING_NOTEBOOK_FEB22_2027.md',
  ];
  const supportingNames = [
    'DOCKET_SNAPSHOT.md',
    'memory/2026-11-30.md',
    'memory/SPALDING_PROBATION_OBLIGATIONS_2026-11-29.md',
    'memory/ACTIVE_CONVERSATION_LOCK.md',
  ];

  const ingestedDocs: IngestedDocStats[] = [];
  const docTexts = new Map<string, string>();
  const missingCoreDocs: string[] = [];

  for (const rel of [...coreNames, ...supportingNames]) {
    const abs = path.join(workspace, rel);
    try {
      const st = fs.statSync(abs);
      if (!st.isFile() || st.size === 0) throw new Error('missing');
      const raw = fs.readFileSync(abs, 'utf8');
      const parsed = parseDocumentStructure(rel, raw);
      docTexts.set(rel, raw);
      ingestedDocs.push({
        name: rel,
        absPath: abs,
        exists: true,
        bytes: st.size,
        lines: raw.split('\n').length,
        sections: parsed.sections.length,
        mtimeIso: new Date(st.mtimeMs).toISOString(),
      });
    } catch {
      if (coreNames.includes(rel)) missingCoreDocs.push(rel);
      ingestedDocs.push({
        name: rel,
        absPath: abs,
        exists: false,
        bytes: 0,
        lines: 0,
        sections: 0,
        mtimeIso: null,
      });
    }
  }

  const fileIndex = buildWorkspaceFileIndex(workspace);
  const notebookName = coreNames[3];
  const notebookMd = docTexts.get(notebookName) || '';
  const gatekeepingMd = docTexts.get('GATEKEEPING_EVIDENCE_COMPILATION.md') || '';
  const witnessMd = docTexts.get('WITNESS_EXAMINATION_OUTLINES.md') || '';

  const deadlines = parseDeadlines(docTexts, asOfIso, hearingDate);
  const refusalEvents = parseRefusalEvents(gatekeepingMd);
  const witnesses = parseWitnessMatrix(witnessMd);
  const postureItems = extractPostureAndMotions(docTexts, notebookName);
  const consolidatedGaps = collectGapsFromDocs(docTexts);

  if (missingCoreDocs.length > 0) {
    for (const mDoc of missingCoreDocs) {
      consolidatedGaps.unshift(`Required synthesis source ${mDoc} is missing or empty on disk [UNVERIFIED]`);
    }
  }

  // Cross-doc date consistency check via scribe-verify.ts
  const siblings = [...docTexts.entries()]
    .filter(([name]) => name !== notebookName)
    .map(([name, text]) => ({ name, text }));
  const rawCrossFlags = notebookMd
    ? crossDocConsistencyFlags(notebookMd, notebookName, siblings)
    : [];
  const isoSet = (rawDates: string[]) => new Set(
    rawDates.flatMap((d) => parseFlexibleDates(d.replace(/(\d{4}) (\d{2}) (\d{2})/, '$1-$2-$3')).map((p) => p.iso)),
  );
  const crossDocFlags = rawCrossFlags.filter((f) => {
    const aIso = isoSet(f.datesA);
    const bIso = isoSet(f.datesB);
    // Drop format-only differences like "december 2 2026" vs "2026 12 02".
    if (aIso.size > 0 && bIso.size > 0) {
      for (const iso of aIso) if (bIso.has(iso)) return false;
    }
    return true;
  });

  const coreTextOnly = new Map<string, string>(
    coreNames.filter((n) => docTexts.has(n)).map((n) => [n, docTexts.get(n)!]),
  );
  const citationAudit = auditCitedFiles(
    coreTextOnly.size ? coreTextOnly : docTexts,
    fileIndex,
    workspace,
  );
  if (citationAudit.missingRefs.length > 0) {
    consolidatedGaps.push(
      `Source citation audit flagged ${citationAudit.missingRefs.length} unlocated file reference(s) (${citationAudit.missingRefs.slice(0, 6).join(', ')}) [UNVERIFIED]`,
    );
  }

  const nowIso = new Date().toISOString();
  const verdictLog: VerdictAuditRow[] = [
    {
      tsIso: nowIso,
      gate: 'CorpusIngestion',
      verdict: missingCoreDocs.length === 0 ? 'PASS' : 'WARN',
      metric: `${coreNames.length - missingCoreDocs.length}/${coreNames.length} core docs`,
      detail: missingCoreDocs.length
        ? `Missing core docs: ${missingCoreDocs.join(', ')}`
        : `Ingested ${ingestedDocs.filter((d) => d.exists).length}/${ingestedDocs.length} custody workspace docs`,
    },
    {
      tsIso: nowIso,
      gate: 'SourceCitationIntegrity',
      verdict: citationAudit.missingRefs.length === 0 ? 'PASS' : 'WARN',
      metric: `${citationAudit.resolvedInWorkspace}/${citationAudit.totalRefsChecked} refs on disk`,
      detail: citationAudit.missingRefs.length
        ? `Unlocated refs: ${citationAudit.missingRefs.slice(0, 5).join(', ')} (${citationAudit.externalRefs.length} external host path(s))`
        : `All cited local files resolved cleanly (${citationAudit.externalRefs.length} external path(s))`,
    },
    {
      tsIso: nowIso,
      gate: 'CrossDocDateConsistency',
      verdict: crossDocFlags.length === 0 ? 'PASS' : 'WARN',
      metric: `${crossDocFlags.length} date flag(s)`,
      detail: crossDocFlags.length
        ? `Cross-doc tensions surfaced across deadlines/filings — flagged for counsel review`
        : `No disjoint dated-claim conflicts detected across ingested corpus`,
    },
  ];

  // Assemble trial-ready brief sections (deterministic, cited per line/row)
  const mdLines: string[] = [
    `# TRIAL-READY CUSTODY BRIEF — HEARING ${hearingDate}`,
    `## Stringer v. Anders — Gwinnett Superior Court Case No. 25-A-05494-5`,
    `### Synthesized ${asOfIso} from verified workspace sources (record before narrative)`,
    '',
    `> **COURTROOM HYGIENE:** Every substantive claim below cites its source document (\`[Source: ...]\`) or is flagged \`[UNVERIFIED]\`. Counsel should confirm clerk file stamps and written continuance terms before oral argument [Source: DOCKET_SNAPSHOT.md].`,
    '',
    '## 1. Source Corpus & Ingest Status',
    '',
    '| Source Document | Status | Size (bytes) | Lines | Sections | Last Modified |',
    '|---|---|---|---|---|---|',
  ];

  for (const d of ingestedDocs) {
    mdLines.push(
      `| \`${escapePipe(d.name)}\` | ${d.exists ? `VERIFIED [Source: ${escapePipe(d.name)}]` : 'MISSING [UNVERIFIED]'} | ${d.bytes} | ${d.lines} | ${d.sections} | ${d.mtimeIso ? d.mtimeIso.slice(0, 10) : 'N/A'} |`,
    );
  }

  mdLines.push(
    '',
    '## 2. Consolidated Deadlines & Compliance Schedule',
    '',
    '| Obligation | Date | Days Remaining (from ' + asOfIso + ') | Status | Source |',
    '|---|---|---|---|---|',
  );
  if (deadlines.length === 0) {
    mdLines.push('| No deadlines extracted | N/A | N/A | unknown | [UNVERIFIED] |');
  } else {
    for (const row of deadlines) {
      mdLines.push(
        `| ${escapePipe(row.obligation)} | ${escapePipe(row.dateStr)} | ${escapePipe(row.daysRemaining)} | ${escapePipe(row.status)} | [Source: ${escapePipe(row.source.replace(/\s*\(\[UNVERIFIED\].*\)$/, ''))}]${row.source.includes('[UNVERIFIED]') ? ' [UNVERIFIED]' : ''} |`,
      );
    }
  }

  mdLines.push(
    '',
    '## 3. Documented Parenting-Time Refusals (§ 19-9-3(a)(3)(N) Matrix)',
    '',
    `> Frame in court as **documented refusals** rather than informal "gatekeeping" terminology [Source: ${notebookName}].`,
    '',
    '| # | Era | Documented Event | Date / Span | Record Citation |',
    '|---|---|---|---|---|',
  );
  if (refusalEvents.length === 0) {
    mdLines.push('| — | — | No documented refusal items extracted | N/A | [UNVERIFIED] |');
  } else {
    for (const ev of refusalEvents) {
      mdLines.push(
        `| ${escapePipe(ev.number)} | ${escapePipe(ev.era)} | ${escapePipe(ev.title)} | ${escapePipe(ev.dateHint)} | [Source: ${escapePipe(ev.source)}] |`,
      );
    }
  }

  mdLines.push(
    '',
    '## 4. Witness Readiness & Cross-Examination Matrix',
    '',
    '| Side | Witness / Affiant | Affidavit Posture | Verification / Impeachment Flag | Source |',
    '|---|---|---|---|---|',
  );
  if (witnesses.length === 0) {
    mdLines.push('| — | No witness outlines extracted | N/A | Verify witness notices | [UNVERIFIED] |');
  } else {
    for (const w of witnesses) {
      mdLines.push(
        `| ${escapePipe(w.side)} | ${escapePipe(w.name)} | ${escapePipe(w.affidavitState)} | ${escapePipe(w.notaryOrRiskFlag)} | [Source: ${escapePipe(w.source)}] |`,
      );
    }
  }

  mdLines.push(
    '',
    '## 5. Pending Motions, Support Posture & Parallel Dockets',
    '',
  );
  if (postureItems.length === 0) {
    mdLines.push(`- No structured case posture or pending-motions entries extracted [UNVERIFIED] [Source: ${notebookName}].`);
  } else {
    for (const p of postureItems) {
      mdLines.push(`- **${p.label}:** ${p.detail} [Source: ${p.source}]`);
    }
  }
  mdLines.push(
    '',
    '## 6. Cross-Document Contradictions & Citation Integrity Audit',
    '',
    `- **Local Source Citation Resolution:** ${citationAudit.resolvedInWorkspace}/${citationAudit.totalRefsChecked} referenced workspace files verified on disk; ${citationAudit.externalRefs.length} external desktop/download reference(s); ${citationAudit.missingRefs.length} unlocated reference(s) [Source: GATEKEEPING_EVIDENCE_COMPILATION.md] [Source: WITNESS_EXAMINATION_OUTLINES.md].`,
  );

  if (crossDocFlags.length === 0) {
    mdLines.push(`- **Cross-Document Date Comparison:** Zero disjoint obligation-date conflicts flagged across ${siblings.length} sibling docs [Source: ${notebookName}].`);
  } else {
    mdLines.push(`- **Cross-Document Date Tensions Surfaced (${crossDocFlags.length}) — Flagged for Counsel Check:**`);
    mdLines.push('', '| Doc A | Dates A | Doc B | Dates B | Excerpt Summary | Source |', '|---|---|---|---|---|---|');
    for (const f of crossDocFlags.slice(0, 8)) {
      const claimSummary = safeTruncate(`${cleanCell(f.claimA).slice(0, 55)} vs ${cleanCell(f.claimB).slice(0, 55)}`, 125);
      mdLines.push(
        `| \`${escapePipe(f.docA)}\` | ${escapePipe(f.datesA.join(', '))} | \`${escapePipe(f.docB)}\` | ${escapePipe(f.datesB.join(', '))} | ${escapePipe(claimSummary)} | [Source: ${escapePipe(f.docA)}] |`,
      );
    }
  }
  if (citationAudit.missingRefs.length > 0) {
    mdLines.push(`- **Unlocated File References:** ${citationAudit.missingRefs.slice(0, 10).map((r) => `\`${r}\``).join(', ')} [UNVERIFIED]`);
  }

  // Run claim verification & symbolic assertions BEFORE appending Gaps & Verdict Log
  const draftPreAudit = mdLines.join('\n');
  const claimVer = verifyClaims(draftPreAudit, docTexts);
  const sym = runSymbolicAssertions(draftPreAudit);

  verdictLog.push({
    tsIso: nowIso,
    gate: 'ScribeClaimVerification',
    verdict: claimVer.uncited === 0 ? (claimVer.borderline.length === 0 ? 'PASS' : 'WARN') : 'WARN',
    metric: `${claimVer.supported}/${claimVer.checked} supported (uncited=${claimVer.uncited}, unverified=${claimVer.unverified})`,
    detail: claimVer.borderline.length
      ? `${claimVer.borderline.length} lexical paraphrase(s) queued for closer counsel review`
      : 'All cited prose/table claims lexically supported in source corpus',
  });
  verdictLog.push({
    tsIso: nowIso,
    gate: 'SymbolicAssertions',
    verdict: sym.hardFailures.length === 0 ? (sym.warnings.length === 0 ? 'PASS' : 'WARN') : 'FAIL',
    metric: `hard=${sym.hardFailures.length}, warn=${sym.warnings.length}`,
    detail: sym.hardFailures.length
      ? sym.hardFailures.map((h) => h.message).join('; ').slice(0, 220)
      : 'Chronological and currency invariants clean',
  });

  mdLines.push(
    '',
    '## 7. Gaps / Not Verified — Required Section',
    '',
  );
  if (consolidatedGaps.length === 0) {
    mdLines.push('- No unresolved workspace gaps reported [Source: ' + notebookName + '].');
  } else {
    for (let gi = 0; gi < consolidatedGaps.length; gi++) {
      mdLines.push(`${gi + 1}. ${consolidatedGaps[gi]}`);
    }
  }

  // Build final text with placeholder row for Acceptance/Disk checks, then run criteria & atomic lock write
  const bodyBeforeFinalLog = mdLines.join('\n');
  const criteria = checkAcceptanceCriteria(bodyBeforeFinalLog + '\n## 8. Auditable Verdict Log\n', {
    requiredSections: ['Source Corpus', 'Deadlines', 'Refusals', 'Witness', 'Contradictions', 'Gaps', 'Verdict Log'],
    requireGapsSection: true,
    requireSourceMarkers: true,
    minWords: 200,
  });
  verdictLog.push({
    tsIso: nowIso,
    gate: 'AcceptanceCriteria',
    verdict: criteria.failed.length === 0 ? 'PASS' : 'FAIL',
    metric: `${criteria.passed.length}/${criteria.passed.length + criteria.failed.length} passed`,
    detail: criteria.failed.length ? `Failed: ${criteria.failed.join(', ')}` : 'All brief structure & citation criteria satisfied',
  });

  const verdictLines = [
    '',
    '',
    '## 8. Auditable Verdict Log',
    '',
    '| Timestamp | Gate | Verdict | Metric | Detail |',
    '|---|---|---|---|---|',
    ...verdictLog.map((v) =>
      `| ${escapePipe(v.tsIso)} | ${escapePipe(v.gate)} | **${v.verdict}** | ${escapePipe(v.metric)} | ${escapePipe(v.detail)} |`,
    ),
    '',
  ];
  const finalContent = bodyBeforeFinalLog + verdictLines.join('\n');

  const writeLockKey = `file:${path.resolve(outputPath)}`;
  const taskId = opts.taskId || `custody-synth-${Date.now()}`;
  const agentId = opts.agentId || 'builder';
  const lock = await acquireResourceLock(writeLockKey, taskId, agentId, 15_000, 2);
  if (!lock.ok) {
    throw new Error(`custody synthesizer output locked by ${lock.holder?.agentId}/${lock.holder?.taskId}`);
  }
  const stopHb = startLockHeartbeat([writeLockKey], taskId);
  try {
    const dir = path.dirname(outputPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const tmpFile = `${outputPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpFile, finalContent, 'utf8');
    fs.renameSync(tmpFile, outputPath);
  } finally {
    stopHb();
    releaseResourceLock(writeLockKey, taskId);
  }

  const disk = verifyArtifactOnDisk(outputPath, 'step:write_file', startMs);
  const contentCheck = disk.verdict === 'verified'
    ? verifyArtifactContent(outputPath, `Synthesize trial-ready custody brief for hearing ${hearingDate}`)
    : { verdict: disk.verdict };

  const verifiedOk = disk.verdict === 'verified' && contentCheck.verdict === 'verified' && criteria.failed.length === 0;
  verdictLog.push({
    tsIso: new Date().toISOString(),
    gate: 'DiskArtifactGate',
    verdict: verifiedOk ? 'PASS' : 'FAIL',
    metric: `${disk.bytes}B (${disk.verdict}/${contentCheck.verdict})`,
    detail: verifiedOk ? `Written atomically & verified at ${outputPath}` : `Failed disk/content check`,
  });

  if (!verifiedOk) {
    const summary = {
      declared: 1,
      verified: 0,
      failures: [{ path: outputPath, via: 'custody-synthesizer', verdict: disk.verdict !== 'verified' ? disk.verdict : contentCheck.verdict, bytes: disk.bytes }],
      allVerified: false,
      checkedAt: Date.now(),
    };
    throw new ArtifactVerificationError(`artifact_verification_failed: ${path.basename(outputPath)}`, summary);
  }

  recordFleetTrace({
    kind: 'tool.custody_synthesize',
    domain: 'tool',
    severity: sym.hardFailures.length > 0 ? 'warn' : 'info',
    agentId,
    taskId,
    correlationId: taskId,
    summary: `Synthesized ${path.basename(outputPath)} (${disk.bytes}B, ${deadlines.length} deadlines, ${witnesses.length} witnesses, ${consolidatedGaps.length} gaps)`,
    detail: { outputPath, bytes: disk.bytes, crossDocFlags: crossDocFlags.length, missingRefs: citationAudit.missingRefs.length },
  });

  return {
    ok: true,
    hearingDate,
    asOfIso,
    workspace,
    outputPath,
    bytes: disk.bytes,
    lines: finalContent.split('\n').length,
    ingestedDocs,
    missingCoreDocs,
    deadlines,
    refusalEvents,
    witnesses,
    crossDocFlags,
    citationAudit,
    claimVerification: {
      checked: claimVer.checked,
      supported: claimVer.supported,
      borderlineCount: claimVer.borderline.length,
      uncited: claimVer.uncited,
      unverifiedCount: claimVer.unverified,
    },
    symbolicAudit: {
      ok: sym.ok,
      hardFailureCount: sym.hardFailures.length,
      warningCount: sym.warnings.length,
    },
    consolidatedGaps,
    verdictLog,
    briefPreview: finalContent.slice(0, 1200),
  };
}

export const custodySynthesizeWorker: WorkerHandler = async (ctx) => {
  ctx.progress(0.15);
  const res = await synthesizeCustodyTrialBrief({
    workspace: str(ctx.task.input.workspace) || undefined,
    hearingDate: str(ctx.task.input.hearingDate) || undefined,
    asOfIso: str(ctx.task.input.asOfIso) || undefined,
    outputPath: str(ctx.task.input.outputPath) || undefined,
    taskId: ctx.task.id,
    agentId: ctx.task.agentId,
  });
  ctx.progress(1);
  return {
    ...res,
    verified: true,
    artifactVerification: {
      declared: 1,
      verified: 1,
      failures: [],
      allVerified: true,
      checkedAt: Date.now(),
    },
  };
};
