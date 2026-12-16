/**
 * sheaf-h1 — Čech H¹ with CONTENT-DERIVED (non-constant) coefficients.
 *
 * Upgrades cech-cohomology.ts: that computed H¹ of the constant sheaf
 * on the context nerve (always a topological invariant of the cover).
 * This computes H¹ of a rank-1 sheaf whose restriction maps are learned
 * from belief CONTENT — the honest "values on overlaps" version.
 *
 * Construction:
 *  - Open sets = context tags; nerve simplices = context co-occurrence
 *    in belief context-sets (same nerve as cech-cohomology).
 *  - Stalk F(U) = ℝ for every open set (rank-1 sheaf).
 *  - Restriction ρ_{V→U} ∈ [0,1] = mean token-Jaccard agreement between
 *    propositions of beliefs defined on V and propositions of beliefs
 *    defined on the overlap U∩V. ρ=1 means content glues perfectly;
 *    ρ→0 means the sections on the overlap disagree — an obstruction.
 *  - Coboundaries δ₀: C⁰→C¹ (contexts→edges), δ₁: C¹→C² (edges→triangles)
 *    built from the oriented nerve incidence weighted by ρ.
 *  - H¹ = ker δ₁ / im δ₀; rank = dim C¹ − rank(δ₁) − rank(δ₀).
 *    Sanity: all ρ=1 recovers the constant-sheaf nerve β1 (=0 live).
 *
 * Honesty metric: ||δ₁δ₀||_F (cocycleDefect) — for a true sheaf this is
 * exactly 0; our content-derived ρ's are approximate, so a nonzero defect
 * measures how far the learned "sheaf" is from satisfying the cocycle
 * condition. Reported, not hidden.
 */

import type { BeliefSection } from './sheaf';

export interface SheafH1Report {
  contexts: number;
  edges: number;
  triangles: number;
  /** dim H¹ of the content-weighted sheaf — obstruction rank. */
  h1Rank: number;
  /** ||δ₁δ₀||_F — deviation from a true sheaf (0 = exact). */
  cocycleDefect: number;
  /** Mean restriction-map weight — overall content glue quality. */
  meanRestriction: number;
  /** Weakest overlaps — where beliefs disagree most. */
  weakestOverlaps: Array<{ a: string; b: string; rho: number; support: number }>;
  /** Strongest overlaps for contrast. */
  strongestOverlaps: Array<{ a: string; b: string; rho: number; support: number }>;
  rankC0: number;
  rankC1: number;
  note: string;
}

const STOP = new Set(['the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'is', 'are', 'was', 'were', 'be', 'been', 'at', 'for', 'on', 'with', 'by', 'that', 'this', 'it', 'its', 'as', 'from', 'not', 'no']);

function tokens(p: string): Set<string> {
  return new Set(
    p.toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ')
      .filter((t) => t.length > 2 && !STOP.has(t)),
  );
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}

/** Dense SVD-free rank via eigendecomposition of A·Aᵀ (Jacobi). Small
 *  matrices here (≤~750) — reuse the spectral-gap Jacobi solver. */
import { jacobiEigen } from './spectral-gap';

function matrixRank(A: number[][], tol = 1e-8): number {
  const m = A.length, n = A[0]?.length || 0;
  if (!m || !n) return 0;
  // Gram over the SMALLER dimension keeps Jacobi cheap:
  // rank(A) = rank(AᵀA) = rank(AAᵀ).
  const useCols = n <= m;
  const p = useCols ? n : m;
  const G: number[][] = Array.from({ length: p }, () => new Array(p).fill(0));
  for (let i = 0; i < p; i++) {
    for (let j = i; j < p; j++) {
      let s = 0;
      if (useCols) {
        for (let k = 0; k < m; k++) s += A[k][i] * A[k][j];
      } else {
        for (let k = 0; k < n; k++) s += A[i][k] * A[j][k];
      }
      G[i][j] = s; G[j][i] = s;
    }
  }
  const maxDiag = Math.max(...G.map((r, i) => Math.abs(r[i])));
  const { values } = jacobiEigen(G);
  const threshold = tol * Math.max(1, maxDiag);
  return values.filter((v) => v > threshold).length;
}

export function sheafH1Content(beliefs: BeliefSection[]): SheafH1Report | null {
  const t0 = Date.now();
  if (beliefs.length < 10) return null;

  // Token vectors per belief (computed once).
  const bTok = beliefs.map((b) => tokens(b.proposition));
  const bCtx = beliefs.map((b) => new Set(b.contexts));

  // Mean pairwise content agreement between two groups of beliefs.
  function groupAgreement(idxsA: number[], idxsB: number[]): number {
    if (!idxsA.length || !idxsB.length) return 0;
    let sum = 0, cnt = 0;
    for (const i of idxsA) for (const j of idxsB) {
      if (i === j) continue;
      sum += jaccard(bTok[i], bTok[j]);
      cnt++;
    }
    return cnt ? sum / cnt : 0;
  }

  // Nerve: contexts, edges (pairs co-occurring in ≥1 belief), triangles.
  const ctxSet = new Set<string>();
  const edgeSupport = new Map<string, number[]>(); // 'a|b' -> belief idxs
  const triSupport = new Map<string, number[]>();  // 'a|b|c' -> belief idxs
  beliefs.forEach((b, bi) => {
    const cs = [...new Set(b.contexts)].sort();
    for (const c of cs) ctxSet.add(c);
    for (let i = 0; i < cs.length; i++) {
      for (let j = i + 1; j < cs.length; j++) {
        const k = `${cs[i]}|${cs[j]}`;
        const arr = edgeSupport.get(k) || [];
        arr.push(bi); edgeSupport.set(k, arr);
      }
      for (let j = i + 1; j < cs.length; j++) {
        for (let k = j + 1; k < cs.length; k++) {
          const tk = `${cs[i]}|${cs[j]}|${cs[k]}`;
          const arr = triSupport.get(tk) || [];
          arr.push(bi); triSupport.set(tk, arr);
        }
      }
    }
  });
  const contexts = [...ctxSet];
  if (contexts.length < 3 || edgeSupport.size < 3) return null;

  const ctxIdx = new Map(contexts.map((c, i) => [c, i]));
  // Beliefs containing each context.
  const beliefsAt = new Map<string, number[]>();
  beliefs.forEach((b, bi) => {
    for (const c of new Set(b.contexts)) {
      const arr = beliefsAt.get(c) || [];
      arr.push(bi); beliefsAt.set(c, arr);
    }
  });

  // Edge list + overlap restriction weights.
  // ρ_{v→e}: agreement between beliefs at vertex v and beliefs on the
  // edge overlap (containing BOTH endpoints). Falls back to the edge's
  // own internal agreement when a vertex contributes nothing.
  interface Edge { a: string; b: string; ai: number; bi: number; rhoA: number; rhoB: number; overlapRho: number; support: number }
  // Restriction maps need ≥2 witnessing beliefs to measure agreement —
  // singleton co-occurrences are incidental token collisions, not
  // overlaps where sections can be compared. Exclude them.
  for (const [k, sup] of [...edgeSupport]) if (sup.length < 2) edgeSupport.delete(k);
  for (const [k, sup] of [...triSupport]) if (sup.length < 2) triSupport.delete(k);

  const edges: Edge[] = [];
  const edgeIdx = new Map<string, number>();
  for (const [k, sup] of edgeSupport) {
    const [a, b] = k.split('|');
    const ai = ctxIdx.get(a)!, bi2 = ctxIdx.get(b)!;
    const overlapBeliefs = sup;
    const rhoOverlap = groupAgreement(overlapBeliefs, overlapBeliefs); // internal coherence of the overlap sections
    const rhoA = groupAgreement(beliefsAt.get(a) || [], overlapBeliefs);
    const rhoB = groupAgreement(beliefsAt.get(b) || [], overlapBeliefs);
    edgeIdx.set(k, edges.length);
    edges.push({ a, b, ai, bi: bi2, rhoA, rhoB, overlapRho: rhoOverlap, support: sup.length });
  }
  const E = edges.length, V = contexts.length;

  // δ₀: C⁰(V) → C¹(E). Row per edge, col per context.
  // (δ₀ s)_e = ρ_{a→e}·s_a − ρ_{b→e}·s_b  (oriented a→b, a<b lexicographic)
  const d0: number[][] = edges.map((e) => {
    const row = new Array(V).fill(0);
    row[e.ai] = e.rhoA;
    row[e.bi] = -e.rhoB;
    return row;
  });

  // Triangles → δ₁: C¹(E) → C²(T). For triangle (a,b,c) with a<b<c:
  // boundary = e_bc − e_ac + e_ab (standard oriented incidence), each
  // weighted by the triple-overlap agreement ρ_t (beliefs containing
  // all three contexts). If no triple-overlap beliefs exist, use the
  // mean of the three edge overlapRhos as the restriction weight.
  const tris: Array<{ verts: [string, string, string]; w: number; edgeKeys: [string, string, string] }> = [];
  for (const [k, sup] of triSupport) {
    const [a, b, c] = k.split('|');
    const ek: [string, string, string] = [`${a}|${b}`, `${a}|${c}`, `${b}|${c}`];
    if (!ek.every((x) => edgeIdx.has(x))) continue;
    const rhoT = groupAgreement(sup, sup);
    const fallback = ek.reduce((s, x) => {
      const e = edges[edgeIdx.get(x)!];
      return s + e.overlapRho;
    }, 0) / 3;
    tris.push({ verts: [a, b, c], w: rhoT > 0 ? rhoT : fallback, edgeKeys: ek });
  }
  const T = tris.length;

  const d1: number[][] = tris.map((t) => {
    const row = new Array(E).fill(0);
    // edges e_ab, e_ac, e_bc with signs +1, −1, +1 for boundary ∂(a,b,c)
    const [ab, ac, bc] = t.edgeKeys;
    row[edgeIdx.get(ab)!] = t.w;
    row[edgeIdx.get(ac)!] = -t.w;
    row[edgeIdx.get(bc)!] = t.w;
    return row;
  });

  // H¹ rank = dim C¹ − rank(δ₁) − rank(δ₀)   (im δ₀ ⊆ ker δ₁ for a sheaf)
  const rankD0 = matrixRank(d0);
  const rankD1 = matrixRank(d1);
  const h1 = Math.max(0, E - rankD1 - rankD0);

  // Cocycle defect ||δ₁·δ₀||_F — δ₁δ₀ as T×V dense product
  // (T≤~800, V≤~60 → trivial).
  let defect = 0;
  const d1d0: number[][] = [];
  for (let ti = 0; ti < T; ti++) {
    const row = new Array(V).fill(0);
    for (let ei = 0; ei < E; ei++) {
      const w = d1[ti][ei];
      if (w === 0) continue;
      for (let vi = 0; vi < V; vi++) row[vi] += w * d0[ei][vi];
    }
    d1d0.push(row);
  }
  for (const row of d1d0) for (const v of row) defect += v * v;
  defect = Math.sqrt(defect);

  const rhos = edges.map((e) => Math.min(e.rhoA, e.rhoB));
  const meanRho = rhos.reduce((a, b) => a + b, 0) / Math.max(rhos.length, 1);
  const byRho = [...edges].sort((a, b) => Math.min(a.rhoA, a.rhoB) - Math.min(b.rhoA, b.rhoB));

  return {
    contexts: V,
    edges: E,
    triangles: T,
    h1Rank: h1,
    cocycleDefect: +defect.toFixed(4),
    meanRestriction: +meanRho.toFixed(4),
    weakestOverlaps: byRho.slice(0, 5).map((e) => ({
      a: e.a, b: e.b, rho: +Math.min(e.rhoA, e.rhoB).toFixed(4), support: e.support,
    })),
    strongestOverlaps: byRho.slice(-5).reverse().map((e) => ({
      a: e.a, b: e.b, rho: +Math.min(e.rhoA, e.rhoB).toFixed(4), support: e.support,
    })),
    rankC0: rankD0,
    rankC1: rankD1,
    note: `Čech H¹ with content-derived rank-1 restriction maps (mean token-Jaccard agreement on overlaps). h1Rank = dim C¹ − rank δ₁ − rank δ₀. cocycleDefect ||δ₁δ₀||_F measures deviation from a true sheaf (0 = exact). Constant-ρ limit recovers nerve β1. computeMs=${Date.now() - t0}`,
  };
}
