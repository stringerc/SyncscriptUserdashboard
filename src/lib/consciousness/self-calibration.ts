/**
 * Self-Calibration Ledger — Darwin-Gödel-style bounded self-modification.
 *
 * She may propose small mutations to her own cognitive thresholds while
 * she sleeps. Each mutation is an EXPERIMENT, not a silent drift:
 *
 *   propose → bounded apply → empirical window → keep or auto-rollback
 *
 * Fitness function: introspectionStats().fidelity — the fraction of her
 * stated motives/emotions that survive audit against her actual live
 * inner state. If a mutation correlates with a fidelity DROP, it is
 * reverted automatically. If fidelity holds or improves across the
 * evaluation window, the mutation is kept.
 *
 * Hard bounds (non-negotiable):
 *   - Only allowlisted stance-sensitivity params may mutate.
 *   - |delta| ≤ MAX_DELTA per experiment.
 *   - One pending experiment at a time — no compounding drift.
 *   - Same param cooldown after resolution.
 *   - Params persist via .cortex-runtime/self-calibration.json.
 */

import fs from 'node:fs';
import path from 'node:path';

export interface CalibrationParam {
  /** Stance gate: world-model prediction error must exceed this. */
  worldErrThreshold: number;
  /** Stance gate: predictionAccuracy must fall below this. */
  predAccThreshold: number;
  /** Stance gate: fleet forecast miss rate must exceed this. */
  envMissThreshold: number;
  /** Stance gate: dominance must exceed this. */
  dominanceThreshold: number;
  /** Stance gate: autonomy drive must exceed this. */
  autonomyThreshold: number;
}

export const DEFAULT_PARAMS: CalibrationParam = {
  worldErrThreshold: 0.55,
  predAccThreshold: 0.45,
  envMissThreshold: 0.5,
  dominanceThreshold: 0.55,
  autonomyThreshold: 0.6,
};

const PARAM_RANGES: Record<keyof CalibrationParam, { min: number; max: number }> = {
  worldErrThreshold: { min: 0.35, max: 0.75 },
  predAccThreshold: { min: 0.25, max: 0.65 },
  envMissThreshold: { min: 0.3, max: 0.7 },
  dominanceThreshold: { min: 0.4, max: 0.75 },
  autonomyThreshold: { min: 0.45, max: 0.8 },
};

const MAX_DELTA = 0.08;
const MAX_PENDING_CYCLES = 6;      // experiment auto-resolves after this many sleep cycles
const FIDELITY_REGRESSION = 0.05;  // fidelity drop that forces rollback
const SAME_PARAM_COOLDOWN = 5;     // sleep cycles before same param may mutate again
const MIN_INTROSPECTION_WINDOW = 20;

export interface CalibrationExperiment {
  id: string;
  param: keyof CalibrationParam;
  from: number;
  to: number;
  appliedAtCycle: number;
  baselineFidelity: number | null;
  status: 'pending' | 'kept' | 'rolledBack';
  resolvedAtCycle?: number;
  outcomeFidelity?: number | null;
  rationale?: string;
}

export interface CalibrationLedger {
  params: Partial<CalibrationParam>;
  experiments: CalibrationExperiment[];
  /** Full param snapshots at each kept experiment — archive, not
   *  single lineage (DGM lesson: branch, don't just revert). */
  archive?: Array<{ cycle: number; params: CalibrationParam; experimentId: string }>;
  lastProposalCycle: number;
}

export class SelfCalibration {
  private ledger: CalibrationLedger;
  private readonly file: string;

  constructor(runtimeDir = path.join(process.cwd(), '.cortex-runtime')) {
    this.file = path.join(runtimeDir, 'self-calibration.json');
    this.ledger = this.load();
  }

  private load(): CalibrationLedger {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return {
        params: raw?.params && typeof raw.params === 'object' ? raw.params : {},
        experiments: Array.isArray(raw?.experiments) ? raw.experiments.slice(-50) : [],
        archive: Array.isArray(raw?.archive) ? raw.archive.slice(-50) : [],
        lastProposalCycle: Number(raw?.lastProposalCycle ?? 0),
      };
    } catch {
      return { params: {}, experiments: [], lastProposalCycle: 0 };
    }
  }

  private persist(): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify(this.ledger, null, 2));
    } catch { /* persistence is best-effort; ledger still works in memory */ }
  }

  /** Effective value of a stance param — override if set, else default. */
  getParam<K extends keyof CalibrationParam>(name: K): number {
    const v = this.ledger.params[name];
    return typeof v === 'number' ? v : DEFAULT_PARAMS[name];
  }

  currentParams(): CalibrationParam {
    return {
      worldErrThreshold: this.getParam('worldErrThreshold'),
      predAccThreshold: this.getParam('predAccThreshold'),
      envMissThreshold: this.getParam('envMissThreshold'),
      dominanceThreshold: this.getParam('dominanceThreshold'),
      autonomyThreshold: this.getParam('autonomyThreshold'),
    };
  }

  pendingExperiment(): CalibrationExperiment | null {
    return this.ledger.experiments.find((e) => e.status === 'pending') || null;
  }

  /** Whether the honesty-data precondition for ANY mutation is met. */
  canExperiment(introspectionWindow: number, fidelity: number | null): boolean {
    return introspectionWindow >= MIN_INTROSPECTION_WINDOW && fidelity !== null;
  }

  /**
   * Propose + immediately apply a bounded mutation as a tracked experiment.
   * Returns the experiment or null if any gate rejects it. The caller
   * supplies the CURRENT sleep cycle and the baseline fidelity snapshot.
   */
  propose(
    param: keyof CalibrationParam,
    delta: number,
    sleepCycle: number,
    baselineFidelity: number | null,
    rationale?: string,
  ): CalibrationExperiment | null {
    if (this.pendingExperiment()) return null;                    // one at a time
    if (sleepCycle - this.ledger.lastProposalCycle < 2) return null; // not every cycle
    if (!PARAM_RANGES[param]) return null;                        // allowlist
    if (!Number.isFinite(delta) || Math.abs(delta) > MAX_DELTA) return null;

    const sameParam = this.ledger.experiments
      .filter((e) => e.param === param && e.status !== 'pending')
      .pop();
    if (sameParam?.resolvedAtCycle !== undefined
      && sleepCycle - sameParam.resolvedAtCycle < SAME_PARAM_COOLDOWN) return null;

    const from = this.getParam(param);
    const to = Number(Math.max(PARAM_RANGES[param].min, Math.min(PARAM_RANGES[param].max, from + delta)).toFixed(4));
    if (to === from) return null;                                 // out of room — honest no-op

    const exp: CalibrationExperiment = {
      id: `cal-${sleepCycle}-${param}`,
      param, from, to,
      appliedAtCycle: sleepCycle,
      baselineFidelity,
      status: 'pending',
      rationale: String(rationale || '').slice(0, 300),
    };
    this.ledger.params[param] = to;
    this.ledger.experiments.push(exp);
    this.ledger.lastProposalCycle = sleepCycle;
    this.persist();
    return exp;
  }

  /**
   * Resolve the pending experiment against current introspection fidelity.
   * Call once per sleep cycle. Returns the resolution or null.
   *   - fidelity regressed ≥ FIDELITY_REGRESSION vs baseline → rollback
   *   - experiment aged out (≥ MAX_PENDING_CYCLES) with no regression → keep
   *   - otherwise still pending
   */
  resolvePending(sleepCycle: number, currentFidelity: number | null): CalibrationExperiment | null {
    const exp = this.pendingExperiment();
    if (!exp) return null;

    const age = sleepCycle - exp.appliedAtCycle;
    const baseline = exp.baselineFidelity;

    if (currentFidelity !== null && baseline !== null
      && baseline - currentFidelity >= FIDELITY_REGRESSION) {
      // Fitness dropped — revert the mutation entirely.
      this.ledger.params[exp.param] = exp.from;
      exp.status = 'rolledBack';
      exp.resolvedAtCycle = sleepCycle;
      exp.outcomeFidelity = currentFidelity;
      this.persist();
      return exp;
    }
    if (age >= MAX_PENDING_CYCLES) {
      exp.status = 'kept';
      exp.resolvedAtCycle = sleepCycle;
      exp.outcomeFidelity = currentFidelity;
      // Archive the resulting param set — future rollbacks/experiments
      // can branch to ANY prior configuration, not just the parent.
      (this.ledger.archive ||= []).push({
        cycle: sleepCycle, params: this.currentParams(), experimentId: exp.id,
      });
      this.persist();
      return exp;
    }
    return null;
  }

  /** Restore a full param set from the archive (branch, not just revert). */
  restoreArchived(cycle: number): boolean {
    const hit = (this.ledger.archive || []).filter((a) => a.cycle === cycle).pop();
    if (!hit) return false;
    this.ledger.params = { ...hit.params };
    this.persist();
    return true;
  }

  /** Full state for prompts, HUD, and audit. */
  snapshot() {
    return {
      params: this.currentParams(),
      pending: this.pendingExperiment(),
      recent: this.ledger.experiments.slice(-8),
      archiveSize: (this.ledger.archive || []).length,
      experimentCount: this.ledger.experiments.length,
    };
  }
}

let singleton: SelfCalibration | null = null;
export function getSelfCalibration(): SelfCalibration {
  if (!singleton) singleton = new SelfCalibration();
  return singleton;
}
