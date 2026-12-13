import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.hoisted(() => {
  process.env.CORTEX_AGENTS_STATE_DIR = '/tmp/cortex-custody-synth-test-state';
  process.env.CORTEX_REPO_ROOT = '/tmp/cortex-custody-synth-repo';
  process.env.OBSIDIAN_VAULT_PATH = '/tmp/cortex-custody-vault-test';
});

import { synthesizeCustodyTrialBrief, hearingDateSlug } from '../cortex-agents/custody-synthesizer';
import { AgentRuntime } from '../cortex-agents/runtime';
import { registerAgentWorkers } from '../cortex-agents/workers';

describe('custody-synthesizer — WISH-010 trial-ready evidence brief', () => {
  let tmpWs: string;

  beforeEach(() => {
    fs.rmSync('/tmp/cortex-custody-synth-test-state', { recursive: true, force: true });
    tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'custody-ws-'));
    fs.mkdirSync(path.join(tmpWs, 'master_custody_text'), { recursive: true });
    fs.mkdirSync(path.join(tmpWs, 'memory'), { recursive: true });
    fs.writeFileSync(path.join(tmpWs, 'master_custody_text', 'Temp_Order.txt'), 'Temporary Order sample text.');
    fs.writeFileSync(path.join(tmpWs, 'master_custody_text', 'KATELYN_THREAD.txt'), 'June 14 refusal sample.');

    fs.writeFileSync(
      path.join(tmpWs, 'PRETRIAL_CHECKLIST.md'),
      [
        '## Deadline',
        '| Obligation | Date | Source | Status | Days Remaining |',
        '|---|---|---|---|---|',
        '| Bench trial | 2027-02-22 | `memory/2026-11-30.md` [Source: memory/2026-11-30.md] | pending | 75 |',
        '| Discovery responses | 2027-01-XX | `DOCKET_SNAPSHOT.md` [UNVERIFIED] | pending | 44 |',
        '',
        '## Gaps / not verified',
        '- Exact day in January 2027 for discovery responses is unverified.',
      ].join('\n'),
    );

    fs.writeFileSync(
      path.join(tmpWs, 'GATEKEEPING_EVIDENCE_COMPILATION.md'),
      [
        '# GATEKEEPING EVIDENCE COMPILATION',
        '## ERA 1 — iMessage',
        "### 1. Father's Day denial — June 14, 2025",
        'Cited: `KATELYN_THREAD.txt` and missing `NONEXISTENT_EXHIBIT.pdf`.',
        '## Gaps / NOT VERIFIED',
        '- Pre-OFW phone call logs incomplete.',
      ].join('\n'),
    );

    fs.writeFileSync(
      path.join(tmpWs, 'WITNESS_EXAMINATION_OUTLINES.md'),
      [
        '# PART A — PETITIONER WITNESSES',
        '## WITNESS 1 — CATHERINE STRINGER (paternal grandmother) — **NO AFFIDAVIT ON FILE**',
        '### 1. WITNESS PROFILE',
        'Must interview and subpoena.',
        '# PART C — RESPONDENT WITNESSES',
        '## C-1. MARILISSE MARS — Respondent therapist',
        'Board complaint filed May 12, 2026.',
        '# GAPS / NOT VERIFIED',
        '- Dr. Lacy affidavit extract missing.',
      ].join('\n'),
    );

    fs.writeFileSync(
      path.join(tmpWs, 'HEARING_NOTEBOOK_FEB22_2027.md'),
      [
        '# HEARING NOTEBOOK — FEBRUARY 22, 2027',
        '## 1. CASE POSTURE',
        '- **Parenting time:** Temporary order still controls supervised schedule [Source: master_custody_text/Temp_Order.txt].',
        '## 2. DEADLINES LEDGER',
        '| Date | Obligation | Source |',
        '|---|---|---|',
        '| Jan 13, 2027 | Complete 40 CS hours | `memory/2026-11-30.md` |',
        '## 3. PENDING MOTIONS',
        '| Motion / item | Filed | Status | Source |',
        '|---|---|---|---|',
        '| Motion to Set Aside | 2026-03-24 | Pending clerk check | `DOCKET_SNAPSHOT.md` |',
        '## 7. GAPS / NOT VERIFIED',
        '- Written continuance order not yet entered.',
      ].join('\n'),
    );

    fs.writeFileSync(
      path.join(tmpWs, 'DOCKET_SNAPSHOT.md'),
      [
        '# DOCKET_SNAPSHOT',
        '**Georgia Court of Appeals — Docketed A26D0505** (2026-05-05).',
        '',
        '| Approx. date | Event | Repo |',
        '|---|---|---|',
        '| 2026-11-30 | Continuance granted to Feb 22 2027 | `memory/2026-11-30.md` |',
      ].join('\n'),
    );
    fs.writeFileSync(path.join(tmpWs, 'memory', '2026-11-30.md'), '# Nov 30 continuance notes\nNext hearing February 22, 2027.');
  });

  afterEach(() => {
    fs.rmSync(tmpWs, { recursive: true, force: true });
    fs.rmSync('/tmp/cortex-custody-synth-test-state', { recursive: true, force: true });
  });

  it('synthesizes TRIAL_BRIEF_<DATE>.md, verifies citations on disk, flags missing refs, and emits verdict log', async () => {
    expect(hearingDateSlug('2027-02-22')).toBe('FEB22_2027');
    const res = await synthesizeCustodyTrialBrief({
      workspace: tmpWs,
      hearingDate: '2027-02-22',
      asOfIso: '2026-12-09',
    });

    expect(res.ok).toBe(true);
    expect(fs.existsSync(res.outputPath)).toBe(true);
    expect(path.basename(res.outputPath)).toBe('TRIAL_BRIEF_FEB22_2027.md');
    expect(res.missingCoreDocs).toEqual([]);
    expect(res.deadlines.some((d) => d.dateStr === '2027-02-22' && d.daysRemaining === '75')).toBe(true);
    expect(res.refusalEvents).toHaveLength(1);
    expect(res.witnesses.length).toBeGreaterThanOrEqual(2);
    expect(res.citationAudit.missingRefs).toContain('NONEXISTENT_EXHIBIT.pdf');
    expect(res.consolidatedGaps.some((g) => g.includes('NONEXISTENT_EXHIBIT.pdf'))).toBe(true);
    expect(res.verdictLog.some((v) => v.gate === 'DiskArtifactGate' && v.verdict === 'PASS')).toBe(true);

    const md = fs.readFileSync(res.outputPath, 'utf8');
    expect(md).toContain('## 2. Consolidated Deadlines & Compliance Schedule');
    expect(md).toContain('## 7. Gaps / Not Verified — Required Section');
    expect(md).toContain('## 8. Auditable Verdict Log');
    expect(md).toContain('Motion to Set Aside');
  });

  it('handles missing core files gracefully without fabricating facts', async () => {
    fs.rmSync(path.join(tmpWs, 'PRETRIAL_CHECKLIST.md'));
    const res = await synthesizeCustodyTrialBrief({
      workspace: tmpWs,
      hearingDate: '2027-03-15',
      asOfIso: '2026-12-09',
    });
    expect(res.ok).toBe(true);
    expect(res.missingCoreDocs).toContain('PRETRIAL_CHECKLIST.md');
    expect(res.verdictLog.find((v) => v.gate === 'CorpusIngestion')?.verdict).toBe('WARN');
    expect(res.consolidatedGaps.some((g) => g.includes('PRETRIAL_CHECKLIST.md'))).toBe(true);
  });

  it('runs cleanly via AgentRuntime custody_synthesize task and passes universal completion gate', async () => {
    const rt = new AgentRuntime();
    registerAgentWorkers(rt);
    const outPath = path.join(tmpWs, 'RUNTIME_TRIAL_BRIEF.md');
    const { ok, task } = rt.submitTask('builder', 'custody_synthesize', 'Synthesize Feb 22 brief', {
      workspace: tmpWs,
      hearingDate: '2027-02-22',
      asOfIso: '2026-12-09',
      outputPath: outPath,
      noRetry: true,
    });
    expect(ok).toBe(true);
    await vi.waitFor(() => {
      expect(rt.snapshot().tasks.find((t) => t.id === task!.id)?.status).toBe('completed');
    }, { timeout: 5000 });
    expect(fs.existsSync(outPath)).toBe(true);
    expect(rt.getAgent('builder')?.tasksCompleted).toBe(1);
  });
});
