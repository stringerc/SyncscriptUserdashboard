/**
 * cech-cohomology — TRUE Čech H¹ of the belief cover.
 *
 * The nerve theorem: for a cover {Uᵢ} of a space, the Čech cohomology
 * of the cover equals the simplicial cohomology of its nerve — the
 * complex whose k-simplices are (k+1)-fold intersections that are
 * nonempty. Here:
 *
 *  - "Open sets" = context tags (dream, goal, somatic, …)
 *  - Uᵢ ∩ Uⱼ ≠ ∅  iff some belief's context set contains BOTH i and j
 *    (the belief is a section living on the overlap)
 *  - 2-simplices likewise for triples co-occurring in one belief.
 *
 * H¹ of the constant sheaf on this nerve = β1 of the clique complex:
 *   β1 = E − V + components − rank(∂₂)   (over GF(2))
 *
 * Interpretation: each independent H¹ class is a LOOP of contexts
 * linked by beliefs that cannot be contracted — a genuine topological
 * obstruction cycle in her belief geography, distinct from (and
 * complementary to) the pairwise-frustration β1 in
 * sheaf-cohomology.ts. Nerve-H¹ asks "is the cover itself loopy?";
 * frustration-β1 asks "do the sections disagree around loops?".
 * Together they approximate the real sheaf cohomology.
 */

import type { BeliefSection } from './sheaf';

export interface CechReport {
  contexts: number;
  edges: number;
  triangles: number;
  components: number;
  /** β1 of the nerve clique complex — Čech H¹ rank (constant sheaf). */
  h1Rank: number;
  /** Contexts with degree ≥2 in the nerve — loop participants. */
  loopContexts: Array<{ context: string; degree: number }>;
  /** Nerve edges with their supporting-belief counts. */
  topEdges: Array<{ a: string; b: string; support: number }>;
  note: string;
}

export function cechCohomology(beliefs: BeliefSection[]): CechReport | null {
  // Context universe: tags appearing in ≥1 belief, but nerve vertices
  // need degree — keep all, isolated ones just don't contribute.
  const ctxSet = new Set<string>();
  for (const b of beliefs) for (const c of b.contexts) ctxSet.add(c);
  const contexts = [...ctxSet];
  if (contexts.length < 3) return null;

  // Support counts: how many beliefs witness each context pair/triple.
  const edgeSupport = new Map<string, number>();
  const triSet = new Set<string>();
  const adjacency = new Map<string, Set<string>>();
  for (const c of contexts) adjacency.set(c, new Set());

  for (const b of beliefs) {
    const cs = [...new Set(b.contexts)].sort();
    for (let i = 0; i < cs.length; i++) {
      for (let j = i + 1; j < cs.length; j++) {
        const key = `${cs[i]}|${cs[j]}`;
        edgeSupport.set(key, (edgeSupport.get(key) || 0) + 1);
        adjacency.get(cs[i])!.add(cs[j]);
        adjacency.get(cs[j])!.add(cs[i]);
      }
      for (let j = i + 1; j < cs.length; j++) {
        for (let k = j + 1; k < cs.length; k++) {
          triSet.add(`${cs[i]}|${cs[j]}|${cs[k]}`);
        }
      }
    }
  }

  const edges = [...edgeSupport.entries()].map(([k, s]) => {
    const [a, b] = k.split('|');
    return { a, b, support: s };
  });
  const E = edges.length;

  // Components via union-find over nerve edges.
  const parent = new Map<string, string>();
  for (const c of contexts) parent.set(c, c);
  const find = (x: string): string => { let r = x; while (parent.get(r) !== r) r = parent.get(r)!; let c = x; while (parent.get(c) !== c) { const n = parent.get(c)!; parent.set(c, r); c = n; } return r; };
  for (const e of edges) { const ra = find(e.a), rb = find(e.b); if (ra !== rb) parent.set(rb, ra); }
  const compRoots = new Set<string>();
  for (const c of contexts) if (adjacency.get(c)!.size > 0) compRoots.add(find(c));
  const components = compRoots.size;

  // Vertices that participate (degree>0).
  const activeVerts = contexts.filter((c) => adjacency.get(c)!.size > 0);
  const V = activeVerts.length;

  // Triangles → edge-incidence rows for GF(2) rank of ∂₂.
  const edgeIdx = new Map<string, number>();
  edges.forEach((e, i) => edgeIdx.set(`${e.a}|${e.b}`, i));
  const triRows: Uint32Array[] = [];
  const words = Math.ceil(Math.max(E, 1) / 32);
  for (const tk of triSet) {
    const [a, b, c] = tk.split('|');
    const row = new Uint32Array(words);
    let ok = true;
    for (const [x, y] of [[a, b], [a, c], [b, c]] as const) {
      const key = [x, y].sort().join('|');
      const ei = edgeIdx.get(key);
      if (ei === undefined) { ok = false; break; }
      row[ei >> 5] |= 1 << (ei & 31);
    }
    if (ok) triRows.push(row);
  }
  const rankD2 = triRows.length ? gf2RankLocal(triRows, E) : 0;
  const beta1 = Math.max(0, E - V + components - rankD2);

  const degree = new Map<string, number>();
  for (const e of edges) { degree.set(e.a, (degree.get(e.a) || 0) + 1); degree.set(e.b, (degree.get(e.b) || 0) + 1); }

  return {
    contexts: contexts.length,
    edges: E,
    triangles: triRows.length,
    components,
    h1Rank: beta1,
    loopContexts: [...degree.entries()].map(([context, d]) => ({ context, degree: d }))
      .filter((x) => x.degree >= 2).sort((a, b) => b.degree - a.degree).slice(0, 10),
    topEdges: edges.sort((a, b) => b.support - a.support).slice(0, 8),
    note: 'Čech H¹ via nerve theorem: contexts = open sets, co-occurrence in belief context-sets = nonempty intersections, clique complex β1 over GF(2). Constant sheaf — measures cover topology, not section disagreement (that is sheaf-cohomology.ts frustration β1).',
  };
}

/** GF(2) rank — rows are bitsets over columns (same scheme as h1-pairs). */
function gf2RankLocal(rows: Uint32Array[], ncols: number): number {
  const words = Math.ceil(ncols / 32);
  const basis: (Uint32Array | null)[] = new Array(ncols).fill(null);
  let rank = 0;
  for (const src of rows) {
    const r = Uint32Array.from(src);
    for (;;) {
      let lead = -1;
      for (let w = 0; w < words && lead === -1; w++) {
        if (r[w] !== 0) lead = w * 32 + (31 - Math.clz32(r[w]));
      }
      if (lead === -1 || lead >= ncols) break;
      const pivot = basis[lead];
      if (!pivot) { basis[lead] = Uint32Array.from(r); rank++; break; }
      for (let w = 0; w < words; w++) r[w] ^= pivot[w];
    }
  }
  return rank;
}
