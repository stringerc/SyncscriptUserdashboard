/**
 * active-inference.ts — L4: expected free energy (Friston active
 * inference) over Cortex's existing drive/urge state.
 *
 * Each candidate action/urge is scored by EFE = ambiguity - risk:
 *   ambiguity = expected information gain (how much it teaches her)
 *   risk      = divergence from preferred outcomes (how far from goals)
 * She picks argmin EFE — principled exploration/exploitation instead of
 * tuned weights. Pragmatic branch: we compute EFE from observable
 * signals (drive strength, novelty, goal distance) rather than a full
 * POMDP — mathematically the same decomposition, empirically grounded.
 */

export interface DriveState {
  id: string;
  /** Homeostatic pressure 0..1 (hunger to act). */
  pressure: number;
  /** Expected information gain if pursued 0..1. */
  ambiguity: number;
  /** Distance from preferred outcome 0..1 (1 = far from goals). */
  risk: number;
  /** Cost to act 0..1 (budget, attention, blast radius). */
  cost: number;
}

/** Expected free energy for one drive/action candidate.
 *  Lower is better. cost is added as a precision-weighted term —
 *  expensive actions need proportionally more expected value. */
export function expectedFreeEnergy(d: DriveState, precision = 1): number {
  return precision * (d.ambiguity - d.risk) + d.cost;
}

/** Rank drives by EFE — the action she should take next. */
export function rankByEFE(drives: DriveState[], precision = 1): Array<DriveState & { efe: number }> {
  return drives
    .map((d) => ({ ...d, efe: expectedFreeEnergy(d, precision) }))
    .sort((a, b) => a.efe - b.efe);
}

/** Policy confidence: softmax over negative EFE — how decisive the
 *  choice is. Near-uniform = genuinely torn; peaked = clear drive. */
export function policyEntropy(ranked: Array<{ efe: number }>): number {
  if (!ranked.length) return 0;
  const min = ranked[0].efe;
  const exps = ranked.map((r) => Math.exp(-(r.efe - min)));
  const sum = exps.reduce((a, b) => a + b, 0);
  const probs = exps.map((e) => e / sum);
  return -probs.reduce((s, p) => s + (p > 0 ? p * Math.log(p) : 0), 0);
}

/** Build DriveState[] from raw signals — the adapter between Cortex's
 *  actual drive telemetry and the math layer. */
export function drivesFromSignals(signals: Array<{
  id: string; pressure?: number; novelty?: number; goalDistance?: number; cost?: number;
}>): DriveState[] {
  return signals.map((s) => ({
    id: s.id,
    pressure: clamp01(s.pressure ?? 0),
    ambiguity: clamp01(s.novelty ?? 0),
    risk: clamp01(s.goalDistance ?? 0),
    cost: clamp01(s.cost ?? 0.2),
  }));
}

function clamp01(x: number): number {
  return Math.min(1, Math.max(0, Number.isFinite(x) ? x : 0));
}
