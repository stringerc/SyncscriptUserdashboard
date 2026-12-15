/**
 * sheaf.ts — L2: beliefs as sheaf sections (topos-theoretic memory).
 *
 * A belief is a SECTION over a context: it asserts proposition P holds
 * under conditions C (a set of context tags). Two sections are compatible
 * iff they agree on the overlap of their contexts — restriction maps.
 * Gluing = finding a globally consistent belief set; failure to glue =
 * contradiction, which is exactly what the dream cycle should detect
 * and resolve. This gives "she changed her mind" a mathematical shape:
 * a section that fails to glue with newer evidence gets refined.
 *
 * Model: contexts are sets of tags (strings). Belief = {id, proposition,
 * contexts: string[], confidence, ts}. Compatibility(b1,b2): for every
 * shared context tag where both make claims, claims must not be
 * contradictory — approximated here by explicit `negates` links and
 * confidence-weighted proposition polarity.
 */

export interface BeliefSection {
  id: string;
  proposition: string;
  /** Context tags this section is defined over (e.g. 'goal:revenue',
   *  'tool:builder', 'world:launch'). */
  contexts: string[];
  /** Polarity: +1 asserts, -1 denies. Contradiction = same proposition
   *  asserted and denied over overlapping contexts. */
  polarity: 1 | -1;
  confidence: number; // 0..1
  ts: number;
}

export interface Contradiction {
  a: string;
  b: string;
  sharedContexts: string[];
  severity: number; // min(confidences) — how much it matters
}

function overlap(a: string[], b: string[]): string[] {
  const sb = new Set(b);
  return a.filter((c) => sb.has(c));
}

/** Two sections contradict iff their propositions are the same key
 *  (normalized) OR near-duplicates (token Jaccard ≥ 0.7) with opposite
 *  polarity over shared contexts. Near-duplicate matching matters:
 *  dream-generated claims paraphrase the same belief, so exact-key
 *  equality alone would let contradictions slip through. */
function propositionKey(p: string): string {
  return p.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 120);
}

const STOP = new Set(['the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'is', 'are', 'was', 'were', 'be', 'been', 'at', 'for', 'on', 'with', 'by', 'that', 'this', 'it', 'its', 'as', 'from', 'not', 'no']);

function contentTokens(p: string): Set<string> {
  return new Set(
    propositionKey(p).split(' ').filter((t) => t.length > 2 && !STOP.has(t)),
  );
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}

/** Core conflict predicate shared by findContradictions and glue:
 *  opposite polarity + proposition similarity + context overlap. */
export function propositionsConflict(a: BeliefSection, b: BeliefSection): boolean {
  if (a.polarity === b.polarity) return false;
  if (!overlap(a.contexts, b.contexts).length) return false;
  if (propositionKey(a.proposition) === propositionKey(b.proposition)) return true;
  return jaccard(contentTokens(a.proposition), contentTokens(b.proposition)) >= 0.7;
}

/** Find all pairwise contradictions in a belief set. */
export function findContradictions(beliefs: BeliefSection[]): Contradiction[] {
  const out: Contradiction[] = [];
  for (let i = 0; i < beliefs.length; i++) {
    for (let j = i + 1; j < beliefs.length; j++) {
      const a = beliefs[i], b = beliefs[j];
      if (a.polarity === b.polarity) continue;
      const shared = overlap(a.contexts, b.contexts);
      if (!shared.length) continue;
      const sameProp = propositionKey(a.proposition) === propositionKey(b.proposition) ||
        jaccard(contentTokens(a.proposition), contentTokens(b.proposition)) >= 0.7;
      if (!sameProp) continue;
      out.push({ a: a.id, b: b.id, sharedContexts: shared, severity: Math.min(a.confidence, b.confidence) });
    }
  }
  return out.sort((x, y) => y.severity - x.severity);
}

/**
 * Greedy sheafification: order sections by confidence desc, keep a
 * section iff it doesn't contradict any already-kept section. Returns
 * the maximal consistent sub-presheaf — Cortex's "settled beliefs".
 */
export function glue(beliefs: BeliefSection[]): { consistent: BeliefSection[]; rejected: BeliefSection[] } {
  const sorted = [...beliefs].sort((a, b) => b.confidence - a.confidence || b.ts - a.ts);
  const kept: BeliefSection[] = [];
  const rejected: BeliefSection[] = [];
  for (const b of sorted) {
    const conflicts = kept.some((k) => propositionsConflict(k, b));
    if (conflicts) rejected.push(b); else kept.push(b);
  }
  return { consistent: kept, rejected };
}

/** Context-restricted view: beliefs defined over a given context tag. */
export function sectionsOver(beliefs: BeliefSection[], context: string): BeliefSection[] {
  return beliefs.filter((b) => b.contexts.includes(context));
}

/** Belief-set coherence score: 1 - (contradiction severity mass / total confidence mass). */
export function coherence(beliefs: BeliefSection[]): number {
  if (!beliefs.length) return 1;
  const contradictions = findContradictions(beliefs);
  const mass = beliefs.reduce((s, b) => s + b.confidence, 0);
  const conflict = contradictions.reduce((s, c) => s + c.severity, 0);
  return Math.max(0, Math.min(1, 1 - conflict / Math.max(mass, 1e-9)));
}
