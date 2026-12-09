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
import { taskLockPriority } from './workers-shared';

const INTENT_TTL_MS = 4 * 60_000;          // mirrors fleet-intents INTENT_TTL_MS
const INTENT_MAX_DELAY_MS = 3 * 60_000;    // never park on one intent longer
const STAGGER_AT_SCORE = 0.4;              // live pressure that starts staggering
const STAGGER_SCALE_MS = 20_000;           // score 1.0 → up to 20s × priority weight
const MAX_TOTAL_DELAY_MS = 10 * 60_000;    // trough-shifts never exceed 10min
const SHIFT_HORIZON_MS = 2 * 3_600_000;    // only shift to troughs ≤2h away
const MIN_APPLY_MS = 1_000;                // sub-second plans proceed immediately
// Focus shield: when the whole fleet is saturated, housekeeping kinds
// (message flushes, peer verdicts, idle reflection, group speak) yield
// so they don't fragment deep work — Cortex's "meeting creep" wish.
const FOCUS_THRESHOLD = 0.7;
const FOCUS_SHIELD_MAX_MS = 90_000;
const INTERRUPT_KINDS = new Set(['message_flush', 'idle_reflect', 'group_speak', 'peer_verdict']);

export interface DispatchPlan {
  delayMs: number;
  reasons: string[];
}

/** Live fleet pressure snapshot — supplied by the runtime at pump time. */
export interface FleetPressure {
  running: number;
  capacity: number;
  queued: number;
}

/** 0..1 saturation: utilization dominates, live intents and lock
 *  contention contribute. This is the fleet's "energy" signal. */
export function fleetSaturation(p: FleetPressure): number {
  const util = p.capacity > 0 ? Math.min(1, p.running / p.capacity) : 0;
  const intentLoad = Math.min(1, activeFleetIntents(undefined, 50).length / 8);
  const contention = fleetContentionProfile().currentScore;
  return Math.min(1, 0.55 * util + 0.3 * intentLoad + 0.15 * contention);
}

export interface FleetFocus {
  saturation: number;
  level: 'calm' | 'busy' | 'peak';
  running: number;
  capacity: number;
  queued: number;
  liveIntents: number;
  contentionScore: number;
}

/** "See when the whole team is at peak energy" — one honest snapshot. */
export function fleetFocusSnapshot(p: FleetPressure): FleetFocus {
  const saturation = fleetSaturation(p);
  const prof = fleetContentionProfile();
  return {
    saturation: Math.round(saturation * 1000) / 1000,
    level: saturation >= 0.75 ? 'peak' : saturation >= FOCUS_THRESHOLD ? 'busy' : 'calm',
    running: p.running,
    capacity: p.capacity,
    queued: p.queued,
    liveIntents: activeFleetIntents(undefined, 50).length,
    contentionScore: prof.currentScore,
  };
}

function collectTaskPaths(input: Record<string, unknown> | undefined): string[] {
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

  // 0. Focus shield — runs BEFORE the pathless bypass: housekeeping
  //    kinds carry no file paths by design, but during fleet-wide peak
  //    saturation they are exactly the "meeting creep" that fragments
  //    deep work. Bounded yield, never a lock-layer concern.
  if (fleet && INTERRUPT_KINDS.has(task.kind || '')) {
    const sat = fleetSaturation(fleet);
    if (sat >= FOCUS_THRESHOLD) {
      delayMs = Math.round(((sat - FOCUS_THRESHOLD) / (1 - FOCUS_THRESHOLD)) * FOCUS_SHIELD_MAX_MS);
      reasons.push('focus-shield');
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

  if (delayMs < MIN_APPLY_MS) return { delayMs: 0, reasons: [] };
  return { delayMs: Math.min(delayMs, MAX_TOTAL_DELAY_MS), reasons };
}
