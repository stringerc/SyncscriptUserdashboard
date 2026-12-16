/**
 * spectral-gap — fleet fragility via algebraic connectivity.
 *
 * R(t) (Kuramoto order parameter) measures CURRENT coherence but not
 * ROBUSTNESS: a fleet can read R≈1 while one node sits on a bottleneck
 * whose failure decoheres everything downstream. The service dependency
 * graph's Laplacian spectrum answers that: λ₂ (algebraic connectivity)
 * near zero means the graph is nearly disconnected — fragile. The Fiedler
 * vector localizes the bottleneck (max |vᵢ − vⱼ| edge).
 *
 * Dense symmetric eigen via cyclic Jacobi — n ≤ ~30, exact enough and
 * dependency-free. Exposed honestly: edges encode KNOWN couplings
 * (API surface → sidecars), not measured traffic.
 */

export interface FleetEdge { a: string; b: string; weight?: number }

export interface SpectralGapReport {
  nodes: number;
  edges: number;
  lambda2: number | null;
  /** Normalized 0..1 fragility: 1 = graph barely connected, 0 = robust. */
  fragility: number | null;
  /** Bottleneck edge (Fiedler max-difference) if λ₂ computed. */
  bottleneck: { a: string; b: string; fiedlerGap: number } | null;
  fiedlerNode: string | null;
  note: string;
}

/** Jacobi eigenvalue decomposition for a real symmetric matrix.
 *  Returns eigenvalues ascending + eigenvectors as columns. */
export function jacobiEigen(A: number[][], maxSweeps = 100, tol = 1e-10): { values: number[]; vectors: number[][] } {
  const n = A.length;
  const a = A.map((r) => [...r]);
  const v: number[][] = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => (i === j ? 1 : 0)));
  for (let sweep = 0; sweep < maxSweeps; sweep++) {
    let off = 0;
    for (let p = 0; p < n; p++) for (let q = p + 1; q < n; q++) off += a[p][q] * a[p][q];
    if (off < tol) break;
    for (let p = 0; p < n; p++) {
      for (let q = p + 1; q < n; q++) {
        if (Math.abs(a[p][q]) < 1e-14) continue;
        const theta = (a[q][q] - a[p][p]) / (2 * a[p][q]);
        const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
        const c = 1 / Math.sqrt(t * t + 1);
        const s = t * c;
        for (let k = 0; k < n; k++) {
          const akp = a[k][p], akq = a[k][q];
          a[k][p] = c * akp - s * akq;
          a[k][q] = s * akp + c * akq;
        }
        for (let k = 0; k < n; k++) {
          const apk = a[p][k], aqk = a[q][k];
          a[p][k] = c * apk - s * aqk;
          a[q][k] = s * apk + c * aqk;
        }
        for (let k = 0; k < n; k++) {
          const vkp = v[k][p], vkq = v[k][q];
          v[k][p] = c * vkp - s * vkq;
          v[k][q] = s * vkp + c * vkq;
        }
      }
    }
  }
  const idx = Array.from({ length: n }, (_, i) => i).sort((x, y) => a[x][x] - a[y][y]);
  return {
    values: idx.map((i) => a[i][i]),
    vectors: idx.map((i) => Array.from({ length: n }, (_, k) => v[k][i])),
  };
}

/** Combinatorial Laplacian L = D − A for an undirected weighted graph. */
export function spectralGap(nodes: string[], edges: FleetEdge[]): SpectralGapReport {
  const names = [...new Set(nodes)];
  const n = names.length;
  if (n < 3) return { nodes: n, edges: edges.length, lambda2: null, fragility: null, bottleneck: null, fiedlerNode: null, note: 'fewer than 3 nodes — no meaningful connectivity' };
  const idx = new Map(names.map((s, i) => [s, i]));
  const L = Array.from({ length: n }, () => Array(n).fill(0));
  let used = 0;
  for (const e of edges) {
    const i = idx.get(e.a), j = idx.get(e.b);
    if (i === undefined || j === undefined || i === j) continue;
    const w = e.weight ?? 1;
    L[i][j] -= w; L[j][i] -= w;
    L[i][i] += w; L[j][j] += w;
    used++;
  }
  const { values, vectors } = jacobiEigen(L);
  const lambda2 = values.length > 1 ? values[1] : null;
  // Fragility: λ₂ normalized against a healthy reference (~avg degree).
  // For unit-ish weights on ~12 nodes, λ₂ < 0.5 = fragile, > 1.5 = robust.
  const fragility = lambda2 === null ? null : Math.min(1, Math.max(0, (1.5 - lambda2) / 1.5));
  // Fiedler vector = eigenvector of λ₂ → bottleneck = max |vᵢ−vⱼ| edge.
  let bottleneck: SpectralGapReport['bottleneck'] = null;
  let fiedlerNode: string | null = null;
  if (lambda2 !== null && vectors.length > 1) {
    const f = vectors[1];
    let maxGap = 0;
    for (const e of edges) {
      const i = idx.get(e.a), j = idx.get(e.b);
      if (i === undefined || j === undefined) continue;
      const g = Math.abs(f[i] - f[j]);
      if (g > maxGap) { maxGap = g; bottleneck = { a: e.a, b: e.b, fiedlerGap: +g.toFixed(4) }; }
    }
    let maxAbs = 0, maxIdx = 0;
    f.forEach((x, i) => { if (Math.abs(x) > maxAbs) { maxAbs = Math.abs(x); maxIdx = i; } });
    fiedlerNode = names[maxIdx] || null;
  }
  return {
    nodes: n, edges: used,
    lambda2: lambda2 === null ? null : +lambda2.toFixed(4),
    fragility: fragility === null ? null : +fragility.toFixed(4),
    bottleneck, fiedlerNode,
    note: 'edges encode known couplings (API surface → sidecars), not measured traffic',
  };
}
