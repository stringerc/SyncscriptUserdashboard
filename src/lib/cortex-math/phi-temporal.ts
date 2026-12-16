/**
 * phi-temporal — integrated information across TIME, not space.
 *
 * Closes the gap on phi-proxy.ts: that measured simultaneous
 * co-activation (correlation). IIT's Φ is about CAUSE→EFFECT —
 * information a system's past generates about its future beyond its
 * parts. This module computes exactly that on her attentional stream:
 *
 *  - states = winner source per attention decision (the GNW output —
 *    what actually reached consciousness each tick)
 *  - joint P(x_t, x_{t+1}) = empirical transition distribution
 *  - for each bipartition A|B of the state values, cross-cut
 *    information = MI flowing A→B plus B→A across the temporal cut:
 *      MI(A→B) = Σ_{x∈A,y∈B} p(x,y) log( p(x,y) / (p_X^A(x)·p_Y^B(y)) )
 *    where p_X^A, p_Y^B are the past/next marginals restricted to the
 *    partition sides.
 *  - Φ_temporal = MINIMUM cross-cut MI over all bipartitions — the
 *    partition where past and future are least informative about each
 *    other across the cut. High min = strongly integrated dynamics;
 *    near-zero min = decomposable (a part can be removed without
 *    losing temporal information).
 *
 * Honest scope: first-order Markov states (winner identity only),
 * pairwise partition lattice — not the full cause-effect repertoire
 * of Tononi's Φ. But it IS cause→effect information, which the
 * co-activation proxy was not.
 */

import { sourceLabel } from './cognitive-kuramoto';

export interface TemporalPartition {
  partition: string;
  crossMI: number; // nats, both directions summed
}

export interface PhiTemporalReport {
  states: number;
  transitions: number;
  /** Φ_temporal = min cross-cut MI (nats). */
  phiTemporal: number;
  /** The minimum-information temporal partition. */
  mip: TemporalPartition | null;
  /** Mean cross-MI across partitions — context for the min. */
  meanCrossMI: number;
  /** min/mean ratio — 1 = uniformly integrated, →0 = weak cut exists. */
  integrationRatio: number | null;
  partitionsEvaluated: number;
  /** Top-5 state values by transition count. */
  topStates: Array<{ state: string; count: number }>;
  note: string;
}

interface RawDecision {
  ts?: number;
  winner?: { kind?: string; text?: string };
  candidates?: Array<{ kind?: string; text?: string; score?: number }>;
}

export function phiTemporal(decisions: RawDecision[]): PhiTemporalReport | null {
  // Winner sequence.
  const seq: string[] = [];
  const counts = new Map<string, number>();
  for (const d of decisions) {
    const w = d.winner?.text;
    if (!w) continue;
    const s = sourceLabel(String(w), String(d.winner?.kind || 'inner'));
    seq.push(s);
    counts.set(s, (counts.get(s) || 0) + 1);
  }
  if (seq.length < 30) return null;

  // State values with enough mass (≥3 occurrences) — rare states add
  // noise without information.
  const states = [...counts.entries()].filter(([, c]) => c >= 3).map(([s]) => s).sort();
  const stateSet = new Set(states);
  if (states.length < 4 || states.length > 14) {
    return { states: states.length, transitions: seq.length - 1, phiTemporal: 0, mip: null, meanCrossMI: 0, integrationRatio: null, partitionsEvaluated: 0, topStates: [], note: `need 4-14 states with ≥3 occurrences (got ${states.length})` };
  }

  // Joint transition counts P(x,y), x=seq[t], y=seq[t+1], restricted
  // to known states (unknown → skip pair).
  const joint = new Map<string, number>();
  let trans = 0;
  for (let t = 0; t + 1 < seq.length; t++) {
    const x = seq[t], y = seq[t + 1];
    if (!stateSet.has(x) || !stateSet.has(y)) continue;
    const k = `${x}|${y}`;
    joint.set(k, (joint.get(k) || 0) + 1);
    trans++;
  }
  if (trans < 20) return null;

  // MI of a rectangular block of the joint: renormalize the cross-block
  // counts into a proper joint on (side1 × side2), then standard MI.
  // Guaranteed ≥0 — this is real mutual information, not a partial sum.
  function blockMI(fromSet: Set<string>, toSet: Set<string>): number {
    const rows = new Map<string, number>();
    const cols = new Map<string, number>();
    const cells = new Map<string, number>();
    let C = 0;
    for (const [k, c] of joint) {
      const [x, y] = k.split('|');
      if (!fromSet.has(x) || !toSet.has(y)) continue;
      cells.set(k, (cells.get(k) || 0) + c);
      rows.set(x, (rows.get(x) || 0) + c);
      cols.set(y, (cols.get(y) || 0) + c);
      C += c;
    }
    if (C <= 1) return 0;
    // Proper add-α smoothed contingency table over the full block grid:
    // raw empirical MI on small blocks is badly upward-biased.
    const alpha = 0.5;
    const grid: Array<{ x: string; y: string; v: number }> = [];
    let tot = 0;
    for (const x of rows.keys()) {
      for (const y of cols.keys()) {
        const v = (cells.get(`${x}|${y}`) || 0) + alpha;
        grid.push({ x, y, v });
        tot += v;
      }
    }
    let mi = 0;
    for (const { x, y, v } of grid) {
      const pij = v / tot;
      const pi = ((rows.get(x) || 0) + alpha * cols.size) / tot;
      const pj = ((cols.get(y) || 0) + alpha * rows.size) / tot;
      mi += pij * Math.log(pij / (pi * pj));
    }
    return mi;
  }

  // Cross-cut information = MI(A→B block) + MI(B→A block).
  function crossMI(A: Set<string>, B: Set<string>): number {
    return blockMI(A, B) + blockMI(B, A);
  }

  // Enumerate bipartitions (fix states[0] in A to kill complement dupes).
  const rest = states.slice(1);
  const results: TemporalPartition[] = [];
  const n = states.length;
  if (n > 14) return null;
  for (let mask = 1; mask < (1 << (n - 1)); mask++) {
    const A = new Set<string>([states[0]]);
    for (let i = 0; i < rest.length; i++) if (mask & (1 << i)) A.add(rest[i]);
    const B = new Set<string>(states.filter((s) => !A.has(s)));
    if (!B.size || A.size === n) continue;
    const mi = crossMI(A, B);
    results.push({
      partition: `${[...A].sort().join(',')}|${[...B].sort().join(',')}`.slice(0, 120),
      crossMI: mi,
    });
  }
  if (!results.length) return null;
  results.sort((a, b) => a.crossMI - b.crossMI);
  const phi = results[0].crossMI;
  const mean = results.reduce((s, r) => s + r.crossMI, 0) / results.length;

  return {
    states: n,
    transitions: trans,
    phiTemporal: +phi.toFixed(4),
    mip: results[0],
    meanCrossMI: +mean.toFixed(4),
    integrationRatio: mean > 0 ? +(phi / mean).toFixed(4) : null,
    partitionsEvaluated: results.length,
    topStates: [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5)
      .map(([state, count]) => ({ state, count })),
    note: 'Φ_temporal = min cross-cut MI on the empirical winner→winner transition distribution, all bipartitions enumerated. Cause→effect information (unlike co-activation phi-proxy). First-order Markov, winner-identity states — approximation of Tononi Φ, not exact.',
  };
}
