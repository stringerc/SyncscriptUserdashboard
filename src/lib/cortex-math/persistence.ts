/**
 * persistence — topological regime detection on the resonance series.
 *
 * WISH-051: persistent homology over the latency/coherence point cloud.
 * For a scalar observable the sublevel-set filtration's H0 persistence
 * is EXACT (union-find merge tree): each local minimum is a component
 * birth, each saddle a death — the (birth, death, persistence) pairs
 * ARE the regime structure. Long-persistence pairs = stable regimes;
 * the barcode's longest bar = the dominant metastable state.
 *
 * We run it on every channel of the resonance history (R, agg, entropy,
 * tail) plus a 2-D sublevel H0 on the (R, tail) plane — loops (H1) need
 * a cubical complex and are honestly out of scope v1; documented, not faked.
 *
 * Regime-shift signal: the persistence entropy of the barcode — a
 * system losing its metastable structure (many short bars) is closer
 * to a phase transition than one with one dominant bar.
 */

export interface PersistenceBar {
  birth: number;
  death: number;
  persistence: number;
  index: number; // sample index of the minimum
}

export interface PersistenceReport {
  channel: string;
  samples: number;
  range: [number, number];
  bars: number;
  /** Longest-lived regime (max persistence). */
  dominant: PersistenceBar | null;
  /** Barcode entropy — low = one stable regime, high = turbulent. */
  entropy: number;
  /** Bars with persistence > 10% of range — "real" regimes. */
  significant: number;
}

/** Exact H0 sublevel persistence for a 1-D series — merge tree via
 *  union-find sweeping the threshold upward. */
export function sublevelPersistence(values: number[]): PersistenceBar[] {
  return persistenceViaMergeTree(values);
}

/** Merge-tree H0 persistence for a path graph: vertices are born at
 *  their sample value; adjacent vertices merge at edge weight
 *  max(vᵢ, vⱼ); the younger component dies. Exact for 1-D sublevel sets. */
function persistenceViaMergeTree(values: number[]): PersistenceBar[] {
  const n = values.length;
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (x: number): number => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };

  interface Comp { birthVal: number; birthIdx: number; dead: boolean }
  const compOf = new Map<number, Comp>(); // root -> component
  const bars: PersistenceBar[] = [];
  for (let i = 0; i < n; i++) compOf.set(i, { birthVal: values[i], birthIdx: i, dead: false });

  // Edges between index-adjacent samples, weighted by the higher endpoint
  // (sublevel set connects them once the threshold reaches the max).
  const edges = values.slice(0, -1).map((v, i) => ({ w: Math.max(v, values[i + 1]), i, j: i + 1 }))
    .sort((a, b) => a.w - b.w);

  let globalMax = -Infinity;
  for (const v of values) if (v > globalMax) globalMax = v;

  for (const e of edges) {
    const ri = find(e.i), rj = find(e.j);
    if (ri === rj) continue;
    const ci = compOf.get(ri)!, cj = compOf.get(rj)!;
    if (ci.dead || cj.dead) continue;
    // Younger component (higher birth) dies at the merge threshold.
    const younger = ci.birthVal >= cj.birthVal ? ci : cj;
    const elderRoot = younger === ci ? rj : ri;
    const youngerRoot = younger === ci ? ri : rj;
    bars.push({ birth: younger.birthVal, death: e.w, persistence: e.w - younger.birthVal, index: younger.birthIdx });
    younger.dead = true;
    compOf.delete(youngerRoot);
    parent[youngerRoot] = elderRoot;
  }
  // Survivor(s) die at global max.
  const seen = new Set<number>();
  for (const [root, c] of compOf) {
    if (c.dead || seen.has(root)) continue;
    seen.add(root);
    bars.push({ birth: c.birthVal, death: globalMax, persistence: globalMax - c.birthVal, index: c.birthIdx });
  }
  bars.sort((a, b) => a.birth - b.birth);
  return bars;
}

/** Shannon entropy of the persistence distribution (normalized). */
export function barcodeEntropy(bars: PersistenceBar[]): number {
  const pers = bars.map((b) => b.persistence).filter((p) => p > 0);
  const total = pers.reduce((a, b) => a + b, 0);
  if (total <= 0) return 0;
  let h = 0;
  for (const p of pers) {
    const q = p / total;
    if (q > 0) h -= q * Math.log2(q);
  }
  return h;
}

export function analyzeChannel(name: string, values: number[]): PersistenceReport | null {
  const clean = values.filter((v) => Number.isFinite(v));
  if (clean.length < 10) return null;
  const bars = sublevelPersistence(clean);
  const lo = Math.min(...clean), hi = Math.max(...clean);
  const range = hi - lo;
  const dominant = bars.reduce<PersistenceBar | null>((best, b) => (!best || b.persistence > best.persistence ? b : best), null);
  return {
    channel: name,
    samples: clean.length,
    range: [lo, hi],
    bars: bars.length,
    dominant,
    entropy: barcodeEntropy(bars),
    significant: bars.filter((b) => b.persistence > range * 0.1).length,
  };
}
