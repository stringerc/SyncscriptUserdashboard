/**
 * conformal.ts — L3: split-conformal calibration (Vovk/Gammerman/Shafer;
 * Papadopoulos et al. 2002; Angelopoulos & Bates survey).
 *
 * Distribution-free coverage: given nonconformity scores on a held-out
 * calibration set, the order statistic at rank ceil((n+1)(1-α))/n yields
 * prediction sets/intervals with P(cover) ≥ 1-α under exchangeability —
 * no distributional assumptions. This wraps Cortex's probabilistic
 * forecasts (goal-forecast probabilities, outcome predictions) so "90%
 * confident" carries a finite-sample guarantee instead of being a vibe.
 *
 * Nonconformity for probability forecasts: s = |y - p| on resolved
 * outcomes; for interval forecasts: s = max(lo - y, y - hi, 0).
 */

/** Conformal quantile: the ceil((n+1)(1-α))/n order statistic.
 *  Returns Infinity when the rank exceeds n (infinite threshold —
 *  intervals become trivially wide, honest). */
export function conformalQuantile(scores: number[], alpha: number): number {
  const s = scores.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  const n = s.length;
  if (n === 0) return Infinity;
  const k = Math.ceil((n + 1) * (1 - alpha));
  if (k > n) return Infinity;
  if (k < 1) return s[0];
  return s[k - 1];
}

/** Calibrated interval around a point prediction. */
export function conformalInterval(pred: number, q: number): { lo: number; hi: number } {
  return { lo: pred - q, hi: pred + q };
}

/** Nonconformity score for a probability forecast vs binary outcome. */
export function probNonconformity(p: number, outcome: 0 | 1): number {
  return Math.abs(outcome - Math.min(1, Math.max(0, p)));
}

export interface CalibrationReport {
  n: number;
  alpha: number;
  quantile: number;
  meanScore: number;
  /** Empirical coverage of the calibration set itself (sanity, not the guarantee). */
  empiricalCoverage: number | null;
}

/** Fit a split-conformal calibrator from (prediction, outcome) pairs. */
export function calibrate(
  pairs: Array<{ pred: number; outcome: number }>,
  alpha = 0.1,
): { q: number; report: CalibrationReport } {
  const scores = pairs.map((p) => probNonconformity(p.pred, p.outcome === 1 ? 1 : 0));
  const q = conformalQuantile(scores, alpha);
  const covered = pairs.filter((p) => probNonconformity(p.pred, p.outcome === 1 ? 1 : 0) <= q).length;
  return {
    q,
    report: {
      n: pairs.length,
      alpha,
      quantile: q,
      meanScore: scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : NaN,
      empiricalCoverage: pairs.length ? covered / pairs.length : null,
    },
  };
}

/** Convert a goal-hit probability into a conformal-set statement:
 *  returns the miscoverage-corrected certainty band. With infinite q
 *  the honest answer is "no finite guarantee at this sample size". */
export function calibratedProbabilityBand(p: number, q: number): { lo: number; hi: number; guaranteed: boolean } {
  if (!Number.isFinite(q)) return { lo: 0, hi: 1, guaranteed: false };
  return {
    lo: Math.min(1, Math.max(0, p - q)),
    hi: Math.min(1, Math.max(0, p + q)),
    guaranteed: true,
  };
}
