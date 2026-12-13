/**
 * Fleet scheduler — Cortex's energy wish: proactive, energy-based
 * rescheduling. Before a queued task is dispatched, planTaskDispatch
 * spots predicted conflicts and shifts work into calm windows:
 *
 *  1. Intent yield — a higher-priority live fleet intent overlapping
 *     this task's declared paths on 2+ files means we wait for it,
 *     before any lock is ever requested (task-granularity sibling of
 *     waitOutIntentConflict in resource-locks).
 *  2. Contention trough-shift — the lock telemetry ledger learns which
 *     UTC hours are historically contended; hard (high-priority) work
 *     in a peak window defers to the next learned trough when it's
 *     within the shift horizon.
 *  3. Contention stagger — live lock pressure adds a bounded stagger
 *     so background work trickles instead of stampeding.
 *
 * Everything is bounded and honest: delays cap at MAX_TOTAL_DELAY_MS,
 * the hour-of-day profile reports 'low' confidence until ≥2 days of
 * ledger history exist (no invented patterns), and callers cap
 * repeated deferrals — the lock-layer gates remain the backstop.
 */

import { activeFleetIntents, fleetIntentEffectivePriority } from './fleet-intents';
import { fleetContentionProfile } from './resource-locks';
import { isDeepWorkTask, taskLockPriority } from './workers-shared';
import { adaptiveThresholds } from './fleet-outcomes';
import { resonanceDispatchOverlay, resonancePosture, type ResonanceActuation } from './resonance-controller';

const INTENT_TTL_MS = 4 * 60_000;          // mirrors fleet-intents INTENT_TTL_MS
const INTENT_MAX_DELAY_MS = 3 * 60_000;    // never park on one intent longer
const DEEP_WORK_YIELD_MAX_MS = 10 * 60_000;// route-around window per deferral —
                                         // deep work runs long; the 3x
                                         // deferral cap still bounds starvation
const STAGGER_AT_SCORE = 0.4;              // live pressure that starts staggering
const STAGGER_SCALE_MS = 20_000;           // score 1.0 → up to 20s × priority weight
const MAX_TOTAL_DELAY_MS = 10 * 60_000;    // trough-shifts never exceed 10min
const SHIFT_HORIZON_MS = 2 * 3_600_000;    // only shift to troughs ≤2h away
const MIN_APPLY_MS = 1_000;                // sub-second plans proceed immediately
// Focus shield: when the whole fleet is saturated, housekeeping kinds
// (message flushes, peer verdicts, idle reflection, group speak) yield
// so they don't fragment deep work — Cortex's "meeting creep" wish.
// The saturation threshold and forecast lead window are NOT constants:
// fleet-outcomes.ts learns them per fleet from closed protect cycles
// (defaults 0.7 / 180min until ≥5 settled cycles exist).
const FOCUS_SHIELD_MAX_MS = 90_000;
// Predictive saturation: when the learned hour-of-day ledger says a
// peak is landing within the adaptive lead window, interrupt shielding
// engages EARLY (lower effective threshold) — decline/shift before
// the crest.
const PEAK_SATURATION = 0.75;
const INTERRUPT_KINDS = new Set(['message_flush', 'idle_reflect', 'group_speak', 'peer_verdict']);
// Forecast-driven rescheduling gets a longer leash than reactive
// deferrals — waiting for the post-peak trough IS the point.
const FORECAST_SHIFT_MAX_MS = 90 * 60_000;

export interface DispatchPlan {
  delayMs: number;
  reasons: string[];
  /** Resonance MPC actuation record — present whenever the task reached
   *  the overlay (live posture, non-urgent), even when delayMs is 0.
   *  Carries the A/B arm + shadow counterfactual for outcome learning. */
  resonance?: ResonanceActuation | null;
}

/** Live fleet pressure snapshot — supplied by the runtime at pump time. */
export interface FleetPressure {
  running: number;
  capacity: number;
  queued: number;
  /** Queued tasks flagged deepWork — the protected class the fleet
   *  aligns around. Optional: absent means unknown, not zero. */
  deepWorkQueued?: number;
}

function saturationParts(p: FleetPressure) {
  const utilise = p.capacity > 0 ? Math.min(1, p.running / p.capacity) : 0;
  const intentLoad = Math.min(1, activeFleetIntents(undefined, 50).length / 8);
  const contention = fleetContentionProfile().currentScore;
  return { utilise, intentLoad, contention };
}

/** 0..1 saturation: utilization dominates, live intents and lock
 *  contention contribute. This is the fleet's "energy" signal. */
export function fleetSaturation(p: FleetPressure): number {
  const c = saturationParts(p);
  return Math.min(1, 0.55 * c.utilise + 0.3 * c.intentLoad + 0.15 * c.contention);
}

export interface SaturationForecast {
  /** Predicted saturation 15min / 60min out (hour-of-day ledger). */
  in15m: number;
  in60m: number;
  /** Minutes until the next predicted peak (sat ≥0.75), ≤12h scan;
   *  null when the ledger lacks history or no peak is coming. */
  peakEtaMin: number | null;
  /** Minutes until the first calm window AFTER that peak — the reschedule
   *  target for non-critical work. Null when no peak or no trough follows
   *  within the scan horizon. */
  postPeakTroughInMin: number | null;
}

/** Shared forecast core — saturation components in, 12h hour-of-day
 *  projection out. contentionAt falls back to the live score when the
 *  ledger lacks history (honest 'now', never invented patterns). */
function forecastCore(utilise: number, intentLoad: number, hourly: number[] | null, liveScore: number, troughHours: number[]): SaturationForecast {
  const contentionAt = (ts: number) =>
    hourly ? hourly[new Date(ts).getUTCHours()] ?? 0 : liveScore;
  const satAt = (c: number) => Math.min(1, 0.55 * utilise + 0.3 * intentLoad + 0.15 * c);
  const now = Date.now();
  const in15m = satAt(contentionAt(now + 15 * 60_000));
  const in60m = satAt(contentionAt(now + 60 * 60_000));
  let peakEtaMin: number | null = null;
  let postPeakTroughInMin: number | null = null;
  if (hourly) {
    const nextBoundary = Math.ceil(now / 3_600_000) * 3_600_000;
    const boundaries: number[] = [];
    for (let i = 0; i < 12; i++) boundaries.push(nextBoundary + i * 3_600_000);
    const peakIdx = boundaries.findIndex((t) => satAt(contentionAt(t)) >= PEAK_SATURATION);
    if (peakIdx >= 0) {
      peakEtaMin = Math.round((boundaries[peakIdx] - now) / 60_000);
      // First calm window after the crest: learned trough hour, or any
      // hour whose normalized pressure sits in the bottom 40%.
      const isTrough = (t: number) => {
        const h = new Date(t).getUTCHours();
        return troughHours.includes(h) || (hourly[h] ?? 1) <= 0.4;
      };
      const troughIdx = boundaries.findIndex((t, j) => j > peakIdx && isTrough(t));
      if (troughIdx > peakIdx) postPeakTroughInMin = Math.round((boundaries[troughIdx] - now) / 60_000);
    }
  }
  const r3 = (n: number) => Math.round(n * 1000) / 1000;
  return { in15m: r3(in15m), in60m: r3(in60m), peakEtaMin, postPeakTroughInMin };
}

/** Predictive saturation — forecast where the fleet's energy is
 *  heading BEFORE it gets there. Utilization and intent load are held
 *  at current levels (arrivals are unknowable); the contention
 *  component is projected from the learned hour-of-day ledger. When
 *  the ledger is 'low' confidence the forecast degrades to "now" —
 *  honest, never invented. */
export function forecastSaturation(fleet: FleetPressure): SaturationForecast {
  const { utilise, intentLoad } = saturationParts(fleet);
  const prof = fleetContentionProfile();
  return forecastCore(utilise, intentLoad, prof.hourlyAvg, prof.currentScore, prof.troughHours);
}

/** Per-agent forecast — the "team" view for handoff orchestration.
 *  Same learned fleet hour-of-day ledger (contention is a shared
 *  rhythm), but utilization and intent load are scoped to THIS agent:
 *  its own running/capacity/queued plus only its live intents. Two
 *  agents therefore get genuinely different forecasts — one cresting,
 *  one in a trough — which is exactly what handoff matching needs. */
export function forecastAgentSaturation(agentId: string, fleet: FleetPressure): SaturationForecast {
  const prof = fleetContentionProfile();
  const utilise = fleet.capacity > 0 ? Math.min(1, fleet.running / fleet.capacity) : 0;
  const ownIntents = activeFleetIntents(undefined, 50).filter((i) => i.agentId === agentId).length;
  const intentLoad = Math.min(1, ownIntents / 8);
  return forecastCore(utilise, intentLoad, prof.hourlyAvg, prof.currentScore, prof.troughHours);
}

export interface FleetFocus {
  saturation: number;
  forecast: SaturationForecast;
  level: 'calm' | 'busy' | 'peak';
  running: number;
  capacity: number;
  queued: number;
  liveIntents: number;
  contentionScore: number;
  /** Fleet alignment posture: 'protect' when a peak is forecast inside
   *  the lead window (or saturation is already peak) — the whole crew
   *  shields interrupts early and exempts deep work from rescheduling. */
  posture: 'protect' | 'normal';
  /** How many queued tasks declared deepWork — what we're protecting. */
  deepWorkQueued: number;
  /** Live deep-work intents broadcasting right now — siblings in
   *  protected focus windows the whole fleet routes around. */
  deepWorkActive: number;
  /** Bounded MPC posture from the resonance observer — tail risk,
   *  entropy state, capacity stress. live=false when the observer
   *  snapshot is absent or stale (posture is then neutral). */
  resonance: {
    live: boolean;
    tailRisk: number;
    noisy: boolean;
    rigid: boolean;
    capacityStress: boolean;
    ageMs: number | null;
    summary: string;
  };
}

/** "See when the whole team is at peak energy" — one honest snapshot. */
export function fleetFocusSnapshot(p: FleetPressure): FleetFocus {
  const saturation = fleetSaturation(p);
  const prof = fleetContentionProfile();
  const forecast = forecastSaturation(p);
  const th = adaptiveThresholds();
  const live = activeFleetIntents(undefined, 50);
  const deepWorkActive = live.filter((i) => i.deepWork).length;
  const posture =
    saturation >= th.focusThreshold ||
    (forecast.peakEtaMin != null && forecast.peakEtaMin <= th.forecastLeadMin) ||
    deepWorkActive > 0
      ? 'protect'
      : 'normal';
  return {
    saturation: Math.round(saturation * 1000) / 1000,
    forecast,
    level: saturation >= 0.75 ? 'peak' : saturation >= th.focusThreshold ? 'busy' : 'calm',
    running: p.running,
    capacity: p.capacity,
    queued: p.queued,
    liveIntents: live.length,
    contentionScore: prof.currentScore,
    posture,
    deepWorkQueued: p.deepWorkQueued ?? 0,
    deepWorkActive,
    resonance: (() => {
      const rp = resonancePosture();
      return {
        live: rp.live,
        tailRisk: +rp.tailRisk.toFixed(3),
        noisy: rp.noisy,
        rigid: rp.rigid,
        capacityStress: rp.capacityStress,
        ageMs: rp.ageMs === null ? null : Math.round(rp.ageMs / 1000),
        summary: rp.summary,
      };
    })(),
  };
}

export function collectTaskPaths(input: Record<string, unknown> | undefined): string[] {
  const out = new Set<string>();
  const add = (v: unknown) => {
    if (typeof v === 'string' && v.trim()) out.add(v.trim().replace(/^file:/, ''));
  };
  const inp = input || {};
  for (const k of ['path', 'file', 'outputPath', 'output', 'target']) add(inp[k]);
  for (const k of ['paths', 'files', 'outputs']) {
    const arr = inp[k];
    if (Array.isArray(arr)) arr.forEach(add);
    else if (typeof arr === 'string') arr.split(/[\s,]+/).forEach(add);
  }
  return [...out].slice(0, 24);
}

function nextTroughStart(troughHours: number[], now: number): number | null {
  if (!troughHours.length) return null;
  const set = new Set(troughHours);
  // Scan hour boundaries forward up to the horizon; first trough hour wins.
  const firstHour = Math.ceil(now / 3_600_000) * 3_600_000;
  for (let t = firstHour; t <= now + SHIFT_HORIZON_MS; t += 3_600_000) {
    if (set.has(new Date(t).getUTCHours())) return t;
  }
  return null;
}

/** Compute how long this task should wait before dispatch, and why.
 *  Pure read of fleet state — safe to call on every pump; the caller
 *  decides whether to defer (and caps repeated deferrals). */
export function planTaskDispatch(task: {
  id: string;
  kind?: string;
  input?: Record<string, unknown>;
}, fleet?: FleetPressure): DispatchPlan {
  const input = task.input || {};
  const priority = taskLockPriority({ input });
  const reasons: string[] = [];
  let delayMs = 0;

  // Deep work is the protected class — the fleet aligns AROUND it,
  // never moves it. Every deferral branch below (intent yield,
  // forecast shift, trough shift, stagger) is skipped; the lock layer
  // still arbitrates real resource conflicts at acquire time, now with
  // the deep-work priority floor from taskLockPriority.
  if (isDeepWorkTask(task)) return { delayMs: 0, reasons: [] };

  const th = adaptiveThresholds();

  // 0. Focus shield — runs BEFORE the pathless bypass: housekeeping
  //    kinds carry no file paths by design, but during fleet-wide peak
  //    saturation they are exactly the "meeting creep" that fragments
  //    deep work. Bounded yield, never a lock-layer concern.
  if (fleet && INTERRUPT_KINDS.has(task.kind || '')) {
    const sat = fleetSaturation(fleet);
    // Predictive: a learned peak landing within the lead window drops
    // the shield threshold so interrupts are declined/shifted BEFORE
    // the crest — not after the fleet is already saturated.
    const fc = forecastSaturation(fleet);
    const early = fc.peakEtaMin != null && fc.peakEtaMin <= th.forecastLeadMin;
    const threshold = early ? th.focusThreshold - 0.2 : th.focusThreshold;
    if (sat >= threshold) {
      delayMs = Math.round(((sat - threshold) / (1 - threshold)) * FOCUS_SHIELD_MAX_MS);
      reasons.push(sat < th.focusThreshold ? 'focus-forecast' : 'focus-shield');
    }
  }

  const paths = collectTaskPaths(input);
  // No declared file targets → no predicted resource conflict → no
  // deferral beyond the focus shield above. Fleet-wide contention must
  // never add latency to interactive/pathless work; it only schedules
  // file-touching tasks.
  if (!paths.length) {
    if (delayMs < MIN_APPLY_MS) return { delayMs: 0, reasons: [] };
    return { delayMs: Math.min(delayMs, MAX_TOTAL_DELAY_MS), reasons };
  }

  // 1. Intent yield: higher-priority live intents overlapping our
  //    declared paths on 2+ files push us back before we start.
  if (paths.length) {
    const wanted = new Set(paths);
    for (const i of activeFleetIntents(task.id, 50)) {
      if (fleetIntentEffectivePriority(i.taskId) <= priority) continue;
      if (i.paths.filter((p) => wanted.has(p)).length < 2) continue;
      const remaining = i.ts + INTENT_TTL_MS - Date.now();
      const d = Math.max(0, Math.min(remaining, INTENT_MAX_DELAY_MS));
      if (d > delayMs) delayMs = d;
      reasons.push(`intent-yield:${i.taskId}`);
    }

    // Deep-work yield: a sibling's live deep-work intent overlapping
    // 2+ of our declared paths means someone's protected focus window
    // is live — route around it fleet-wide, not just on their own
    // queue. Urgent work (priority 3) is exempt; the lock layer still
    // arbitrates real file conflicts at acquire time.
    if (priority < 3) {
      const wanted = new Set(paths);
      for (const i of activeFleetIntents(task.id, 50)) {
        if (!i.deepWork) continue;
        if (i.paths.filter((p) => wanted.has(p)).length < 2) continue;
        const remaining = i.ts + INTENT_TTL_MS - Date.now();
        const d = Math.max(0, Math.min(remaining, DEEP_WORK_YIELD_MAX_MS));
        if (d > delayMs) delayMs = d;
        reasons.push(`deep-work-yield:${i.taskId}`);
      }
    }
  }

  // Forecast shift: non-critical file work (priority ≤1) yields the
  // coming crest entirely — rescheduled to the first calm window after
  // the predicted peak, not merely staggered around it.
  let forecastShift = false;
  if (fleet && priority <= 1) {
    const fc = forecastSaturation(fleet);
    if (fc.peakEtaMin != null && fc.peakEtaMin <= th.forecastLeadMin && fc.postPeakTroughInMin != null) {
      const shiftMs = fc.postPeakTroughInMin * 60_000;
      if (shiftMs > delayMs) delayMs = shiftMs;
      forecastShift = true;
      reasons.push('forecast-shift');
    }
  }

  // 2+3. Energy-aware placement: learned peak/trough hours plus live
  //      contention pressure. Hard work (priority ≥2) is the candidate
  //      for trough-shifting; everyone gets a bounded stagger under load.
  const prof = fleetContentionProfile();
  const currentHour = new Date().getUTCHours();
  const inPeak = prof.peakHours.includes(currentHour) || prof.currentScore >= 0.6;
  if (inPeak) {
    const trough = nextTroughStart(prof.troughHours, Date.now());
    if (trough != null) {
      const shift = Math.min(trough - Date.now(), MAX_TOTAL_DELAY_MS);
      if (shift > delayMs) delayMs = shift;
      reasons.push('trough-shift');
    }
  }
  if (prof.currentScore >= STAGGER_AT_SCORE) {
    // Lower-priority work absorbs more stagger; urgent work barely notices.
    const stagger = prof.currentScore * STAGGER_SCALE_MS * (4 - priority);
    if (stagger > delayMs) delayMs = stagger;
    reasons.push('contention-stagger');
  }

  // Resonance MPC overlay — bounded, additive-only modulation from the
  // observer's fleet-health snapshot (tail risk, entropy, capacity).
  // Runs after the base plan; can only ever increase delay for
  // non-urgent work, never decrease it. See resonance-controller.ts.
  const overlay = resonanceDispatchOverlay(task, delayMs, priority);
  const totalDelay = delayMs + overlay.extraDelayMs;
  if (totalDelay < MIN_APPLY_MS) {
    return { delayMs: 0, reasons: [], resonance: overlay.actuation };
  }
  const cap = forecastShift ? FORECAST_SHIFT_MAX_MS : MAX_TOTAL_DELAY_MS;
  return {
    delayMs: Math.min(delayMs, cap) + overlay.extraDelayMs,
    reasons: [...reasons, ...overlay.reasons],
    resonance: overlay.actuation,
  };
}
