/**
 * sheaf-cohomology — belief frustration as an algebraic invariant.
 *
 * WISH-050: sheaf.ts already detects pairwise contradictions and glues
 * greedily. This module lifts that to the Čech picture: contexts are
 * open sets, beliefs are local sections, and the obstruction to gluing
 * is a 1-cocycle — a cycle of local agreements that cannot all hold
 * simultaneously.
 *
 * Construction (honest v1 — flag, not full sheaf cohomology):
 *  - nodes = context tags (dream, goal, somatic, …)
 *  - an edge (U,V) is FRUSTRATED when a belief living only on U and a
 *    belief living only on V conflict (propositionsConflict)
 *  - H¹ proxy = cycle rank β1 = E − V + components of the frustration
 *    graph: each independent cycle is a closed loop of pairwise-
 *    compatible-looking local data that globally cannot glue.
 *
 * Frustration index = β1 / max(1, E). A belief system with β1 = 0 has
 * no obstruction cycles — everything that locally agrees globally
 * glues. Dream-cycle insight: consolidation should MINIMIZE β1 —
 * belief revision as cohomology killing.
 */

import { type BeliefSection } from './sheaf';

/** Cross-context conflict: propositionsConflict requires SHARED contexts
 *  (that's glue-level). The Čech obstruction is the dual — same/similar
 *  proposition, OPPOSITE polarity, DISJOINT context support: local
 *  sections that never meet but cannot both be globally true. */
function propositionKeyLocal(p: string): string {
  return p.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 120);
}
const STOP_LOCAL = new Set(['the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'is', 'are', 'was', 'were', 'be', 'been', 'at', 'for', 'on', 'with', 'by', 'that', 'this', 'it', 'its', 'as', 'from', 'not', 'no']);
function tokensLocal(p: string): Set<string> {
  return new Set(propositionKeyLocal(p).split(' ').filter((t) => t.length > 2 && !STOP_LOCAL.has(t)));
}
function jaccardLocal(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}
function crossContextConflict(a: BeliefSection, b: BeliefSection): boolean {
  if (a.polarity === b.polarity) return false;
  const sa = new Set(a.contexts), sb = new Set(b.contexts);
  // Need disjoint support somewhere — if they share ALL of the smaller
  // support, the conflict is local (glue's job), not a cocycle.
  const aOnly = a.contexts.filter((c) => !sb.has(c));
  const bOnly = b.contexts.filter((c) => !sa.has(c));
  if (!aOnly.length || !bOnly.length) return false;
  if (propositionKeyLocal(a.proposition) === propositionKeyLocal(b.proposition)) return true;
  return jaccardLocal(tokensLocal(a.proposition), tokensLocal(b.proposition)) >= 0.7;
}

export interface FrustrationEdge {
  contextA: string;
  contextB: string;
  beliefA: string;
  beliefB: string;
}

export interface CohomologyReport {
  sections: number;
  contexts: number;
  frustratedEdges: number;
  /** β1 of the frustration graph — obstruction 1-cocycles. */
  obstructionRank: number;
  /** β1 normalized by edge count — 0 clean, →1 maximally obstructed. */
  frustrationIndex: number;
  /** Contexts participating in frustration, by degree. */
  hotContexts: Array<{ context: string; degree: number }>;
  note: string;
}

export function sheafCohomology(beliefs: BeliefSection[]): CohomologyReport {
  const contexts = [...new Set(beliefs.flatMap((b) => b.contexts))];
  const ctxSet = new Set(contexts);

  // ALL beliefs are candidates — multi-context beliefs still carry
  // exclusive contexts that can form cocycles.
  const beliefsAll = beliefs;
  const edges: FrustrationEdge[] = [];
  const degree = new Map<string, number>();

  for (let i = 0; i < beliefsAll.length; i++) {
    for (let j = i + 1; j < beliefsAll.length; j++) {
      const a = beliefsAll[i], b = beliefsAll[j];
      if (!crossContextConflict(a, b)) continue;
      const sa = new Set(a.contexts), sb = new Set(b.contexts);
      const aOnly = a.contexts.filter((c) => !sb.has(c));
      const bOnly = b.contexts.filter((c) => !sa.has(c));
      for (const ca of aOnly) for (const cb of bOnly) {
        edges.push({ contextA: ca, contextB: cb, beliefA: a.id, beliefB: b.id });
        degree.set(ca, (degree.get(ca) || 0) + 1);
        degree.set(cb, (degree.get(cb) || 0) + 1);
      }
    }
  }

  // Cycle rank over the frustration graph (contexts as vertices,
  // frustrated edges as graph edges — dedup context pairs).
  const pairSet = new Set(edges.map((e) => `${e.contextA}|${e.contextB}`));
  const adj = new Map<string, Set<string>>();
  for (const p of pairSet) {
    const [a, b] = p.split('|');
    if (!adj.has(a)) adj.set(a, new Set());
    if (!adj.has(b)) adj.set(b, new Set());
    adj.get(a)!.add(b); adj.get(b)!.add(a);
  }
  const verts = [...adj.keys()];
  const E = pairSet.size;
  // Components via BFS.
  const seen = new Set<string>();
  let components = 0;
  for (const v of verts) {
    if (seen.has(v)) continue;
    components++;
    const q = [v]; seen.add(v);
    while (q.length) {
      const u = q.pop()!;
      for (const w of adj.get(u) || []) if (!seen.has(w)) { seen.add(w); q.push(w); }
    }
  }
  const beta1 = Math.max(0, E - verts.length + components);
  const frustrationIndex = E > 0 ? Math.min(1, beta1 / E) : 0;

  return {
    sections: beliefs.length,
    contexts: contexts.length,
    frustratedEdges: edges.length,
    obstructionRank: beta1,
    frustrationIndex,
    hotContexts: [...degree.entries()].map(([context, d]) => ({ context, degree: d }))
      .sort((a, b) => b.degree - a.degree).slice(0, 8),
    note: 'Čech-style obstruction proxy: pure cross-context belief conflicts form frustration-graph edges; β1 cycle rank = independent obstruction 1-cocycles. Beliefs spanning multiple contexts glue locally and are excluded. Exact sheaf cohomology needs a genuine site structure — this is the flag-level invariant.',
  };
}
