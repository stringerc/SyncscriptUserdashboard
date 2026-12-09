/**
 * Fleet outcomes — Cortex's closed-loop wish: measure whether deep-work
 * protection actually WORKED, then adapt the fleet's own rhythm.
 *
 * A "protect cycle" is one contiguous window where the fleet posture is
 * 'protect' (saturation high or a peak forecast inside the lead window).
 * The runtime opens/closes cycles from the 15s sweeper; task dispatch,
 * completion, and schedule-deferral hooks feed counters. When a cycle
 * closes it is appended to .cortex-runtime/fleet-outcomes.json (bounded
 * ring) and the adaptive thresholds retune:
 *
 *   - interrupts leaking through (>1.5 context switches/cycle) → tighten:
 *     protect earlier (lower saturation threshold) and wider (longer
 *     forecast lead window).
 *   - clean cycles (≤0.5 switches AND ≥1 deep-work completion) → relax:
 *     stop over-shielding, raise the bar back toward defaults.
 *
 * Adaptation needs ≥5 settled cycles (≥60s each) before it touches the
 * thresholds — the fleet learns its rhythm from evidence, not vibes.
 * Thresholds persist, so a restart doesn't forget what the fleet learned.
 * Honest bounds: focus ∈ [0.55, 0.85], lead ∈ [60, 300] minutes.
 */

import fs from 'node:fs';
import path from 'node:path';

const OUTCOMES_FILE =
  process.env.CORTEX_FLEET_OUTCOMES_FILE ||
  path.resolve(process.cwd(), '.cortex-runtime', 'fleet-outcomes.json');
const MAX_CYCLES = 200;
const MIN_CYCLES_TO_ADAPT = 5;
const MIN_CYCLE_MS = 60_000;

const DEFAULT_FOCUS = 0.7;
const DEFAULT_LEAD_MIN = 180;
const FOCUS_MIN = 0.55, FOCUS_MAX = 0.85;
const LEAD_MIN_MIN = 60, LEAD_MIN_MAX = 300;
const TIGHTEN_SWITCHES = 1.5;
const RELAX_SWITCHES = 0.5;

export interface ProtectCycle {
  startedAt: number;
  endedAt: number | null;
  /** Deep-work tasks queued when the window opened. */
  deepWorkQueued: number;
  /** Deep-work tasks that completed while the window was open. */
  deepWorkCompleted: number;
  /** Non-deep-work tasks dispatched during the window — the context
   *  switches the protection failed to prevent. */
  contextSwitches: number;
  /** Scheduler deferrals issued during the window. */
  deferrals: number;
}

export interface HandoffRecord {
  taskId: string;
  fromAgent: string;
  toAgent: string;
  kind: string;
  ok: boolean;
  durationMs: number;
  at: number;
}

interface OutcomesState {
  cycles: ProtectCycle[];
  thresholds: { focus: number; leadMin: number };
  /** Executed handoffs with their terminal outcomes — the
   *  collaboration-yield ledger. Did moving work across teams
   *  accelerate delivery or just relocate the wait? */
  handoffs: HandoffRecord[];
}

let state: OutcomesState | null = null;
let active: ProtectCycle | null = null;

function load(): OutcomesState {
  if (state) return state;
  try {
    const raw = JSON.parse(fs.readFileSync(OUTCOMES_FILE, 'utf8'));
    state = {
      cycles: Array.isArray(raw.cycles) ? raw.cycles.slice(-MAX_CYCLES) : [],
      thresholds: {
        focus: typeof raw.thresholds?.focus === 'number' ? raw.thresholds.focus : DEFAULT_FOCUS,
        leadMin: typeof raw.thresholds?.leadMin === 'number' ? raw.thresholds.leadMin : DEFAULT_LEAD_MIN,
      },
      handoffs: Array.isArray(raw.handoffs) ? raw.handoffs.slice(-MAX_CYCLES) : [],
    };
  } catch {
    state = { cycles: [], thresholds: { focus: DEFAULT_FOCUS, leadMin: DEFAULT_LEAD_MIN }, handoffs: [] };
  }
  // An open cycle from a previous process can't be honestly resumed —
  // close it at load time with whatever it observed.
  const open = state.cycles.find((c) => c.endedAt == null);
  if (open) open.endedAt = open.startedAt;
  return state;
}

function persist() {
  try {
    fs.mkdirSync(path.dirname(OUTCOMES_FILE), { recursive: true });
    fs.writeFileSync(OUTCOMES_FILE, JSON.stringify(state), 'utf8');
  } catch { /* persistence is best-effort; memory state still works */ }
}

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

/** Retune thresholds from settled cycles. Runs on every cycle close;
 *  idempotent — it only writes when the tuned values actually move. */
function maybeAdapt() {
  const s = load();
  const settled = s.cycles.filter((c) => c.endedAt != null && c.endedAt - c.startedAt >= MIN_CYCLE_MS);
  if (settled.length < MIN_CYCLES_TO_ADAPT) return;
  const avg = (fn: (c: ProtectCycle) => number) => settled.reduce((a, c) => a + fn(c), 0) / settled.length;
  const avgSwitches = avg((c) => c.contextSwitches);
  const avgCompleted = avg((c) => c.deepWorkCompleted);
  let { focus, leadMin } = s.thresholds;
  if (avgSwitches > TIGHTEN_SWITCHES) {
    // Interrupts are leaking through the shield — protect sooner and wider.
    focus = clamp(focus - 0.05, FOCUS_MIN, FOCUS_MAX);
    leadMin = clamp(leadMin + 30, LEAD_MIN_MIN, LEAD_MIN_MAX);
  } else if (avgSwitches <= RELAX_SWITCHES && avgCompleted >= 1) {
    // Clean windows with real deep-work throughput — stop over-shielding.
    focus = clamp(focus + 0.05, FOCUS_MIN, FOCUS_MAX);
    leadMin = clamp(leadMin - 30, LEAD_MIN_MIN, LEAD_MIN_MAX);
  }
  if (focus !== s.thresholds.focus || leadMin !== s.thresholds.leadMin) {
    s.thresholds = { focus, leadMin };
    persist();
  }
}

/** Called by the runtime sweeper with the current fleet posture.
 *  Opens a cycle when posture flips to 'protect', closes it on the way
 *  back to 'normal'. Cheap: O(1) per call. */
export function observeProtectCycle(isProtect: boolean, deepWorkQueued: number) {
  const s = load();
  if (isProtect && !active) {
    active = {
      startedAt: Date.now(), endedAt: null,
      deepWorkQueued, deepWorkCompleted: 0,
      contextSwitches: 0, deferrals: 0,
    };
  } else if (!isProtect && active) {
    active.endedAt = Date.now();
    s.cycles.push(active);
    if (s.cycles.length > MAX_CYCLES) s.cycles = s.cycles.slice(-MAX_CYCLES);
    active = null;
    persist();
    maybeAdapt();
  }
}

/** True while a protect window is open — dispatch hooks use this to
 *  decide whether an event belongs to a measured cycle. */
export function protectCycleActive(): boolean {
  return active != null;
}

/** A task left the queue and started running. Non-deep-work dispatches
 *  during a protect window ARE context switches — the thing we're
 *  measuring. Deep-work starts are protected throughput, counted at
 *  completion instead. */
export function noteTaskStarted(deepWork: boolean) {
  if (active && !deepWork) active.contextSwitches++;
}

/** A task reached 'completed'. Deep-work completions during a protect
 *  window are the outcome signal — did the protection produce work? */
export function noteTaskCompleted(deepWork: boolean) {
  if (active && deepWork) active.deepWorkCompleted++;
}

/** The scheduler deferred a task — evidence the shield is doing work. */
export function noteScheduleDeferral() {
  if (active) active.deferrals++;
}

/** An approved handoff's task reached a terminal state. Appended to the
 *  persisted ledger so fleetRhythm can report collaboration yield —
 *  which pairings deliver and which just move the queue. */
export function noteHandoffOutcome(rec: Omit<HandoffRecord, 'at'>) {
  const s = load();
  s.handoffs.push({ ...rec, at: Date.now() });
  if (s.handoffs.length > MAX_CYCLES) s.handoffs = s.handoffs.slice(-MAX_CYCLES);
  persist();
}

/** The thresholds the scheduler should actually use — learned from
 *  settled cycles once enough evidence exists, defaults until then. */
export function adaptiveThresholds(): { focusThreshold: number; forecastLeadMin: number } {
  const t = load().thresholds;
  return { focusThreshold: t.focus, forecastLeadMin: t.leadMin };
}

export interface FleetRhythm {
  /** Total recorded cycles (open + closed). */
  cycles: number;
  /** Cycles long enough to count toward adaptation. */
  settledCycles: number;
  adapting: boolean;
  thresholds: { focus: number; leadMin: number };
  /** Honest averages over settled cycles — null until ≥1 settles. */
  avgContextSwitches: number | null;
  avgDeepWorkCompleted: number | null;
  avgDeferrals: number | null;
  /** Whether a protect window is open right now. */
  active: boolean;
  /** The most recently closed cycle, raw — sub-60s blips included. */
  lastCycle: ProtectCycle | null;
  /** Collaboration yield from executed handoffs — did cross-team moves
   *  produce completions, and how fast? Null rates until ≥1 record. */
  handoffs: {
    executed: number;
    succeeded: number;
    successRate: number | null;
    avgDurationMs: number | null;
  };
}

export function fleetRhythm(): FleetRhythm {
  const s = load();
  const settled = s.cycles.filter((c) => c.endedAt != null && c.endedAt - c.startedAt >= MIN_CYCLE_MS);
  const avg = (fn: (c: ProtectCycle) => number) =>
    settled.length ? Math.round((settled.reduce((a, c) => a + fn(c), 0) / settled.length) * 100) / 100 : null;
  return {
    cycles: s.cycles.length + (active ? 1 : 0),
    settledCycles: settled.length,
    adapting: settled.length >= MIN_CYCLES_TO_ADAPT,
    thresholds: { ...s.thresholds },
    avgContextSwitches: avg((c) => c.contextSwitches),
    avgDeepWorkCompleted: avg((c) => c.deepWorkCompleted),
    avgDeferrals: avg((c) => c.deferrals),
    active: active != null,
    lastCycle: s.cycles.length ? s.cycles[s.cycles.length - 1] : null,
    handoffs: (() => {
      const h = s.handoffs;
      if (!h.length) return { executed: 0, succeeded: 0, successRate: null, avgDurationMs: null };
      const ok = h.filter((r) => r.ok);
      return {
        executed: h.length,
        succeeded: ok.length,
        successRate: Math.round((ok.length / h.length) * 100) / 100,
        avgDurationMs: Math.round(h.reduce((a, r) => a + r.durationMs, 0) / h.length),
      };
    })(),
  };
}

/** Test hook — clears in-memory state AND the persisted file so each
 *  test starts clean. Only safe because tests point
 *  CORTEX_FLEET_OUTCOMES_FILE at a tmp path. */
export function _resetFleetOutcomesForTest() {
  state = null;
  active = null;
  try { fs.rmSync(OUTCOMES_FILE, { force: true }); } catch { /* best-effort */ }
}

/** Test hook — injects an already-closed cycle (e.g. one that settled
 *  hours ago) and runs adaptation, so tests don't wait 60s per cycle. */
export function _injectCycleForTest(c: Omit<ProtectCycle, 'endedAt'> & { endedAt?: number | null }) {
  const s = load();
  const cycle: ProtectCycle = { ...c, endedAt: c.endedAt ?? Date.now() };
  s.cycles.push(cycle);
  if (s.cycles.length > MAX_CYCLES) s.cycles = s.cycles.slice(-MAX_CYCLES);
  persist();
  maybeAdapt();
}
