/**
 * daily-mission.ts — Autonomous Daily Goal Compiler & 8 AM–6 PM Shift Engine.
 *
 * Every morning (07:45 AM pre-brief compile, or on demand), Cortex reviews:
 *  1. ALL active overall goals (both drift-tracked AND untracked/dormant goals),
 *  2. World-Model leverage & Causal Audit posteriors,
 *  3. Overnight/live emails, iMessages, and radar signals,
 * and synthesizes ONE concrete Daily North-Star Goal + a prerequisite-gated
 * multi-agent DAG in `plan.ts` (seeded with a signed ContextPassport), complete
 * with explicit `rationale` + source citations.
 *
 * Autonomous Daytime Shift (default 08:00–18:00, configurable to 24/7 via
 * CORTEX_WORK_SHIFT=24x7): drives Tier-1 research/drafting/code tasks from
 * 8 AM to 6 PM, freezes at 6 PM to compile the 6:30 PM Presentation & Debrief,
 * and uses overnight hours for background research & cascade rehearsal.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { AgentRuntime } from './runtime';
import { getCortexGoals, type LifeGoal } from '../cortex-goals';
import { loadMission, saveMission, upsertGoal, type MissionGoal } from './mission';
import { createPlan, getPlan, tickPlans } from './plan';
import { readArchive } from './archive';
import {
  gatherFieldsCached,
  worldModelFieldProvider,
  causalFieldProvider,
  agentDependencyProvider,
  type ContextBundle,
  type ContextSource,
} from './context-aggregator';
import { attachContextPassport, createContextPassport } from './context-passport';
import { prepareRepoWorktree } from './repo-worktrees';

export interface DailyTaskSpec {
  id: string;
  agentId: string;
  kind: string;
  title: string;
  why: string;
  dependsOn: string[];
  autonomy: 'tier1-autonomous' | 'tier2-approval';
}

export interface DailyMissionSource {
  kind: 'goal' | 'drift' | 'signal' | 'world-model' | 'email' | 'sms';
  ref: string;
  summary: string;
}

export interface DailyMission {
  version: 1;
  dayKey: string;
  dailyGoalId: string;
  dailyGoalTitle: string;
  parentGoalId?: string;
  parentGoalTitle?: string;
  trackedByDrift: boolean;
  rationale: string;
  sources: DailyMissionSource[];
  planId?: string;
  tasks: DailyTaskSpec[];
  subGoals: Array<{ id: string; title: string; source: string; planId?: string; createdAt: number }>;
  worktree?: { repoName: string; repoPath: string; worktreePath: string; branch: string; baseBranch: string };
  createdAt: number;
  updatedAt: number;
}

export type ShiftPhase =
  | 'pre_shift_compile'   // 07:45 - 08:00
  | 'autonomous_daytime'  // 08:00 - 18:00 (or 24x7)
  | 'evening_freeze'      // 18:00 - 18:30 (reconcile + build 6:30 PM deck)
  | 'overnight_research'; // 18:30 - 07:45

export interface ShiftWindowState {
  now: number;
  dayKey: string;
  phase: ShiftPhase;
  mode: '8-18' | '24x7';
  withinAutonomousShift: boolean;
  localHour: number;
  localMinute: number;
  nextMilestone: string;
}

function getStateDir(): string {
  return process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime');
}

function getMissionsDir(): string {
  return path.join(getStateDir(), 'daily-missions');
}

export function localDayKey(now = Date.now()): string {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function getAutonomousShiftWindow(now = Date.now()): ShiftWindowState {
  const d = new Date(now);
  const localHour = d.getHours();
  const localMinute = d.getMinutes();
  const mins = localHour * 60 + localMinute;
  const rawMode = String(process.env.CORTEX_WORK_SHIFT || '8-18').toLowerCase();
  const mode: '8-18' | '24x7' = rawMode === '24x7' || rawMode === '24/7' ? '24x7' : '8-18';

  let phase: ShiftPhase;
  let nextMilestone: string;
  if (mins >= 465 && mins < 480) {
    phase = 'pre_shift_compile';
    nextMilestone = '08:00 Morning Brief + Shift Start';
  } else if (mins >= 480 && mins < 1080) {
    phase = 'autonomous_daytime';
    nextMilestone = '18:00 Freeze · 18:30 Handoff Deck · 21:30 Bedtime Debrief';
  } else if (mins >= 1080 && mins <= 1115) {
    phase = 'evening_freeze';
    nextMilestone = '18:30 Handoff Deck · 21:30 Bedtime Debrief';
  } else {
    phase = mode === '24x7' ? 'autonomous_daytime' : 'overnight_research';
    nextMilestone = mode === '24x7' ? '07:45 Next Daily Goal Compile · 21:30 Debrief' : '21:30 Bedtime Debrief · 07:45 Daily Goal Compile';
  }

  return {
    now,
    dayKey: localDayKey(now),
    phase,
    mode,
    withinAutonomousShift: mode === '24x7' || (mins >= 480 && mins < 1080),
    localHour,
    localMinute,
    nextMilestone,
  };
}

export function loadDailyMission(dayKey = localDayKey()): DailyMission | null {
  try {
    const file = path.join(getMissionsDir(), `${dayKey}.json`);
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return j?.version === 1 ? (j as DailyMission) : null;
  } catch {
    return null;
  }
}

export function saveDailyMission(m: DailyMission): void {
  try {
    const dir = getMissionsDir();
    fs.mkdirSync(dir, { recursive: true });
    m.updatedAt = Date.now();
    const dayFile = path.join(dir, `${m.dayKey}.json`);
    const latestFile = path.join(dir, 'latest.json');
    const serialized = JSON.stringify(m, null, 2);
    fs.writeFileSync(dayFile, serialized);
    fs.writeFileSync(latestFile, serialized);
  } catch { /* best-effort durable */ }
}

interface UnifiedGoalCandidate {
  id: string;
  title: string;
  trackedByDrift: boolean;
  driftScore: number;
  signals: string[];
  recentCompletions: number;
  ageDays: number;
  score: number;
  sourceKind: 'cortex-goals' | 'mission-goal' | 'focus';
}

function readLifeEventsSafe(): Array<{ source: string; title: string; text?: string; ref?: string; ts?: number }> {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(getStateDir(), 'life-events.json'), 'utf8'));
    const list = Array.isArray(raw?.events) ? raw.events : [];
    return list.slice(-25).map((e: any) => ({
      source: String(e?.source || 'radar'),
      title: String(e?.title || e?.text || '').slice(0, 160),
      text: String(e?.snippet || '').slice(0, 300),
      ref: String(e?.id || ''),
      ts: Number(e?.ts || e?.createdAt || 0),
    })).filter((e: any) => e.title);
  } catch {
    return [];
  }
}

function defaultTasksForGoal(goalTitle: string, rationale: string, extraResearchTopic?: string): DailyTaskSpec[] {
  const researchTopic = extraResearchTopic || goalTitle;
  return [
    {
      id: 'dm-0',
      agentId: 'librarian',
      kind: 'distill',
      title: `Recall prior state, notes & constraints for: ${goalTitle.slice(0, 80)}`,
      why: `Ground today's work in existing vault/memory context (${rationale.slice(0, 110)})`,
      dependsOn: [],
      autonomy: 'tier1-autonomous',
    },
    {
      id: 'dm-1',
      agentId: 'scout',
      kind: 'research',
      title: `Deep internet & repo research: ${researchTopic.slice(0, 85)}`,
      why: 'Gather verified external references, benchmarks, or legal/technical precedent before building',
      dependsOn: ['dm-0'],
      autonomy: 'tier1-autonomous',
    },
    {
      id: 'dm-2',
      agentId: 'builder',
      kind: 'plan',
      title: `Execute primary deliverable advancing: ${goalTitle.slice(0, 80)}`,
      why: 'Produce concrete committed code, drafted filing/brief, or verified artifact toward daily goal',
      dependsOn: ['dm-1'],
      autonomy: 'tier1-autonomous',
    },
    {
      id: 'dm-3',
      agentId: 'reviewer',
      kind: 'review',
      title: `Verify deliverable & package 6:30 PM proof: ${goalTitle.slice(0, 75)}`,
      why: 'Deterministic verification gate ensuring zero unverified claims enter evening debrief/presentation',
      dependsOn: ['dm-2'],
      autonomy: 'tier1-autonomous',
    },
  ];
}

/**
 * Compile today's Daily North-Star Goal + executable DAG plan.
 * Considers ALL active goals (drifting AND untracked/dormant), world-model leverage,
 * and incoming inbox/SMS/radar signals so nothing important falls through cracks.
 */
export async function compileDailyMission(opts: {
  now?: number;
  force?: boolean;
  focus?: string;
  lifeGoals?: LifeGoal[];
  missionGoals?: MissionGoal[];
  externalSignals?: Array<{ kind: 'email' | 'sms' | 'signal'; ref: string; title: string; summary?: string }>;
  researchTopic?: string;
} = {}): Promise<DailyMission> {
  const now = opts.now ?? Date.now();
  const dayKey = localDayKey(now);

  if (!opts.force) {
    const existing = loadDailyMission(dayKey);
    if (existing) return existing;
  }

  const archive = readArchive({ limit: 400 });
  const cutoff48h = now - 48 * 3_600_000;
  const lifeGoals = opts.lifeGoals ?? getCortexGoals().list('active');
  const missionState = loadMission();
  const missionGoals = opts.missionGoals ?? missionState.goals.filter((g) => g.status === 'active');
  const radarSignals = readLifeEventsSafe().map((e) => ({
    kind: (e.source.includes('gmail') ? 'email' : e.source.includes('imsg') ? 'sms' : 'signal') as 'email' | 'sms' | 'signal',
    ref: e.ref || e.source,
    title: e.title,
    summary: e.text || e.title,
  }));
  const signals = [...(opts.externalSignals ?? []), ...radarSignals];

  // Fetch cached world-model leverage + causal posteriors + dependency graph
  const cogFields = await gatherFieldsCached(
    [
      { kind: 'world-model', name: 'summary' },
      { kind: 'causal', name: 'summary' },
      { kind: 'agent-dependencies', name: 'edges' },
    ],
    [worldModelFieldProvider(), causalFieldProvider(), agentDependencyProvider()],
  ).catch(() => null);

  const candidates: UnifiedGoalCandidate[] = [];

  for (const lg of lifeGoals) {
    const trackedByDrift = Array.isArray(lg.signals) && lg.signals.length > 0;
    const drift = Number(lg.driftScore ?? 0);
    const matchingRecent = archive.filter((t) =>
      t.status === 'completed' &&
      (t.finishedAt ?? t.createdAt) >= cutoff48h &&
      (t.title || '').toLowerCase().includes(lg.title.toLowerCase().slice(0, 20)),
    ).length;
    const ageDays = Math.max(0, Math.round((now - Number(lg.declaredAt || now)) / 86_400_000));
    const horizonBoost = lg.horizon === 'week' ? 20 : lg.horizon === 'month' ? 12 : 6;
    const signalMatch = signals.some((s) =>
      s.title.toLowerCase().includes(lg.title.toLowerCase().slice(0, 14)),
    ) ? 25 : 0;
    // Goals NOT tracked by drift or with 0 recent completions get explicit priority
    // so silent/untracked goals never starve behind noisy metrics.
    const untrackedNeglectBoost = (!trackedByDrift && matchingRecent === 0) ? 28 : 0;
    const dormantBoost = matchingRecent === 0 ? 15 : 0;
    const driftBoost = drift * 45;
    const score = driftBoost + untrackedNeglectBoost + dormantBoost + horizonBoost + signalMatch;

    candidates.push({
      id: lg.id,
      title: lg.title,
      trackedByDrift,
      driftScore: drift,
      signals: lg.signals || [],
      recentCompletions: matchingRecent,
      ageDays,
      score,
      sourceKind: 'cortex-goals',
    });
  }

  for (const mg of missionGoals) {
    if (candidates.some((c) => c.title.toLowerCase() === mg.title.toLowerCase())) continue;
    const linkedDone = archive.filter((t) =>
      mg.taskIds.includes(t.id) &&
      t.status === 'completed' &&
      (t.finishedAt ?? t.createdAt) >= cutoff48h,
    ).length;
    const hasDeadlines = Boolean(mg.targetDate);
    const score = (linkedDone === 0 ? 32 : 10) + (hasDeadlines ? 18 : 0);
    candidates.push({
      id: mg.id,
      title: mg.title,
      trackedByDrift: false,
      driftScore: 0,
      signals: [],
      recentCompletions: linkedDone,
      ageDays: Math.max(0, Math.round((now - mg.createdAt) / 86_400_000)),
      score,
      sourceKind: 'mission-goal',
    });
  }

  candidates.sort((a, b) => b.score - a.score);
  const top = candidates[0];

  let dailyGoalTitle: string;
  let parentGoalId: string | undefined;
  let parentGoalTitle: string | undefined;
  let trackedByDrift = false;
  let rationale: string;
  const missionSources: DailyMissionSource[] = [];

  if (opts.focus) {
    dailyGoalTitle = `Daily Focus (${dayKey}): ${opts.focus.slice(0, 120)}`;
    parentGoalId = top?.id;
    parentGoalTitle = top?.title;
    trackedByDrift = top?.trackedByDrift ?? false;
    rationale = `Operator focus paired with top goal (${top ? top.title : 'system momentum'})`;
    missionSources.push({ kind: 'signal', ref: 'operator-focus', summary: opts.focus });
  } else if (top) {
    parentGoalId = top.id;
    parentGoalTitle = top.title;
    trackedByDrift = top.trackedByDrift;
    dailyGoalTitle = `Advance "${top.title}" — measurable daily milestone (${dayKey})`;
    const reasons: string[] = [];
    if (top.driftScore > 0) reasons.push(`drift=${Math.round(top.driftScore * 100)}%`);
    if (!top.trackedByDrift) reasons.push('untracked by drift telemetry (prevents silent neglect)');
    if (top.recentCompletions === 0) reasons.push('0 completions in last 48h');
    rationale = `Selected to move overarching goal "${top.title}" forward (${reasons.join(' · ') || 'highest strategic leverage'}).`;
    missionSources.push({
      kind: top.driftScore > 0 ? 'drift' : 'goal',
      ref: top.id,
      summary: `${top.title} (${reasons.join(', ') || 'active'})`,
    });
  } else if (signals.length > 0) {
    const s = signals[0];
    dailyGoalTitle = `Resolve incoming priority signal: ${s.title.slice(0, 100)}`;
    rationale = `No active long-term goals registered; prioritized top inbound ${s.kind} signal (${s.title.slice(0, 80)}).`;
    missionSources.push({ kind: s.kind, ref: s.ref, summary: s.summary || s.title });
  } else {
    dailyGoalTitle = `Strengthen active SyncScript + Cortex priorities (${dayKey})`;
    rationale = 'Fallback daily mission: no drifted goals or urgent signals detected — focus on repo quality, research, and readiness.';
    missionSources.push({ kind: 'world-model', ref: 'baseline', summary: cogFields?.digest?.slice(0, 160) || 'baseline sweep' });
  }

  for (const sig of signals.slice(0, 4)) {
    missionSources.push({ kind: sig.kind, ref: sig.ref, summary: sig.summary || sig.title });
  }
  const wmField = cogFields?.byKey.get('world-model:summary');
  if (wmField?.text) {
    missionSources.push({ kind: 'world-model', ref: 'latent', summary: wmField.text.slice(0, 200) });
  }

  const tasks = defaultTasksForGoal(parentGoalTitle || dailyGoalTitle, rationale, opts.researchTopic);
  const dailyGoalRecord = upsertGoal(missionState, {
    id: `daily-${dayKey}`,
    title: dailyGoalTitle,
    description: rationale,
    horizon: 'day',
    status: 'active',
  });

  // Seed ContextPassport for the Daily Mission DAG
  const seedSources: ContextSource[] = missionSources.map((s) => ({
    kind: s.kind,
    ref: s.ref,
    label: `${s.kind}:${s.ref}`,
    text: s.summary,
  }));
  const seedBundle: ContextBundle = {
    sources: seedSources,
    known: new Map(seedSources.map((s) => [`${s.kind}:${s.ref}`, s])),
    byKind: {},
    errors: [],
    digest: [
      `DAILY GOAL: ${dailyGoalTitle}`,
      `WHY: ${rationale}`,
      cogFields?.digest ? `\n${cogFields.digest}` : '',
    ].filter(Boolean).join('\n').slice(0, 4000),
    elapsedMs: 0,
  };
  const passport = createContextPassport({
    fromAgent: 'daily-mission',
    toAgent: tasks[0].agentId,
    contextBundle: seedBundle,
    fieldBundle: cogFields,
    needs: [{ kind: 'goal', query: dailyGoalRecord.id }],
    ttlMs: 180_000,
  });

  // Provision isolated git worktree for today's primary repository so autonomous 8am-6pm
  // edits never collide with uncommitted files in main checkouts (e.g. mobile-detailing).
  let worktreeInfo: DailyMission['worktree'];
  try {
    const reposEnv = (process.env.CORTEX_PRESENTATION_REPOS || '').split(',').map((s) => s.trim()).filter(Boolean);
    const goalHay = `${parentGoalTitle || ''} ${dailyGoalTitle} ${opts.focus || ''}`.toLowerCase();
    const candidates = reposEnv.length
      ? reposEnv
      : ['/Users/Apple/syncscript', '/Users/Apple/mobile-detailing'];
    const preferred = goalHay.includes('detail') || goalHay.includes('shyned')
      ? candidates.find((p) => p.includes('mobile-detailing')) || candidates[0]
      : candidates[0];
    if (preferred && fs.existsSync(path.join(preferred, '.git'))) {
      const wt = prepareRepoWorktree(preferred, dayKey);
      if (wt.ok) {
        worktreeInfo = {
          repoName: wt.repoName,
          repoPath: wt.repoPath,
          worktreePath: wt.worktreePath,
          branch: wt.branch,
          baseBranch: wt.baseBranch,
        };
      }
    }
  } catch { /* best-effort isolation */ }

  const missionFilePath = path.join(getMissionsDir(), `${dayKey}.json`);
  const planRes = createPlan(
    'builder',
    `Daily Mission (${dayKey}): ${dailyGoalTitle.slice(0, 90)}`,
    tasks.map((t, idx) => {
      const baseInput: Record<string, unknown> = {
        dailyGoalId: dailyGoalRecord.id,
        why: t.why,
        focus: parentGoalTitle || dailyGoalTitle,
        query: `${parentGoalTitle || dailyGoalTitle} ${opts.researchTopic || ''}`.trim().slice(0, 220),
        instruction: `${t.title}. Rationale: ${t.why}. Advance goal: ${parentGoalTitle || dailyGoalTitle}.${worktreeInfo ? ` Isolate edits inside git worktree ${worktreeInfo.worktreePath} (branch ${worktreeInfo.branch}).` : ''}`,
        ...(t.agentId === 'reviewer' ? { files: [missionFilePath] } : {}),
        ...(worktreeInfo ? { worktreePath: worktreeInfo.worktreePath, cwd: worktreeInfo.worktreePath } : {}),
      };
      return {
        id: t.id,
        agentId: t.agentId,
        kind: t.kind,
        title: t.title,
        dependsOn: t.dependsOn,
        input: idx === 0 ? attachContextPassport(baseInput, passport) : baseInput,
      };
    }),
  );

  saveMission(missionState);

  const mission: DailyMission = {
    version: 1,
    dayKey,
    dailyGoalId: dailyGoalRecord.id,
    dailyGoalTitle,
    parentGoalId,
    parentGoalTitle,
    trackedByDrift,
    rationale,
    sources: missionSources,
    planId: planRes.plan?.id,
    tasks,
    subGoals: loadDailyMission(dayKey)?.subGoals ?? [],
    ...(worktreeInfo ? { worktree: worktreeInfo } : {}),
    createdAt: now,
    updatedAt: now,
  };
  saveDailyMission(mission);
  return mission;
}

/** Record an urgently triaged mid-day signal sub-goal inside today's DailyMission. */
export function attachSubGoalToDailyMission(subGoal: {
  id: string;
  title: string;
  source: string;
  planId?: string;
}, now = Date.now()): DailyMission | null {
  const m = loadDailyMission(localDayKey(now));
  if (!m) return null;
  if (!m.subGoals.some((s) => s.id === subGoal.id)) {
    m.subGoals.push({ ...subGoal, createdAt: now });
    saveDailyMission(m);
  }
  return m;
}

/**
 * Autonomous Shift Ticker:
 *  - 07:45+ compiles today's Daily Mission & submits Morning Brief
 *  - 08:00-18:00 advances DAG tasks across isolated repo worktrees
 *  - 18:00-18:30 compiles the 6:30 PM Handoff Presentation Deck (pickup point after work)
 *  - 21:30+ submits the full-day Bedtime Evening Debrief
 */
export async function runShiftCycle(runtime: AgentRuntime, opts: { now?: number } = {}): Promise<{
  shift: ShiftWindowState;
  missionCompiled: boolean;
  briefTriggered: boolean;
  presentationTriggered: boolean;
  debriefTriggered: boolean;
  planTicked: boolean;
}> {
  const now = opts.now ?? Date.now();
  const shift = getAutonomousShiftWindow(now);
  let missionCompiled = false;
  let briefTriggered = false;
  let presentationTriggered = false;
  let debriefTriggered = false;
  let planTicked = false;

  const markerPath = path.join(getMissionsDir(), `${shift.dayKey}.shift-state.json`);
  let markers: { briefSent?: boolean; eveningBuilt?: boolean; debriefSent?: boolean } = {};
  try { markers = JSON.parse(fs.readFileSync(markerPath, 'utf8')); } catch { }
  const saveMarkers = () => {
    try { fs.mkdirSync(path.dirname(markerPath), { recursive: true }); fs.writeFileSync(markerPath, JSON.stringify(markers)); } catch {}
  };

  if (shift.phase === 'pre_shift_compile' || shift.withinAutonomousShift) {
    const existing = loadDailyMission(shift.dayKey);
    if (!existing) {
      await compileDailyMission({ now });
      missionCompiled = true;
    }
    if (!markers.briefSent && runtime.getAgent('brief')) {
      const sub = runtime.submitTask('brief', 'brief', `Morning Brief & Daily Goal (${shift.dayKey})`, { dayKey: shift.dayKey });
      if (sub.ok) {
        briefTriggered = true;
        markers.briefSent = true;
        saveMarkers();
      }
    }
  }

  if (shift.withinAutonomousShift) {
    // Check live progress of existing daily plan via tickPlans
    tickPlans(runtime);
    planTicked = true;
  }

  // 6:30 PM Handoff Presentation Deck (pick up right where Cortex left off when coming home ~6:30 PM)
  if ((shift.phase === 'evening_freeze' || shift.localHour >= 18) && !markers.eveningBuilt) {
    try {
      const { compileEveningPresentation } = await import('./evening-presentation');
      await compileEveningPresentation({ now });
      presentationTriggered = true;
      markers.eveningBuilt = true;
      saveMarkers();
    } catch { /* best-effort */ }
  }

  // 9:30 PM Bedtime Whole-Day Debrief (distinct from 6:30 PM presentation handoff)
  const isBedtimeDebriefWindow = shift.localHour > 21 || (shift.localHour === 21 && shift.localMinute >= 30);
  if (isBedtimeDebriefWindow && !markers.debriefSent && runtime.getAgent('debrief')) {
    const sub = runtime.submitTask('debrief', 'debrief', `Bedtime Evening Debrief (${shift.dayKey})`, { dayKey: shift.dayKey });
    if (sub.ok) {
      debriefTriggered = true;
      markers.debriefSent = true;
      saveMarkers();
    }
  }

  // Keep status synced cleanly with plan items
  const mission = loadDailyMission(shift.dayKey);
  if (mission?.planId) {
    const p = getPlan(mission.planId);
    if (p) {
      let changed = false;
      for (const t of mission.tasks as any[]) {
        const pi = p.items.find((x) => x.id === t.id);
        if (pi && t.status !== pi.status) { t.status = pi.status; changed = true; }
      }
      if (changed) saveDailyMission(mission);
    }
  }

  return { shift, missionCompiled, briefTriggered, presentationTriggered, debriefTriggered, planTicked };
}
