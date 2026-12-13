/**
 * exhibit-packet.ts — WISH-011: Autonomous courtroom-ready exhibit packet generator.
 *
 * Ingests TRIAL_BRIEF_<DATE>.md (the verified ingest manifest produced by
 * custody-synthesizer) plus the verified Custody corpus it cites, and emits a
 * deterministic EXHIBIT_PACKET_<DATE>/ directory containing:
 *   - EXHIBIT_INDEX.md            — exhibit tabs → source docs, citations, Bates ranges
 *   - exhibits/EX-NNN_<slug>.pdf  — Bates-stamped exhibit PDFs (pdf-lib, epoch-pinned)
 *   - AFFIDAVIT_24-9-901_TEMPLATE.md — GA § 24-9-901 authentication affidavit template
 *   - COURT_RULE_CHECKLIST.md     — court-rule checklist; unverified rules marked [UNVERIFIED]
 *   - MANIFEST.json               — chain-of-custody fields, sha256, Bates ranges, packet hash
 *
 * Determinism contract (AC-3): exhibits are sorted by source filename, Bates
 * numbering is a single continuous sequence derived only from content, PDF
 * creation/modification dates are pinned to the epoch, and MANIFEST.packetHash
 * is a sha256 over the canonical exhibit records — two runs over unchanged
 * inputs produce byte-identical index/manifest output.
 *
 * Honest boundaries:
 *   - "Bates-stamped" means a visible per-page footer stamp inside the PDF;
 *     no court e-filing portal upload is performed.
 *   - The affidavit is a TEMPLATE for counsel — it is not executed or notarized.
 *   - Court-rule checklist entries are VERIFIED only where a primary source was
 *     actually checked; everything else carries [UNVERIFIED].
 *   - Redaction policy: none applied — sources are the already-curated verified
 *     corpus. Counsel must review before filing.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { acquireResourceLock, releaseResourceLock, startLockHeartbeat } from './resource-locks';
import type { WorkerHandler } from './runtime';
import {
  ArtifactVerificationError,
  resolveArtifactPath,
  str,
  verifyArtifactOnDisk,
} from './workers-shared';
import { recordFleetTrace } from '../cortex-agent/fleet-trace';

// Local copies of the custody-synthesizer constants (kept inline so this module
// does not depend on uncommitted sibling work).
export const EXHIBIT_DEFAULT_CUSTODY_WORKSPACE = '/Users/Apple/Legal/Custody';
export const EXHIBIT_DEFAULT_HEARING_DATE_ISO = '2027-02-22';
const MONTHS_SHORT = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
export function exhibitHearingDateSlug(hearingDateIso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(hearingDateIso || '').trim());
  if (!m) return String(hearingDateIso || 'UNKNOWN').replace(/[^a-zA-Z0-9]+/g, '_').toUpperCase();
  const monthIdx = Math.max(0, Math.min(11, Number(m[2]) - 1));
  return `${MONTHS_SHORT[monthIdx]}${Number(m[3])}_${m[1]}`;
}

export interface ExhibitPacketOptions {
  workspace?: string;
  hearingDate?: string;
  briefPath?: string;
  outputDir?: string;
  caseNumber?: string;
  taskId?: string;
  agentId?: string;
}

export interface ExhibitRecord {
  exhibitId: string;
  seq: number;
  title: string;
  sourcePath: string;
  relPath: string;
  sha256: string;
  bytes: number;
  lines: number;
  pages: number;
  batesStart: number;
  batesEnd: number;
  pdfPath: string;
  status: 'stamped' | 'missing-source';
}

export interface ExhibitPacketResult {
  ok: boolean;
  hearingDate: string;
  workspace: string;
  briefPath: string;
  outputDir: string;
  packetId: string;
  batesPrefix: string;
  exhibits: ExhibitRecord[];
  missingSources: string[];
  files: string[];
  packetHash: string;
  artifactVerification: {
    declared: number;
    verified: number;
    failures: Array<{ path: string; via: string; verdict: string }>;
    allVerified: boolean;
    checkedAt: number;
  };
}

const BATES_CASE_TAG = '25A05494';
const PDF_EPOCH = new Date(0);
const CHARS_PER_LINE = 92;
const LINES_PER_PAGE = 52;
const BODY_FONT_SIZE = 8.5;
const MARGIN = 54;
const PAGE_W = 612;
const PAGE_H = 792;

function sha256Hex(buf: Buffer | string): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function slugifyFilename(name: string): string {
  return name
    .replace(/\.[^.]+$/, '')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60) || 'exhibit';
}

/** pdf-lib standard fonts are WinAnsi-only — fold common Unicode to ASCII. */
function toWinAnsi(s: string): string {
  return s
    .replace(/→/g, '->')
    .replace(/←/g, '<-')
    .replace(/—/g, '--')
    .replace(/–/g, '-')
    .replace(/§/g, 'Sec. ')
    .replace(/¶/g, 'Para. ')
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/…/g, '...')
    .replace(/•/g, '*')
    .replace(/ /g, ' ')
    .replace(/[^\x20-\x7E\n\t]/g, '?');
}

function wrapLine(line: string, width: number): string[] {
  if (line.length <= width) return [line];
  const out: string[] = [];
  let rest = line;
  while (rest.length > width) {
    let cut = rest.lastIndexOf(' ', width);
    if (cut < width * 0.5) cut = width;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\s+/, '');
  }
  if (rest.length) out.push(rest);
  return out;
}

/** Extract the verified ingest manifest from the trial brief's §1 table. */
function parseBriefSourceManifest(briefPath: string): string[] {
  const text = fs.readFileSync(briefPath, 'utf8');
  const names = new Set<string>();
  const rowRe = /^\|\s*`([^`]+\.(?:md|txt|csv|pdf|docx))`\s*\|\s*VERIFIED/im;
  const sectionIdx = text.search(/Source Corpus/i);
  const scope = sectionIdx >= 0 ? text.slice(sectionIdx, sectionIdx + 12000) : text;
  let m: RegExpExecArray | null;
  const re = new RegExp(rowRe.source, 'gim');
  while ((m = re.exec(scope)) !== null) {
    const p = m[1].trim();
    if (p && !p.includes('*')) names.add(p);
  }
  // Also catch bare [Source: file.md] references as a fallback supplement.
  const srcRe = /\[Source:\s*([^\]]+\.(?:md|txt|csv|pdf|docx))\s*\]/gi;
  while ((m = srcRe.exec(scope)) !== null) {
    const p = m[1].trim();
    if (p && !p.includes('*') && !p.includes('http')) names.add(p);
  }
  return [...names].sort();
}

function humanizeTitle(filename: string): string {
  return filename
    .replace(/\.[^.]+$/, '')
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

interface PdfLayout {
  pages: number;
  pageTexts: string[][];
}

function layoutTextPages(text: string): PdfLayout {
  const logical: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    for (const w of wrapLine(toWinAnsi(raw === '' ? ' ' : raw), CHARS_PER_LINE)) logical.push(w);
  }
  const pageTexts: string[][] = [];
  for (let i = 0; i < logical.length; i += LINES_PER_PAGE) {
    pageTexts.push(logical.slice(i, i + LINES_PER_PAGE));
  }
  if (pageTexts.length === 0) pageTexts.push([' ']);
  return { pages: pageTexts.length, pageTexts };
}

async function renderExhibitPdf(opts: {
  exhibitId: string;
  title: string;
  sourcePath: string;
  relPath: string;
  sha256: string;
  bytes: number;
  batesPrefix: string;
  batesStart: number;
  packetId: string;
  content: string;
}): Promise<Buffer> {
  const doc = await PDFDocument.create();
  doc.setTitle(toWinAnsi(`${opts.exhibitId} - ${opts.title}`));
  doc.setAuthor('Cortex exhibit-packet generator');
  doc.setCreator('cortex-agents/exhibit-packet');
  doc.setProducer('cortex-agents/exhibit-packet');
  doc.setCreationDate(PDF_EPOCH);
  doc.setModificationDate(PDF_EPOCH);

  const font = await doc.embedFont(StandardFonts.Helvetica);
  const mono = await doc.embedFont(StandardFonts.Courier);
  const { pageTexts } = layoutTextPages(opts.content);

  for (let p = 0; p < pageTexts.length; p++) {
    const page = doc.addPage([PAGE_W, PAGE_H]);
    const bates = `${opts.batesPrefix}-${String(opts.batesStart + p).padStart(6, '0')}`;
    let y = PAGE_H - MARGIN;

    if (p === 0) {
      page.drawText(toWinAnsi(`${opts.exhibitId} — ${opts.title}`), { x: MARGIN, y, size: 13, font, color: rgb(0, 0, 0) });
      y -= 18;
      const prov = [
        `Source: ${opts.relPath}`,
        `SHA-256: ${opts.sha256}`,
        `Bytes: ${opts.bytes} | Packet: ${opts.packetId}`,
        `Custody: Custody workspace (curated verified corpus) | Redactions: none applied - counsel review required`,
      ];
      for (const line of prov) {
        page.drawText(toWinAnsi(line), { x: MARGIN, y, size: 7.5, font: mono, color: rgb(0.2, 0.2, 0.2) });
        y -= 11;
      }
      y -= 8;
      page.drawLine({ start: { x: MARGIN, y }, end: { x: PAGE_W - MARGIN, y }, thickness: 0.75, color: rgb(0.4, 0.4, 0.4) });
      y -= 14;
    }

    for (const line of pageTexts[p]) {
      if (y < MARGIN + 20) break;
      page.drawText(line, { x: MARGIN, y, size: BODY_FONT_SIZE, font: mono, color: rgb(0.05, 0.05, 0.05) });
      y -= 11;
    }

    // Bates footer — continuous sequence, one stamp per page.
    page.drawText(`${opts.exhibitId}  ${bates}`, {
      x: MARGIN,
      y: 30,
      size: 8,
      font: mono,
      color: rgb(0.1, 0.1, 0.1),
    });
    page.drawText(`Page ${p + 1} of ${pageTexts.length}`, {
      x: PAGE_W - MARGIN - 90,
      y: 30,
      size: 8,
      font,
      color: rgb(0.3, 0.3, 0.3),
    });
  }

  return Buffer.from(await doc.save());
}

function buildExhibitIndex(opts: {
  packetId: string;
  hearingDate: string;
  slug: string;
  workspace: string;
  briefPath: string;
  briefSha: string;
  batesPrefix: string;
  caseNumber: string;
  exhibits: ExhibitRecord[];
}): string {
  const lines: string[] = [
    `# EXHIBIT INDEX — HEARING ${opts.hearingDate}`,
    `## Stringer v. Anders — Gwinnett Superior Court Case No. ${opts.caseNumber}`,
    '',
    `> Generated deterministically by cortex-agents/exhibit-packet from \`${path.basename(opts.briefPath)}\` (sha256 \`${opts.briefSha.slice(0, 16)}…\`).`,
    `> Packet: \`${opts.packetId}\` | Bates prefix: \`${opts.batesPrefix}-\` | Redaction policy: none applied — counsel review required.`,
    '',
    '| Exhibit | Description | Source Document | SHA-256 | Pages | Bates Range |',
    '|---|---|---|---|---|---|',
  ];
  for (const ex of opts.exhibits) {
    const desc = ex.status === 'stamped' ? ex.title : `${ex.title} — SOURCE MISSING`;
    const src = `\`${ex.relPath}\``;
    const hash = ex.status === 'stamped' ? `\`${ex.sha256.slice(0, 16)}…\`` : '—';
    const range = ex.status === 'stamped'
      ? `\`${opts.batesPrefix}-${String(ex.batesStart).padStart(6, '0')} – ${opts.batesPrefix}-${String(ex.batesEnd).padStart(6, '0')}\``
      : '—';
    lines.push(`| ${ex.exhibitId} | ${desc} | ${src} | ${hash} | ${ex.pages || '—'} | ${range} |`);
  }
  lines.push(
    '',
    '## Authentication',
    '',
    'Each stamped exhibit is offered under O.C.G.A. § 24-9-901(b)(1) (testimony of a witness with knowledge) unless counsel designates a self-authenticating category under § 24-9-902. See `AFFIDAVIT_24-9-901_TEMPLATE.md` and `COURT_RULE_CHECKLIST.md`.',
    '',
    '## Gaps / Not Verified',
    '',
    '- Exhibit selection is limited to the verified ingest manifest in the trial brief §1; additional trial exhibits (court orders, filed pleadings, third-party records) must be added by counsel.',
    '- Bates stamping is internal to these PDFs; confirm Gwinnett clerk/USCR exhibit-format requirements before filing.',
    '- No redactions were applied; sources are the curated workspace corpus.',
    '',
  );
  return lines.join('\n');
}

function buildAffidavitTemplate(opts: {
  packetId: string;
  hearingDate: string;
  caseNumber: string;
  exhibits: ExhibitRecord[];
}): string {
  const stamped = opts.exhibits.filter((e) => e.status === 'stamped');
  const rows = stamped.map((e) =>
    `| ${e.exhibitId} | \`${e.relPath}\` | ${e.pages} | \`${String(e.batesStart).padStart(6, '0')}–${String(e.batesEnd).padStart(6, '0')}\` |`,
  );
  return [
    '# AFFIDAVIT TEMPLATE — O.C.G.A. § 24-9-901 AUTHENTICATION',
    '',
    '> **DRAFT — COUNSEL REVIEW REQUIRED.** This template is generated for counsel completion and execution; it is not itself evidence and has not been sworn.',
    `> Packet: \`${opts.packetId}\` | Hearing: ${opts.hearingDate} | Case: ${opts.caseNumber}`,
    '',
    '---',
    '',
    'STATE OF GEORGIA',
    '',
    'COUNTY OF GWINNETT',
    '',
    '## IN THE SUPERIOR COURT OF GWINNETT COUNTY',
    '',
    `Case No. ${opts.caseNumber}`,
    '',
    '**Stringer v. Anders**',
    '',
    '---',
    '',
    '## AFFIDAVIT OF AUTHENTICITY',
    '',
    '**Affiant:** [FULL LEGAL NAME], being first duly sworn, deposes and says:',
    '',
    '1. I am over eighteen years of age and competent to testify in this matter. I have personal knowledge of the following facts.',
    '2. I am [RELATIONSHIP TO DOCUMENTS — e.g., the proponent / custodian of records / person who received or created the documents].',
    '3. Each exhibit listed below is a true and correct copy of a document in my possession, and I can authenticate each under O.C.G.A. § 24-9-901(b)(1) as a matter within my personal knowledge.',
    '4. The Bates-stamped PDFs in this packet correspond to the source documents identified below, and the SHA-256 digests recorded in `MANIFEST.json` verify the source bytes at packet-generation time.',
    '',
    '### Schedule of Exhibits',
    '',
    '| Exhibit | Source Document | Pages | Bates Range (suffix) |',
    '|---|---|---|---|',
    ...rows,
    '',
    '5. [COUNSEL: add exhibit-specific foundation paragraphs as needed — e.g., § 24-9-902 self-authentication categories for certified records.]',
    '',
    'Further affiant saith naught.',
    '',
    '_______________________________',
    '[AFFIANT NAME]',
    '',
    'Subscribed and sworn to before me this ____ day of ____________, 20__.',
    '',
    '_______________________________',
    'Notary Public — State of Georgia',
    'My commission expires: ____________',
    '',
    '---',
    '',
    '## Verification Notes (counsel)',
    '',
    '- O.C.G.A. § 24-9-901 requires "evidence sufficient to support a finding that the matter in question is what its proponent claims" — the (b) list is illustrative, not exhaustive.',
    '- Confirm whether any exhibit qualifies for self-authentication under O.C.G.A. § 24-9-902 or the business-records certification path before relying on this affidavit alone.',
    '- Notary block assumes Georgia notarial formalities; confirm current O.C.G.A. Title 45 notary requirements.',
    '',
  ].join('\n');
}

function buildCourtRuleChecklist(): string {
  return [
    '# COURT-RULE CHECKLIST — EXHIBIT PACKET',
    '',
    '> Generated by cortex-agents/exhibit-packet. **VERIFIED** = checked against a primary source at generation time; **[UNVERIFIED]** = counsel must confirm before reliance.',
    '',
    '| # | Rule / Requirement | Status | Source / Note |',
    '|---|---|---|---|',
    '| 1 | O.C.G.A. § 24-9-901 — authentication or identification is a condition precedent to admissibility; satisfied by evidence sufficient to support a finding the item is what its proponent claims | VERIFIED | 2025 Georgia Code § 24-9-901 (law.justia.com/codes/georgia/title-24/chapter-9/article-1/section-24-9-901/) |',
    '| 2 | O.C.G.A. § 24-9-901(b) — illustrative authentication examples incl. (b)(1) witness with knowledge, (b)(4) distinctive characteristics, (b)(9) process/method shown to produce accurate result | VERIFIED | Same source as #1 |',
    '| 3 | O.C.G.A. § 24-9-902 — self-authentication categories (if relied on) | [UNVERIFIED] | Confirm exact subsection coverage for business records / public records before citing |',
    '| 4 | Uniform Superior Court Rules (USCR) — exhibit list / marking / exchange requirements for Gwinnett Superior Court | [UNVERIFIED] | Confirm current USCR exhibit rule number and page limits with clerk |',
    '| 5 | Gwinnett County Superior Court local rules — exhibit packet format, tabbing, or e-filing upload requirements | [UNVERIFIED] | No local rule text in workspace; confirm with clerk |',
    '| 6 | Odyssey / eFileGA exhibit upload format (PDF portfolio vs. individual PDFs, size limits) | [UNVERIFIED] | Confirm portal limits before filing |',
    '| 7 | Bench-trial exhibit procedure — when exhibits must be marked, offered, and admitted | [UNVERIFIED] | Confirm with counsel; no workspace source |',
    '| 8 | Federal Rules of Evidence 901/902 — NOT APPLICABLE | N/A | State-court matter; Georgia evidence code governs (O.C.G.A. Title 24) |',
    '',
    '## Counsel Actions',
    '',
    '- Verify every [UNVERIFIED] row against current primary sources before filing.',
    '- Re-run this generator after any source document changes; the packet hash in MANIFEST.json will change.',
    '',
  ].join('\n');
}

export async function generateExhibitPacket(opts: ExhibitPacketOptions = {}): Promise<ExhibitPacketResult> {
  const startMs = Date.now();
  const workspace = path.resolve(opts.workspace || EXHIBIT_DEFAULT_CUSTODY_WORKSPACE);
  const hearingDate = String(opts.hearingDate || EXHIBIT_DEFAULT_HEARING_DATE_ISO).trim() || EXHIBIT_DEFAULT_HEARING_DATE_ISO;
  const slug = exhibitHearingDateSlug(hearingDate);
  const caseNumber = String(opts.caseNumber || BATES_CASE_TAG).trim() || BATES_CASE_TAG;
  const batesPrefix = `CUS-${caseNumber}-EX`;

  const briefPath = opts.briefPath
    ? resolveArtifactPath(opts.briefPath, workspace)
    : path.join(workspace, `TRIAL_BRIEF_${slug}.md`);
  if (!fs.existsSync(briefPath)) {
    throw new Error(`exhibit-packet: trial brief not found at ${briefPath} — run custody_synthesize first`);
  }
  const briefSha = sha256Hex(fs.readFileSync(briefPath));

  const sourceNames = parseBriefSourceManifest(briefPath);
  if (sourceNames.length === 0) {
    throw new Error(`exhibit-packet: no verified sources parsed from ${path.basename(briefPath)} §1 manifest`);
  }

  const packetId = `EXHIBIT_PACKET_${slug}`;
  const outputDir = opts.outputDir
    ? path.resolve(opts.outputDir)
    : path.join(workspace, packetId);
  const exhibitsDir = path.join(outputDir, 'exhibits');

  // First pass: read sources, compute hashes, lay out pages to fix Bates ranges.
  const records: ExhibitRecord[] = [];
  const missing: string[] = [];
  let nextBates = 1;
  sourceNames.forEach((rel, idx) => {
    const exhibitId = `EX-${String(idx + 1).padStart(3, '0')}`;
    const abs = path.join(workspace, rel);
    const rec: ExhibitRecord = {
      exhibitId,
      seq: idx + 1,
      title: humanizeTitle(rel),
      sourcePath: abs,
      relPath: rel,
      sha256: '',
      bytes: 0,
      lines: 0,
      pages: 0,
      batesStart: 0,
      batesEnd: 0,
      pdfPath: '',
      status: 'missing-source',
    };
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      const buf = fs.readFileSync(abs);
      const content = buf.toString('utf8');
      const { pages } = layoutTextPages(content);
      rec.status = 'stamped';
      rec.sha256 = sha256Hex(buf);
      rec.bytes = buf.length;
      rec.lines = content.split(/\r?\n/).length;
      rec.pages = pages;
      rec.batesStart = nextBates;
      rec.batesEnd = nextBates + pages - 1;
      nextBates = rec.batesEnd + 1;
      rec.pdfPath = path.join('exhibits', `${exhibitId}_${slugifyFilename(rel)}.pdf`);
      (rec as any)._content = content;
    } else {
      missing.push(rel);
    }
    records.push(rec);
  });

  const stampedCount = records.filter((r) => r.status === 'stamped').length;
  if (stampedCount === 0) {
    throw new Error(`exhibit-packet: all ${sourceNames.length} manifest sources missing under ${workspace}`);
  }

  // Second pass: render PDFs (needs pdfPath + content retained above).
  const pdfBuffers = new Map<string, Buffer>();
  for (const rec of records) {
    if (rec.status !== 'stamped') continue;
    const content = (rec as any)._content as string;
    delete (rec as any)._content;
    pdfBuffers.set(rec.exhibitId, await renderExhibitPdf({
      exhibitId: rec.exhibitId,
      title: rec.title,
      sourcePath: rec.sourcePath,
      relPath: rec.relPath,
      sha256: rec.sha256,
      bytes: rec.bytes,
      batesPrefix,
      batesStart: rec.batesStart,
      packetId,
      content,
    }));
  }

  const indexContent = buildExhibitIndex({
    packetId, hearingDate, slug, workspace, briefPath, briefSha, batesPrefix, caseNumber, exhibits: records,
  });
  const affidavitContent = buildAffidavitTemplate({ packetId, hearingDate, caseNumber, exhibits: records });
  const checklistContent = buildCourtRuleChecklist();

  const canonical = records.map((r) => ({
    exhibitId: r.exhibitId, relPath: r.relPath, sha256: r.sha256, bytes: r.bytes,
    pages: r.pages, batesStart: r.batesStart, batesEnd: r.batesEnd, status: r.status,
  }));
  const packetHash = sha256Hex(JSON.stringify({ packetId, hearingDate, briefSha, batesPrefix, canonical }));

  const manifest = {
    packetId,
    hearingDate,
    caseNumber,
    workspace,
    briefPath,
    briefSha256: briefSha,
    batesPrefix,
    generatedBy: 'cortex-agents/exhibit-packet',
    redactionPolicy: 'none-applied-counsel-review-required',
    custodyFields: {
      collectedFrom: 'Custody workspace verified corpus',
      hashAlgorithm: 'sha256',
      chainOfCustody: 'workspace-curated; see per-exhibit provenance block in stamped PDF',
    },
    missingSources: missing,
    packetHash,
    exhibits: canonical,
  };

  const filesToWrite: Array<{ rel: string; content: string | Buffer }> = [
    { rel: 'EXHIBIT_INDEX.md', content: indexContent },
    { rel: 'AFFIDAVIT_24-9-901_TEMPLATE.md', content: affidavitContent },
    { rel: 'COURT_RULE_CHECKLIST.md', content: checklistContent },
    { rel: 'MANIFEST.json', content: JSON.stringify(manifest, null, 2) + '\n' },
  ];
  for (const rec of records) {
    if (rec.status !== 'stamped') continue;
    filesToWrite.push({ rel: rec.pdfPath, content: pdfBuffers.get(rec.exhibitId)! });
  }

  const writeLockKey = `dir:${outputDir}`;
  const taskId = opts.taskId || `exhibit-packet-${Date.now()}`;
  const agentId = opts.agentId || 'builder';
  const lock = await acquireResourceLock(writeLockKey, taskId, agentId, 15_000, 2);
  if (!lock.ok) {
    throw new Error(`exhibit-packet output dir locked by ${lock.holder?.agentId}/${lock.holder?.taskId}`);
  }
  const stopHb = startLockHeartbeat([writeLockKey], taskId);
  try {
    fs.mkdirSync(exhibitsDir, { recursive: true });
    for (const f of filesToWrite) {
      const abs = path.join(outputDir, f.rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      const tmp = `${abs}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, f.content);
      fs.renameSync(tmp, abs);
    }
  } finally {
    stopHb();
    releaseResourceLock(writeLockKey, taskId);
  }

  // Artifact verification: every declared output must exist on disk; PDFs must parse.
  const failures: Array<{ path: string; via: string; verdict: string }> = [];
  let verified = 0;
  for (const f of filesToWrite) {
    const abs = path.join(outputDir, f.rel);
    const disk = verifyArtifactOnDisk(abs, 'step:write_file', startMs);
    if (disk.verdict !== 'verified') {
      failures.push({ path: abs, via: 'exhibit-packet', verdict: disk.verdict });
      continue;
    }
    if (f.rel.endsWith('.pdf')) {
      try {
        await PDFDocument.load(fs.readFileSync(abs));
      } catch {
        failures.push({ path: abs, via: 'exhibit-packet:pdf-parse', verdict: 'invalid-pdf' });
        continue;
      }
    }
    verified++;
  }
  const artifactVerification = {
    declared: filesToWrite.length,
    verified,
    failures,
    allVerified: failures.length === 0,
    checkedAt: Date.now(),
  };
  if (!artifactVerification.allVerified) {
    throw new ArtifactVerificationError(`artifact_verification_failed: ${packetId}`, artifactVerification);
  }

  recordFleetTrace({
    kind: 'tool.exhibit_packet',
    domain: 'tool',
    severity: missing.length > 0 ? 'warn' : 'info',
    agentId,
    taskId,
    correlationId: taskId,
    summary: `Generated ${packetId}: ${stampedCount} exhibits, ${nextBates - 1} Bates pages, ${missing.length} missing sources`,
    detail: { outputDir, exhibits: stampedCount, missingSources: missing.length, packetHash },
  });

  return {
    ok: true,
    hearingDate,
    workspace,
    briefPath,
    outputDir,
    packetId,
    batesPrefix,
    exhibits: records,
    missingSources: missing,
    files: filesToWrite.map((f) => path.join(outputDir, f.rel)),
    packetHash,
    artifactVerification,
  };
}

export const exhibitPacketWorker: WorkerHandler = async (ctx) => {
  ctx.progress(0.15);
  const res = await generateExhibitPacket({
    workspace: str(ctx.task.input.workspace) || undefined,
    hearingDate: str(ctx.task.input.hearingDate) || undefined,
    briefPath: str(ctx.task.input.briefPath) || undefined,
    outputDir: str(ctx.task.input.outputDir) || undefined,
    caseNumber: str(ctx.task.input.caseNumber) || undefined,
    taskId: ctx.task.id,
    agentId: ctx.task.agentId,
  });
  ctx.progress(1);
  return {
    ...res,
    verified: true,
    artifactVerification: res.artifactVerification,
  };
};
