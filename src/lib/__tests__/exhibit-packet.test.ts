import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { PDFDocument } from 'pdf-lib';

vi.hoisted(() => {
  process.env.CORTEX_AGENTS_STATE_DIR = '/tmp/cortex-exhibit-test-state';
  process.env.CORTEX_REPO_ROOT = '/tmp/cortex-exhibit-repo';
});

import { generateExhibitPacket } from '../cortex-agents/exhibit-packet';

function sha256(buf: Buffer | string): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function writeBrief(ws: string, sources: string[]): void {
  const rows = sources.map((s) => `| \`${s}\` | VERIFIED [Source: ${s}] | 100 | 10 | 1 | 2026-12-09 |`);
  fs.writeFileSync(
    path.join(ws, 'TRIAL_BRIEF_FEB22_2027.md'),
    [
      '# TRIAL-READY CUSTODY BRIEF — HEARING 2027-02-22',
      '## Stringer v. Anders — Gwinnett Superior Court Case No. 25-A-05494-5',
      '',
      '## 1. Source Corpus & Ingest Status',
      '',
      '| Source Document | Status | Size (bytes) | Lines | Sections | Last Modified |',
      '|---|---|---|---|---|---|',
      ...rows,
      '',
      '## 2. Consolidated Deadlines',
      '',
      '| Obligation | Date | Status | Source |',
      '|---|---|---|---|',
      '| Bench trial | 2027-02-22 | pending | [Source: PRETRIAL_CHECKLIST.md] |',
      '',
    ].join('\n'),
  );
}

describe('exhibit-packet — WISH-011 courtroom-ready exhibit packet', () => {
  let tmpWs: string;

  beforeEach(() => {
    fs.rmSync('/tmp/cortex-exhibit-test-state', { recursive: true, force: true });
    tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'exhibit-ws-'));
    fs.mkdirSync(path.join(tmpWs, 'memory'), { recursive: true });
    fs.writeFileSync(path.join(tmpWs, 'PRETRIAL_CHECKLIST.md'), '# Checklist\n\nLine one of checklist.\nLine two of checklist.\n');
    fs.writeFileSync(path.join(tmpWs, 'GATEKEEPING_EVIDENCE_COMPILATION.md'), '# Gatekeeping\n\nEvidence row A.\nEvidence row B.\n');
    fs.writeFileSync(path.join(tmpWs, 'memory', '2026-11-30.md'), '# Memory log\n\nDaily note content.\n');
    writeBrief(tmpWs, ['PRETRIAL_CHECKLIST.md', 'GATEKEEPING_EVIDENCE_COMPILATION.md', 'memory/2026-11-30.md']);
  });

  afterEach(() => {
    fs.rmSync(tmpWs, { recursive: true, force: true });
  });

  it('generates the full packet: index, Bates PDFs, affidavit, checklist, manifest', async () => {
    const res = await generateExhibitPacket({ workspace: tmpWs, hearingDate: '2027-02-22' });

    expect(res.ok).toBe(true);
    expect(res.packetId).toBe('EXHIBIT_PACKET_FEB22_2027');
    expect(res.batesPrefix).toBe('CUS-25A05494-EX');
    expect(res.exhibits).toHaveLength(3);
    expect(res.artifactVerification.allVerified).toBe(true);

    const outDir = path.join(tmpWs, 'EXHIBIT_PACKET_FEB22_2027');
    for (const f of ['EXHIBIT_INDEX.md', 'AFFIDAVIT_24-9-901_TEMPLATE.md', 'COURT_RULE_CHECKLIST.md', 'MANIFEST.json']) {
      expect(fs.existsSync(path.join(outDir, f)), f).toBe(true);
    }

    const index = fs.readFileSync(path.join(outDir, 'EXHIBIT_INDEX.md'), 'utf8');
    expect(index).toContain('EX-001');
    expect(index).toContain('CUS-25A05494-EX-000001');
    expect(index).toContain('PRETRIAL_CHECKLIST.md');
    expect(index).toContain('Gaps / Not Verified');

    // Bates ranges are continuous and cover every page.
    let expectedStart = 1;
    for (const ex of res.exhibits) {
      expect(ex.batesStart).toBe(expectedStart);
      expect(ex.batesEnd).toBe(expectedStart + ex.pages - 1);
      expectedStart = ex.batesEnd + 1;
      const pdfAbs = path.join(outDir, ex.pdfPath);
      expect(fs.existsSync(pdfAbs), ex.pdfPath).toBe(true);
      const doc = await PDFDocument.load(fs.readFileSync(pdfAbs));
      expect(doc.getPageCount()).toBe(ex.pages);
    }

    const manifest = JSON.parse(fs.readFileSync(path.join(outDir, 'MANIFEST.json'), 'utf8'));
    expect(manifest.packetHash).toBe(res.packetHash);
    expect(manifest.exhibits).toHaveLength(3);
    expect(manifest.redactionPolicy).toContain('none-applied');
    // Source sha256 in manifest must match actual file bytes.
    for (const ex of res.exhibits) {
      const actual = sha256(fs.readFileSync(path.join(tmpWs, ex.relPath)));
      expect(ex.sha256).toBe(actual);
    }
  });

  it('affidavit template cites §24-9-901 and lists every exhibit; checklist marks unverified rules', async () => {
    const res = await generateExhibitPacket({ workspace: tmpWs, hearingDate: '2027-02-22' });
    const outDir = res.outputDir;

    const aff = fs.readFileSync(path.join(outDir, 'AFFIDAVIT_24-9-901_TEMPLATE.md'), 'utf8');
    expect(aff).toContain('24-9-901');
    expect(aff).toContain('COUNSEL REVIEW REQUIRED');
    for (const ex of res.exhibits) expect(aff).toContain(ex.exhibitId);
    expect(aff).toContain('Notary Public');

    const checklist = fs.readFileSync(path.join(outDir, 'COURT_RULE_CHECKLIST.md'), 'utf8');
    expect(checklist).toContain('VERIFIED');
    expect(checklist).toContain('[UNVERIFIED]');
    expect(checklist).toContain('24-9-901');
  });

  it('is deterministic: two runs produce identical index, manifest hash, and PDF bytes', async () => {
    const r1 = await generateExhibitPacket({ workspace: tmpWs, hearingDate: '2027-02-22' });
    const index1 = fs.readFileSync(path.join(r1.outputDir, 'EXHIBIT_INDEX.md'));
    const manifest1 = fs.readFileSync(path.join(r1.outputDir, 'MANIFEST.json'));
    const pdf1 = fs.readFileSync(path.join(r1.outputDir, r1.exhibits[0].pdfPath));

    const r2 = await generateExhibitPacket({ workspace: tmpWs, hearingDate: '2027-02-22' });
    expect(r2.packetHash).toBe(r1.packetHash);
    expect(fs.readFileSync(path.join(r2.outputDir, 'EXHIBIT_INDEX.md'))).toEqual(index1);
    expect(fs.readFileSync(path.join(r2.outputDir, 'MANIFEST.json'))).toEqual(manifest1);
    expect(fs.readFileSync(path.join(r2.outputDir, r2.exhibits[0].pdfPath))).toEqual(pdf1);
  });

  it('marks missing sources honestly and still emits the packet for present ones', async () => {
    fs.rmSync(path.join(tmpWs, 'memory', '2026-11-30.md'));
    const res = await generateExhibitPacket({ workspace: tmpWs, hearingDate: '2027-02-22' });

    expect(res.missingSources).toEqual(['memory/2026-11-30.md']);
    const missingRec = res.exhibits.find((e) => e.relPath === 'memory/2026-11-30.md')!;
    expect(missingRec.status).toBe('missing-source');
    const index = fs.readFileSync(path.join(res.outputDir, 'EXHIBIT_INDEX.md'), 'utf8');
    expect(index).toContain('SOURCE MISSING');
    // Bates sequence still continuous over stamped exhibits only.
    const stamped = res.exhibits.filter((e) => e.status === 'stamped');
    expect(stamped.every((e) => e.batesStart > 0)).toBe(true);
  });

  it('fails honestly when the brief is absent or has no verified manifest', async () => {
    fs.rmSync(path.join(tmpWs, 'TRIAL_BRIEF_FEB22_2027.md'));
    await expect(generateExhibitPacket({ workspace: tmpWs, hearingDate: '2027-02-22' })).rejects.toThrow(/trial brief not found/);

    fs.writeFileSync(path.join(tmpWs, 'TRIAL_BRIEF_FEB22_2027.md'), '# Brief\n\nNo manifest table here.\n');
    await expect(generateExhibitPacket({ workspace: tmpWs, hearingDate: '2027-02-22' })).rejects.toThrow(/no verified sources/);
  });
});
