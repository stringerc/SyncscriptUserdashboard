/**
 * plan-phasor — prospective interference analysis over pending work.
 *
 * Every pending plan (strategy proposal, queued wish dispatch) becomes a
 * phasor: amplitude = priority weight, phase = scheduled start mapped onto
 * a cycle. Plans that synchronize on the SAME resource (same agent lock,
 * same target path, same goal milestone) add constructively — a pile-up.
 * The resultant |Σ aᵢe^{iθᵢ}| / Σaᵢ per resource group measures how
 * synchronized pending work is: high = collision risk, low = naturally
 * staggered. Stagger suggestions assign evenly-spaced phases (tropical
 * scheduling) to desynchronize the pile-up.
 *
 * Read-only analysis v1: reports interference, does not gate dispatch.
 */

export interface PlanInput {
  id: string;
  /** Contention domain — plans sharing a resourceKey can pile up. */
  resourceKey: string;
  /** Scheduling instant (ms epoch) or null when unscheduled. */
  startMs: number | null;
  /** Priority weight 0..1 (higher = louder phasor). */
  weight?: number;
  label?: string;
}

export interface PhasorPlan extends PlanInput {
  amplitude: number;
  phase: number; // radians in [0, 2π)
}

export interface ResourceGroup {
  resourceKey: string;
  plans: PhasorPlan[];
  /** |Σ a e^{iθ}| / Σa — 1 = perfectly synchronized pile-up, 0 = cancelled. */
  coherence: number;
  /** Total pending weight on this resource. */
  totalWeight: number;
  /** Evenly-spaced phase offsets that would desynchronize the group. */
  staggerOffsetsMs: number[];
}

export interface PlanInterferenceReport {
  computedAt: string;
  planCount: number;
  resourceGroups: number;
  /** Worst pile-up first. */
  groups: ResourceGroup[];
  /** Max coherence across groups — the fleet's prospective pile-up risk. */
  maxCoherence: number;
  /** Groups above the pile-up threshold. */
  pileups: number;
}

/** Map a start time onto a phase cycle. Cycle = 1 hour: work scheduled
 *  within the same hour on one resource resonates; across hours it doesn't. */
const CYCLE_MS = 60 * 60_000;
export const PHASE_CYCLE_MS = CYCLE_MS;
/** Coherence above this on a multi-plan group = actionable pile-up. */
export const PILEUP_THRESHOLD = 0.75;

export function toPhasor(p: PlanInput): PhasorPlan {
  const w = Number(p.weight);
  const amplitude = Number.isFinite(w) ? Math.min(1, Math.max(0.05, w)) : 0.5;
  const start = typeof p.startMs === 'number' && Number.isFinite(p.startMs) ? p.startMs : null;
  const phase = start == null ? 0 : ((start % CYCLE_MS) / CYCLE_MS) * 2 * Math.PI;
  return { ...p, amplitude, phase };
}

/** Group plans by resourceKey and compute per-group phasor coherence. */
export function planInterference(plans: PlanInput[]): PlanInterferenceReport {
  const phasors = plans.map(toPhasor);
  const byResource = new Map<string, PhasorPlan[]>();
  for (const p of phasors) {
    const arr = byResource.get(p.resourceKey) || [];
    arr.push(p);
    byResource.set(p.resourceKey, arr);
  }
  const groups: ResourceGroup[] = [];
  for (const [resourceKey, members] of byResource) {
    if (members.length < 2) continue; // single plan cannot interfere with itself
    let re = 0, im = 0, total = 0;
    for (const m of members) {
      re += m.amplitude * Math.cos(m.phase);
      im += m.amplitude * Math.sin(m.phase);
      total += m.amplitude;
    }
    const coherence = total > 0 ? Math.hypot(re, im) / total : 0;
    // Stagger: sort members by weight desc, assign phases k*(2π/n) —
    // converts the cycle into n equal slots; offsets in ms.
    const sorted = [...members].sort((a, b) => b.amplitude - a.amplitude);
    const n = sorted.length;
    const staggerOffsetsMs = sorted.map((_, k) => Math.round((k / n) * CYCLE_MS));
    groups.push({ resourceKey, plans: members, coherence, totalWeight: total, staggerOffsetsMs });
  }
  groups.sort((a, b) => b.coherence - a.coherence);
  return {
    computedAt: new Date().toISOString(),
    planCount: plans.length,
    resourceGroups: groups.length,
    groups,
    maxCoherence: groups.length ? groups[0].coherence : 0,
    pileups: groups.filter((g) => g.coherence >= PILEUP_THRESHOLD).length,
  };
}
