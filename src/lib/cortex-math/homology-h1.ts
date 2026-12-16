/**
 * homology-h1 — REAL H1 persistent homology on the fleet's delay
 * embedding. Upgrades WISH-051 from H0-only merge trees to genuine
 * loop detection.
 *
 * Construction:
 *  - Point cloud = delay-embedded (R, tail) pairs from the resonance
 *    history — each point is the fleet's (coherence, tail-risk) state.
 *  - Filtration = Vietoris–Rips (flag) complex over a distance ladder.
 *  - β0(ε) via union-find (exact).
 *  - β1(ε) = (E − rank ∂1) − rank ∂2 over GF(2), where ∂2 is the
 *    triangle–edge incidence matrix. rank ∂1 = V − components.
 *    This is the honest rank function of H1 persistence — reported as
 *    a persistent Betti CURVE (not paired bars; pairing needs the
 *    clearing algorithm, documented as v2).
 *
 * Interpretation: β1 > 0 at scale ε means the fleet's state trajectory
 * encloses a hole — a LOOP in (coherence, tail-risk) space, i.e. a
 * recurring cycle the fleet returns to but never collapses through.
 * Voids (H2) would be unexplored regimes — out of scope, noted.
 */

export interface BettiPoint {
  epsilon: number;
  beta0: number;
  beta1: number;
  edges: number;
  triangles: number;
  /** True when the triangle enumeration hit the cap — β1 is a LOWER
   *  bound (missing triangles inflate apparent loops). Excluded from
   *  summary stats, kept in the curve for transparency. */
  truncated?: boolean;
}

export interface H1Report {
  points: number;
  epsilonMax: number;
  curve: BettiPoint[];
  /** Max β1 across the ladder — strongest loop signature. */
  maxBeta1: number;
  /** ε-range where β1 ≥ 1 (integrated persistence of loops). */
  loopPersistence: number;
  /** ε where β1 first becomes >0 — the scale loops appear at. */
  loopOnsetEpsilon: number | null;
  note: string;
}

const MAX_POINTS = 120;
const MAX_TRIANGLES_PER_LEVEL = 60_000;

/** Deterministic stride-sample the point cloud. */
function subsample(points: Array<[number, number]>): Array<[number, number]> {
  if (points.length <= MAX_POINTS) return points;
  const stride = points.length / MAX_POINTS;
  const out: Array<[number, number]> = [];
  for (let i = 0; i < MAX_POINTS; i++) out.push(points[Math.floor(i * stride)]);
  return out;
}

/** GF(2) rank via Gaussian elimination: rows are bitsets over columns.
 *  basis[col] holds the pivot row whose leading bit is `col`. */
function gf2Rank(rows: Uint32Array[], ncols: number): number {
  const words = Math.ceil(ncols / 32);
  const basis: (Uint32Array | null)[] = new Array(ncols).fill(null);
  let rank = 0;
  for (const src of rows) {
    const r = Uint32Array.from(src);
    // Reduce: while the row has a leading column that already has a
    // pivot, XOR it away.
    for (;;) {
      // Find lowest-index set bit across words.
      let lead = -1;
      for (let w = 0; w < words && lead === -1; w++) {
        if (r[w] !== 0) {
          const bit = 31 - Math.clz32(r[w]); // highest set bit in word
          lead = w * 32 + bit;
        }
      }
      if (lead === -1 || lead >= ncols) break;
      const pivot = basis[lead];
      if (!pivot) {
        basis[lead] = Uint32Array.from(r);
        rank++;
        break;
      }
      for (let w = 0; w < words; w++) r[w] ^= pivot[w];
    }
  }
  return rank;
}

/** Build the flag complex at threshold ε and compute (β0, β1). */
function bettiAt(points: Array<[number, number]>, eps: number): BettiPoint | null {
  const n = points.length;
  // Pairwise distances.
  const dist: number[][] = Array.from({ length: n }, () => new Array(n).fill(Infinity));
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
    const dx = points[i][0] - points[j][0], dy = points[i][1] - points[j][1];
    dist[i][j] = dist[j][i] = Math.hypot(dx, dy);
  }
  // Normalize ε against the distance distribution: caller passes raw ε
  // already scaled — here assume eps is absolute in point units.
  const edges: Array<[number, number]> = [];
  const adj: Array<Set<number>> = Array.from({ length: n }, () => new Set());
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
    if (dist[i][j] <= eps) { edges.push([i, j]); adj[i].add(j); adj[j].add(i); }
  }
  if (!edges.length) return { epsilon: eps, beta0: n, beta1: 0, edges: 0, triangles: 0 };

  // β0 via union-find.
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (x: number): number => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
  for (const [i, j] of edges) { const a = find(i), b = find(j); if (a !== b) parent[b] = a; }
  const comps = new Set<number>();
  for (let i = 0; i < n; i++) comps.add(find(i));
  const beta0 = comps.size;

  // rank ∂1 = V − β0 (graph incidence over GF(2), forest rank).
  const rankD1 = n - beta0;

  // Triangles: for each edge (i,j), common neighbors k with i<k... use
  // adjacency sets; cap total.
  const edgeIndex = new Map<string, number>();
  edges.forEach(([i, j], idx) => edgeIndex.set(`${i}|${j}`, idx));
  const triRows: Uint32Array[] = [];
  const words = Math.ceil(edges.length / 32);
  let triCount = 0;
  const seen = new Set<string>();
  for (let i = 0; i < n && triCount < MAX_TRIANGLES_PER_LEVEL; i++) {
    for (const j of adj[i]) {
      if (j <= i) continue;
      for (const k of adj[i]) {
        if (k <= j || !adj[j].has(k)) continue;
        const key = `${i}|${j}|${k}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const row = new Uint32Array(words);
        const e1 = edgeIndex.get(`${Math.min(i, j)}|${Math.max(i, j)}`)!;
        const e2 = edgeIndex.get(`${Math.min(i, k)}|${Math.max(i, k)}`)!;
        const e3 = edgeIndex.get(`${Math.min(j, k)}|${Math.max(j, k)}`)!;
        row[e1 >> 5] |= 1 << (e1 & 31);
        row[e2 >> 5] |= 1 << (e2 & 31);
        row[e3 >> 5] |= 1 << (e3 & 31);
        triRows.push(row);
        triCount++;
        if (triCount >= MAX_TRIANGLES_PER_LEVEL) break;
      }
      if (triCount >= MAX_TRIANGLES_PER_LEVEL) break;
    }
  }
  const rankD2 = triRows.length ? gf2Rank(triRows, edges.length) : 0;
  const beta1 = Math.max(0, edges.length - rankD1 - rankD2);
  return { epsilon: eps, beta0, beta1, edges: edges.length, triangles: triCount, truncated: triCount >= MAX_TRIANGLES_PER_LEVEL };
}

/** Persistent Betti curve for H0/H1 over a distance ladder. */
export function flagComplexPersistence(rawPoints: Array<[number, number]>): H1Report | null {
  const pts = subsample(rawPoints.filter((p) => Number.isFinite(p[0]) && Number.isFinite(p[1])));
  if (pts.length < 8) return null;
  // Distance quantiles for the ε ladder.
  const dists: number[] = [];
  for (let i = 0; i < pts.length; i++) for (let j = i + 1; j < pts.length; j++) {
    dists.push(Math.hypot(pts[i][0] - pts[j][0], pts[i][1] - pts[j][1]));
  }
  dists.sort((a, b) => a - b);
  const q = (f: number) => dists[Math.min(dists.length - 1, Math.floor(f * dists.length))];
  const ladder = [0.05, 0.1, 0.2, 0.35, 0.5, 0.65, 0.8, 0.9, 0.97, 1.0].map(q);
  const curve: BettiPoint[] = [];
  for (const eps of ladder) {
    const b = bettiAt(pts, eps);
    if (b) curve.push(b);
  }
  // Summary stats use only UNSATURATED levels — truncated β1 is inflated.
  const valid = curve.filter((c) => !c.truncated);
  const maxBeta1 = Math.max(0, ...valid.map((c) => c.beta1));
  // Loop persistence: Σ β1·Δε over valid levels (rectangle rule).
  let loopPersistence = 0;
  let loopOnset: number | null = null;
  for (let i = 0; i < valid.length; i++) {
    if (valid[i].beta1 > 0 && loopOnset === null) loopOnset = valid[i].epsilon;
    const next = valid[i + 1]?.epsilon ?? valid[i].epsilon;
    loopPersistence += valid[i].beta1 * Math.max(0, next - valid[i].epsilon);
  }
  return {
    points: pts.length,
    epsilonMax: ladder[ladder.length - 1],
    curve,
    maxBeta1,
    loopPersistence,
    loopOnsetEpsilon: loopOnset,
    note: 'Vietoris–Rips flag complex on delay-embedded (R, tail); persistent Betti curve (rank function) — H1 loops = recurring state cycles. β1 pairing (bars) needs clearing algorithm — v2. H2 voids out of scope.',
  };
}
