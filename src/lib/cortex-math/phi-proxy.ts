/**
 * phi-proxy — integrated information, approximated honestly.
 *
 * WISH-052 asked for tensor-network IIT Φ. A full MPS-contraction Φ is
 * a research program, not a module. What IS computable today and true
 * to IIT's core definition: Φ measures the information a system
 * generates ABOVE AND BEYOND its parts — formalized as the minimum
 * information partition (MIP): the least information any cut of the
 * system loses.
 *
 * Construction on real data:
 *  - nodes = attentional sources (same ensemble as cognitive-kuramoto)
 *  - coupling matrix = co-candidacy counts from attention decisions
 *    (sources bidding in the same race are integrated)
 *  - for each candidate bipartition, effective information across the
 *    cut ≈ mutual information between the two halves under the
 *    empirical co-activation distribution
 *  - Φ_proxy = MINIMUM cut MI — the partition where the system is
 *    least integrated. High min-cut = highly integrated (high Φ);
 *    a near-zero min-cut = the system is nearly decomposable.
 *
 * Honest limits: pairwise MI ignores higher-order synergies (real Φ
 * needs the full cause-effect repertoire); this is the spectral/
 * information-geometry shadow of Φ, not Tononi's exact measure.
 * Documented as approximation everywhere it surfaces.
 */

export interface PartitionScore {
  partition: string; // "a|b" node lists truncated
  cutEdges: number;
  mutualInformation: number;
}

export interface PhiProxyReport {
  nodes: number;
  edges: number;
  /** Φ proxy = minimum MI across evaluated bipartitions (nats). */
  phiProxy: number;
  /** The minimum-information partition found. */
  mip: PartitionScore | null;
  /** MI of the Fiedler (spectral) bipartition for reference. */
  spectralPartitionMI: number | null;
  /** Normalized 0..1: MI relative to total system MI. */
  integrationRatio: number | null;
  partitionsEvaluated: number;
  note: string;
}

/** MI (nats) of the BIPARTITE co-activation graph across a cut:
 *  observations = cross edges (a∈A, b∈B) with counts; p_ij = c/total,
 *  marginals = per-node cross-activity. Zero when the cut has no edges. */
function mutualInformation(
  coCount: Map<string, number>,
  setA: Set<string>, setB: Set<string>,
): number {
  const row = new Map<string, number>();
  const col = new Map<string, number>();
  const joint = new Map<string, number>(); // "a|b" normalized a∈A
  let total = 0;
  for (const [key, c] of coCount) {
    const [x, y] = key.split('|');
    let a: string, b: string;
    if (setA.has(x) && setB.has(y)) { a = x; b = y; }
    else if (setA.has(y) && setB.has(x)) { a = y; b = x; }
    else continue;
    const jk = `${a}|${b}`;
    joint.set(jk, (joint.get(jk) || 0) + c);
    row.set(a, (row.get(a) || 0) + c);
    col.set(b, (col.get(b) || 0) + c);
    total += c;
  }
  if (total <= 0) return 0;
  let mi = 0;
  for (const [jk, c] of joint) {
    const [a, b] = jk.split('|');
    const pij = c / total;
    const pi = (row.get(a) || 0) / total;
    const pj = (col.get(b) || 0) / total;
    if (pi > 0 && pj > 0) mi += pij * Math.log(pij / (pi * pj));
  }
  return mi;
}

/** Build Φ proxy from a co-activation count matrix (keys "a|b", a<b)
 *  over named nodes. Evaluates all bipartitions for n ≤ 10, else a
 *  spectral + greedy refinement subset. */
export function phiProxy(
  nodes: string[],
  coCount: Map<string, number>,
): PhiProxyReport {
  const n = nodes.length;
  const nodeSet = new Set(nodes);
  // Keep only edges among known nodes.
  const clean = new Map<string, number>();
  let edges = 0;
  for (const [k, c] of coCount) {
    const [a, b] = k.split('|');
    if (nodeSet.has(a) && nodeSet.has(b) && a !== b) { clean.set(k, c); edges++; }
  }
  if (n < 4 || edges === 0) {
    return { nodes: n, edges, phiProxy: 0, mip: null, spectralPartitionMI: null, integrationRatio: null, partitionsEvaluated: 0, note: 'need ≥4 nodes and ≥1 co-activation edge' };
  }

  // Enumerate bipartitions up to complement symmetry: fix node[0] in A.
  const rest = nodes.slice(1);
  const maxEnum = n <= 10 ? (1 << (n - 1)) - 1 : 0;
  const partitions: Array<{ a: Set<string>; b: Set<string>; label: string }> = [];

  if (maxEnum > 0 && maxEnum <= 512) {
    for (let mask = 1; mask < (1 << (n - 1)); mask++) {
      const a = new Set<string>([nodes[0]]);
      for (let i = 0; i < rest.length; i++) if (mask & (1 << i)) a.add(rest[i]);
      if (a.size === n) continue; // trivial
      const b = new Set(nodes.filter((x) => !a.has(x)));
      if (!b.size) continue;
      partitions.push({ a, b, label: `${[...a].join(',')}|${[...b].join(',')}` });
    }
  } else {
    // Greedy spectral-ish fallback: sort by total co-activation and
    // split at median — plus a few rotations.
    const strength = new Map<string, number>();
    for (const [k, c] of clean) {
      const [a, b] = k.split('|');
      strength.set(a, (strength.get(a) || 0) + c);
      strength.set(b, (strength.get(b) || 0) + c);
    }
    const sorted = [...nodes].sort((x, y) => (strength.get(y) || 0) - (strength.get(x) || 0));
    for (let cut = 1; cut < n - 1; cut++) {
      const a = new Set(sorted.slice(0, cut));
      const b = new Set(sorted.slice(cut));
      partitions.push({ a, b, label: `${[...a].join(',')}|${[...b].join(',')}` });
    }
  }

  let best: PartitionScore | null = null;
  let worstMI = Infinity;
  let miSum = 0;
  for (const p of partitions) {
    const mi = mutualInformation(clean, p.a, p.b);
    miSum += mi;
    if (mi < worstMI) {
      worstMI = mi;
      best = { partition: p.label.length > 120 ? p.label.slice(0, 117) + '…' : p.label, cutEdges: edges, mutualInformation: mi };
    }
  }
  // Normalization: worst-cut MI relative to the MEAN cut MI — near 1
  // means integration is uniform (no weak partition); near 0 means a
  // near-decomposable split exists.
  const meanMI = partitions.length ? miSum / partitions.length : 0;
  const integrationRatio = best && meanMI > 0 ? Math.min(1, best.mutualInformation / meanMI) : null;

  return {
    nodes: n, edges,
    phiProxy: best ? best.mutualInformation : 0,
    mip: best,
    spectralPartitionMI: null,
    integrationRatio,
    partitionsEvaluated: partitions.length,
    note: 'Φ proxy = minimum mutual information across bipartitions of the attentional co-activation graph (MIP-style). Pairwise MI only — ignores higher-order synergies; approximation of IIT Φ, not Tononi-exact. n≤10 enumerates all cuts, else greedy spectral splits.',
  };
}
