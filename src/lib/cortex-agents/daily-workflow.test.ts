import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  compileDailyMission,
  loadDailyMission,
  getAutonomousShiftWindow,
  runShiftCycle,
  localDayKey,
} from './daily-mission';
import {
  extractPdfText,
  triageSignalToGoalAndPlan,
} from './signal-triage';
import { compileEveningPresentation, loadEveningPresentation } from './evening-presentation';
import { loadMission } from './mission';
import { getPlan, resetPlansCacheForTests } from './plan';
import { fireEventRoutines } from './event-routines';
import { composeBrief, type BriefData } from '../cortex-morning-brief';
import { getCortexGoals, type LifeGoal } from '../cortex-goals';
import { AgentRuntime } from './runtime';
import { listStrategyProposals } from './strategy-proposals';

function buildMinimalPdfBuffer(textLine: string): Buffer {
  const escaped = textLine.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  const streamContent = `BT\n/F1 12 Tf\n72 720 Td\n(${escaped}) Tj\nET\n`;
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    `4 0 obj\n<< /Length ${Buffer.byteLength(streamContent, 'utf8')} >>\nstream\n${streamContent}endstream\nendobj\n`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += obj;
  }
  const xrefPos = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(pdf, 'utf8');
}

describe('Daily Goal Compiler, Motion Triage & 6:30 PM Presentation', () => {
  let tmpStateDir: string;
  let tmpRepoDir: string;
  const origStateDir = process.env.CORTEX_AGENTS_STATE_DIR;
  const origShift = process.env.CORTEX_WORK_SHIFT;
  const origRepos = process.env.CORTEX_PRESENTATION_REPOS;

  beforeEach(() => {
    tmpStateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-daily-test-'));
    tmpRepoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-repo-test-'));
    process.env.CORTEX_AGENTS_STATE_DIR = tmpStateDir;
    delete process.env.CORTEX_WORK_SHIFT;
    process.env.CORTEX_PRESENTATION_REPOS = tmpRepoDir;
    resetPlansCacheForTests();
    getCortexGoals().clear();
  });

  afterEach(() => {
    resetPlansCacheForTests();
    getCortexGoals().clear();
    if (origStateDir !== undefined) process.env.CORTEX_AGENTS_STATE_DIR = origStateDir;
    else delete process.env.CORTEX_AGENTS_STATE_DIR;
    if (origShift !== undefined) process.env.CORTEX_WORK_SHIFT = origShift;
    else delete process.env.CORTEX_WORK_SHIFT;
    if (origRepos !== undefined) process.env.CORTEX_PRESENTATION_REPOS = origRepos;
    else delete process.env.CORTEX_PRESENTATION_REPOS;
    fs.rmSync(tmpStateDir, { recursive: true, force: true });
    fs.rmSync(tmpRepoDir, { recursive: true, force: true });
  });

  it('compiles a Daily North-Star Goal prioritizing untracked/dormant goals with executable DAG + rationale', async () => {
    const now = new Date('2026-12-05T08:05:00').getTime();
    const dormantGoal: LifeGoal = {
      id: 'goal-untracked-1',
      title: 'Launch Mobile Detailing Enterprise Booking Funnel',
      horizon: 'quarter',
      status: 'active',
      declaredAt: now - 14 * 86_400_000,
      signals: [], // explicitly untracked / zero drift signals!
      history: [],
    };
    const mission = await compileDailyMission({
      now,
      force: true,
      lifeGoals: [dormantGoal],
    });

    expect(mission.dayKey).toBe(localDayKey(now));
    expect(mission.parentGoalId).toBe(dormantGoal.id);
    expect(mission.trackedByDrift).toBe(false);
    expect(mission.rationale).toContain('untracked');
    expect(mission.tasks.length).toBeGreaterThanOrEqual(4);
    expect(mission.planId).toBeTruthy();

    const persisted = loadDailyMission(mission.dayKey);
    expect(persisted?.dailyGoalId).toBe(mission.dailyGoalId);

    const plan = getPlan(mission.planId!);
    expect(plan).toBeTruthy();
    expect(plan!.items.length).toBeGreaterThanOrEqual(4);
    expect(plan!.items[0].input).toHaveProperty('contextPassport');
  });

  it('renders Daily Goal & Execution Plan inside composeBrief when populated', () => {
    const briefData: BriefData = {
      dayKey: '2026-12-05',
      longDate: 'Saturday, December 5',
      greeting: 'Good morning, Chief.',
      decisions: [],
      dailyMission: {
        dailyGoalTitle: 'Advance Mobile Detailing Booking Funnel',
        parentGoalTitle: 'Launch Mobile Detailing Enterprise',
        trackedByDrift: false,
        rationale: 'Selected neglected untracked goal + live competitive benchmark.',
        shiftWindow: '8-18 (autonomous daytime) · Freeze for 6:30 PM deck at 18:00',
        tasks: [
          {
            agentId: 'scout',
            title: 'Research top enterprise booking funnels',
            why: 'Identify highest-converting checkout UX',
            autonomy: 'tier1-autonomous',
            dependsOn: [],
          },
          {
            agentId: 'builder',
            title: 'Implement checkout flow improvements',
            why: 'Apply researched patterns locally',
            autonomy: 'tier1-autonomous',
            dependsOn: ['step-research'],
          },
        ],
        subGoals: [{ title: 'Respond to Trant: Motion to Compel', source: 'email:Attorney Trant' }],
      },
      events: [],
      stats: { completed: 3, verified: 3, failed: 0, failedTitles: [] },
      watchItems: [],
      personalEvents: [],
      radarHits: [],
      prepStatus: { ready: 1, pending: 0, titles: [] },
      pendingProposalCount: 1,
      coverage: [{ source: 'daily-mission', ok: true }],
      generatedAt: Date.now(),
    };

    const composed = composeBrief(briefData);
    expect(composed.sections.some((s) => s.key === 'daily')).toBe(true);
    expect(composed.phoneText).toContain("TODAY'S DAILY GOAL & EXECUTION PLAN");
    expect(composed.phoneText).toContain('Advance Mobile Detailing Booking Funnel');
    expect(composed.phoneText).toContain('Respond to Trant');
    expect(composed.printHtml).toContain("TODAY'S DAILY GOAL &amp; EXECUTION PLAN");
  });

  it('enforces 8 AM - 6 PM autonomous shift phases and allows 24x7 override', async () => {
    const t0750 = new Date('2026-12-05T07:50:00').getTime();
    const t0930 = new Date('2026-12-05T09:30:00').getTime();
    const t1815 = new Date('2026-12-05T18:15:00').getTime();
    const t2230 = new Date('2026-12-05T22:30:00').getTime();

    expect(getAutonomousShiftWindow(t0750).phase).toBe('pre_shift_compile');
    expect(getAutonomousShiftWindow(t0930).phase).toBe('autonomous_daytime');
    expect(getAutonomousShiftWindow(t0930).withinAutonomousShift).toBe(true);
    expect(getAutonomousShiftWindow(t1815).phase).toBe('evening_freeze');
    expect(getAutonomousShiftWindow(t1815).withinAutonomousShift).toBe(false);
    expect(getAutonomousShiftWindow(t2230).phase).toBe('overnight_research');
    expect(getAutonomousShiftWindow(t2230).withinAutonomousShift).toBe(false);

    process.env.CORTEX_WORK_SHIFT = '24x7';
    expect(getAutonomousShiftWindow(t2230).mode).toBe('24x7');
    expect(getAutonomousShiftWindow(t2230).withinAutonomousShift).toBe(true);
    delete process.env.CORTEX_WORK_SHIFT;

    const runtime = new AgentRuntime();
    runtime.registerWorker('brief', async () => ({ ok: true }));
    runtime.registerWorker('debrief', async () => ({ ok: true }));

    // Morning check triggers brief + mission once per day
    const cycleMorning = await runShiftCycle(runtime, { now: t0750 });
    expect(cycleMorning.missionCompiled).toBe(true);
    expect(cycleMorning.briefTriggered).toBe(true);

    const cycleMorningRepeat = await runShiftCycle(runtime, { now: t0750 + 60_000 });
    expect(cycleMorningRepeat.briefTriggered).toBe(false);

    // Evening 6:30 PM check triggers debrief + presentation once per day
    const t1832 = new Date('2026-12-05T18:32:00').getTime();
    const cycleEvening = await runShiftCycle(runtime, { now: t1832 });
    expect(cycleEvening.presentationTriggered).toBe(true);
  });

  it('extracts PDF motion from Trant via pdftotext, creates goal + 4-step DAG + Tier-2 deliverable + deduplicates', async () => {
    const pdfPath = path.join(tmpStateDir, 'trant-motion.pdf');
    fs.writeFileSync(
      pdfPath,
      buildMinimalPdfBuffer('Case No. 2026-CV-0412 Attorney Trant Motion to Compel Arbitration Response due by December 19, 2026'),
    );

    const extracted = await extractPdfText(pdfPath);
    expect(extracted.ok).toBe(true);
    expect(extracted.method).toBe('pdftotext');
    expect(extracted.text).toContain('Motion to Compel Arbitration');

    // Seed morning DailyMission so sub-goal attaches to it
    await compileDailyMission({ now: new Date('2026-12-05T08:00:00').getTime(), force: true });

    const res = await triageSignalToGoalAndPlan({
      source: 'email',
      ref: 'gmail-msg-trant-412',
      from: 'Attorney Trant <trant@opposinglaw.com>',
      subject: 'Service: Motion to Compel Arbitration (Case No. 2026-CV-0412)',
      body: 'Please find attached our Motion to Compel Arbitration. Your opposition response is due by December 19, 2026.',
      attachmentPaths: [pdfPath],
    }, { now: new Date('2026-12-05T09:15:00').getTime() });

    expect(res.ok).toBe(true);
    expect(res.parsed.isLegalMotion).toBe(true);
    expect(res.parsed.counterparty).toContain('Trant');
    expect(res.parsed.motionType?.toLowerCase()).toContain('motion to compel');
    expect(res.parsed.deadlines.some((d) => d.includes('December 19'))).toBe(true);
    expect(res.deliverablePath && fs.existsSync(res.deliverablePath)).toBe(true);

    const md = fs.readFileSync(res.deliverablePath!, 'utf8');
    expect(md).toContain('TIER-2 HUMAN APPROVAL REQUIRED');
    expect(md).toContain('Draft Response Outline');

    const mission = loadMission();
    expect(mission.goals.some((g) => g.id === res.goalId)).toBe(true);

    const plan = getPlan(res.planId!);
    expect(plan).toBeTruthy();
    expect(plan!.items).toHaveLength(4);
    expect(plan!.items[0].agentId).toBe('librarian');
    expect(plan!.items[1].agentId).toBe('scout');
    expect(plan!.items[2].agentId).toBe('strategist');
    expect(plan!.items[3].agentId).toBe('builder');

    const daily = loadDailyMission('2026-12-05');
    expect(daily?.subGoals.some((sg) => sg.id === res.goalId)).toBe(true);
    expect(listStrategyProposals('pending').length).toBeGreaterThanOrEqual(1);

    // Duplicate email must dedupe cleanly
    const dup = await triageSignalToGoalAndPlan({
      source: 'email',
      ref: 'gmail-msg-trant-412',
      from: 'Attorney Trant <trant@opposinglaw.com>',
      subject: 'Service: Motion to Compel Arbitration',
    });
    expect(dup.deduped).toBe(true);
  });

  it('auto-triages urgent motion emails arriving via fireEventRoutines', () => {
    const runtime = new AgentRuntime();
    const out = fireEventRoutines(runtime, [
      {
        source: 'gmail',
        ref: 'evt-motion-99',
        from: 'Trant',
        title: 'Amended Motion for Summary Judgment — Case No. 2026-CV-0412',
        text: 'Hearing set for December 22, 2026. Response due within 14 days.',
      },
    ]);
    expect(out.triaged).toBe(1);
  });

  it('compiles a grounded 6:30 PM presentation deck with real git repo commits, deliverables & HTML deck', async () => {
    const gitBin = fs.existsSync('/opt/homebrew/bin/git') ? '/opt/homebrew/bin/git' : 'git';
    execFileSync(gitBin, ['-C', tmpRepoDir, 'init']);
    execFileSync(gitBin, ['-C', tmpRepoDir, 'config', 'user.email', 'cortex@syncscript.local']);
    execFileSync(gitBin, ['-C', tmpRepoDir, 'config', 'user.name', 'Cortex Autonomous']);
    fs.writeFileSync(path.join(tmpRepoDir, 'feature.ts'), 'export const autonomousReady = true;\nexport const pipeline = "active";\n');
    execFileSync(gitBin, ['-C', tmpRepoDir, 'add', 'feature.ts']);
    execFileSync(gitBin, ['-C', tmpRepoDir, 'commit', '-m', 'feat: implement autonomous daily funnel endpoint']);

    const dayNow = Date.now();
    const dayKey = localDayKey(dayNow);
    await compileDailyMission({ now: dayNow, force: true });
    await triageSignalToGoalAndPlan({
      source: 'imessage',
      ref: 'sms-urgent-1',
      from: 'Trant',
      text: 'Motion hearing moved — prepare opposition outline by December 19, 2026',
    }, { now: dayNow });

    const pres = await compileEveningPresentation({
      now: dayNow,
      dayKey,
      repos: [tmpRepoDir],
      sinceIso: '1 hour ago',
    });

    expect(pres.scoreboard.gitCommits).toBe(1);
    expect(pres.scoreboard.deliverablesCreated).toBeGreaterThanOrEqual(1);
    expect(pres.scoreboard.subGoalsTriaged).toBeGreaterThanOrEqual(1);
    expect(pres.repos).toHaveLength(1);
    expect(pres.repos[0].commits[0].subject).toContain('autonomous daily funnel');
    expect(pres.slides.length).toBeGreaterThanOrEqual(5);

    expect(fs.existsSync(pres.artifacts.jsonPath)).toBe(true);
    expect(fs.existsSync(pres.artifacts.mdPath)).toBe(true);
    expect(fs.existsSync(pres.artifacts.htmlPath)).toBe(true);

    const html = fs.readFileSync(pres.artifacts.htmlPath, 'utf8');
    expect(html).toContain('ArrowRight');
    expect(html).toContain('autonomous daily funnel');

    const loaded = loadEveningPresentation(dayKey);
    expect(loaded?.scoreboard.gitCommits).toBe(1);
  });
});
