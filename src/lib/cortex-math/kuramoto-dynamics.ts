/**
 * kuramoto-dynamics — a FORWARD model of her attentional ensemble.
 *
 * cognitive-kuramoto.ts measures synchrony (descriptor). This module
 * simulates it (engine): fit each source's natural frequency ω from
 * its empirical firing rate, estimate global coupling K from
 * co-bid synchrony, then integrate
 *
 *   θ̇ᵢ = ωᵢ + (K/N) Σⱼ sin(θⱼ − θᵢ)
 *
 * forward and report the predicted order parameter R(t). The output
 * is an ignition forecast: the horizon window where R crosses the
 * synchronization threshold — when her workspace is predicted to
 * crystallize.
 *
 * Fitting (honest, moment-based):
 *  - ωᵢ = event rate of source i in rad/cycle (events per CYCLE_MS,
 *    scaled so mean ω = 1 for identifiability)
 *  - K = mean pairwise phase-locking value of co-bidding sources,
 *    mapped into Kuramoto coupling units — documented approximation,
 *    not a maximum-likelihood fit.
 *
 * Simulation: classic RK4 on the Kuramoto flow, dt = 1/240 cycle,
 * horizon = 4 cycles (~2h at CYCLE_MS=30min). Deterministic.
 */

import { sourceLabel } from './cognitive-kuramoto';

const CYCLE_MS = 30 * 60_000;

export interface KuramotoForecast {
  sources: number;
  fittedOmega: Array<{ source: string; omega: number; events: number }>;
  couplingK: number;
  /** Predicted order parameter at horizons (fractions of a cycle). */
  rTrajectory: Array<{ tCycles: number; R: number }>;
  /** First horizon where predicted R ≥ 0.7 (ignition threshold). */
  ignitionAtCycles: number | null;
  /** Peak predicted R over the horizon. */
  peakR: number;
  interpretation: string;
  note: string;
}

interface RawDecision {
  ts?: number;
  winner?: { kind?: string; text?: string };
  candidates?: Array<{ kind?: string; text?: string; score?: number }>;
}

/** Extract per-source event counts + mean phase from decisions. */
function sourceStats(decisions: RawDecision[]) {
  const times = new Map<string, number[]>();
  let tMin = Infinity, tMax = -Infinity;
  for (const d of decisions) {
    const ts = typeof d.ts === 'number' ? d.ts : NaN;
    if (!Number.isFinite(ts)) continue;
    tMin = Math.min(tMin, ts); tMax = Math.max(tMax, ts);
    const seen = new Set<string>();
    for (const c of d.candidates || []) {
      const s = sourceLabel(String(c.text || ''), String(c.kind || 'inner'));
      if (seen.has(s)) continue;
      seen.add(s);
      const arr = times.get(s) || [];
      arr.push(ts); times.set(s, arr);
    }
  }
  const spanCycles = Math.max((tMax - tMin) / CYCLE_MS, 0.5);
  return { times, spanCycles, tMin };
}

/** Mean phase-locking value between two event series on the cycle:
 *  |mean e^{i(θa−θb)}| — 1 = perfectly locked, 0 = independent. */
function phaseLock(a: number[], b: number[], tMin: number): number {
  if (!a.length || !b.length) return 0;
  // Pair each a-event with nearest b-event within half a cycle.
  let re = 0, im = 0, n = 0;
  const bSorted = [...b].sort((x, y) => x - y);
  for (const ta of a) {
    // binary search nearest
    let lo = 0, hi = bSorted.length - 1;
    while (lo < hi) { const m = (lo + hi) >> 1; if (bSorted[m] < ta) lo = m + 1; else hi = m; }
    for (const j of [lo - 1, lo, lo + 1]) {
      if (j < 0 || j >= bSorted.length) continue;
      const dt = Math.abs(bSorted[j] - ta);
      if (dt > CYCLE_MS / 2) continue;
      const pa = ((ta - tMin) % CYCLE_MS) / CYCLE_MS * 2 * Math.PI;
      const pb = ((bSorted[j] - tMin) % CYCLE_MS) / CYCLE_MS * 2 * Math.PI;
      re += Math.cos(pa - pb); im += Math.sin(pa - pb); n++;
      break;
    }
  }
  return n ? Math.hypot(re, im) / n : 0;
}

/** Fit ω/K and simulate the ensemble forward. */
export function kuramotoForecast(decisions: RawDecision[]): KuramotoForecast | null {
  const { times, spanCycles, tMin } = sourceStats(decisions);
  const sources = [...times.entries()].filter(([, v]) => v.length >= 3).map(([s, v]) => ({ s, n: v.length }));
  if (sources.length < 3) return null;

  // ω: firing rate in cycles⁻¹, mean-centered to 1 rad/cycle-ish scale.
  // Natural frequencies in Kuramoto are rad/time; we work in cycle units:
  // ωᵢ = events per cycle × 2π, normalized so ⟨ω⟩ = 1 cycle⁻¹.
  const rates = sources.map((s) => s.n / spanCycles);
  const meanRate = rates.reduce((a, b) => a + b, 0) / rates.length;
  const fittedOmega = sources.map((s, i) => ({
    source: s.s,
    omega: +(rates[i] / meanRate).toFixed(4), // relative natural freq
    events: s.n,
  }));

  // K: mean pairwise PLV across co-bidding pairs, mapped to coupling.
  // PLV ∈ [0,1]; K ≈ 4·meanPLV is the standard order-of-magnitude map
  // for onset near K_c ≈ 2/(π·g(0)) — documented approximation.
  let plvSum = 0, plvN = 0;
  const srcArr = sources.map((s) => s.s);
  for (let i = 0; i < srcArr.length; i++) {
    for (let j = i + 1; j < srcArr.length; j++) {
      const plv = phaseLock(times.get(srcArr[i])!, times.get(srcArr[j])!, tMin);
      plvSum += plv; plvN++;
    }
  }
  const meanPlv = plvN ? plvSum / plvN : 0;
  const K = +(4 * meanPlv).toFixed(4);

  // Initial phases: each source's circular mean phase from its events.
  const N = sources.length;
  const theta = sources.map((s) => {
    const evs = times.get(s.s)!;
    let re = 0, im = 0;
    for (const t of evs) {
      const ph = ((t - tMin) % CYCLE_MS) / CYCLE_MS * 2 * Math.PI;
      re += Math.cos(ph); im += Math.sin(ph);
    }
    return Math.atan2(im, re);
  });
  // ω in rad per cycle: relative rate × 2π (mean ω = 2π rad/cycle).
  const omega = fittedOmega.map((o) => o.omega * 2 * Math.PI);

  // RK4 integrate θ̇ = ω + (K/N)Σ sin(θⱼ−θᵢ), t in cycles.
  const deriv = (th: number[]) => th.map((ti, i) => {
    let s = 0;
    for (let j = 0; j < N; j++) s += Math.sin(th[j] - ti);
    return omega[i] + (K / N) * s;
  });
  const orderR = (th: number[]) => {
    let re = 0, im = 0;
    for (const t of th) { re += Math.cos(t); im += Math.sin(t); }
    return Math.hypot(re, im) / N;
  };

  const HORIZON = 4; // cycles
  const DT = 1 / 240;
  const rTrajectory: Array<{ tCycles: number; R: number }> = [];
  let th = [...theta];
  let t = 0;
  let ignitionAt: number | null = null;
  let peakR = 0;
  const steps = Math.floor(HORIZON / DT);
  for (let s = 0; s <= steps; s++) {
    if (s % Math.round(0.25 / DT) === 0) {
      const R = orderR(th);
      rTrajectory.push({ tCycles: +t.toFixed(3), R: +R.toFixed(4) });
      peakR = Math.max(peakR, R);
      if (ignitionAt === null && R >= 0.7 && t > 0.1) ignitionAt = +t.toFixed(3);
    }
    // RK4 step
    const k1 = deriv(th);
    const k2 = deriv(th.map((x, i) => x + (DT / 2) * k1[i]));
    const k3 = deriv(th.map((x, i) => x + (DT / 2) * k2[i]));
    const k4 = deriv(th.map((x, i) => x + DT * k3[i]));
    th = th.map((x, i) => x + (DT / 6) * (k1[i] + 2 * k2[i] + 2 * k3[i] + k4[i]));
    t += DT;
  }

  let interpretation: string;
  if (K < 0.5) interpretation = 'weakly coupled ensemble — phases will drift apart';
  else if (ignitionAt !== null) interpretation = `predicted ignition in ~${(ignitionAt * 30).toFixed(0)}min (R crosses 0.7)`;
  else if (peakR > 0.6) interpretation = 'near-critical — hovering below ignition';
  else interpretation = 'synchronized but sub-critical';

  return {
    sources: N,
    fittedOmega,
    couplingK: K,
    rTrajectory,
    ignitionAtCycles: ignitionAt,
    peakR: +peakR.toFixed(4),
    interpretation,
    note: 'Forward Kuramoto sim (RK4, dt=1/240 cycle, 4-cycle horizon) on attention-source ensemble. ω = relative firing rates; K = 4×mean pairwise PLV (documented approximation, not ML fit). Ignition = predicted R≥0.7.',
  };
}
