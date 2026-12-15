/**
 * stepindex.ts — L5: step-indexed (guarded) recursion for self-modeling.
 *
 * Self-reference done naively diverges (she models herself modeling
 * herself...). Step-indexing — the same trick Coq/Agda use for guarded
 * fixpoints — bounds every recursive self-reasoning pass by fuel: each
 * recursion level costs one unit, and at fuel 0 the computation MUST
 * return a base value. Termination is structural, not hoped-for.
 *
 * This is the honest version of "recursive mathematical structure":
 * she can reason about her own reasoning to depth k with a proof the
 * recursion stops — no Gödel trap, no infinite regress.
 */

/** A step-indexed computation: (fuel, state) → result | needs-more-fuel. */
export type StepIndexed<A, S> = (fuel: number, state: S) => { done: true; value: A } | { done: false };

/** Run a guarded recursion with fuel. If fuel exhausts, returns null —
 *  the caller must degrade gracefully (base case), never diverge. */
export function runGuarded<A, S>(
  f: StepIndexed<A, S>,
  fuel: number,
  initial: S,
): { value: A; fuelUsed: number } | null {
  let state = initial;
  for (let i = 0; i < fuel; i++) {
    const r = f(fuel - i, state);
    if (r.done) return { value: r.value, fuelUsed: i + 1 };
    // Not done: f is expected to have advanced state internally via
    // closure; if it returned the same state we'd loop — detect by
    // requiring f to mutate/return state through a wrapper below.
    state = (f as any).__nextState ?? state;
    if (!(f as any).__nextState) return null; // cannot advance → stop honestly
  }
  return null;
}

/** Cleaner formulation: explicit step function returning next state. */
export function iterateGuarded<S, A>(
  step: (state: S, depth: number) => { next?: S; value?: A; halt?: boolean },
  initial: S,
  maxDepth: number,
): { value?: A; depthUsed: number; exhausted: boolean } {
  let state = initial;
  for (let d = 0; d < maxDepth; d++) {
    const r = step(state, d);
    if (r.halt || r.value !== undefined) return { value: r.value, depthUsed: d + 1, exhausted: false };
    if (r.next === undefined) return { depthUsed: d + 1, exhausted: true };
    state = r.next;
  }
  return { depthUsed: maxDepth, exhausted: true };
}

/** Reasoning-depth budget for self-referential passes — keeps nested
 *  self-model queries (self-state inside self-state) finite. */
export const SELF_MODEL_MAX_DEPTH = 4;

/** Guarded self-query: wraps a self-state reader so recursive calls
 *  beyond maxDepth return the shallowest honest answer (null). */
export function guardedSelfQuery<T>(
  fn: (depth: number) => T | null,
  maxDepth = SELF_MODEL_MAX_DEPTH,
): (depth?: number) => T | null {
  return (depth = 0) => {
    if (depth >= maxDepth) return null;
    return fn(depth);
  };
}
