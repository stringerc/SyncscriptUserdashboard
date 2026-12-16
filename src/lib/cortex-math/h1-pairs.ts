/**
 * h1-pairs — TRUE paired H1 persistence via boundary-matrix reduction.
 *
 * The honest algorithm (Edelsbrunner–Harer), not the positive-edge
 * shortcut — which I proved gives only zero-persistence bars (a
 * triangle's max edge is born and killed at the same filtration
 * value). Real H1 bars need the reduced boundary matrix:
 *
 *  - Simplices ordered by (filtration, dimension): vertices, then
 *    edges by distance, then triangles by max-edge distance.
 *  - ∂₂ columns = triangle→edge boundaries (3 entries each).
 *  - Reduce each column against previous columns with matching low
 *    (standard "lowest-one" rule, sparse symmetric-difference XOR).
 *  - A nonzero reduced column pairs (low edge, triangle): that edge's
 *    H1 class dies at the triangle's filtration.
 *  - Positive edges (cycle-closing, from union-find sweep) not paired
 *    by any triangle = essential H1 classes (death = ∞).
 *
 * Output: finite bars (birth=edge weight, death=triangle weight) +
 * essential count + barcode entropy. This is the actual persistent
 * homology of the flag complex — the thing people mean by "bars".
 */

export interface PersistencePair {
  birth: number;
  death: number | null; // null = essential
  persistence: number;
  birthEdge: [number, number];
}

export interface H1PairsReport {
  points: number;
  vertices: number;
  edges: number;
  triangles: number;
  positiveEdges: number;
  pairs: number;
  essential: number;
  bars: PersistencePair[];
  finiteBars: number;
  totalPersistence: number;
  longestBar: PersistencePair | null;
  entropy: number;
  truncated: boolean;
  computeMs: number;
  note: string;
}

const MAX_POINTS = 80;
const MAX_TRIANGLES = 150_000;

function subsample(points: Array<[number, number]>): Array<[number, number]> {
  if (points.length <= MAX_POINTS) return points;
  const stride = points.length / MAX_POINTS;
  const out: Array<[number, number]> = [];
  for (let i = 0; i < MAX_POINTS; i++) out.push(points[Math.floor(i * stride)]);
  return out;
}

/** Symmetric-difference XOR of two sorted index lists (mod-2 sum). */
function xorSorted(a: number[], b: number[]): number[] {
  const out: number[] = [];
  let i = 0, j = 0;
  while (i < a.length || j < b.length) {
    if (j >= b.length || (i < a.length && a[i] < b[j])) out.push(a[i++]);
    else if (i >= a.length || b[j] < a[i]) out.push(b[j++]);
    else { i++; j++; } // cancel
  }
  return out;
}

export function h1PersistencePairs(rawPoints: Array<[number, number]>): H1PairsReport | null {
  const t0 = Date.now();
  const pts = subsample(rawPoints.filter((p) => Number.isFinite(p[0]) && Number.isFinite(p[1])));
  const n = pts.length;
  if (n < 8) return null;

  // ── Build edge set (all pairs up to 97th-pct distance) ──────────
  const pairW: number[] = [];
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
    pairW.push(Math.hypot(pts[i][0] - pts[j][0], pts[i][1] - pts[j][1]));
  }
  pairW.sort((a, b) => a - b);
  const epsMax = pairW[Math.floor(0.97 * pairW.length)];

  // Simplex ordering: assign each simplex a global index.
  // verts: 0..n-1 (filtration 0); edges sorted by w; triangles by maxw.
  const edgeList: Array<{ i: number; j: number; w: number }> = [];
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
    const w = Math.hypot(pts[i][0] - pts[j][0], pts[i][1] - pts[j][1]);
    if (w <= epsMax) edgeList.push({ i, j, w });
  }
  edgeList.sort((a, b) => a.w - b.w || a.i - b.i || a.j - b.j);
  const E = edgeList.length;
  const edgeIdx = new Map<string, number>();
  edgeList.forEach((e, k) => edgeIdx.set(`${e.i}|${e.j}`, k));
  // Global simplex index: vertex v → v; edge k → n + k.
  const edgeSimplex = (k: number) => n + k;

  // ── Enumerate triangles (cap) ───────────────────────────────────
  const adj: Array<Set<number>> = Array.from({ length: n }, () => new Set());
  for (const e of edgeList) { adj[e.i].add(e.j); adj[e.j].add(e.i); }
  const tris: Array<{ e: [number, number, number]; w: number }> = [];
  let truncated = false;
  for (let i = 0; i < n && !truncated; i++) {
    for (const j of adj[i]) {
      if (j <= i) continue;
      for (const k of adj[j]) {
        if (k <= j || !adj[i].has(k)) continue;
        const e1 = edgeIdx.get(`${Math.min(i, j)}|${Math.max(i, j)}`)!;
        const e2 = edgeIdx.get(`${Math.min(i, k)}|${Math.max(i, k)}`)!;
        const e3 = edgeIdx.get(`${Math.min(j, k)}|${Math.max(j, k)}`)!;
        const w = Math.max(edgeList[e1].w, edgeList[e2].w, edgeList[e3].w);
        tris.push({ e: [e1, e2, e3], w });
        if (tris.length >= MAX_TRIANGLES) { truncated = true; break; }
      }
      if (truncated) break;
    }
  }
  tris.sort((a, b) => a.w - b.w);
  const T = tris.length;

  // ── Positive edges via union-find (H1 births) ───────────────────
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (x: number): number => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
  const positive = new Set<number>(); // edge indices (0-based into edgeList)
  for (const e of edgeList) {
    // Need original vertex ids — edgeList entries carry i,j.
    void e;
  }
  // Rebuild with vertex pairs for union-find.
  const ep = Array.from({ length: n }, (_, i) => i);
  const f2 = (x: number): number => { while (ep[x] !== x) { ep[x] = ep[ep[x]]; x = ep[x]; } return x; };
  for (const e of edgeList) {
    const a = f2(e.i), b = f2(e.j);
    if (a !== b) ep[b] = a; else positive.add(edgeIdx.get(`${e.i}|${e.j}`)!);
  }
  void parent; void find;

  // ── Boundary reduction over ∂₂ ──────────────────────────────────
  // lowOf[col] = lowest row simplex-index with 1 in reduced column.
  // Rows = edge simplex indices (n..n+E-1). Columns processed in
  // triangle filtration order; each column starts as its 3 boundary
  // edges (as simplex indices), sorted.
  const lowCol = new Map<number, number[]>(); // lowRow -> column's row list (for XOR)
  const pairEdgeDeath = new Map<number, number>(); // edgeIdx -> triangle filtration
  const reduced: number[][] = [];

  for (let c = 0; c < T; c++) {
    let col = tris[c].e.map(edgeSimplex).sort((a, b) => a - b);
    // Reduce: while col's lowest element is the low of a stored column,
    // XOR that column in.
    for (;;) {
      if (!col.length) break;
      const low = col[col.length - 1]; // highest simplex index = lowest in filtration order
      const prev = lowCol.get(low);
      if (!prev) break;
      col = xorSorted(col, prev);
    }
    if (col.length) {
      const low = col[col.length - 1];
      lowCol.set(low, col);
      reduced.push(col);
      // pair: low row is an edge simplex index → edge idx = low - n
      const eIdx = low - n;
      if (eIdx >= 0 && eIdx < E) pairEdgeDeath.set(eIdx, tris[c].w);
    }
  }

  // ── Bars ────────────────────────────────────────────────────────
  const bars: PersistencePair[] = [];
  for (const eIdx of positive) {
    const birth = edgeList[eIdx].w;
    const death = pairEdgeDeath.get(eIdx);
    bars.push({
      birth,
      death: death === undefined ? null : death,
      persistence: death === undefined ? Infinity : death - birth,
      birthEdge: [edgeList[eIdx].i, edgeList[eIdx].j],
    });
  }
  bars.sort((a, b) => {
    const pa = a.persistence === Infinity ? Infinity : a.persistence;
    const pb = b.persistence === Infinity ? Infinity : b.persistence;
    return pb - pa;
  });
  const finite = bars.filter((b) => b.death !== null && b.persistence > 1e-9);
  const essential = bars.filter((b) => b.death === null);
  const pers = finite.map((b) => b.persistence);
  const tot = pers.reduce((a, b) => a + b, 0);
  let entropy = 0;
  if (tot > 0) for (const p of pers) { const q = p / tot; if (q > 0) entropy -= q * Math.log2(q); }

  return {
    points: n,
    vertices: n,
    edges: E,
    triangles: T,
    positiveEdges: positive.size,
    pairs: pairEdgeDeath.size,
    essential: essential.length,
    bars: bars.slice(0, 20),
    finiteBars: finite.length,
    totalPersistence: finite.reduce((s, b) => s + b.persistence, 0),
    longestBar: finite[0] ?? null,
    entropy,
    truncated,
    computeMs: Date.now() - t0,
    note: 'True H1 persistence pairs via ∂₂ boundary reduction (lowest-one algorithm, sparse XOR). Positive edges birth classes; paired edges die at killing-triangle filtration; unpaired = essential. Exact for the flag complex within triangle cap.',
  };
}
