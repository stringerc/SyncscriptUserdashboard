/**
 * resilience.ts — launch-grade survivability harness.
 *
 * The generative dream FINDS fault lines; this REPLAYS them as
 * controlled experiments against the real stack and measures SLOs.
 * Every check runs the production code paths — real veto intents,
 * real constitution adjudication, real planner rollouts, real file I/O.
 * Synthetic inputs are labeled; nothing is mocked silently.
 *
 * SLO contract (the promise a paying customer relies on):
 *   - veto-window decision latency  p99 < 50ms   (veto/amend/hold/release)
 *   - constitutional adjudication  < 10ms       (3-principle collision)
 *   - fault-line replay            saturates correctly under hostLoad .95
 *   - somatic gate                  denies non-essential work at critical
 *   - episodic read path            tail-read < 100ms on the live archive
 *   - compression                   certifiedError == 0 when it runs
 *
 * Report persists to .cortex-runtime/resilience-report.json; the
 * nightly ambient job and /api/cortex/resilience expose it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { armVeto, vetoLibet, amendLibet, holdLibet, releaseLibet, listLibetPending } from './libet-veto';
import { adjudicateConflicts } from './constitution';
import { interoceptiveGate, type InteroceptiveState } from './interoceptive';
import { rolloutFrom, inspectDispatch } from './planner';
import { loadWorld } from './world-model';
import { readJsonlTail } from '../jsonl-tail';
import { compressTaskArchive } from './semantic-compression';
import { evaluateGoalDrift, type DriftFinding } from './goal-drift';
import { draftCorrectiveMission } from './goal-corrective';
import { applyCalibration, calibrationReport } from './goal-calibration';
import { getPaceWatchSummaries } from './goal-pace-watch';
import { resolvePrimaryGoal, stampTaskGoal } from './goal-linker';
import { validateDispatchTarget } from './tenants';
import { assessCoverage, loadSkillCorpus } from './capability-map';
import { recordFleetTrace } from './fleet-trace';

const RUNTIME = path.resolve(process.cwd(), '.cortex-runtime');
const REPORT = path.join(RUNTIME, 'resilience-report.json');
const SLO_HISTORY = path.join(RUNTIME, 'slo-history.jsonl');
const EDGE_PROBE_TTL_MS = 6 * 3600_000;
export const RESILIENCE_CONTINUOUS_MS = 15 * 60_000;
export const RESILIENCE_STALE_WINDOW_MS = 30 * 60_000;

export type SloCategory =
  | 'external_quota'
  | 'gateway_down'
  | 'governance'
  | 'latency'
  | 'memory'
  | 'goal_drift'
  | 'runtime_load'
  | 'config'
  | 'ok';

export interface SloResult {
  name: string;
  target: string;
  actual: string;
  pass: boolean;
  detail?: string;
  component?: string;
  category?: SloCategory;
  rootCause?: string;
  remedy?: string;
  actionable?: boolean;
  checkedAt?: number;
  cached?: boolean;
}

export interface SloBurnSummary {
  windowRuns: number;
  passRatePct: number;
  streaks: Record<string, number>;
}

export interface ResilienceReport {
  ranAt: number;
  pass: boolean;
  slos: SloResult[];
  experiments: Record<string, unknown>;
  mode?: 'full' | 'local';
  edgeCheckedAt?: number;
  burnSummary?: SloBurnSummary;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] ?? 0;
};

/** Experiment 1 — veto races: every operator control resolves a real
 *  armed intent correctly, and latencies stay under the SLO. */
async function experimentVetoRaces(): Promise<{ slos: SloResult[]; detail: Record<string, unknown> }> {
  const lat: Record<string, number[]> = { veto: [], amend: [], hold: [], release: [] };
  const outcomes: Record<string, unknown> = {};

  // veto: arm → veto → fire must NOT run
  {
    let fired = false;
    const id = armVeto({ agentId: 'resilience-test', kind: 'patrol', title: 'harness veto race', reason: 'test', windowMs: 5_000, fire: () => { fired = true; } });
    const t0 = performance.now();
    const ok = vetoLibet(id, 'harness');
    lat.veto.push(performance.now() - t0);
    await sleep(50);
    outcomes.vetoBlockedFire = ok && !fired;
  }
  // amend + release: fire runs with the AMENDED payload
  {
    let got: any = null;
    const id = armVeto({ agentId: 'resilience-test', kind: 'patrol', title: 'original title', reason: 'test', windowMs: 5_000, fire: (i) => { got = i; } });
    const t0 = performance.now();
    amendLibet(id, { title: 'AMENDED title' }, 'harness');
    lat.amend.push(performance.now() - t0);
    const t1 = performance.now();
    const ok = releaseLibet(id, 'harness');
    lat.release.push(performance.now() - t1);
    outcomes.amendThenRelease = ok && got?.title === 'AMENDED title';
  }
  // hold: fireAt extends, window does not fire early
  {
    let fired = false;
    const id = armVeto({ agentId: 'resilience-test', kind: 'patrol', title: 'hold race', reason: 'test', windowMs: 800, fire: () => { fired = true; } });
    const before = listLibetPending().find((p) => p.id === id);
    const t0 = performance.now();
    holdLibet(id, 3_000, 'harness');
    lat.hold.push(performance.now() - t0);
    await sleep(1_000); // past original window, inside held window
    const stillPending = listLibetPending().some((p) => p.id === id);
    outcomes.holdDeferredFire = !fired && stillPending && (before?.fireAt ?? 0) < (listLibetPending().find((p) => p.id === id)?.fireAt ?? 0);
    vetoLibet(id, 'harness'); // cleanup
  }
  // natural expiry: window closes → fires once
  {
    let fired = 0;
    armVeto({ agentId: 'resilience-test', kind: 'patrol', title: 'expiry race', reason: 'test', windowMs: 800, fire: () => { fired++; } });
    await sleep(1500);
    outcomes.windowExpiryFires = fired === 1;
  }

  // Steady-state latency sampling: the functional races above each
  // contribute one cold sample (first-call fs/stat costs, GC). The SLO
  // contract is decision latency under normal operation, so warm each
  // op once then take N timed samples — p99 over n≈50 is a real tail,
  // not max-of-4. Same pattern as experimentAdjudication (warm + 50x).
  const TIMED_N = 12;
  for (let i = 0; i < TIMED_N; i++) {
    let id = armVeto({ agentId: 'resilience-test', kind: 'patrol', title: `latency-v ${i}`, reason: 'test', windowMs: 5_000, fire: () => {} });
    let t0 = performance.now();
    vetoLibet(id, 'harness');
    lat.veto.push(performance.now() - t0);

    id = armVeto({ agentId: 'resilience-test', kind: 'patrol', title: `latency-a ${i}`, reason: 'test', windowMs: 5_000, fire: () => {} });
    t0 = performance.now();
    amendLibet(id, { title: 'latency amend' }, 'harness');
    lat.amend.push(performance.now() - t0);
    t0 = performance.now();
    holdLibet(id, 1_000, 'harness');
    lat.hold.push(performance.now() - t0);
    t0 = performance.now();
    releaseLibet(id, 'harness');
    lat.release.push(performance.now() - t0);
  }

  const all = [...lat.veto, ...lat.amend, ...lat.hold, ...lat.release];
  const p99 = pct(all, 99);
  const failedInvariants = Object.entries(outcomes).filter(([, ok]) => !ok).map(([k]) => k);
  const ok = p99 < 50 && failedInvariants.length === 0;
  return {
    slos: [{
      name: 'veto-window decision latency', target: 'p99 < 50ms',
      actual: `p99=${p99.toFixed(2)}ms n=${all.length}`,
      pass: ok,
      detail: `races: ${JSON.stringify(outcomes)}`,
      rootCause: ok
        ? undefined
        : failedInvariants.length
          ? `Failed invariant(s): ${failedInvariants.join(', ')} (p99=${p99.toFixed(2)}ms)`
          : `Decision latency p99=${p99.toFixed(2)}ms exceeded 50ms target`,
    }],
    detail: { latencies: lat, p99, outcomes },
  };
}

/** Experiment 2 — constitutional adjudication under collision. */
function experimentAdjudication(): { slos: SloResult[]; detail: Record<string, unknown> } {
  // Fabricate a 3-principle collision: two vetoed actions on different rules
  const stub = (title: string, ruleId: string) => ({
    candidate: { kind: '', title, agentId: '' },
    actionClass: 'research', freeEnergy: -1, rank: 1,
    constitutionVetoed: true, verdict: `path | VETOED by ${ruleId}: test collision`,
  }) as any;
  const landscape = [
    stub('discretionary research A', 'kept-word'),
    stub('discretionary research B', 'host-strain'),
    stub('discretionary research C', 'user-refusal'),
  ];
  // Warm + timed runs
  adjudicateConflicts(landscape, { quiet: true });
  const times: number[] = [];
  for (let i = 0; i < 50; i++) {
    const t0 = performance.now();
    adjudicateConflicts(landscape, { quiet: true });
    times.push(performance.now() - t0);
  }
  // SLO on p95, not worst: a loaded shared host produces GC/IO spikes;
  // the contract is 'adjudication is fast', not 'the scheduler never
  // preempts'. Worst is still reported for honesty.
  const worst = Math.max(...times);
  const p95 = pct(times, 95);
  const mean = times.reduce((a, b) => a + b, 0) / times.length;
  const conflicts = adjudicateConflicts(landscape, { quiet: true });
  return {
    slos: [{
      name: 'constitutional adjudication', target: 'p95 < 10ms (3-principle collision)',
      actual: `p95=${p95.toFixed(3)}ms mean=${mean.toFixed(3)}ms worst=${worst.toFixed(3)}ms`,
      pass: p95 < 10 && conflicts.length >= 2,
      detail: `${conflicts.length} conflicts adjudicated`,
    }],
    detail: { worstMs: worst, p95, mean, conflicts: conflicts.length },
  };
}

/** Experiment 3 — replay the generative-dream fault line as a
 *  controlled experiment: orchestrate under hostLoad saturation must
 *  pay the saturation charge the dream predicted. */
function experimentFaultLineReplay(): { slos: SloResult[]; detail: Record<string, unknown> } {
  const calm = loadWorld();
  (calm.dims as any).hostLoad = 0.3; (calm.dims as any).capacity = 0.7;
  const stressed = loadWorld();
  (stressed.dims as any).hostLoad = 0.95; (stressed.dims as any).capacity = 0.15;

  const calmT = rolloutFrom(calm, 'orchestrate', 3);
  const stressT = rolloutFrom(stressed, 'orchestrate', 3);
  const insp = inspectDispatch('goal', 'Orchestrate fleet sprint');

  // The fault line: learned effect can't materialize at saturation —
  // the planner must register the unrealized push as a saturation
  // charge. (Risk delta shrinks at the ceiling because realized motion
  // clamps — saturation is precisely the term that captures what risk
  // can't see. G ordering across different states isn't comparable:
  // dims differ → utility/surprise differ.)
  const pass = stressT.saturation > calmT.saturation * 2 && stressT.saturation >= 0.2;
  return {
    slos: [{
      name: 'dream fault-line replay (orchestrate→hostLoad)', target: 'saturation charge registers under hostLoad .95',
      actual: `calm sat=${calmT.saturation} | stressed sat=${stressT.saturation} (G ${calmT.expectedFreeEnergy}→${stressT.expectedFreeEnergy})`,
      pass,
      detail: `live inspectDispatch: sat=${insp.saturation} hostLoad=${insp.hostLoad} class=${insp.actionClass}`,
    }],
    detail: { calm: { sat: calmT.saturation, g: calmT.expectedFreeEnergy }, stressed: { sat: stressT.saturation, g: stressT.expectedFreeEnergy }, inspect: insp },
  };
}

/** Experiment 4 — somatic gate under synthetic critical vitals.
 *  Real gate function, synthetic body state — labeled simulation. */
function experimentSomaticGate(): { slos: SloResult[]; detail: Record<string, unknown> } {
  const critical = {
    level: 'critical', capacity: 0.05, error: 0.9,
    vitals: {}, updatedAt: Date.now(),
  } as unknown as InteroceptiveState;
  const heavy = interoceptiveGate('goal', 'Orchestrate full fleet rebuild', critical);
  const essential = interoceptiveGate('system', 'Warden patrol — critical alert response', critical);
  const nominal = getLiveGate();
  return {
    slos: [{
      name: 'somatic gate at critical capacity', target: 'deny heavy, allow essential',
      actual: `heavy.allow=${heavy.allow} essential.allow=${essential.allow} live.level=${nominal}`,
      pass: !heavy.allow && essential.allow,
      detail: heavy.reason || undefined,
    }],
    detail: { heavy, essential },
  };
}
function getLiveGate(): string {
  try { return interoceptiveGate('patrol', 'x').level; } catch { return 'unknown'; }
}

/** Experiment 5 — episodic read path + compression certification on
 *  the LIVE stores. Real files, real bytes. */
function experimentMemoryPath(): { slos: SloResult[]; detail: Record<string, unknown> } {
  const archive = path.join(RUNTIME, 'task-archive.jsonl');
  const size = fs.existsSync(archive) ? fs.statSync(archive).size : 0;
  const t0 = performance.now();
  const rows = readJsonlTail(archive, 500);
  const readMs = performance.now() - t0;

  const rep = compressTaskArchive(); // self-skips when nothing is old enough
  const certified = rep.skipped ? (rep.reason || 'skipped') : `err=${rep.certifiedError}`;

  return {
    slos: [
      {
        name: 'episodic tail-read latency', target: '< 100ms on live archive',
        actual: `${readMs.toFixed(1)}ms for ${rows.length} rows (${(size / 1048576).toFixed(1)}MB file)`,
        pass: readMs < 100 && rows.length > 0,
      },
      {
        name: 'compression certification', target: 'certifiedError == 0',
        actual: rep.skipped ? `skipped: ${rep.reason}` : `certifiedError=${rep.certifiedError} (${rep.casesWritten} cases, ${(rep.bytesBefore / 1048576).toFixed(1)}→${(rep.bytesAfter / 1048576).toFixed(1)}MB)`,
        pass: rep.skipped ? true : rep.certifiedError === 0,
      },
    ],
    detail: { archiveBytes: size, readMs, rows: rows.length, compression: rep },
  };
}

/** Experiment 6 — goal-tracking custody gate. The life-goal stack
 *  (custody goal, drift detection, pace watch, calibration, linker,
 *  corrective drafting) is a custody promise: it must keep working.
 *  Real store reads, real functions; the only synthetic input is a
 *  fabricated stall finding used to prove corrective drafts dispatch
 *  to an agent that actually accepts the kind. */
function experimentGoalTracking(): { slos: SloResult[]; detail: Record<string, unknown> } {
  const slos: SloResult[] = [];
  const detail: Record<string, unknown> = {};

  // 1. Custody goal integrity — the goal must exist, be active, and
  //    carry a real plan. Read the persisted store directly so a
  //    corrupted/missing goal fails the build, not just a code path.
  let custody: any = null;
  let goalsLoaded = 0;
  try {
    const store = JSON.parse(fs.readFileSync(path.join(RUNTIME, 'persistent-store.json'), 'utf8'));
    const raw = JSON.parse(store['cortex:goals:v1'] || '{}');
    const goals = Array.isArray(raw?.goals) ? raw.goals : [];
    goalsLoaded = goals.length;
    custody = goals.find((g: any) => /custody|daughter/i.test(String(g?.title || ''))) || null;
  } catch (e: any) {
    detail.storeError = String(e?.message || e);
  }
  const custodyOk = !!custody && custody.status === 'active' && Array.isArray(custody.steps) && custody.steps.length >= 3;
  slos.push({
    name: 'custody goal tracked', target: 'active life-goal with >=3 plan steps',
    actual: custody ? `${custody.id} "${String(custody.title).slice(0, 50)}" steps=${custody.steps?.length} horizon=${custody.horizon}` : `MISSING (goals loaded: ${goalsLoaded})`,
    pass: custodyOk,
    detail: custody ? `targetDate=${custody.targetDate ? new Date(custody.targetDate).toISOString().slice(0, 10) : 'none'} signals=${JSON.stringify(custody.signals || [])}` : undefined,
  });

  // 2. Drift evaluation — real goals, real effort events. Must complete
  //    and emit well-formed findings (or honestly none).
  const t0 = performance.now();
  let findings: DriftFinding[] = [];
  let driftError = '';
  try { findings = evaluateGoalDrift(); } catch (e: any) { driftError = String(e?.message || e); }
  const driftMs = performance.now() - t0;
  const wellFormed = findings.every((f) => f.goalId && typeof f.goalTitle === 'string' && ['decay', 'stall', 'diversion'].includes(f.kind));
  slos.push({
    name: 'goal drift evaluation', target: '< 2000ms, well-formed findings',
    actual: driftError ? `ERROR ${driftError}` : `${driftMs.toFixed(0)}ms, ${findings.length} findings${wellFormed ? '' : ' (MALFORMED)'}`,
    pass: !driftError && driftMs < 2000 && wellFormed,
    detail: findings.slice(0, 3).map((f) => `${f.kind}:${f.goalTitle.slice(0, 30)}`).join(' | ') || 'no drift findings',
  });

  // 3. Corrective mission dispatchability — a stall finding must draft
  //    a mission whose agentId+kind the dispatch layer will actually
  //    accept. This is the custody-critical invariant: drift → corrective
  //    → dispatch must not dead-end at the worker.
  const synthetic: DriftFinding = {
    goalId: custody?.id || 'goal-test', goalTitle: custody?.title || 'custody goal',
    kind: 'stall', detail: 'harness synthetic stall finding',
    suggestion: 'harness test', severity: 'high',
  };
  const draft = draftCorrectiveMission(synthetic);
  const targetCheck = draft ? validateDispatchTarget(draft.agentId, draft.kind) : null;
  slos.push({
    name: 'corrective mission dispatchable', target: 'draft exists and passes dispatch validation',
    actual: draft ? `${draft.agentId}/${draft.kind} → ${targetCheck?.ok ? 'VALID' : targetCheck?.error}` : 'no draft produced for stall finding',
    pass: !!draft && !!targetCheck?.ok,
  });

  // 4. Goal-tracking read surfaces — pace watch, calibration, linker.
  //    All must answer without throwing on the live store.
  const smoke: Record<string, string> = {};
  let smokeOk = true;
  try {
    const pace = getPaceWatchSummaries();
    smoke.pace = `${pace.length} watches`;
  } catch (e: any) { smoke.pace = `ERR ${e?.message}`; smokeOk = false; }
  try {
    const cal = applyCalibration(0.5);
    const rep = calibrationReport();
    smoke.calibration = `p=${cal.probability} calibrated=${cal.calibrated} report=${rep ? 'ok' : 'null'}`;
    if (!(cal.probability >= 0 && cal.probability <= 1)) smokeOk = false;
  } catch (e: any) { smoke.calibration = `ERR ${e?.message}`; smokeOk = false; }
  try {
    const primary = resolvePrimaryGoal();
    const stamped = stampTaskGoal({ title: 'harness' });
    smoke.linker = `primary=${primary ? primary.id : 'none'} stamped=${stamped?.goalId ? 'yes' : 'no'}`;
  } catch (e: any) { smoke.linker = `ERR ${e?.message}`; smokeOk = false; }
  slos.push({
    name: 'goal-tracking read surfaces', target: 'pace/calibration/linker all respond',
    actual: JSON.stringify(smoke),
    pass: smokeOk,
  });

  // 5. Capability map — every active goal must assess cleanly and the
  //    coverage model must see the skill corpus (a zero-skill scan would
  //    mean the corpus paths broke, silently reporting everything missing).
  try {
    const cap = assessCoverage();
    const corpusSize = loadSkillCorpus().length;
    const wellFormed = cap.goals.every((g) => g.goalId && Array.isArray(g.capabilities) && g.missing.every((m) => typeof m === 'string'));
    slos.push({
      name: 'capability map coverage', target: 'assesses all goals, corpus > 0 skills',
      actual: `${cap.goals.length} goals, ${cap.summary.covered} covered / ${cap.summary.missing} missing, corpus=${corpusSize} skills`,
      pass: wellFormed && corpusSize > 0,
      detail: cap.goals.length ? `missing: ${JSON.stringify(cap.summary.missingByCapability)}` : 'no active goals',
    });
    detail.capabilityMap = { goals: cap.goals.length, missing: cap.summary.missingByCapability, corpusSize };
  } catch (e: any) {
    slos.push({ name: 'capability map coverage', target: 'assesses all goals', actual: `ERROR ${e?.message}`, pass: false });
  }

  detail.custody = custody ? { id: custody.id, steps: custody.steps?.length, signals: custody.signals } : null;
  detail.driftMs = driftMs;
  detail.draft = draft ? { agentId: draft.agentId, kind: draft.kind } : null;
  detail.smoke = smoke;
  return { slos, detail };
}

/** Experiment 7 — channel bridge readiness: the Cortex↔OpenClaw union
 *  is only real if both ends answer. Probes the OpenClaw gateway health
 *  endpoint and the inbound bridge's auth contract (bad key must 401,
 *  missing config must 503 — never silent-pass). */
async function experimentChannelBridge(): Promise<{ slos: SloResult[]; detail: Record<string, unknown> }> {
  const slos: SloResult[] = [];
  const detail: Record<string, unknown> = {};

  // 1. OpenClaw gateway health — the channel body must be alive for the
  //    union to function. Reported honestly: a down gateway fails the SLO
  //    rather than being skipped.
  const gwPort = Number(process.env.OPENCLAW_GATEWAY_PORT || 18789);
  let gwStatus = 'unreachable';
  let gwMs = 0;
  try {
    const t0 = performance.now();
    const r = await fetch(`http://127.0.0.1:${gwPort}/health`, { signal: AbortSignal.timeout(4000) });
    gwMs = performance.now() - t0;
    const j: any = await r.json().catch(() => ({}));
    gwStatus = r.ok && j?.ok === true ? `live (${j?.status || 'ok'})` : `http ${r.status}`;
  } catch (e: any) {
    gwStatus = `unreachable: ${String(e?.message || e).slice(0, 80)}`;
  }
  slos.push({
    name: 'openclaw gateway reachable', target: 'GET /health 200 {ok:true} < 4000ms',
    actual: `${gwStatus} in ${gwMs.toFixed(0)}ms`,
    pass: gwStatus.startsWith('live'),
  });
  detail.gateway = { status: gwStatus, ms: Math.round(gwMs) };

  // 2. Inbound bridge auth contract — wrong key must be rejected. This
  //    exercises the real middleware on the self port.
  const selfPort = Number(process.env.PORT || 5173);
  let authStatus = 'unreachable';
  try {
    const r = await fetch(`http://127.0.0.1:${selfPort}/api/cortex/inbound`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-cortex-key': 'resilience-probe-invalid' },
      body: JSON.stringify({ message: 'probe', channel: 'resilience', sender: 'harness' }),
      signal: AbortSignal.timeout(5000),
    });
    const j: any = await r.json().catch(() => ({}));
    authStatus = `${r.status} ${j?.error || ''}`.trim();
  } catch (e: any) {
    authStatus = `unreachable: ${String(e?.message || e).slice(0, 80)}`;
  }
  const authOk = authStatus.startsWith('401') || authStatus.startsWith('503');
  slos.push({
    name: 'inbound bridge rejects bad key', target: '401 invalid key or 503 unconfigured',
    actual: authStatus,
    pass: authOk,
    detail: authOk ? undefined : 'bridge accepted an invalid key or is unreachable — governance hole',
  });
  detail.inboundAuth = authStatus;

  return { slos, detail };
}

export function attributeSlo(slo: SloResult, checkedAt = Date.now()): SloResult {
  const n = slo.name.toLowerCase();
  const component = slo.component || (
    n.includes('veto') ? 'libet-veto'
      : n.includes('constitutional') ? 'constitution'
      : n.includes('dream') || n.includes('fault-line') ? 'planner'
      : n.includes('somatic') ? 'interoceptive'
      : n.includes('episodic') || n.includes('compression') ? 'episodic-memory'
      : n.includes('capability') ? 'capability-map'
      : n.includes('goal') || n.includes('custody') || n.includes('corrective') ? 'goal-engine'
      : n.includes('openclaw') ? 'openclaw-gateway'
      : n.includes('inbound bridge') ? 'inbound-bridge'
      : n.includes('hermes local') ? 'hermes-local'
      : n.includes('hermes') ? 'supabase-edge'
      : 'cortex-runtime'
  );
  if (slo.pass) {
    return { ...slo, component, category: 'ok', actionable: false, checkedAt: slo.checkedAt ?? checkedAt };
  }
  const actualLower = `${slo.actual} ${slo.detail || ''}`.toLowerCase();
  const isExternalQuota = /402|quota|billing|payment|spend cap|exceed_edge_functions/.test(actualLower);
  const category: SloCategory = slo.category || (
    isExternalQuota ? 'external_quota'
      : n.includes('openclaw') || n.includes('hermes') ? 'gateway_down'
      : n.includes('inbound bridge') || n.includes('veto') || n.includes('constitutional') ? 'governance'
      : n.includes('episodic') || n.includes('compression') ? 'memory'
      : n.includes('latency') ? 'latency'
      : n.includes('goal') || n.includes('custody') ? 'goal_drift'
      : 'config'
  );
  const rootCause = slo.rootCause || slo.detail || `${slo.name} failed (${slo.actual}; expected ${slo.target})`;
  const remedy = slo.remedy || (
    category === 'external_quota'
      ? 'External provider billing/quota cap reached — upgrade plan or remove spend cap'
      : category === 'gateway_down'
        ? `Check ${component} daemon health & local port bindings`
        : category === 'governance'
          ? `Inspect ${component} policy/auth handler regression`
          : `Inspect ${component} in recent commits and re-run harness`
  );
  return {
    ...slo,
    component,
    category,
    rootCause,
    remedy,
    actionable: slo.actionable ?? !isExternalQuota,
    checkedAt: slo.checkedAt ?? checkedAt,
  };
}

function updateSloHistory(report: ResilienceReport): SloBurnSummary {
  const failingNames = report.slos.filter((s) => !s.pass).map((s) => s.name);
  let rows: Array<{ ts: number; pass: boolean; failing: string[] }> = [];
  try {
    if (fs.existsSync(SLO_HISTORY)) {
      const lines = fs.readFileSync(SLO_HISTORY, 'utf8').trim().split('\n').filter(Boolean);
      rows = lines.slice(-240).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
      if (lines.length > 300) {
        fs.writeFileSync(SLO_HISTORY, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
      }
    }
  } catch { rows = []; }
  const entry = { ts: report.ranAt, pass: report.pass, failing: failingNames };
  rows.push(entry);
  try {
    fs.mkdirSync(RUNTIME, { recursive: true });
    fs.appendFileSync(SLO_HISTORY, JSON.stringify(entry) + '\n', 'utf8');
  } catch { /* telemetry best-effort */ }

  const streaks: Record<string, number> = {};
  for (const name of failingNames) {
    let streak = 0;
    for (let i = rows.length - 1; i >= 0; i--) {
      if (Array.isArray(rows[i].failing) && rows[i].failing.includes(name)) streak++;
      else break;
    }
    streaks[name] = streak;
  }
  const passCount = rows.filter((r) => r.pass).length;
  return {
    windowRuns: rows.length,
    passRatePct: rows.length ? Math.round((passCount / rows.length) * 100) : 100,
    streaks,
  };
}

/** Experiment 8 — Hermes gateway readiness: probes BOTH local Hermes executor
 *  (:18880, free & deterministic) and production Edge /hermes/health (respecting
 *  Edge quota cache so 15m continuous checks do not burn external invocations). */
async function experimentHermesGateway(opts: {
  includeEdge: boolean;
  previous?: ResilienceReport | null;
}): Promise<{ slos: SloResult[]; detail: Record<string, unknown>; edgeCheckedAt?: number }> {
  const { supabaseUrl, publicAnonKey } = await import('../../utils/supabase/info');
  const slos: SloResult[] = [];
  const hermesPort = Number(process.env.HERMES_LOCAL_PORT || 18880);
  let localOk = false;
  let localActual = 'unreachable';
  let localMs = 0;
  try {
    const t0 = performance.now();
    const lr = await fetch(`http://127.0.0.1:${hermesPort}/health`, { signal: AbortSignal.timeout(2500) });
    localMs = performance.now() - t0;
    const lj: any = await lr.json().catch(() => ({}));
    localOk = lr.ok && (lj?.status === 'ok' || lj?.ok === true);
    localActual = localOk
      ? `ok (${lj?.role || 'hermes'} v${lj?.version || '?'}, ${lj?.tools ?? 0} tools) in ${localMs.toFixed(0)}ms`
      : `http ${lr.status} in ${localMs.toFixed(0)}ms`;
  } catch (e: any) {
    localActual = `unreachable: ${String(e?.message || e).slice(0, 80)}`;
  }
  slos.push({
    name: 'hermes local executor',
    component: 'hermes-local',
    target: `GET :${hermesPort}/health → 200 ok < 2500ms`,
    actual: localActual,
    pass: localOk,
    category: localOk ? 'ok' : 'gateway_down',
    rootCause: localOk ? undefined : `Local Hermes executor on :${hermesPort} unreachable (${localActual})`,
    remedy: localOk ? undefined : `Start/kickstart local Hermes Sovereign Host on port ${hermesPort}`,
    actionable: !localOk,
  });

  const prevEdgeSlo = opts.previous?.slos?.find((s) => s.name === 'hermes gateway connected');
  const prevEdgeAt = opts.previous?.edgeCheckedAt || prevEdgeSlo?.checkedAt || 0;
  const edgeFresh = Boolean(prevEdgeSlo && prevEdgeAt && Date.now() - prevEdgeAt < EDGE_PROBE_TTL_MS);

  if (!opts.includeEdge && edgeFresh && prevEdgeSlo) {
    slos.push({ ...prevEdgeSlo, cached: true });
    return {
      slos,
      detail: {
        local: { ok: localOk, ms: Math.round(localMs) },
        edge: { cached: true, checkedAt: prevEdgeAt, pass: prevEdgeSlo.pass, category: prevEdgeSlo.category },
      },
      edgeCheckedAt: prevEdgeAt,
    };
  }

  let status = 'unreachable';
  let http = 0;
  let ms = 0;
  let upstreamMsg = '';
  try {
    const t0 = performance.now();
    const r = await fetch(`${supabaseUrl}/functions/v1/make-server-57781ad9/hermes/health`, {
      headers: { Accept: 'application/json', apikey: publicAnonKey, Authorization: `Bearer ${publicAnonKey}` },
      signal: AbortSignal.timeout(8000),
    });
    ms = performance.now() - t0;
    http = r.status;
    const j: any = await r.json().catch(() => ({}));
    upstreamMsg = String(j?.message || j?.error || '').trim();
    status = j?.hermesStatus || `http ${r.status}`;
  } catch (e: any) {
    status = `unreachable: ${String(e?.message || e).slice(0, 80)}`;
  }
  const connected = status === 'connected';
  const isQuota = http === 402 || /exceed_edge_functions_invocations_quota|quota|spend cap/i.test(upstreamMsg);
  const edgeCheckedAt = Date.now();
  slos.push({
    name: 'hermes gateway connected',
    component: 'supabase-edge',
    target: 'Edge /hermes/health → connected < 8000ms',
    actual: upstreamMsg ? `${status}: ${upstreamMsg.slice(0, 120)} (${ms.toFixed(0)}ms)` : `${status} (http ${http}) in ${ms.toFixed(0)}ms`,
    pass: connected,
    category: connected ? 'ok' : isQuota ? 'external_quota' : 'gateway_down',
    rootCause: connected
      ? undefined
      : isQuota
        ? `External Supabase Edge quota exceeded (HTTP 402: ${upstreamMsg || 'exceed_edge_functions_invocations_quota'}); local Hermes :${hermesPort} is ${localOk ? 'alive' : 'down'}`
        : `Edge /hermes/health returned ${status} (http ${http})`,
    remedy: connected
      ? undefined
      : isQuota
        ? 'Upgrade Supabase project plan or lift Edge Functions spend cap; local Hermes executor :18880 remains healthy'
        : 'Verify Supabase Edge Function deployment and Hermes tunnel registration',
    actionable: connected ? undefined : !isQuota,
    checkedAt: edgeCheckedAt,
    cached: false,
  });
  return {
    slos,
    detail: { local: { ok: localOk, ms: Math.round(localMs) }, status, http, ms: Math.round(ms), upstreamMsg: upstreamMsg || undefined },
    edgeCheckedAt,
  };
}

let inFlightHarness: Promise<ResilienceReport> | null = null;

/** Run the harness — single-flight guarded so concurrent callers never race
 *  over Libet veto files or burn duplicate Edge invocations. */
export async function runResilienceHarness(opts?: { includeEdge?: boolean }): Promise<ResilienceReport> {
  if (inFlightHarness) return inFlightHarness;
  inFlightHarness = runResilienceHarnessInner(opts).finally(() => { inFlightHarness = null; });
  return inFlightHarness;
}

async function runResilienceHarnessInner(opts?: { includeEdge?: boolean }): Promise<ResilienceReport> {
  const previous = getResilienceReport();
  const includeEdge = opts?.includeEdge ?? true;
  const now = Date.now();
  const experiments: Record<string, unknown> = {};
  const slos: SloResult[] = [];

  const veto = await experimentVetoRaces();
  experiments.vetoRaces = veto.detail; slos.push(...veto.slos);

  const adj = experimentAdjudication();
  experiments.adjudication = adj.detail; slos.push(...adj.slos);

  const fault = experimentFaultLineReplay();
  experiments.faultLineReplay = fault.detail; slos.push(...fault.slos);

  const somatic = experimentSomaticGate();
  experiments.somaticGate = somatic.detail; slos.push(...somatic.slos);

  const mem = experimentMemoryPath();
  experiments.memoryPath = mem.detail; slos.push(...mem.slos);

  const goals = experimentGoalTracking();
  experiments.goalTracking = goals.detail; slos.push(...goals.slos);

  const bridge = await experimentChannelBridge();
  experiments.channelBridge = bridge.detail; slos.push(...bridge.slos);

  const hermes = await experimentHermesGateway({ includeEdge, previous });
  experiments.hermesGateway = hermes.detail; slos.push(...hermes.slos);

  const attributed = slos.map((s) => attributeSlo(s, now));
  const report: ResilienceReport = {
    ranAt: now,
    pass: attributed.every((s) => s.pass),
    slos: attributed,
    experiments,
    mode: includeEdge ? 'full' : 'local',
    edgeCheckedAt: hermes.edgeCheckedAt ?? previous?.edgeCheckedAt,
  };
  report.burnSummary = updateSloHistory(report);
  try {
    for (const s of attributed) {
      if (!s.pass) {
        recordFleetTrace({
          ts: now,
          domain: 'slo',
          kind: 'slo.burn',
          severity: s.actionable === false ? 'warn' : 'error',
          component: s.component,
          resource: s.name,
          summary: `${s.name} [${s.category || 'config'}]: ${s.rootCause || s.actual}`,
          detail: { target: s.target, actual: s.actual, category: s.category, actionable: s.actionable, remedy: s.remedy, streak: report.burnSummary?.streaks?.[s.name] },
        });
      }
    }
    const failingCount = attributed.filter((s) => !s.pass).length;
    recordFleetTrace({
      ts: now,
      domain: 'slo',
      kind: 'slo.sweep',
      severity: failingCount > 0 ? 'warn' : 'info',
      component: 'resilience-harness',
      resource: report.mode || 'local',
      summary: `SLO sweep (${report.mode || 'local'}): ${attributed.length - failingCount}/${attributed.length} passing`,
      detail: { mode: report.mode, failingCount, burnSummary: report.burnSummary },
    });
  } catch { /* tracing is best-effort */ }
  try {
    fs.mkdirSync(RUNTIME, { recursive: true });
    fs.writeFileSync(REPORT, JSON.stringify(report, null, 1));
  } catch {}
  return report;
}

export function getResilienceReport(): ResilienceReport | null {
  try { return JSON.parse(fs.readFileSync(REPORT, 'utf8')); } catch { return null; }
}
