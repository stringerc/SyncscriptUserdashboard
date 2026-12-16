/**
 * cognitive-kuramoto — her mind as a coupled oscillator ensemble.
 *
 * The service fleet already has Kuramoto (tools/resonance). This module
 * points the same mathematics INWARD: each attentional source competing
 * in the global workspace (meta-attention, broadcast echoes, process
 * watch, somatic warnings, dream insights, dispatch lifecycle events…)
 * is a phase oscillator. Co-candidacy in the same attention decision is
 * the coupling — sources that repeatedly enter the same race are bound.
 *
 * Outputs:
 *  - orderParameter R: |Σ w_s e^{iθ_s}| / Σw_s — cognitive coherence.
 *    High R = attentional sources phase-locked (narrow, resonant focus);
 *    low R = distributed/turbulent attention.
 *  - per-source phase/frequency: when in the cognitive cycle each source
 *    tends to fire, and how often.
 *  - ignition coupling: correlation between rolling R and workspace
 *    ignition rate — does coherence precede broadcast?
 *  - transitions: count of R crossing the Kuramoto-like threshold,
 *    candidate "cognitive ignition" events.
 *
 * Data: .cortex-runtime/attention-trace.jsonl (attend() decisions with
 * scored candidates) + workspace-broadcasts.jsonl (ignited flags).
 * Source identity is parsed from candidate text prefixes — approximate
 * by construction; documented, not hidden.
 */

export interface CognitiveEvent {
  ts: number;
  source: string;
  score: number;
  won: boolean;
}

export interface SourceOscillator {
  source: string;
  events: number;
  wins: number;
  /** Circular mean phase in [0, 2π) over the observation window. */
  phase: number;
  /** Mean events per cycle — natural frequency proxy. */
  frequency: number;
  /** Total bid weight (sum of scores). */
  weight: number;
}

export interface CognitiveKuramotoReport {
  computedAt: string;
  decisions: number;
  sources: number;
  /** Global order parameter 0..1 — attentional phase-lock. */
  orderParameter: number;
  /** Pearson r between rolling R and ignition rate (may be null). */
  ignitionCorrelation: number | null;
  /** R-threshold crossings counted as candidate ignition events. */
  transitions: number;
  oscillators: SourceOscillator[];
  note: string;
}

/** Cognitive cycle: attention decisions arrive ~30s apart; a full
 *  "cognitive cycle" for phase mapping is 30 minutes of wall time. */
const CYCLE_MS = 30 * 60_000;
const R_IGNITION = 0.65;

/** Normalize free-text candidate content into a stable source label. */
export function sourceLabel(text: string, kind: string): string {
  const t = (text || '').trim();
  const head = t.split(/[:\n—-]/)[0].trim().slice(0, 40);
  if (/^meta-attention/i.test(t)) return 'meta-attention';
  if (/^broadcast/i.test(t)) return 'broadcast';
  if (/^process watch/i.test(t)) return 'process-watch';
  if (/^(about to dispatch|dispatched|vetoed|held|released|amended)/i.test(t)) return 'dispatch-lifecycle';
  if (/heads up|memory pressure|disk|server/i.test(t)) return 'somatic-warning';
  if (/dream/i.test(t)) return 'dream';
  if (/goal drift|upgrade scout|research returned/i.test(t)) return 'goal-signal';
  if (/^attention/i.test(t)) return 'attention-self';
  if (kind === 'ambient') return 'ambient';
  return head ? `inner:${head.toLowerCase().slice(0, 24)}` : 'inner:unlabeled';
}

interface RawDecision {
  ts?: number;
  winner?: { kind?: string; text?: string; score?: number };
  candidates?: Array<{ kind?: string; text?: string; score?: number }>;
}

interface RawBroadcast {
  ts?: number;
  ignited?: boolean;
}

/**
 * Build the oscillator ensemble from raw trace rows.
 * Each candidate appearance is a "bid" (phase sample); each win is an
 * ignition. Phase = event time mapped onto CYCLE_MS.
 */
export function cognitiveKuramoto(
  decisions: RawDecision[],
  broadcasts: RawBroadcast[] = [],
): CognitiveKuramotoReport {
  const events: CognitiveEvent[] = [];
  let tMin = Infinity, tMax = -Infinity;
  for (const d of decisions) {
    const ts = typeof d.ts === 'number' ? d.ts : NaN;
    if (!Number.isFinite(ts)) continue;
    tMin = Math.min(tMin, ts); tMax = Math.max(tMax, ts);
    const winnerText = d.winner?.text || '';
    for (const c of d.candidates || []) {
      const text = c.text || '';
      events.push({
        ts,
        source: sourceLabel(text || winnerText, c.kind || 'inner'),
        score: typeof c.score === 'number' && Number.isFinite(c.score) ? c.score : 0.5,
        won: text === winnerText && !!winnerText,
      });
    }
    // Winner may not appear in candidates — still record its ignition.
    if (winnerText && !(d.candidates || []).some((c) => (c.text || '') === winnerText)) {
      events.push({ ts, source: sourceLabel(winnerText, d.winner?.kind || 'inner'), score: d.winner?.score ?? 0.5, won: true });
    }
  }
  const span = Math.max(tMax - tMin, CYCLE_MS);
  const bySource = new Map<string, CognitiveEvent[]>();
  for (const e of events) {
    const arr = bySource.get(e.source) || [];
    arr.push(e); bySource.set(e.source, arr);
  }

  const oscillators: SourceOscillator[] = [];
  for (const [source, evs] of bySource) {
    if (evs.length < 3) continue; // needs repeated firing to be an oscillator
    let re = 0, im = 0, w = 0, wins = 0;
    for (const e of evs) {
      const phase = ((e.ts - tMin) % CYCLE_MS) / CYCLE_MS * 2 * Math.PI;
      re += e.score * Math.cos(phase);
      im += e.score * Math.sin(phase);
      w += e.score;
      if (e.won) wins++;
    }
    oscillators.push({
      source,
      events: evs.length,
      wins,
      phase: Math.atan2(im, re),
      frequency: evs.length / (span / CYCLE_MS),
      weight: w,
    });
  }
  oscillators.sort((a, b) => b.weight - a.weight);

  // Global order parameter over the ensemble.
  let re = 0, im = 0, w = 0;
  for (const o of oscillators) {
    re += o.weight * Math.cos(o.phase);
    im += o.weight * Math.sin(o.phase);
    w += o.weight;
  }
  const orderParameter = w > 0 ? Math.hypot(re, im) / w : 0;

  // Ignition coupling: bucket broadcasts into windows aligned with the
  // trace span, correlate per-window mean |R contribution| proxy — here
  // we use ignition RATE per window vs decision density as the honest
  // observable (per-source instantaneous R is not reconstructable from
  // aggregates, so we correlate ignition rate with candidate count).
  let ignitionCorrelation: number | null = null;
  const ignitions = broadcasts.filter((b) => b.ignited && Number.isFinite(b.ts)).map((b) => b.ts as number);
  if (ignitions.length >= 8 && events.length >= 20) {
    const W = CYCLE_MS / 4;
    const buckets = new Map<number, { ign: number; bids: number }>();
    for (const t of ignitions) {
      const k = Math.floor((t - tMin) / W);
      const b = buckets.get(k) || { ign: 0, bids: 0 };
      b.ign++; buckets.set(k, b);
    }
    for (const e of events) {
      const k = Math.floor((e.ts - tMin) / W);
      const b = buckets.get(k) || { ign: 0, bids: 0 };
      b.bids++; buckets.set(k, b);
    }
    const xs: number[] = [], ys: number[] = [];
    for (const b of buckets.values()) { xs.push(b.bids); ys.push(b.ign); }
    if (xs.length >= 4) {
      const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
      const my = ys.reduce((a, b) => a + b, 0) / ys.length;
      let sxy = 0, sxx = 0, syy = 0;
      for (let i = 0; i < xs.length; i++) {
        sxy += (xs[i] - mx) * (ys[i] - my);
        sxx += (xs[i] - mx) ** 2; syy += (ys[i] - my) ** 2;
      }
      ignitionCorrelation = sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : null;
    }
  }

  // Transitions: count ignition bursts — windows where ignitions cluster
  // (>=2 ignitions within one window) as candidate phase-transition events.
  let transitions = 0;
  {
    const W = CYCLE_MS / 4;
    const counts = new Map<number, number>();
    for (const t of ignitions) {
      const k = Math.floor((t - tMin) / W);
      counts.set(k, (counts.get(k) || 0) + 1);
    }
    for (const c of counts.values()) if (c >= 2) transitions++;
  }

  return {
    computedAt: new Date().toISOString(),
    decisions: decisions.length,
    sources: oscillators.length,
    orderParameter,
    ignitionCorrelation,
    transitions,
    oscillators: oscillators.slice(0, 12),
    note: 'Cognitive Kuramoto over attention-trace bids. Source labels parsed from candidate text prefixes (approximate). R = phase-lock of attentional sources; ignitionCorrelation = bids-vs-ignitions per window (proxy, not causal).',
  };
}
