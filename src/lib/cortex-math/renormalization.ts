/**
 * renormalization — Wilson-style coarse-graining of the resonance series.
 *
 * WISH-053: the 10s observer samples are the microscopic theory. Block
 * them into windows of increasing size (10s → ~1min → ~5min → ~30min →
 * hours) — each level is a renormalized description. Two scaling laws
 * come out:
 *
 *  1. Structure-function exponent: RMS fluctuation of the block means
 *     vs window size, F(τ) ~ τ^H. H≈0.5 = white noise (healthy); H→1 =
 *     persistent trends (degradation accumulating); H<0.5 = mean-
 *     reverting (controller working).
 *
 *  2. Coherence decay: how fast R's autocorrelation dies with lag.
 *     Fast decay = memoryless fleet; slow decay = systemic state.
 *
 * The point of RG here: a degradation visible at the DAILY scale is
 * already determined by the 10s fluctuations — the exponent lets her
 * extrapolate regime drift days ahead instead of threshold-alerting
 * on arrival.
 */

export interface ScaleLevel {
  windowSamples: number;
  windowLabel: string;
  blocks: number;
  mean: number;
  rmsFluctuation: number;
}

export interface RenormalizationReport {
  samples: number;
  spanLabel: string;
  /** Hurst-like exponent from log-log fit of F(τ) vs τ. */
  hurstExponent: number | null;
  /** Lag-1 autocorrelation of block means at coarsest level. */
  coarseAutocorr: number | null;
  /** R at finest vs coarsest scale — does coherence survive blocking? */
  coherenceDecay: number | null;
  levels: ScaleLevel[];
  interpretation: string;
  note: string;
}

function blockMeans(values: number[], w: number): number[] {
  const out: number[] = [];
  for (let i = 0; i + w <= values.length; i += w) {
    let s = 0;
    for (let j = i; j < i + w; j++) s += values[j];
    out.push(s / w);
  }
  return out;
}

function rmsFluctuation(blocks: number[]): number {
  if (blocks.length < 2) return 0;
  const m = blocks.reduce((a, b) => a + b, 0) / blocks.length;
  return Math.sqrt(blocks.reduce((a, b) => a + (b - m) ** 2, 0) / blocks.length);
}

/** Log-log slope of rmsFluctuation vs window size → Hurst exponent. */
function hurstExponent(levels: ScaleLevel[]): number | null {
  const pts = levels.filter((l) => l.blocks >= 8 && l.rmsFluctuation > 0);
  if (pts.length < 3) return null;
  const xs = pts.map((l) => Math.log(l.windowSamples));
  const ys = pts.map((l) => Math.log(l.rmsFluctuation));
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
  const my = ys.reduce((a, b) => a + b, 0) / ys.length;
  let sxy = 0, sxx = 0;
  for (let i = 0; i < xs.length; i++) { sxy += (xs[i] - mx) * (ys[i] - my); sxx += (xs[i] - mx) ** 2; }
  return sxx > 0 ? sxy / sxx : null;
}

function lag1Autocorr(values: number[]): number | null {
  if (values.length < 4) return null;
  const m = values.reduce((a, b) => a + b, 0) / values.length;
  let num = 0, den = 0;
  for (let i = 0; i < values.length - 1; i++) num += (values[i] - m) * (values[i + 1] - m);
  for (const v of values) den += (v - m) ** 2;
  return den > 0 ? num / den : null;
}

/** Coarse-grain a series across scales and measure scaling laws.
 *  cadenceMs = sampling interval (resonance observer = 10s). */
export function renormalize(values: number[], cadenceMs = 10_000): RenormalizationReport | null {
  const clean = values.filter((v) => Number.isFinite(v));
  if (clean.length < 200) return null;

  // Window ladder: ~1min, 5min, 30min, 2h, 8h (in samples).
  const ladder = [6, 30, 180, 720, 2880];
  const levels: ScaleLevel[] = [];
  const labels = ['~1min', '~5min', '~30min', '~2h', '~8h'];
  for (let i = 0; i < ladder.length; i++) {
    const w = ladder[i];
    if (w * 8 > clean.length) continue; // need ≥8 blocks to mean anything
    const blocks = blockMeans(clean, w);
    levels.push({
      windowSamples: w,
      windowLabel: labels[i],
      blocks: blocks.length,
      mean: blocks.reduce((a, b) => a + b, 0) / blocks.length,
      rmsFluctuation: rmsFluctuation(blocks),
    });
  }
  if (levels.length < 3) return null;

  const H = hurstExponent(levels);
  const coarsest = levels[levels.length - 1];
  const coarseBlocks = blockMeans(clean, coarsest.windowSamples);
  const r0 = clean.reduce((a, b) => a + b, 0) / clean.length;
  const rC = coarsest.mean;
  // Coherence decay = |R_fine − R_coarse| normalized — how much the
  // microscopic signal survives renormalization.
  const coherenceDecay = r0 !== 0 ? Math.abs(rC - r0) / Math.max(Math.abs(r0), 1e-9) : null;

  let interpretation: string;
  if (H === null) interpretation = 'insufficient scales';
  else if (H < 0.45) interpretation = 'mean-reverting — controller damping working';
  else if (H < 0.6) interpretation = 'roughly diffusive — healthy noise floor';
  else if (H < 0.8) interpretation = 'persistent — drift accumulating, watch it';
  else interpretation = 'strongly persistent — regime trend likely, extrapolate carefully';

  return {
    samples: clean.length,
    spanLabel: `~${Math.round((clean.length * cadenceMs) / 3_600_000)}h at ${cadenceMs / 1000}s cadence`,
    hurstExponent: H === null ? null : +H.toFixed(4),
    coarseAutocorr: lag1Autocorr(coarseBlocks),
    coherenceDecay: coherenceDecay === null ? null : +coherenceDecay.toFixed(4),
    levels,
    interpretation,
    note: 'Block-average renormalization of the 10s resonance series. Hurst exponent from log-log F(τ) fit; coherenceDecay = |mean_coarse − mean_fine|/|mean_fine|. Structural early-warning, not a forecast.',
  };
}
