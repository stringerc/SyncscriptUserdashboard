/**
 * active-inference.ts — L4: expected free energy (Friston active
 * inference) over Cortex's existing drive/urge state.
 *
 * Each candidate action/urge is scored by a pragmatic+epistemic
 * decomposition:
 *   EFE(d) = cost + risk − informationGain − drivePressure
 *
 *   risk             = divergence from preferred outcomes (1 = far
 *                      from goals) — the pragmatic term
 *   informationGain  = expected epistemic value (how much it teaches
 *                      her) — exploration is CHEAPER in EFE terms,
 *                      which is what makes curiosity principled
 *                      rather than tuned
 *   cost             = budget/attention/blast price of acting
 *   drivePressure    = homeostatic urgency — a strong drive lowers
 *                      the effective cost of its own action
 *
 * She picks argmin EFE. This is mathematically the active-inference
 * decomposition (expected free energy = pragmatic cost − epistemic
 * value) computed from observable signals rather than a full POMDP —
 * same structure, empirically grounded in her real telemetry.
 */

export interface DriveState {
  id: string;
  /** Homeostatic pressure 0..1 (hunger to act). */
  pressure: number;
  /** Expected information gain if pursued 0..1 (epistemic value —
   *  REDUCES effective free energy, i.e. exploration is favored when
   *  uncertainty is high). */
  ambiguity: number;
  /** Distance from preferred outcome 0..1 (1 = far from goals). */
  risk: number;
  /** Cost to act 0..1 (budget, attention, blast radius). */
  cost: number;
}

/** Expected free energy for one drive/action candidate.
 *  Lower is better. */
export function expectedFreeEnergy(d: DriveState): number {
  return d.cost + d.risk - d.ambiguity - 0.5 * d.pressure;
}

/** Rank drives by EFE — the action she should take next. */
export function rankByEFE(drives: DriveState[]): Array<DriveState & { efe: number }> {
  return drives
    .map((d) => ({ ...d, efe: expectedFreeEnergy(d) }))
    .sort((a, b) => a.efe - b.efe);
}

/** Policy confidence: softmax over negative EFE — how decisive the
 *  choice is. High entropy = genuinely torn between drives. */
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
