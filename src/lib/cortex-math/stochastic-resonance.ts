/**
 * stochastic-resonance — noise as a detection resource, not a nuisance.
 *
 * WISH-054: the resonance controller currently DAMPS burstiness. This
 * module inverts that: subthreshold anomalies (small coherence dips,
 * tail-risk upticks) are invisible to a threshold detector on the raw
 * series. Adding the RIGHT amount of noise can push them over
 * threshold — stochastic resonance. Too little: invisible. Too much:
 * everything fires.
 *
 * Method (honest, on real series):
 *  - Anomalies = samples beyond ±k·MAD of the channel (robust z-score)
 *    on the RAW series — the ground truth we pretend is subthreshold.
 *  - Detector = same robust-z threshold applied to noisy series.
 *  - Sweep noise σ over a ladder; compute d′ = (hitRate − falseAlarmRate)
 *    normalized — the SR curve peaks at the optimal noise.
 *
 * Output: optimalSigma, d′ curve, and whether the fleet currently sits
 * below/above/at the SR optimum — she can tune observer dithering
 * (or accept that the controller's damping has already moved her off
 * the peak, which is the correct trade for control vs detection).
 */

export interface SRLevel {
  sigma: number;
  hitRate: number;
  falseAlarmRate: number;
  dPrime: number;
}

export interface StochasticResonanceReport {
  channel: string;
  samples: number;
  /** Robust sigma of the raw series (1.4826·MAD). */
  seriesSigma: number;
  anomalies: number;
  levels: SRLevel[];
  optimalSigma: number | null;
  optimalDPrime: number | null;
  /** d′ at zero added noise — is the raw series already detectable? */
  baselineDPrime: number;
  interpretation: string;
  note: string;
}

/** Deterministic PRNG (mulberry32) — reproducible sweeps. */
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussian(rng: () => number): number {
  // Box-Muller
  const u = Math.max(rng(), 1e-12), v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
}

export function stochasticResonance(values: number[], channel = 'series', seed = 42): StochasticResonanceReport | null {
  const clean = values.filter((v) => Number.isFinite(v));
  if (clean.length < 200) return null;
  const med = median(clean);
  const mad = median(clean.map((v) => Math.abs(v - med)));
  const sigma = 1.4826 * mad;
  if (sigma <= 0) return null;

  // Ground truth = SUBTHRESHOLD anomalies: 2 < |z| ≤ 3 — real events the
  // |z|>3 detector misses on the raw series. SR asks whether dither
  // pushes them over.
  const zed = clean.map((v) => (v - med) / sigma);
  const isAnomaly = zed.map((z) => Math.abs(z) > 2 && Math.abs(z) <= 3);
  const anomalies = isAnomaly.filter(Boolean).length;
  if (anomalies < 3) {
    return {
      channel, samples: clean.length, seriesSigma: sigma, anomalies,
      levels: [], optimalSigma: null, optimalDPrime: null,
      baselineDPrime: 0,
      interpretation: 'too few subthreshold anomalies to measure SR',
      note: 'Need at least 3 subthreshold-band events to measure stochastic resonance.'
    };
  }

  // Detector: flag |z_noisy| > 3. Sweep additive Gaussian noise.
  const rng = mulberry32(seed);
  const noise = clean.map(() => gaussian(rng));
  const sigmas = clean.map((v) => Math.abs(v - med) / sigma); // per-sample |z| for scaling

  const levels: SRLevel[] = [];
  const multipliers = [0, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4];
  for (const m of multipliers) {
    const amp = m * sigma;
    let hits = 0, alarms = 0, fa = 0;
    for (let i = 0; i < clean.length; i++) {
      const zn = (clean[i] + amp * noise[i] - med) / sigma;
      const flagged = Math.abs(zn) > 3;
      if (flagged && isAnomaly[i]) hits++;
      else if (flagged && !isAnomaly[i]) fa++;
      if (flagged) alarms++;
    }
    const hitRate = hits / anomalies;
    const falseAlarmRate = fa / (clean.length - anomalies);
    // d′ analog: hitRate − falseAlarmRate (bounded, honest, no probit needed)
    const dPrime = hitRate - falseAlarmRate;
    levels.push({ sigma: +amp.toFixed(6), hitRate: +hitRate.toFixed(4), falseAlarmRate: +falseAlarmRate.toFixed(4), dPrime: +dPrime.toFixed(4) });
  }
  const best = levels.reduce((a, b) => (b.dPrime > a.dPrime ? b : a));
  const baseline = levels[0];

  let interpretation: string;
  if (best.sigma === 0) interpretation = 'raw series already optimal — noise would only hurt';
  else if (best.dPrime <= baseline.dPrime + 0.01) interpretation = 'SR peak negligible — series not in subthreshold regime';
  else interpretation = `SR optimum at σ=${best.sigma} (d′ ${baseline.dPrime.toFixed(3)}→${best.dPrime.toFixed(3)}) — dithering could help detection`;

  return {
    channel, samples: clean.length, seriesSigma: +sigma.toFixed(6), anomalies,
    levels, optimalSigma: best.sigma, optimalDPrime: best.dPrime,
    baselineDPrime: baseline.dPrime,
    interpretation,
    note: 'Deterministic-seed Gaussian dither sweep; anomalies = |robust z|>3 on raw series; d′ = hitRate − falseAlarmRate at |z|>3 detector. Structural analysis only — does not modify the live controller.',
  };
}
