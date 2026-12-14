/**
 * kev.ts — Cortex's local calibrated decision model (jaredpalmer/kev).
 *
 * Kev-0.8B serves typed decisions (noul/choice/score → calibrated
 * probabilities) on MLX at KEV_URL (default :8010). It is NOT a chat
 * model and NOT an oracle — it is a cheap, fast, local pre-filter for
 * the fuzzy middle of her judgment calls, leaving reason-tier LLM
 * tokens for what actually needs them.
 *
 * Discipline: kev answers are ADVISORY until measured. Callers log
 * kevDecide results beside the authoritative outcome (shadow mode) so
 * her own labeled history can later fine-tune or gate on it.
 */

const IS_NODE = typeof window === 'undefined' && typeof process !== 'undefined' && !!process?.versions?.node;
// Client-bundle safe: this module is reachable from client imports
// (self-state → vitals), so every process.* access must be guarded —
// an unguarded top-level read crashes the visualizer with
// "process is not defined".
const env = (k: string, d: string) => (typeof process !== 'undefined' ? process.env?.[k] : undefined) ?? d;
const KEV_URL = () => (env('KEV_URL', 'http://127.0.0.1:8010')).replace(/\/$/, '');
const TIMEOUT_MS = Number(env('KEV_TIMEOUT_MS', '12000'));

export interface KevQuestion {
  type: 'noul' | 'choice' | 'score';
  instructions?: string;
  criteria?: unknown;
}
export interface KevAnswer {
  type: string;
  noul?: number;
  choice?: string;
  score?: number;
  probabilities?: Record<string, number>;
  confidence?: number;
  legend?: Record<string, string>;
}
export interface KevResult {
  ok: boolean;
  answers?: Record<string, KevAnswer>;
  latencyMs?: number;
  error?: string;
  unreachable?: boolean;
}

// Circuit breaker: after consecutive failures, skip calls for a cool
// window instead of paying the timeout on every gate.
let consecutiveFailures = 0;
let circuitOpenUntil = 0;
const CIRCUIT_TRIP = 3;
const CIRCUIT_MS = 60_000;

let lastHealth: { at: number; reachable: boolean; model?: string; backend?: string; latencyMs?: number } | null = null;

/** Sync snapshot of the last probe — for vitals/self-state (no I/O). */
export function getKevStatus(): { reachable: boolean | null; model?: string; backend?: string; ageSec: number | null } {
  if (!lastHealth) return { reachable: null, ageSec: null };
  return { reachable: lastHealth.reachable, model: lastHealth.model, backend: lastHealth.backend, ageSec: Math.round((Date.now() - lastHealth.at) / 1000) };
}

/** Health probe for vitals — cheap GET /v1/models, 3s timeout. */
export async function kevHealth(): Promise<{ reachable: boolean; model?: string; backend?: string; latencyMs?: number }> {
  if (!IS_NODE) return { reachable: false };
  // Throttle: vitals polls this on a cadence; a fresh probe (<60s) is
  // returned without hitting the server again.
  if (lastHealth && Date.now() - lastHealth.at < 60_000) {
    return { reachable: lastHealth.reachable, model: lastHealth.model, backend: lastHealth.backend, latencyMs: lastHealth.latencyMs };
  }
  const t0 = Date.now();
  try {
    const r = await fetch(`${KEV_URL()}/v1/models`, { signal: AbortSignal.timeout(3000) });
    if (!r.ok) { lastHealth = { at: Date.now(), reachable: false }; return { reachable: false }; }
    const j: any = await r.json();
    const m = Array.isArray(j?.models) ? j.models[0] : null;
    lastHealth = { at: Date.now(), reachable: true, model: m?.name, backend: m?.backend, latencyMs: Date.now() - t0 };
    return { reachable: true, model: m?.name, backend: m?.backend, latencyMs: Date.now() - t0 };
  } catch {
    lastHealth = { at: Date.now(), reachable: false };
    return { reachable: false };
  }
}

/**
 * Ask Kev typed questions about a state. Returns probabilities —
 * callers decide what they mean. Never throws; unreachable →
 * {ok:false, unreachable:true} after circuit-breaker allowance.
 */
export async function kevDecide(state: string, questions: Record<string, KevQuestion>): Promise<KevResult> {
  if (!IS_NODE) return { ok: false, error: 'requires Node runtime' };
  if (Date.now() < circuitOpenUntil) return { ok: false, unreachable: true, error: 'circuit open' };
  const t0 = Date.now();
  try {
    const r = await fetch(`${KEV_URL()}/v1/systemone`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ state: String(state).slice(0, 24000), model: 'kev-latest', questions }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j: any = await r.json();
    consecutiveFailures = 0;
    lastHealth = { at: Date.now(), reachable: true, latencyMs: Date.now() - t0 };
    return { ok: true, answers: j?.answers || {}, latencyMs: Date.now() - t0 };
  } catch (e: any) {
    consecutiveFailures += 1;
    if (consecutiveFailures >= CIRCUIT_TRIP) circuitOpenUntil = Date.now() + CIRCUIT_MS;
    lastHealth = { at: Date.now(), reachable: false };
    return { ok: false, unreachable: true, error: String(e?.message || e).slice(0, 160), latencyMs: Date.now() - t0 };
  }
}

/** Convenience: single yes/no question → P(yes) or null. */
export async function kevNoul(state: string, instructions: string, trueDesc?: string, falseDesc?: string): Promise<number | null> {
  const r = await kevDecide(state, {
    q: {
      type: 'noul',
      instructions,
      criteria: { ...(trueDesc ? { true: trueDesc } : {}), ...(falseDesc ? { false: falseDesc } : {}) },
    },
  });
  const v = r.answers?.q?.noul;
  return typeof v === 'number' ? v : null;
}
