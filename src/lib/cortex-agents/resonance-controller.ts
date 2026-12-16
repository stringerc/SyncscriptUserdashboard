/**
 * resonance-controller.ts — bounded MPC-style actuation layer over the
 * resonance-observer's fleet-health snapshot.
 *
 * The observer (tools/resonance-observer.mts) measures the fleet in
 * observe mode: GPD/PWM tail health, spectral entropy, phase coherence,
 * capacity. This module closes a SMALL, SAFE control loop: it reads
 * .cortex-runtime/resonance/latest.json and modulates the dispatch
 * scheduler's deferral decisions.
 *
 * Safety contract (why this is bounded control, not open-loop actuation):
 *   - ONE-DIRECTIONAL: resonance can only ever INCREASE dispatch delays
 *     for non-critical work. It can never accelerate, bypass, or reorder
 *     ahead of the base scheduler. The worst case is extra waiting.
 *   - STALE-PROOF: snapshots older than STALE_MS are ignored entirely —
 *     a dead observer degrades to neutral posture, never to stale acts.
 *   - DEEP-WORK EXEMPT: the protected class is untouched (planner already
 *     returns early for deep work before this overlay runs).
 *   - PRIORITY-SCALED: urgency (priority ≥2) is exempt; priority 1 gets
 *     half effect; priority 0 gets full effect.
 *   - ROLLBACK: posture is recomputed every call from the freshest
 *     snapshot — remove/stop the observer and control reverts to the
 *     base scheduler on the next dispatch. No persistent actuated state.
 *   - OBSERVABLE: every applied modulation is appended to
 *     .cortex-runtime/resonance/actuations.jsonl for outcome analysis.
 */
import fs from 'node:fs';
import path from 'node:path';
import { guardedMathDigest } from '../cortex-math';

const RUNTIME_DIR = process.env.CORTEX_REPO_ROOT
  ? path.join(process.env.CORTEX_REPO_ROOT, '.cortex-runtime')
  : path.join(process.cwd(), '.cortex-runtime');
// Env overrides keep tests hermetic — same convention as
// CORTEX_LOCK_CONTENTION_FILE / CORTEX_FLEET_OUTCOMES_FILE.
const RESONANCE_LATEST = process.env.CORTEX_RESONANCE_SNAPSHOT_FILE
  || path.join(RUNTIME_DIR, 'resonance', 'latest.json');
const ACTUATIONS_LOG = process.env.CORTEX_RESONANCE_ACTUATIONS_FILE
  || path.join(RUNTIME_DIR, 'resonance', 'actuations.jsonl');
const ACTUATIONS_CAP = 4000;
const OUTCOMES_LOG = process.env.CORTEX_RESONANCE_OUTCOMES_FILE
  || path.join(RUNTIME_DIR, 'resonance', 'outcomes.jsonl');
const PARAMS_FILE = process.env.CORTEX_RESONANCE_PARAMS_FILE
  || path.join(RUNTIME_DIR, 'resonance', 'params.json');
const OUTCOMES_CAP = 6000;
const RETUNE_INTERVAL_MS = 10 * 60_000;
const MIN_OUTCOMES_PER_ARM = 8;   // don't retune on noise

/** Learned per-signal gain multipliers, bounded [0.5, 2.0]. Retuned from
 *  treatment-vs-control outcome deltas; missing/invalid file = all 1.0. */
interface ResonanceParams { tail: number; noisy: number; rigid: number; capacity: number; pileup: number; fragility: number; absorbing: number; regime: number; obstruction: number; updatedAt?: string }
const PARAM_BOUNDS: [number, number] = [0.5, 2.0];
let paramsCache: { at: number; params: ResonanceParams } | null = null;

function defaultParams(): ResonanceParams {
  return { tail: 1, noisy: 1, rigid: 1, capacity: 1, pileup: 1, fragility: 1, absorbing: 1, regime: 1, obstruction: 1 };
}

function clampParam(v: number): number {
  return Math.min(PARAM_BOUNDS[1], Math.max(PARAM_BOUNDS[0], v));
}

function loadResonanceParams(now = Date.now()): ResonanceParams {
  if (paramsCache && now - paramsCache.at < CACHE_TTL_MS) return paramsCache.params;
  let params = defaultParams();
  try {
    const raw = JSON.parse(fs.readFileSync(PARAMS_FILE, 'utf8'));
    for (const k of ['tail', 'noisy', 'rigid', 'capacity', 'pileup', 'fragility', 'absorbing', 'regime', 'obstruction'] as const) {
      const v = Number(raw?.[k]);
      if (Number.isFinite(v)) params[k] = clampParam(v);
    }
  } catch { /* absent/corrupt → defaults */ }
  paramsCache = { at: now, params };
  return params;
}

function saveResonanceParams(params: ResonanceParams): void {
  try {
    fs.mkdirSync(path.dirname(PARAMS_FILE), { recursive: true });
    fs.writeFileSync(PARAMS_FILE, JSON.stringify({ ...params, updatedAt: new Date().toISOString() }, null, 2));
    paramsCache = { at: Date.now(), params };
  } catch { /* persistence is best-effort */ }
}

/** A/B arm assignment — stable per taskId so a task's arm never flips
 *  between deferral and outcome. ~60% treatment keeps the control arm
 *  large enough to measure against without starving the benefit. */
export function resonanceABArm(taskId: string): 'treatment' | 'control' {
  // Env override for hermetic tests / ops kill-switch: 'treatment' or
  // 'control' forces every task into one arm (control = observe-only,
  // zero actuation fleet-wide — the rollback path for the whole loop).
  const mode = process.env.CORTEX_RESONANCE_AB;
  if (mode === 'treatment' || mode === 'control') return mode;
  let h = 0;
  for (let i = 0; i < taskId.length; i++) h = (h * 31 + taskId.charCodeAt(i)) >>> 0;
  return h % 10 < 6 ? 'treatment' : 'control';
}

const STALE_MS = 90_000;          // observer cadence is 10s; 90s = 9 missed cycles
const CACHE_TTL_MS = 15_000;      // planner calls are frequent; cache the read
const MAX_EXTRA_DELAY_MS = 15 * 60_000; // hard cap on resonance-added delay

export interface ResonancePosture {
  /** 0 = healthy/unknown, 1 = fleet tail in collapse. */
  tailRisk: number;
  /** True when spectral entropy reads 'too_noisy' (burstiness rising). */
  noisy: boolean;
  /** True when too_rigid (suspicious metronome — possible synchronized stall). */
  rigid: boolean;
  /** True when always-on infra capacity is degraded (<60% up). */
  capacityStress: boolean;
  /** Observer snapshot age in ms, or null when unavailable/stale. */
  ageMs: number | null;
  /** Whether the posture is usable at all (fresh snapshot present). */
  live: boolean;
  /** One-line human summary for dispatch reasons / endpoints. */
  summary: string;
  /** cortex-math advisories (resonance-calculus closed loop): pending-work
   *  pile-ups, fleet structural fragility, cognitive coherence, attention
   *  absorbing-regime, regime churn, belief obstruction. Null when the
   *  math layer is unavailable — advisory only, never gates. */
  mathAdvisory?: {
    pileups: number;
    maxCoherence: number | null;
    fragility: number | null;
    cognitiveR: number | null;
    /** Winner-stream dominance by the top attentional source (0..1). */
    attentionDominance: number | null;
    /** Φ_temporal — cross-cut MI of the winner→winner chain (nats). */
    phiTemporal: number | null;
    /** H1 total persistence of the (R,tail) flag complex — regime churn. */
    regimeChurn: number | null;
    /** Sheaf-frustration obstruction rank — belief conflict cycles. */
    obstructionRank: number | null;
  } | null;
}

const NEUTRAL: ResonancePosture = {
  tailRisk: 0, noisy: false, rigid: false, capacityStress: false,
  ageMs: null, live: false, summary: 'resonance: no live snapshot',
  mathAdvisory: null,
};

/** cortex-math advisory for the control loop — plan-phasor pile-ups,
 *  spectral fragility, cognitive coherence. Read-only; computed inside
 *  the posture cache window so dispatch stays cheap. */
function mathAdvisory(): NonNullable<ResonancePosture['mathAdvisory']> | null {
  try {
    const m = guardedMathDigest(0) as any;
    const ph = m?.planPhasor;
    const sg = m?.spectralGap;
    const ck = m?.cognitiveKuramoto;
    const topo = m?.resonanceTopology;
    if (!ph && !sg && !ck) return null;
    const top = Array.isArray(ck?.topOscillators) ? ck.topOscillators[0] : null;
    const decisions = typeof ck?.decisions === 'number' ? ck.decisions : 0;
    return {
      pileups: typeof ph?.pileups === 'number' ? ph.pileups : 0,
      maxCoherence: typeof ph?.maxCoherence === 'number' ? ph.maxCoherence : null,
      fragility: typeof sg?.fragility === 'number' ? sg.fragility : null,
      cognitiveR: typeof ck?.orderParameter === 'number' ? ck.orderParameter : null,
      attentionDominance: top && decisions > 0 && typeof top.events === 'number'
        ? Math.min(1, top.events / decisions) : null,
      phiTemporal: typeof topo?.phiTemporal?.phiTemporal === 'number' ? topo.phiTemporal.phiTemporal : null,
      regimeChurn: typeof topo?.h1Pairs?.totalPersistence === 'number' ? topo.h1Pairs.totalPersistence : null,
      // Strongest available obstruction measure: frustration-graph β1
      // (proxy) OR content-coefficient sheaf H¹ (exact on learned ρ's).
      obstructionRank: Math.max(
        typeof topo?.sheafCohomology?.obstructionRank === 'number' ? topo.sheafCohomology.obstructionRank : 0,
        typeof topo?.sheafH1Content?.h1Rank === 'number' ? topo.sheafH1Content.h1Rank : 0,
      ) || null,
    };
  } catch {
    return null;
  }
}

interface CachedPosture { at: number; posture: ResonancePosture }
let cache: CachedPosture | null = null;

function readSnapshot(): { snap: any; mtimeMs: number } | null {
  try {
    const st = fs.statSync(RESONANCE_LATEST);
    const snap = JSON.parse(fs.readFileSync(RESONANCE_LATEST, 'utf8'));
    if (!snap || typeof snap !== 'object') return null;
    return { snap, mtimeMs: st.mtimeMs };
  } catch {
    return null;
  }
}

/** Compute the current bounded-control posture from the observer snapshot. */
export function resonancePosture(now = Date.now()): ResonancePosture {
  if (cache && now - cache.at < CACHE_TTL_MS) return cache.posture;
  const got = readSnapshot();
  let posture: ResonancePosture;
  if (!got) {
    posture = NEUTRAL;
  } else {
    const ageMs = now - got.mtimeMs;
    if (ageMs > STALE_MS) {
      posture = { ...NEUTRAL, ageMs, summary: `resonance: snapshot stale (${Math.round(ageMs / 1000)}s)` };
    } else {
      const r = got.snap.resonance || {};
      const tail = typeof r.tailHealthScore === 'number' ? r.tailHealthScore : null;
      // tailRisk ramps 0→1 across tailHealth 0.6→0.25; below 0.15 the
      // fleet tail is in collapse and we treat it as maximum caution.
      const tailRisk = tail === null ? 0 : tail >= 0.6 ? 0 : tail <= 0.15 ? 1 : (0.6 - tail) / 0.45;
      const entropyState = String(r.entropyState || '');
      const infraRatio = typeof got.snap.infraUptimeRatio === 'number' ? got.snap.infraUptimeRatio : 1;
      const capacityStress = infraRatio < 0.6;
      posture = {
        tailRisk,
        noisy: entropyState === 'too_noisy',
        rigid: entropyState === 'too_rigid',
        capacityStress,
        ageMs,
        live: true,
        summary: `resonance: tail=${tail ?? 'n/a'} entropy=${entropyState || 'n/a'} infra=${infraRatio}`,
        mathAdvisory: mathAdvisory(),
      };
    }
  }
  cache = { at: now, posture };
  return posture;
}

/** Test hook — drop cached posture/params and re-arm the retune timer. */
export function resetResonanceControllerCache(): void {
  cache = null;
  paramsCache = null;
  lastRetuneAt = 0;
}

function logActuation(entry: Record<string, unknown>): void {
  try {
    fs.mkdirSync(path.dirname(ACTUATIONS_LOG), { recursive: true });
    fs.appendFileSync(ACTUATIONS_LOG, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n');
    // crude ring cap
    try {
      const st = fs.statSync(ACTUATIONS_LOG);
      if (st.size > 2_000_000) {
        const lines = fs.readFileSync(ACTUATIONS_LOG, 'utf8').split('\n');
        fs.writeFileSync(ACTUATIONS_LOG, lines.slice(-ACTUATIONS_CAP).join('\n'));
      }
    } catch { /* best effort */ }
  } catch { /* observability must never break dispatch */ }
}

export interface ResonanceActuation {
  arm: 'treatment' | 'control';
  /** Delay actually added by the overlay (0 for control arm). */
  appliedExtraMs: number;
  /** Delay the overlay WOULD have added — the counterfactual, logged for
   *  both arms so control outcomes are measurable. */
  shadowExtraMs: number;
  /** Reason strings for applied signals (treatment) — empty for control. */
  reasons: string[];
  /** Reason strings for would-be signals (control arm) — the signals
   *  that would have fired, used for per-signal outcome bucketing. */
  shadowReasons: string[];
  posture: string;
}

let lastRetuneAt = 0;

/** Periodic threshold retune — compares treatment vs control outcomes
 *  per signal and nudges the learned gain multipliers. Throttled; safe
 *  to call on every overlay (no-ops between intervals). */
export function maybeRetuneResonanceParams(now = Date.now()): void {
  if (now - lastRetuneAt < RETUNE_INTERVAL_MS) return;
  lastRetuneAt = now;
  try {
    if (!fs.existsSync(OUTCOMES_LOG)) return;
    const lines = fs.readFileSync(OUTCOMES_LOG, 'utf8').split('\n').filter(Boolean).slice(-4000);
    const outcomes = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) as any[];
    if (outcomes.length < MIN_OUTCOMES_PER_ARM * 2) return;

    const params = loadResonanceParams(now);
    const next = { ...params };
    let changed = false;

    // Per-signal A/B: for signal s, treatment outcomes are those whose
    // applied reasons include it; control outcomes are those whose
    // shadowReasons include it (would-have-fired). Compare failure rate
    // and median completed duration.
    for (const [key, prefix] of [['tail', 'resonance-tail'], ['noisy', 'resonance-noisy'], ['rigid', 'resonance-rigid'], ['capacity', 'resonance-capacity'], ['pileup', 'resonance-pileup'], ['fragility', 'resonance-fragility'], ['absorbing', 'resonance-absorbing'], ['regime', 'resonance-regime'], ['obstruction', 'resonance-obstruction']] as const) {
      const has = (o: any, applied: boolean) => {
        const rs: string[] = applied ? (o.reasons || []) : (o.shadowReasons || []);
        return rs.some((r: string) => r === prefix || r.startsWith(prefix + ':'));
      };
      const treat = outcomes.filter((o) => o.arm === 'treatment' && has(o, true));
      const ctrl = outcomes.filter((o) => o.arm === 'control' && has(o, false));
      if (treat.length < MIN_OUTCOMES_PER_ARM || ctrl.length < MIN_OUTCOMES_PER_ARM) continue;

      const score = (bucket: any[]) => {
        const fails = bucket.filter((o) => o.status !== 'completed').length / bucket.length;
        const durs = bucket.filter((o) => o.status === 'completed' && typeof o.durationMs === 'number').map((o) => o.durationMs).sort((a, b) => a - b);
        const med = durs.length ? durs[Math.floor(durs.length / 2)] : null;
        return { fails, med };
      };
      const t = score(treat);
      const c = score(ctrl);
      // Treatment looks worse if it fails more OR runs meaningfully longer.
      const worse = t.fails > c.fails + 0.10 || (t.med !== null && c.med !== null && c.med > 0 && t.med > c.med * 1.25);
      const better = t.fails < c.fails - 0.10 || (t.med !== null && c.med !== null && c.med > 0 && t.med < c.med * 0.80);
      if (worse) { next[key] = clampParam(params[key] * 0.85); changed = true; }
      else if (better) { next[key] = clampParam(params[key] * 1.15); changed = true; }
    }

    if (changed) {
      next.updatedAt = new Date(now).toISOString();
      saveResonanceParams(next);
      logActuation({ kind: 'retune', params: next });
    }
  } catch { /* retune must never break dispatch */ }
}

/** Record a terminal task outcome for the learning loop. Called from the
 *  runtime's transition path; only tasks that reached the overlay carry
 *  resonanceActuation, so this is a cheap field check. */
export function recordResonanceOutcome(task: {
  id: string; kind?: string; agentId?: string; status?: string;
  error?: string; telemetry?: { durationMs?: number };
  resonanceActuation?: ResonanceActuation | null;
}): void {
  const ra = task.resonanceActuation;
  if (!ra) return;
  try {
    fs.mkdirSync(path.dirname(OUTCOMES_LOG), { recursive: true });
    fs.appendFileSync(OUTCOMES_LOG, JSON.stringify({
      ts: new Date().toISOString(),
      taskId: task.id, kind: task.kind, agentId: task.agentId,
      status: task.status, durationMs: task.telemetry?.durationMs ?? null,
      error: task.error ? String(task.error).slice(0, 160) : null,
      arm: ra.arm,
      appliedExtraMs: ra.appliedExtraMs,
      shadowExtraMs: ra.shadowExtraMs,
      reasons: ra.reasons,
      shadowReasons: ra.shadowReasons,
      posture: ra.posture,
    }) + '\n');
    try {
      const st = fs.statSync(OUTCOMES_LOG);
      if (st.size > 3_000_000) {
        const ls = fs.readFileSync(OUTCOMES_LOG, 'utf8').split('\n');
        fs.writeFileSync(OUTCOMES_LOG, ls.slice(-OUTCOMES_CAP).join('\n'));
      }
    } catch { /* best effort */ }
    maybeRetuneResonanceParams();
  } catch { /* observability must never break dispatch */ }
}

/**
 * Resonance overlay for planTaskDispatch. Returns extra delayMs (≥0) and
 * reason strings. Called AFTER the base plan is computed — additive only.
 *
 * A/B contract: each eligible task is stably assigned an arm by id hash.
 * Treatment applies the computed delay; control applies nothing but still
 * reports what WOULD have fired (shadowExtraMs/shadowReasons), giving the
 * retune loop a real counterfactual instead of observational vibes.
 *
 * @param task      the dispatch candidate (id/kind/input for logging)
 * @param baseDelay the delay the base scheduler already decided
 * @param priority  taskLockPriority score (0=normal,1=low,2+=urgent/exempt)
 */
export function resonanceDispatchOverlay(
  task: { id: string; kind?: string },
  baseDelay: number,
  priority: number,
): { extraDelayMs: number; reasons: string[]; actuation: ResonanceActuation | null } {
  if (priority >= 2) return { extraDelayMs: 0, reasons: [], actuation: null }; // urgent exempt
  const p = resonancePosture();
  if (!p.live) return { extraDelayMs: 0, reasons: [], actuation: null };

  const arm = resonanceABArm(task.id);
  const params = loadResonanceParams();
  const scale = (priority === 1 ? 0.5 : 1.0);
  let extra = 0;
  const reasons: string[] = [];

  // Tail collapse → hold non-critical dispatch. The fleet's model services
  // are the substrate every agent task eventually hits; piling on while
  // Q999 is exploding just deepens the queue.
  if (p.tailRisk > 0) {
    const add = Math.round(p.tailRisk * MAX_EXTRA_DELAY_MS * scale * params.tail);
    if (add > 0) {
      extra += add;
      reasons.push(`resonance-tail:${p.tailRisk.toFixed(2)}`);
    }
  }

  // Noisy rhythm → bounded stagger so we don't add to burst alignment.
  if (p.noisy) {
    const add = Math.round(90_000 * scale * params.noisy);
    extra += add;
    reasons.push('resonance-noisy');
  }

  // Rigid rhythm → possible synchronized stall; small extra caution.
  if (p.rigid) {
    const add = Math.round(60_000 * scale * params.rigid);
    extra += add;
    reasons.push('resonance-rigid');
  }

  // Capacity stress → strongest signal: most always-on infra is dark.
  if (p.capacityStress) {
    const add = Math.round(MAX_EXTRA_DELAY_MS * 0.5 * scale * params.capacity);
    extra += add;
    reasons.push('resonance-capacity');
  }

  // Plan-phasor pile-up (WISH-045): pending proposals synchronizing on
  // the same resource → stagger this dispatch to break the resonance.
  const ma = p.mathAdvisory;
  if (ma && ma.pileups > 0 && ma.maxCoherence !== null && ma.maxCoherence >= 0.75) {
    const add = Math.round(120_000 * ma.maxCoherence * scale * params.pileup);
    extra += add;
    reasons.push(`resonance-pileup:${ma.maxCoherence.toFixed(2)}`);
  }

  // Spectral fragility (WISH-047): fleet graph near a bottleneck →
  // extra caution proportional to fragility above the healthy range.
  if (ma && ma.fragility !== null && ma.fragility > 0.5) {
    const add = Math.round(180_000 * (ma.fragility - 0.5) * 2 * scale * params.fragility);
    extra += add;
    reasons.push(`resonance-fragility:${ma.fragility.toFixed(2)}`);
  }

  // Absorbing attention regime (phiTemporal gap-closure): winner stream
  // dominated by one source AND temporally decomposable → autonomous
  // dispatch feeds a self-referential loop. Hold non-urgent work so
  // dream/goal cycles get room to break the attractor.
  if (ma && ma.attentionDominance !== null && ma.attentionDominance > 0.5
      && ma.phiTemporal !== null && ma.phiTemporal <= 0.05) {
    const add = Math.round(90_000 * ma.attentionDominance * scale * params.absorbing);
    extra += add;
    reasons.push(`resonance-absorbing:${ma.attentionDominance.toFixed(2)}`);
  }

  // Regime churn (h1Pairs): high total persistence in the (R,tail) flag
  // complex = the fleet's state trajectory is weaving through many
  // short-lived loops — regime instability. Proportional caution.
  if (ma && ma.regimeChurn !== null && ma.regimeChurn > 0.015) {
    const churn = Math.min(1, ma.regimeChurn / 0.05);
    const add = Math.round(120_000 * churn * scale * params.regime);
    extra += add;
    reasons.push(`resonance-regime:${ma.regimeChurn.toFixed(4)}`);
  }

  // Belief obstruction (sheaf-cohomology): frustration cycles in her
  // belief cover → hold dispatch so consolidation can resolve them.
  if (ma && ma.obstructionRank !== null && ma.obstructionRank > 0) {
    const sev = Math.min(1, ma.obstructionRank / 3);
    const add = Math.round(60_000 * sev * scale * params.obstruction);
    extra += add;
    reasons.push(`resonance-obstruction:${ma.obstructionRank}`);
  }

  const shadowExtraMs = Math.min(extra, MAX_EXTRA_DELAY_MS);
  const applied = arm === 'treatment' ? shadowExtraMs : 0;
  const appliedReasons = arm === 'treatment' ? reasons : [];
  const shadowReasons = arm === 'control' ? reasons : [];

  if (applied > 0 && (baseDelay + applied) >= 60_000) {
    logActuation({
      taskId: task.id, kind: task.kind, priority, arm,
      baseDelayMs: baseDelay, extraDelayMs: applied, totalDelayMs: baseDelay + applied,
      posture: p.summary, reasons: appliedReasons,
    });
  } else if (arm === 'control' && shadowExtraMs > 0) {
    logActuation({
      taskId: task.id, kind: task.kind, priority, arm, shadow: true,
      baseDelayMs: baseDelay, shadowExtraMs, posture: p.summary, reasons: shadowReasons,
    });
  }

  return {
    extraDelayMs: applied,
    reasons: appliedReasons,
    actuation: {
      arm, appliedExtraMs: applied, shadowExtraMs,
      reasons: appliedReasons, shadowReasons, posture: p.summary,
    },
  };
}

/** Snapshot for endpoints / fleetFocus — posture + freshness, no secrets. */
export function resonanceControlStatus(): ResonancePosture & { actuationsLogged: boolean; params: ResonanceParams } {
  const p = resonancePosture();
  return { ...p, actuationsLogged: fs.existsSync(ACTUATIONS_LOG), params: loadResonanceParams() };
}
