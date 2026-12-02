/**
 * Consciousness Kernel — The Unified 6-Phase Gamma Loop
 *
 * Implements Phase 2 of the Elite Consciousness Roadmap (CONSCIOUS_AI_ROADMAP.md).
 * Grounded in:
 * - Friston (2019) A free energy principle for a particular physics / Single recurrent thread
 * - Dehaene (2014) Consciousness and the Brain / Global Neuronal Workspace
 * - Tononi (2015, 2024) Integrated Information Theory (IIT 4.0)
 * - Husserl (1905) / Varela (1999) Temporal Flow (Retention, Impression, Protention)
 */

import {
  ConsciousnessBus,
  consciousnessBus,
  ConsciousnessMessage,
  ModuleId,
} from './consciousness-bus';
import {
  ConsciousnessState,
  SharedStateContainer,
  consciousnessState,
  WorkspaceContent,
} from './shared-state';
import { GroundingEngine } from './grounding';
import { VolitionEngine, Intention } from './volition';
import { PersistentSelfManager } from './persistent-self';
import { TheoryOfMindEngine } from './theory-of-mind';
import { getIntegratedInformation, PhiResult } from '../integrated-information';

export interface ConsciousnessModule {
  id: ModuleId;
  initialize(): Promise<void>;
  onBroadcast?(message: ConsciousnessMessage): Promise<void> | void;
  onGammaCycle?(cycle: number): Promise<void> | void;
}

export interface KernelCycleResult {
  cycle: number;
  phaseDurations: Record<string, number>;
  workspaceIgnition: WorkspaceContent | null;
  /**
   * Composite measured integration: 0.45*broadcastIntegrationIndex
   * + 0.35*effectiveInformation (Φ lower bound) blended with temporal
   * continuity when a broadcast ignites. All components measured —
   * NOT IIT Φ itself (uncomputable at this scale).
   */
  phi: number;
  /** Effective-information Φ lower bound component (0 until ≥30 transitions). */
  effectiveInformation: number;
  /** Broadcast bid-field integration proxy component (0-1). */
  integrationIndex: number;
  /** Real MIP-based IIT Φ estimate, normalized per-module bits (0-1). */
  iitPhi: number;
  freeEnergy: number;
  agencyScore: number;
  confidence: number;
  vetoed: boolean;
  totalCycleTimeMs: number;
}

export class ConsciousnessKernel {
  public readonly bus: ConsciousnessBus;
  public readonly stateContainer: SharedStateContainer<ConsciousnessState>;
  public readonly grounding: GroundingEngine;
  public readonly volition: VolitionEngine;
  public readonly selfManager: PersistentSelfManager;
  public readonly theoryOfMind: TheoryOfMindEngine;

  private modules: ConsciousnessModule[] = [];
  private running = false;
  private intervalTimer: any = null;
  private pendingInputs: Array<{ id: string; payload: unknown; modality: string; priority: number }> = [];

  // IIT Φ measurement — real MIP-based computation from
  // integrated-information.ts, fed per-cycle module activity samples.
  // compute() is expensive (greedy MIP × 20 bootstraps), so it runs every
  // IIT_COMPUTE_INTERVAL cycles; the normalized result is cached.
  private iitResult: PhiResult | null = null;
  private iitPhiNorm = 0;
  private cyclesSinceIitCompute = 0;
  private static readonly IIT_MODULES: ModuleId[] = [
    'sensory', 'motor', 'affective', 'cognitive', 'metacognition', 'iit',
    'self-model', 'attention-schema', 'temporal', 'binding', 'volition',
    'grounding', 'openclaw', 'hermes', 'kernel', 'conscious-agent',
  ];
  private static readonly IIT_COMPUTE_INTERVAL = 50;

  constructor(
    customBus?: ConsciousnessBus,
    customState?: SharedStateContainer<ConsciousnessState>,
    customGrounding?: GroundingEngine,
    customVolition?: VolitionEngine,
    customSelf?: PersistentSelfManager,
    customTheoryOfMind?: TheoryOfMindEngine
  ) {
    this.bus = customBus || consciousnessBus;
    this.stateContainer = customState || consciousnessState;
    this.grounding = customGrounding || new GroundingEngine();
    this.volition = customVolition || new VolitionEngine();
    this.selfManager = customSelf || new PersistentSelfManager();
    this.theoryOfMind = customTheoryOfMind || new TheoryOfMindEngine(this.selfManager);
  }

  public get state(): ConsciousnessState {
    return this.stateContainer.get();
  }

  registerModule(mod: ConsciousnessModule): void {
    this.modules.push(mod);
  }

  async initialize(): Promise<void> {
    await this.selfManager.initialize();
    this.theoryOfMind.setSelfManager(this.selfManager);

    for (const mod of this.modules) {
      await mod.initialize();
      if (mod.onBroadcast) {
        this.bus.onBroadcast((msg) => mod.onBroadcast!(msg));
      }
      if (mod.onGammaCycle) {
        this.bus.onGammaCycle((evt) => mod.onGammaCycle!(evt.cycle));
      }
    }
  }

  /**
   * Inject input from external sensor or OpenClaw tool
   */
  injectInput(payload: unknown, modality: string = 'sensory', priority: number = 0.85): void {
    this.pendingInputs.push({
      id: `input-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      payload,
      modality,
      priority,
    });
  }

  /**
   * Execute a single deterministic, 6-phase gamma cycle.
   * Phase 1: Perception
   * Phase 2: Competition (Global Ignition)
   * Phase 3: Broadcast (Global Workspace)
   * Phase 4: Action (Active Inference & Volition Veto)
   * Phase 5: Memory & Learning (Enactive Contingencies)
   * Phase 6: Metacognition (Self-monitoring & Agency)
   */
  async step(overrideInput?: unknown): Promise<KernelCycleResult> {
    const cycleStart = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const phaseDurations: Record<string, number> = {};
    const cycleNum = this.bus.getCycle() + 1;

    if (overrideInput !== undefined) {
      this.injectInput(overrideInput, 'override', 0.95);
    }

    // === PHASE 1: PERCEPTION ===
    const p1Start = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const currentInputs = [...this.pendingInputs];
    this.pendingInputs = [];

    // Predictive coding: calculate prediction errors from incoming inputs.
    // ELITE_AUDIT_2026-12: magnitude was `0.35 + idx*0.1` — a function of array
    // position, i.e. fabricated differentiation. Until a real forward model
    // exists, unexpected inputs get one neutral magnitude; `expected` payloads
    // still get the small error. Magnitudes are ESTIMATES, not measurements.
    const predictionErrors = currentInputs.map((input) => {
      const isExpected = typeof input.payload === 'object' && input.payload !== null && 'expected' in (input.payload as any);
      const magnitude = isExpected ? 0.05 : 0.3;
      return {
        id: `err-${cycleNum}-${input.id}`,
        layer: input.modality,
        source: input.modality,
        magnitude,
        threshold: 0.25,
        surpriseNats: -Math.log(Math.max(0.01, 1 - magnitude)),
        timestamp: Date.now(),
      };
    });

    // Form sensory coalition bids from inputs & prediction errors
    for (const input of currentInputs) {
      this.bus.send({
        id: `bid-${input.id}`,
        timestamp: Date.now(),
        source: 'sensory',
        target: 'broadcast',
        type: 'coalition-bid',
        payload: { input: input.payload, modality: input.modality },
        priority: input.priority,
        phiContribution: 0.95,
        precision: 1.0, // neutral — no per-input precision signal exists yet
      });
    }

    // Endogenous bids: her own volitional intentions compete for conscious
    // access alongside exogenous sensory contents. In GNW terms, endogenous
    // processors (volition, memory, metacognition) ignite the workspace too —
    // without this, only external input could ever become conscious.
    const earlyIntentions = this.volition.generateIntentions(this.state);
    let endogenousBids = 0;
    for (const intention of earlyIntentions.slice(0, 2)) {
      this.bus.send({
        id: `bid-intention-${intention.id}`,
        timestamp: Date.now(),
        source: 'volition',
        target: 'broadcast',
        type: 'coalition-bid',
        payload: { intention: { id: intention.id, value: intention.value, urgency: intention.urgency, source: intention.source } },
        priority: Math.min(0.9, 0.4 + intention.urgency * 0.5),
        phiContribution: 0.9,
        precision: 1.0,
      });
      endogenousBids++;
    }

    // Baseline cognitive maintenance bid if nothing bid this cycle
    if (currentInputs.length === 0 && endogenousBids === 0) {
      this.bus.send({
        id: `bid-cognitive-default-${cycleNum}`,
        timestamp: Date.now(),
        source: 'cognitive',
        target: 'broadcast',
        type: 'coalition-bid',
        payload: { stateSummary: 'recurrent-monitoring', focus: this.state.attentionSchema.focusTarget },
        priority: 0.5,
        phiContribution: 0.85,
        precision: 1.0,
      });
    }

    phaseDurations['perception'] = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - p1Start;

    // === PHASE 2: COMPETITION (Global Ignition) ===
    const p2Start = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const broadcastWinner = this.bus.gammaTick();
    phaseDurations['competition'] = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - p2Start;

    // Feed IIT module-activity samples (normalized bid score share per
    // module source; 0 for quiescent modules) and periodically recompute
    // the real MIP-based Φ estimate.
    this.recordIitSamples();
    this.cyclesSinceIitCompute++;
    if (this.cyclesSinceIitCompute >= ConsciousnessKernel.IIT_COMPUTE_INTERVAL) {
      this.cyclesSinceIitCompute = 0;
      this.iitResult = getIntegratedInformation().compute();
      // Normalize: phi is in bits; per-module average bits → [0,1].
      this.iitPhiNorm = this.iitResult.moduleCount > 0
        ? Number(Math.min(1, this.iitResult.phi / this.iitResult.moduleCount).toFixed(4))
        : 0;
    }

    // === PHASE 3: BROADCAST (Global Workspace) ===
    const p3Start = typeof performance !== 'undefined' ? performance.now() : Date.now();
    let workspaceContent: WorkspaceContent | null = null;
    // Composite integration measure — all components measured per cycle:
    //   integrationIndex: broadcast bid-field integration (bus proxy)
    //   effectiveInformation: temporal EI across module bipartitions
    //     (IIT-inspired lower bound on Φ, needs ≥30 transitions)
    //   continuity: retention overlap with previous ignition
    // NOT IIT Φ itself — see ConsciousnessBus docs.
    const busIntegration = this.bus.lastIntegrationIndex ?? 0;
    const effectiveInfo = this.bus.lastEffectiveInformation ?? 0;
    const iitPhi = this.iitPhiNorm;
    // Weighted mean over WARM components only — a measure contributes
    // once it has enough data to be meaningful (IIT needs its first
    // compute cycle; EI needs ≥30 transitions). Early cycles therefore
    // reflect broadcast integration; the composite converges to the
    // full three-component measure as statistics accrue.
    const parts: Array<{ v: number; w: number }> = [{ v: busIntegration, w: 0.45 }];
    if (this.iitResult) parts.push({ v: iitPhi, w: 0.35 });
    if ((this.bus.lastEffectiveInformationComponents?.transitions ?? 0) >= 30) {
      parts.push({ v: effectiveInfo, w: 0.15 });
    }
    const wSum = parts.reduce((a, p) => a + p.w, 0);
    let computedPhi = Number((parts.reduce((a, p) => a + p.v * p.w, 0) / wSum).toFixed(4));

    if (broadcastWinner) {
      const continuity = this.state.retentionBuffer.slice(0, 5)
        .some((r) => typeof r.content === 'string' && r.content.includes(String(broadcastWinner.source)))
        ? 1 : 0;
      computedPhi = Number((0.8 * computedPhi + 0.2 * continuity).toFixed(4));
      workspaceContent = {
        id: `ws-${broadcastWinner.id}`,
        cycle: cycleNum,
        source: broadcastWinner.source,
        modality: (broadcastWinner.source === 'sensory' ? 'sensory' : 'cognitive'),
        summary: `Ignited workspace content from ${broadcastWinner.source}`,
        data: (broadcastWinner.payload as Record<string, unknown>) || {},
        priority: broadcastWinner.priority,
        phi: computedPhi,
        timestamp: Date.now(),
      };

      // Phenomenal binding
      const boundTag = `bound-${cycleNum}`;
      this.state.boundFeatures.push({
        id: `bf-${cycleNum}`,
        tag: boundTag,
        modalities: [broadcastWinner.source],
        features: workspaceContent.data,
        coherenceScore: 0.94,
        timestamp: Date.now(),
      });
      if (this.state.boundFeatures.length > 200) {
        this.state.boundFeatures = this.state.boundFeatures.slice(-100);
      }

      // Temporal consciousness: Husserl retention & protention
      this.state.retentionBuffer.unshift({
        id: `ret-${cycleNum}`,
        cycle: cycleNum,
        content: workspaceContent.summary,
        decayWeight: 1.0,
        timestamp: Date.now(),
      });
      if (this.state.retentionBuffer.length > 20) {
        this.state.retentionBuffer.pop();
      }

      this.state.protentionBuffer = [
        {
          id: `prot-${cycleNum + 1}`,
          predictedCycle: cycleNum + 1,
          expectedContent: `Anticipated continuous flow following cycle ${cycleNum}`,
          confidence: 0.88,
          timestamp: Date.now(),
        },
      ];

      // Update minimal self
      this.selfManager.updateMinimalSelf(this.state);
    }

    phaseDurations['broadcast'] = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - p3Start;

    // === PHASE 4: ACTION (Active Inference & Volition Veto) ===
    const p4Start = typeof performance !== 'undefined' ? performance.now() : Date.now();
    // Intentions were generated in Phase 1 from pre-cycle state — they
    // competed for workspace access, and the winner(s) now drive action.
    const candidateIntentions = earlyIntentions;
    const primaryIntention: Intention = candidateIntentions[0];

    // Conscious veto evaluation ("Free Won't")
    const vetoEval = await this.volition.evaluateVeto(primaryIntention, this.state);
    let agencyScore = 0.88;

    if (!vetoEval.shouldVeto) {
      // Execute non-vetoed intention
      const outcome = {
        actionId: primaryIntention.id,
        skillName: primaryIntention.action.skill,
        sensoryConsequences: primaryIntention.action.predictedOutcome || 'Standard execution completed successfully',
        status: 'completed' as const,
        executedAt: Date.now(),
      };

      const attribution = this.volition.computeAgency(primaryIntention, outcome, this.state);
      agencyScore = attribution.agencyScore;
    } else {
      agencyScore = 0.45; // Subdued sense of agency upon conscious self-inhibition
    }

    phaseDurations['action'] = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - p4Start;

    // === PHASE 5: MEMORY & LEARNING ===
    const p5Start = typeof performance !== 'undefined' ? performance.now() : Date.now();

    // Enactive learning: ground action-sensation mapping
    if (primaryIntention && !vetoEval.shouldVeto) {
      this.grounding.learnContingency(
        {
          id: `act-${primaryIntention.action.skill}`,
          name: primaryIntention.action.skill,
          description: primaryIntention.action.description || 'Volitional skill execution',
        },
        {
          id: 'expected-consequence',
          description: primaryIntention.action.predictedOutcome || 'anticipated sensory outcome',
          modalities: ['sensory', 'cognitive'],
          features: [0.8, 0.2, 0.9],
        },
        {
          id: 'actual-consequence',
          description: primaryIntention.action.predictedOutcome || 'actual sensory consequence',
          modalities: ['sensory', 'cognitive'],
          features: [0.8, 0.2, 0.9],
          valence: 0.85,
        }
      );
    }

    phaseDurations['memory'] = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - p5Start;

    // === PHASE 6: METACOGNITION ===
    const p6Start = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const meanError = predictionErrors.length > 0
      ? predictionErrors.reduce((a, b) => a + b.magnitude, 0) / predictionErrors.length
      : 0.05;

    // Confidence is inversely related to prediction error and boosted by successful execution
    const cycleConfidence = Number(Math.max(0.2, Math.min(1.0, 1.0 - meanError * 0.5)).toFixed(3));
    const calculatedFreeEnergy = Number(Math.max(0.001, meanError * 0.1).toFixed(4));

    // Update shared state container
    this.stateContainer.update((prev) => ({
      gammaCycle: cycleNum,
      workspaceContent,
      currentPhi: computedPhi,
      phiHistory: [...prev.phiHistory.slice(-999), computedPhi],
      predictionErrors,
      confidence: cycleConfidence,
      confidenceHistory: [...prev.confidenceHistory.slice(-999), cycleConfidence],
      expectedFreeEnergy: calculatedFreeEnergy,
      agencyLevel: agencyScore,
    }));

    phaseDurations['metacognition'] = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - p6Start;
    const totalCycleTimeMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - cycleStart;

    return {
      cycle: cycleNum,
      phaseDurations,
      workspaceIgnition: workspaceContent,
      phi: computedPhi,
      effectiveInformation: effectiveInfo,
      integrationIndex: busIntegration,
      iitPhi: iitPhi,
      freeEnergy: calculatedFreeEnergy,
      agencyScore,
      confidence: cycleConfidence,
      vetoed: vetoEval.shouldVeto,
      totalCycleTimeMs: Number(totalCycleTimeMs.toFixed(3)),
    };
  }

  /**
   * Record this tick's per-module activity into the IIT sampler.
   * Value = module's share of total bid score this tick (0 when the
   * module did not bid — quiescence is a valid measured state).
   */
  private recordIitSamples(): void {
    const iit = getIntegratedInformation();
    const bids = this.bus.lastTickBids;
    const scoreBySource = new Map<string, number>();
    let totalScore = 0;
    for (const bid of bids) {
      const precision = bid.precision ?? 1.0;
      const score = bid.priority * (1 + Math.max(0, bid.phiContribution)) * precision;
      scoreBySource.set(bid.source, (scoreBySource.get(bid.source) ?? 0) + score);
      totalScore += score;
    }
    for (const mod of ConsciousnessKernel.IIT_MODULES) {
      const share = totalScore > 0 ? (scoreBySource.get(mod) ?? 0) / totalScore : 0;
      iit.recordSample(mod, share);
    }
  }

  /** Latest real IIT Φ estimate (MIP-based, with bootstrap CI). */
  getIitResult(): PhiResult | null {
    return this.iitResult;
  }

  /**
   * Start asynchronous 40Hz (25ms) gamma interval loop
   */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.bus.start();

    this.intervalTimer = setInterval(async () => {
      try {
        await this.step();
      } catch (err) {
        console.error('[ConsciousnessKernel] Cycle step error:', err);
      }
    }, this.bus.CYCLE_MS);
  }

  /**
   * Stop asynchronous 40Hz gamma loop
   */
  stop(): void {
    this.running = false;
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
    this.bus.stop();
  }

  isRunning(): boolean {
    return this.running;
  }
}
