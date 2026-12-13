import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  MaxPlusSemiring,
  MinPlusSemiring,
  LogSemiring,
  ViterbiSemiring,
  BooleanSemiring,
  matrixMul,
  kleeneStar,
} from '../../../tools/resonance/resonance-math/semiring';
import {
  LOG_ZERO,
  LOG_ONE,
  logAddExp,
  logMul,
  logSum,
  logBlend,
  toLogDomain,
  fromLogDomain,
} from '../../../tools/resonance/resonance-math/ra_log';
import {
  TROP_ZERO,
  TROP_ONE,
  tropAdd,
  tropMul,
  tropMatrixMul,
  criticalPath,
  tropicalShortestPath,
} from '../../../tools/resonance/resonance-math/ra_trop';
import {
  add as phasorAdd,
  subtract as phasorSub,
  scalarMult,
  conjugate,
  magnitude,
  phase,
  isAligned,
  zero as phasorZero,
} from '../../../tools/resonance/resonance-math/ra_phasor';
import {
  fitGPD_PWM,
  gpdSurvival,
  coherenceIntegralDelta,
  betaCoherenceWeighted,
  maxCycleMeanKarp,
} from '../../../tools/resonance/resonance-math/resonance_calculus';
import {
  maxPlusConvolve,
  minPlusDeconvolve,
  backlogBound,
  delayBound,
} from '../../../tools/resonance/resonance-core/calculus';
import { verifyLeanProof } from '../cortex-agent/formal-math';

describe('Resonance Algebra & Calculus Mathematical Verification', () => {
  it('satisfies semiring identity and zero-absorption laws across MaxPlus, MinPlus, Log, Viterbi, Boolean (no NaN)', () => {
    // LogSemiring -Infinity identity (previously returned NaN on (-Infinity, -Infinity))
    expect(logAddExp(LOG_ZERO, LOG_ZERO)).toBe(-Infinity);
    expect(Number.isNaN(logAddExp(LOG_ZERO, LOG_ZERO))).toBe(false);
    expect(logAddExp(LOG_ZERO, -2.5)).toBe(-2.5);
    expect(logSum([-Infinity, -Infinity])).toBe(-Infinity);
    expect(logSum([toLogDomain(0.25), toLogDomain(0.75)])).toBeCloseTo(0, 10);
    expect(fromLogDomain(LOG_ZERO)).toBe(0);
    expect(logBlend(-5, -1, 0)).toBe(-1);
    expect(logBlend(-5, -1, 1)).toBe(-5);

    // Zero absorption even with opposite signed infinity operands (no -Infinity + Infinity = NaN)
    expect(MaxPlusSemiring.mul(MaxPlusSemiring.zero, Infinity)).toBe(MaxPlusSemiring.zero);
    expect(MinPlusSemiring.mul(MinPlusSemiring.zero, -Infinity)).toBe(MinPlusSemiring.zero);
    expect(LogSemiring.mul(LogSemiring.zero, Infinity)).toBe(LogSemiring.zero);
    expect(logMul(LOG_ZERO, Infinity)).toBe(LOG_ZERO);
    expect(tropMul(TROP_ZERO, Infinity)).toBe(TROP_ZERO);

    // Distributivity and monoid identities
    // Viterbi's domain is non-negative reals (max-product probabilities), so it
    // gets its own value set — negative inputs are outside its semiring domain.
    const vals = [-5, 0, 3.5, 12];
    const vitVals = [0.2, 0.5, 0.9, 1.0];
    for (const s of [MaxPlusSemiring, MinPlusSemiring, LogSemiring]) {
      for (const a of vals) {
        expect(s.add(a, s.zero)).toBeCloseTo(a, 10);
        expect(s.mul(a, s.one)).toBeCloseTo(a, 10);
      }
    }
    for (const a of vitVals) {
      expect(ViterbiSemiring.add(a, ViterbiSemiring.zero)).toBeCloseTo(a, 10);
      expect(ViterbiSemiring.mul(a, ViterbiSemiring.one)).toBeCloseTo(a, 10);
    }
    expect(BooleanSemiring.add(false, true)).toBe(true);
    expect(BooleanSemiring.mul(true, false)).toBe(false);

    // Generic Kleene Star shortest paths on MinPlus & longest walks on MaxPlus
    const minW = [
      [Infinity, 4, Infinity],
      [Infinity, Infinity, 3],
      [Infinity, Infinity, Infinity],
    ];
    const closure = kleeneStar(minW, MinPlusSemiring);
    expect(closure[0][2]).toBe(7);
    expect(closure[0][0]).toBe(0);

    const mm = matrixMul([[0, 2], [-Infinity, 0]], [[1, -Infinity], [3, 4]], MaxPlusSemiring);
    expect(mm[0][0]).toBe(5); // max(0+1, 2+3)
  });

  it('computes criticalPath on both edge-lists and matrices including 3x3 matrices without infinite loops', () => {
    // Edge-list input (legacy API)
    const edges: Array<[number, number, number]> = [
      [0, 1, 5],
      [0, 2, 2],
      [1, 3, 4],
      [2, 3, 1],
    ];
    const cp1 = criticalPath(edges, 4, 0);
    expect(cp1.cost).toBe(9);
    expect(cp1.path).toEqual([0, 1, 3]);
    expect(cp1.distances[3]).toBe(9);

    // 3x3 adjacency matrix (no numNodes arg)
    const mat3 = [
      [-Infinity, 3, 1],
      [-Infinity, -Infinity, 7],
      [-Infinity, -Infinity, -Infinity],
    ];
    const cp2 = criticalPath(mat3);
    expect(cp2.cost).toBe(10);
    expect(cp2.path).toEqual([0, 1, 2]);

    // Karp eigenvalue matches longest cycle mean
    const cycleW = [
      [-Infinity, 4],
      [2, -Infinity],
    ];
    expect(maxCycleMeanKarp(cycleW).lambda).toBeCloseTo(3, 10);
    expect(tropAdd(TROP_ONE, 2)).toBe(2);
    expect(tropMatrixMul([[0, 1]], [[2], [5]])[0][0]).toBe(6);
    // tropicalShortestPath returns { path, cost, distances, predecessors }
    const tsp = tropicalShortestPath([[Infinity, 2], [Infinity, Infinity]]);
    expect(tsp.distances[1]).toBe(2);
    expect(tsp.cost).toBe(2);
  });

  it('maintains non-negative phasor magnitudes and phase normalization under negative scaling', () => {
    const z = { a: 3, phi: 0.4 };
    const neg = scalarMult(z, -2);
    expect(neg.a).toBe(6);
    expect(neg.phi).toBeCloseTo(0.4 - Math.PI, 8);
    expect(magnitude(neg)).toBeGreaterThanOrEqual(0);
    expect(phase(conjugate(z))).toBeCloseTo(-0.4, 8);
    expect(isAligned(z, { a: 1, phi: 0.41 })).toBe(true);
    expect(phasorSub(z, z).a).toBeCloseTo(0, 10);
    expect(phasorAdd(phasorZero(), z).a).toBeCloseTo(3, 10);
  });

  it('recovers positive heavy-tailed GPD shape xi via Hosking PWM (verified against SymPy/mpmath) and handles <10 samples gracefully', () => {
    // Generate large deterministic GPD sample with true xi=0.25, sigma=2.0
    const xiTrue = 0.25;
    const sigTrue = 2.0;
    const N = 2500;
    const sample: number[] = [];
    for (let i = 1; i <= N; i++) {
      const u = (i - 0.5) / N;
      sample.push((sigTrue / xiTrue) * (Math.pow(1 - u, -xiTrue) - 1));
    }
    const fit = fitGPD_PWM(sample, 100, 0.05);
    expect(fit.xi).toBeCloseTo(xiTrue, 2);
    expect(fit.sigma).toBeCloseTo(sigTrue, 1);

    // Light-tail / negative xi recovery (xi = -0.2, sigma = 3.0)
    const sampleLight: number[] = [];
    for (let i = 1; i <= N; i++) {
      const u = (i - 0.5) / N;
      sampleLight.push((3.0 / -0.2) * (Math.pow(1 - u, 0.2) - 1));
    }
    const fitLight = fitGPD_PWM(sampleLight, 50, 0.05);
    expect(fitLight.xi).toBeCloseTo(-0.2, 2);
    expect(fitLight.sigma).toBeCloseTo(3.0, 1);

    // Bounded support check when xi < 0
    expect(gpdSurvival(100, { xi: -0.5, sigma: 2, threshold: 0, tailFrac: 0.1 })).toBe(0);

    // Cross-check formula analytically using local SymPy math-venv
    const venvPy = path.resolve(process.cwd(), '.cortex-runtime', 'math-venv', 'bin', 'python');
    if (fs.existsSync(venvPy)) {
      const pyRes = execFileSync(venvPy, [
        '-c',
        'import mpmath as mp; x, s = mp.mpf("0.25"), mp.mpf("2.0"); b0 = mp.quad(lambda u: s/x*((1-u)**(-x)-1), [0,1]); b1 = mp.quad(lambda u: u*s/x*((1-u)**(-x)-1), [0,1]); L1, L2 = b0, 2*b1-b0; print(float(2 - L1/L2), float(L1*(1-(2-L1/L2))))',
      ], { encoding: 'utf8' }).trim().split(/\s+/).map(Number);
      expect(pyRes[0]).toBeCloseTo(0.25, 4);
      expect(pyRes[1]).toBeCloseTo(2.0, 4);
    }

    // Small-sample empirical Bayes shrinkage (< 10 exceedances) should NEVER throw (only empty throws)
    expect(() => fitGPD_PWM([], 10, 0.1)).toThrow();
    const sparse1 = fitGPD_PWM([1.5], 10, 0.05);
    expect(sparse1.xi).toBe(0);
    expect(sparse1.sigma).toBeCloseTo(1.5, 6);
    const sparse4 = fitGPD_PWM([1.0, 1.4, 2.2, 5.1], 10, 0.05);
    expect(Number.isFinite(sparse4.xi)).toBe(true);
    expect(sparse4.sigma).toBeGreaterThan(0);

    // CWSC finite log clamp + non-negativity
    const delta = coherenceIntegralDelta(10, [{ t: 0, c: 0 }, { t: 10, c: 0 }], 5.0, 0.8);
    expect(Number.isFinite(delta)).toBe(true);
    const cwsc = betaCoherenceWeighted(10, { R: 1, T: 2 }, [{ t: 0, c: 0 }, { t: 10, c: 0 }], 5.0, 0.8);
    expect(cwsc).toBeGreaterThanOrEqual(0);
  });

  it('implements Network Calculus supremum minPlusDeconvolve and horizontal delayBound accurately', () => {
    // (alpha ⊘ beta)(t) = sup_{u >= 0} { alpha(t + u) - beta(u) }
    const alpha = [0, 3, 6, 8];
    const beta = [0, 1, 2, 4];
    const dec = minPlusDeconvolve(alpha, beta);
    // At t=0: max(0-0, 3-1, 6-2, 8-4) = 4
    expect(dec[0]).toBe(4);
    // At t=1: max(3-0, 6-1, 8-2) = 6
    expect(dec[1]).toBe(6);

    // Max-plus convolution: c[k] = max_{i+j=k} a[i]+b[j]
    // ([1,2] ⊗ [3,4]) = [1+3, max(1+4,2+3), 2+4] = [4,5,6]
    expect(maxPlusConvolve([1, 2], [3, 4])).toEqual([4, 5, 6]);
    expect(backlogBound([5, 8], [3, 4])).toBe(4);

    // Horizontal delay bound: if arrivals burst at t=0 and service clears 1 bin later, delay == 1 binMs
    expect(delayBound([5, 0, 0], [0, 5, 0], 300)).toBeCloseTo(100, 6);
    expect(delayBound([2, 2, 2], [3, 3, 3], 300)).toBe(0);
    expect(delayBound([2, 0], [0, 0], 200)).toBe(Infinity);
    expect(delayBound([], [], 200)).toBe(0);
  });

  it('confirms all three Lean 4 Resonance modules are verified without sorry/custom axioms + pass lean4lean', async () => {
    const mods = ['ResonanceTropLaws', 'ResonanceCWSCBounds', 'ResonanceNetworkCalculus'];
    for (const m of mods) {
      const modPath = path.resolve(process.cwd(), '.cortex-runtime', 'lean-workspace', 'CortexMath', 'Verified', `${m}.lean`);
      expect(fs.existsSync(modPath)).toBe(true);
      const res = await verifyLeanProof({ filePath: modPath, secondaryKernelCheck: true });
      expect(res.verified).toBe(true);
      expect(res.integrity.clean).toBe(true);
      expect(res.axiomAudit.every((a) => a.clean)).toBe(true);
      expect(res.secondaryKernel?.ok).toBe(true);
    }
  }, 60_000);
});
