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
}

const NEUTRAL: ResonancePosture = {
  tailRisk: 0, noisy: false, rigid: false, capacityStress: false,
  ageMs: null, live: false, summary: 'resonance: no live snapshot',
};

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
      };
    }
  }
  cache = { at: now, posture };
  return posture;
}

/** Test hook — drop the cached posture. */
export function resetResonanceControllerCache(): void {
  cache = null;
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

/**
 * Resonance overlay for planTaskDispatch. Returns extra delayMs (≥0) and
 * reason strings. Called AFTER the base plan is computed — additive only.
 *
 * @param task      the dispatch candidate (id/kind/input for logging)
 * @param baseDelay the delay the base scheduler already decided
 * @param priority  taskLockPriority score (0=normal,1=low,2+=urgent/exempt)
 */
export function resonanceDispatchOverlay(
  task: { id: string; kind?: string },
  baseDelay: number,
  priority: number,
): { extraDelayMs: number; reasons: string[] } {
  if (priority >= 2) return { extraDelayMs: 0, reasons: [] }; // urgent exempt
  const p = resonancePosture();
  if (!p.live) return { extraDelayMs: 0, reasons: [] };

  const scale = priority === 1 ? 0.5 : 1.0;
  let extra = 0;
  const reasons: string[] = [];

  // Tail collapse → hold non-critical dispatch. The fleet's model services
  // are the substrate every agent task eventually hits; piling on while
  // Q999 is exploding just deepens the queue.
  if (p.tailRisk > 0) {
    const add = Math.round(p.tailRisk * MAX_EXTRA_DELAY_MS * scale);
    if (add > 0) {
      extra += add;
      reasons.push(`resonance-tail:${p.tailRisk.toFixed(2)}`);
    }
  }

  // Noisy rhythm → bounded stagger so we don't add to burst alignment.
  if (p.noisy) {
    const add = Math.round(90_000 * scale);
    extra += add;
    reasons.push('resonance-noisy');
  }

  // Rigid rhythm → possible synchronized stall; small extra caution.
  if (p.rigid) {
    const add = Math.round(60_000 * scale);
    extra += add;
    reasons.push('resonance-rigid');
  }

  // Capacity stress → strongest signal: most always-on infra is dark.
  if (p.capacityStress) {
    const add = Math.round(MAX_EXTRA_DELAY_MS * 0.5 * scale);
    extra += add;
    reasons.push('resonance-capacity');
  }

  extra = Math.min(extra, MAX_EXTRA_DELAY_MS);
  if (extra > 0 && (baseDelay + extra) >= 60_000) {
    logActuation({
      taskId: task.id, kind: task.kind, priority,
      baseDelayMs: baseDelay, extraDelayMs: extra, totalDelayMs: baseDelay + extra,
      posture: p.summary, reasons,
    });
  }
  return { extraDelayMs: extra, reasons };
}

/** Snapshot for endpoints / fleetFocus — posture + freshness, no secrets. */
export function resonanceControlStatus(): ResonancePosture & { actuationsLogged: boolean } {
  const p = resonancePosture();
  return { ...p, actuationsLogged: fs.existsSync(ACTUATIONS_LOG) };
}
