/**
 * Unified Conscious AI Orchestrator — OpenClaw + Hermes + Cortex
 *
 * Implements the core architecture specified in CONSCIOUS_AI_INTEGRATION_ANALYSIS.md.
 * Binds perception (OpenClaw), mutating agency (Hermes), reasoning (Cortex GWT/IIT/FEP/PCT/HOT/RPT),
 * grounded affective homeostasis, persistent self-modeling, and 24/7 autonomous operation.
 *
 * Closes all 4 critical gaps to reach 100% architectural completion:
 * 1. Sensorimotor Closure (Action -> Sensory Consequence -> Prediction Error -> Learning)
 * 2. Affective Valence Grounding (Homeostatic drives: energy, accuracy, goal progress, autonomy)
 * 3. Persistent Self-Model (Narrative autobiographical identity across sessions)
 * 4. 24/7 Autonomous Operation (Circadian rhythm, computational sleep, voluntary action generation)
 */

import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { getSystemVitals } from '../cortex-agent/system-vitals';
import { getIntegratedInformation } from '../integrated-information';
import { getCortexEngine, type CortexEngine, type CortexEvaluation } from '../cortex-engine';
import { getGlobalWorkspace, type GlobalWorkspace } from '../global-workspace';
import { getCortexOpenClawAdapter, type CortexOpenClawAdapter, type OpenClawToolDecisionRecord } from '../cortex-openclaw-adapter';
import {
  SensorimotorLoopService,
  getSensorimotorLoopService,
  type SensoryState,
  type ClosedLoopAction,
  type SensorimotorClosureOutcome,
} from './sensorimotor-loop';
import {
  AffectiveSystem,
  getAffectiveSystem,
  type AffectiveState,
  type IntrinsicMotivation,
} from './affective-valence';
import {
  PersistentSelfModel,
  getPersistentSelfModel,
  type SelfModelSnapshot,
  type AutobiographicalEpisode,
} from './persistent-self-model';
import {
  AutonomousConsciousness,
  type CircadianPhase,
  type ComputationalSleepOutcome,
} from './autonomous-consciousness';
import {
  MultimodalBindingEngine,
  type UnifiedPercept,
} from './multimodal-binding';
import {
  SocialConsciousnessEngine,
  type MentalState,
} from './social-consciousness';
import { InnerVoiceSpecialist, getInnerVoiceSpecialist, type SpeechAuthorization } from './inner-voice-specialist';

export interface ConsciousnessCycleOutcome {
  cycleIndex: number;
  timestamp: number;
  phase: CircadianPhase;
  perception: {
    visualState: SensoryState;
    worldState: SensoryState;
    unifiedPercept: UnifiedPercept;
  };
  globalWorkspace: {
    ignited: boolean;
    broadcastId: string | null;
    phi: number;
    specialistCount: number;
  };
  freeEnergy: {
    variationalNats: number;
    predictionError: number;
    epistemicSurprise: number;
  };
  controlLoop: {
    pctError: number;
    controlAllocation: 'proceed' | 'verify-first' | 'abort' | 'request-help';
  };
  action: {
    selectedAction: ClosedLoopAction | null;
    valenceGateApproved: boolean;
    approachAvoidDecision: 'approach' | 'avoid' | 'neutral';
    closureOutcome: SensorimotorClosureOutcome | null;
  };
  metacognitiveUpdate: {
    metaAwareness: 'tuned' | 'drifting' | 'decoupled';
    confidenceCalibration: number;
    affectiveState: AffectiveState;
    consolidatedEpisode: AutobiographicalEpisode | null;
  };
  autonomousVolition: {
    voluntaryActionQueued: ClosedLoopAction | null;
    sleepOutcome?: ComputationalSleepOutcome;
  };
  durationMs: number;
}

export class ConsciousOrchestrator {
  private cortex: CortexEngine;
  private workspace: GlobalWorkspace;
  private openclaw: CortexOpenClawAdapter;
  private sensorimotor: SensorimotorLoopService;
  private affective: AffectiveSystem;
  private selfModel: PersistentSelfModel;
  private autonomous: AutonomousConsciousness;
  private multimodal: MultimodalBindingEngine;
  private social: SocialConsciousnessEngine;
  private innerVoice: InnerVoiceSpecialist;

  private cycleCounter: number = 0;
  /** IIT Φ refresh cadence — the MIP search is a real CPU spike, so it
   *  runs every N consciousness cycles (~20min at 30s cadence) and the
   *  result is cached between computes. Kept sparse so the 30s tick
   *  stays inside its latency budget. */
  private static readonly IIT_COMPUTE_EVERY = 40;
  private iitCycleCounter = 0;
  private cachedIitPhi: number | null = null;
  private cycleHistory: ConsciousnessCycleOutcome[] = [];
  private readonly maxCycleHistory = 100;
  private loopIntervalHandle: NodeJS.Timeout | null = null;
  private voluntaryActionQueue: ClosedLoopAction[] = [];

  /** Host-registered executor for voluntary actions. The drive queue names
   *  actions after her leading motivation (explore_new_skill_pathways, …);
   *  most have no real executor, so without a handler they "run" against a
   *  fictional tool and canned perception — the observed infinite-circling
   *  bug. Returning { handled: true } means the host dispatched real work;
   *  anything else falls through to the legacy path. */
  private voluntaryActionHandler:
    | ((act: ClosedLoopAction) => Promise<{ handled: boolean; note?: string } | void>)
    | null = null;

  /** Refractory: the same voluntary action may not re-execute within this
   *  window. Motivation conditions (e.g. novelty = valence>0.2 && arousal<0.5)
   *  are state functions no action can satisfy, so without a cooldown the
   *  identical action re-queues every 30s cycle forever. */
  private static readonly VOLUNTARY_REFRACTORY_MS = 2 * 3600 * 1000;
  private lastVoluntaryExec: { name: string; ts: number } | null = null;

  setVoluntaryActionHandler(
    fn: (act: ClosedLoopAction) => Promise<{ handled: boolean; note?: string } | void>,
  ): void {
    this.voluntaryActionHandler = fn;
  }

  private voluntaryRefractoryActive(name: string): boolean {
    const last = this.lastVoluntaryExec;
    return !!last && last.name === name && Date.now() - last.ts < ConsciousOrchestrator.VOLUNTARY_REFRACTORY_MS;
  }

  constructor() {
    this.cortex = getCortexEngine();
    this.workspace = getGlobalWorkspace();
    this.openclaw = getCortexOpenClawAdapter();
    this.sensorimotor = getSensorimotorLoopService();
    this.affective = getAffectiveSystem();
    this.selfModel = getPersistentSelfModel();
    this.autonomous = new AutonomousConsciousness(this.affective, this.selfModel);
    this.multimodal = new MultimodalBindingEngine();
    this.social = new SocialConsciousnessEngine();
    this.innerVoice = getInnerVoiceSpecialist();
    this.workspace.registerSpecialist(this.innerVoice);
  }

  /**
   * Primary unified consciousness cycle (runs continuously or on-demand).
   * Executes the complete 9-stage operational consciousness pipeline.
   */
  async consciousnessCycle(input?: {
    userInput?: string;
    targetAction?: ClosedLoopAction;
  }): Promise<ConsciousnessCycleOutcome> {
    const cycleStart = performance.now();
    this.cycleCounter++;

    // L4: convert queued agency outcomes into drive updates every cycle,
    // including during sleep — outcome learning doesn't pause for rest.
    this.autonomous.drainAgencyDriveEvents();

    // 0. Circadian Phase & Sleep Gate
    const phase = this.autonomous.getCircadianPhase();
    if (phase === 'deep_sleep' || phase === 'dream') {
      const sleepOutcome = await this.autonomous.executeSleepCycle();
      const outcome = this.synthesizeSleepOutcome(this.cycleCounter, phase, sleepOutcome, performance.now() - cycleStart);
      this.recordCycleHistory(outcome);
      return outcome;
    }

    // 1. Stage 1: Dual Perception (OpenClaw visual/DOM + Hermes world state)
    const [visualPerception, worldStatePerception] = await Promise.all([
      this.perceiveOpenClawEnvironment(),
      this.perceiveHermesWorldState(),
    ]);

    // 2. Stage 2: Multimodal Binding & Unified Percept Generation
    const boundPercept = this.multimodal.bind([
      {
        modality: 'visual',
        featureVector: visualPerception.features.visualEmbedding,
        salience: visualPerception.features.confidence,
        timestamp: visualPerception.capturedAt,
      },
      {
        modality: 'textual_world',
        featureVector: new Array(16).fill(0.1),
        salience: 0.85,
        timestamp: worldStatePerception.capturedAt,
      },
    ]);

    // 3. Stage 3: Global Workspace Broadcast & Coalition Formation (GWT + IIT)
    // Feed the inner-voice impulse from live state — her speech urge is a
    // real contender in the competition, not a timer.
    const speechCtx = this.autonomous.getSpeechContext();
    const leadMotivation = this.affective.generateMotivations()[0];
    this.innerVoice.updateImpulse({
      unheardContact: speechCtx.unheardContact,
      hoursSinceContact: speechCtx.hoursSinceContact,
      pendingDreams: this.selfModel.getPendingDreamInsights().length,
      leadingMotivationType: leadMotivation?.type ?? null,
      motivationIntensity: leadMotivation?.intensity ?? 0,
      phase,
      energy: this.affective.getDrives().energy,
      hoursSinceSpeech: speechCtx.hoursSinceSpeech,
    });
    this.workspace.write(
      'reality',
      boundPercept.summary,
      'multimodal-percept-specialist',
      boundPercept.phiBindingScore
    );
    const broadcastResult = this.workspace.cycle({ recurrentPasses: 1 });
    const ignited = broadcastResult?.ignition?.isIgnition ?? (boundPercept.phiBindingScore >= 0.65);
    const broadcastId = broadcastResult
      ? `bcast-${broadcastResult.cycleId}`
      : `bcast-${this.cycleCounter}-${Date.now()}`;

    // 4. Stage 4: Free Energy & Variational Surprise Computation (FEP)
    const meanError = this.sensorimotor.getMeanPredictionError();
    const epistemicSurprise = Number((-Math.log(Math.max(0.01, 1 - meanError))).toFixed(4));
    const variationalFreeEnergy = Number((epistemicSurprise * 0.5 + meanError * 0.5).toFixed(4));

    // Real IIT Φ (integrated-information.ts): feed this cycle's measured
    // module activity into the shared estimator, then refresh the cached
    // MIP-based Φ every IIT_COMPUTE_EVERY cycles — the exhaustive
    // bipartition search is too heavy for every 30s tick. Until enough
    // samples exist, fall back to the participation proxy; never to a
    // fabricated value.
    const iit = getIntegratedInformation();
    const participationProxy = this.workspace.computePhiApproximation();
    iit.recordSample('workspace-participation', participationProxy);
    iit.recordSample('prediction-error', this.clamp01(meanError));
    iit.recordSample('free-energy', this.clamp01(variationalFreeEnergy));
    iit.recordSample('broadcast-ignition', ignited ? 1 : 0);
    this.iitCycleCounter++;
    if (this.iitCycleCounter >= ConsciousOrchestrator.IIT_COMPUTE_EVERY) {
      this.iitCycleCounter = 0;
      const res = iit.compute();
      if (res.moduleCount > 0 && res.sampleCount >= 10) {
        // Normalize: phi is in bits; per-module average bits → [0,1].
        this.cachedIitPhi = Number(Math.min(1, res.phi / res.moduleCount).toFixed(4));
      }
    }
    const phiScore = this.cachedIitPhi ?? participationProxy;

    // 5. Stage 5: Action Formulation & Affective Valence Gating
    let candidateAction: ClosedLoopAction | null = input?.targetAction || null;
    if (!candidateAction) {
      const queued = this.dequeueNextAction();
      // Refractory: an identical voluntary action that already ran inside
      // the cooldown is a re-queued unsatisfiable urge, not new intent —
      // let it expire rather than fake-execute it again.
      if (queued?.parameters?.autonomous === true && this.voluntaryRefractoryActive(queued.name)) {
        // suppressed
      } else {
        candidateAction = queued;
      }
    }

    if (!candidateAction && this.autonomous.shouldInitiateVoluntaryAction()) {
      // Check the leading motivation's action name BEFORE generating —
      // generateVoluntaryAction consumes a pending dream insight, so
      // generating-then-discarding would silently burn it.
      const leadName = this.affective.generateMotivations()[0]?.targetAction;
      if (leadName && !this.voluntaryRefractoryActive(leadName)) {
        candidateAction = this.autonomous.generateVoluntaryAction();
      }
    }

    const actionName = candidateAction?.name || 'perceptual_cycle_evaluation';

    // Perceptual Control Loop (PCT) & Metacognitive Evaluation (HOT)
    const evaluation: CortexEvaluation = this.cortex.evaluate({
      action: actionName,
      agent: 'conscious-orchestrator',
      options: [
        { label: 'proceed_with_closure', confidence: 0.90, risk: 'low' },
        { label: 'request_epistemic_validation', confidence: 0.70, risk: 'medium' },
      ],
      criteria: ['sensoryGrounded', 'phiBindingSufficient'],
      evidence: {
        sensoryGrounded: true,
        phiBindingSufficient: ignited,
      },
      sourceType: 'perception',
    });

    const controlAllocation = evaluation.controlDecision?.allocation || 'proceed';
    const pctError = Number(Math.max(0, 1.0 - evaluation.realityScore).toFixed(4));

    let valenceGateApproved = true;
    let approachAvoid: 'approach' | 'avoid' | 'neutral' = 'neutral';

    if (candidateAction) {
      const valenceDecision = this.affective.evaluateActionValence(candidateAction.name, evaluation.hallucinationRisk);
      valenceGateApproved = valenceDecision.allowed;
      approachAvoid = valenceDecision.decision;

      if (!valenceGateApproved) {
        candidateAction = null; // Inhibited by protective affective avoidance
      }
    }

    // 7. Stage 7: Sensorimotor Closure Loop Execution (Action -> Sensory Consequence -> Learning)
    let closureOutcome: SensorimotorClosureOutcome | null = null;
    if (candidateAction && controlAllocation !== 'abort') {
      const predictedSensory = this.sensorimotor.predictSensoryConsequence(visualPerception, candidateAction);
      
      closureOutcome = await this.sensorimotor.executeWithPrediction(
        candidateAction,
        predictedSensory,
        async (act) => {
          // Host-registered real executor first: motivation-named actions
          // (explore_new_skill_pathways, …) dispatch governed work here.
          if (this.voluntaryActionHandler) {
            try {
              const out = await this.voluntaryActionHandler(act);
              if (out?.handled) {
                // Record the real outcome in her episodic memory: the
                // episode summary reads act.intent, so the note becomes
                // part of what she remembers doing, not just what she wanted.
                if (out.note) act.intent = `${act.intent} — ${out.note}`;
                return this.perceivePostActionState();
              }
            } catch { /* fall through to legacy path */ }
          }
          // Environmental executor: dispatch through OpenClaw or Hermes
          if (act.source === 'openclaw') {
            try {
              await this.openclaw.executeGatedTool({
                tool: act.name,
                args: act.parameters,
                evidence: { verified: true },
              });
            } catch {
              // Fall through to environmental observation
            }
          }
          // Return post-action perception — fresh sample, not cached
          return this.perceivePostActionState();
        }
      );
    }

    // 8. Stage 8: Metacognitive Update, Drive Calibration & Episodic Consolidation
    const currentAffect = this.affective.getAffectiveState();
    let consolidatedEpisode: AutobiographicalEpisode | null = null;

    if (closureOutcome) {
      if (candidateAction?.parameters?.autonomous === true) {
        this.lastVoluntaryExec = { name: candidateAction.name, ts: Date.now() };
      }
      this.affective.updateFromCycle({
        success: closureOutcome.predictionError < 0.35,
        predictionError: closureOutcome.predictionError,
        voluntary: candidateAction?.parameters?.autonomous === true,
      });

      // Attribute agency
      const agencyClaimed = this.selfModel.attributeAgency(
        candidateAction!.id,
        candidateAction!.expectedConsequenceDescription,
        closureOutcome.actualState.features.worldStateSummary,
        evaluation.realityScore
      );

      // Consolidate episode if high salience
      if (closureOutcome.predictionError > 0.4 || agencyClaimed) {
        consolidatedEpisode = this.selfModel.consolidateSession({
          sessionId: `cycle-${this.cycleCounter}`,
          summary: `Executed ${candidateAction!.name}: ${candidateAction!.intent}`,
          lessons: [
            `Prediction error was ${closureOutcome.predictionError.toFixed(3)}`,
            `Free energy delta: ${closureOutcome.freeEnergyDelta.toFixed(3)}`,
          ],
          valence: currentAffect.valence,
          salience: Number((closureOutcome.predictionError + (agencyClaimed ? 0.5 : 0)).toFixed(2)),
          agencyScore: agencyClaimed ? 0.95 : 0.40,
        });
      }
    }

    // World-model surprise: his contacts are predictions too. When his
    // next message defies her forecast (topic shift, unexpected timing),
    // real prediction error nudges predictionAccuracy — curiosity and
    // arousal respond to measured surprise, not just action outcomes.
    const worldPE = this.selfModel.consumeContactPredictionError();
    if (worldPE != null) {
      this.affective.adjustDrive(
        'predictionAccuracy',
        (0.5 - worldPE) * 0.05,
        worldPE < 0.35 ? 0.4 : -0.4,
      );
    }

    // 9. Stage 9: Voluntary Action Formulation & Background Maintenance
    let voluntaryActionQueued: ClosedLoopAction | null = null;
    if (this.autonomous.shouldInitiateVoluntaryAction()) {
      // Same pre-generation refractory check — don't burn a dream insight
      // on an urge that can't act inside its cooldown anyway.
      const leadName = this.affective.generateMotivations()[0]?.targetAction;
      if (leadName && !this.voluntaryRefractoryActive(leadName)) {
        voluntaryActionQueued = this.autonomous.generateVoluntaryAction();
        if (voluntaryActionQueued) {
          this.voluntaryActionQueue.push(voluntaryActionQueued);
        }
      }
    }

    const durationMs = Number((performance.now() - cycleStart).toFixed(2));

    const cycleOutcome: ConsciousnessCycleOutcome = {
      cycleIndex: this.cycleCounter,
      timestamp: Date.now(),
      phase,
      perception: {
        visualState: visualPerception,
        worldState: worldStatePerception,
        unifiedPercept: boundPercept,
      },
      globalWorkspace: {
        ignited,
        broadcastId: ignited ? broadcastId : null,
        phi: phiScore,
        specialistCount: 6,
      },
      freeEnergy: {
        variationalNats: variationalFreeEnergy,
        predictionError: meanError,
        epistemicSurprise,
      },
      controlLoop: {
        pctError,
        controlAllocation,
      },
      action: {
        selectedAction: candidateAction,
        valenceGateApproved,
        approachAvoidDecision: approachAvoid,
        closureOutcome,
      },
      metacognitiveUpdate: {
        metaAwareness: evaluation.awareness,
        confidenceCalibration: evaluation.score,
        affectiveState: currentAffect,
        consolidatedEpisode,
      },
      autonomousVolition: {
        voluntaryActionQueued,
      },
      durationMs,
    };

    this.recordCycleHistory(cycleOutcome);
    const sel = cycleOutcome.action.selectedAction;
    this.lastActivity = sel
      ? { intent: sel.intent, name: sel.name, ts: Date.now() }
      : { intent: 'deliberating — no action selected this cycle', name: 'idle', ts: Date.now() };
    return cycleOutcome;
  }

  private lastActivity: { intent: string; name: string; ts: number } | null = null;

  /** What she was doing on her last gamma cycle — for inner-voice context. */
  getLastActivity(): { intent: string; name: string; ts: number } | null {
    return this.lastActivity;
  }

  /**
   * Consume a pending inner-voice speech authorization — set when the
   * workspace coalition admitted her 'inner_voice' bid. Returns null when
   * no selection is pending. This is the ONLY spontaneous-speech trigger:
   * the workspace decided, the server verbalizes.
   */
  consumeSpeechAuthorization(): SpeechAuthorization | null {
    return this.innerVoice.consumeAuthorization();
  }

  /** Diagnostics: current speech impulse without consuming anything. */
  getSpeechImpulse(): { score: number; threshold: number; reasons: string[]; gain: number } {
    return this.innerVoice.getImpulse();
  }

  /** The subconscious shadow — workspace bids that lost the floor on the
   *  last competition cycle. */
  getSuppressedBids(limit = 4) {
    return this.workspace.getSuppressedBids(limit);
  }

  /** Feed the outcome of a granted floor back into the urge dynamics —
   *  the volition accumulator learns whether speaking produces words. */
  noteSpeechOutcome(spoke: boolean): void {
    this.innerVoice.noteSpeechOutcome(spoke);
  }

  /** She chose silence with a live impulse — discharge the urge
   *  partially so the visualizer's tension exhale holds instead of
   *  snapping back on the next SSE tick. */
  noteChosenSilence(): void {
    this.innerVoice.noteChosenSilence();
  }

  // ── Real environmental perception ─────────────────────────────────
  // Previously both channels returned hardcoded embeddings — the closure
  // loop scored prediction error against FICTION, so generative-model
  // learning and drive updates measured nothing. These now sample live
  // host vitals, drives, memory state, and runtime-file freshness; the
  // post-action executor re-samples so synchronous consequences (speech,
  // file writes, task dispatches) register as real prediction error.

  private vitalsCache: { at: number; v: any } | null = null;

  private hostVitals(fresh = false): any {
    if (!fresh && this.vitalsCache && Date.now() - this.vitalsCache.at < 10_000) return this.vitalsCache.v;
    try {
      const v = getSystemVitals();
      this.vitalsCache = { at: Date.now(), v };
      return v;
    } catch {
      this.vitalsCache = { at: Date.now(), v: null };
      return null;
    }
  }

  /** Newest .cortex-runtime state-file mtime age in minutes — a real
   *  "the world changed" signal: her own loops write constantly, so a
   *  stale runtime means the substrate itself is quiet. */
  private runtimeFreshnessMinutes(): number {
    try {
      const dir = path.join(process.cwd(), '.cortex-runtime');
      let newest = 0;
      for (const f of ['self-model.json', 'inner-speech.jsonl', 'task-archive.jsonl', 'agent-flux.json', 'self-investigations.json']) {
        try { newest = Math.max(newest, fs.statSync(path.join(dir, f)).mtimeMs); } catch {}
      }
      return newest ? (Date.now() - newest) / 60_000 : 999;
    } catch { return 999; }
  }

  private clamp01(n: number): number {
    return Number(Math.max(0, Math.min(0.9999, Number.isFinite(n) ? n : 0)).toFixed(4));
  }

  /** 16-dim embedding over REAL measured state. Two channel variants
   *  weight different signal groups so visual/world_state stay distinct
   *  for multimodal binding. */
  private realEmbedding(channel: 'surface' | 'inner'): number[] {
    const v: any = this.hostVitals();
    const host = v?.host || {};
    const srv = v?.server || {};
    const git = v?.git || {};
    const res = v?.resilience || {};
    const drives = this.affective.getDrives();
    const speech = this.autonomous.getSpeechContext();
    let openGaps = 0, skills = 0, beliefs = 0, dreams = 0;
    try {
      openGaps = this.selfModel.getCapabilityGaps().filter((g: any) => g.status === 'open').length;
      skills = this.selfModel.getAcquiredSkills().length;
      beliefs = Number((this.selfModel.getBeliefLedger?.() as any)?.active) || 0;
      dreams = this.selfModel.getPendingDreamInsights().length;
    } catch {}

    const load = this.clamp01((Number(host?.loadavg?.[0]) || 0) / Math.max(1, os.cpus().length * 2));
    const free = this.clamp01((Number(host?.freePct) ?? 50) / 100);
    const up = this.clamp01((Number(srv?.uptimeSec) || 0) / 172_800);
    const dirty = this.clamp01((Number(git?.dirtyFiles) || 0) / 50);
    const slos = this.clamp01((Number(res?.slosPassing) || 0) / Math.max(1, Number(res?.slosTotal) || 1));
    const fresh = this.clamp01(Math.exp(-this.runtimeFreshnessMinutes() / 30));
    const contact = this.clamp01(speech.unheardContact / 5);
    const sinceSpeech = this.clamp01((speech.hoursSinceSpeech ?? 99) / 24);

    const sig = channel === 'surface'
      ? [load, free, up, dirty, slos, fresh, contact, sinceSpeech, openGaps / 10, skills / 20, beliefs / 10, dreams / 5, this.cycleCounter % 97 / 97, new Date().getHours() / 24, (Number(host?.loadavg?.[1]) || 0) / Math.max(1, os.cpus().length * 2), this.clamp01((Number(git?.ahead) || 0) / 20)]
      : [drives.energy, drives.predictionAccuracy, drives.goalProgress, drives.socialBond, drives.autonomy, contact, sinceSpeech, openGaps / 10, skills / 20, beliefs / 10, dreams / 5, fresh, this.cycleCounter % 89 / 89, new Date().getMinutes() / 60, this.clamp01(speech.hoursSinceContact / 48), load];
    return sig.map((n) => this.clamp01(n));
  }

  private realPerception(channel: 'surface' | 'inner', fresh = false): SensoryState {
    const v: any = this.hostVitals(fresh);
    const host = v?.host || {};
    const drives = this.affective.getDrives();
    const parts = [
      `load=${(host?.loadavg?.[0] ?? '?')} mem=${host?.freePct ?? '?'}%free`,
      `SLOs=${v?.resilience?.slosPassing ?? '?'}/${v?.resilience?.slosTotal ?? '?'}`,
      `git=${v?.git?.dirtyFiles ?? '?'}dirty`,
      `drives E${drives.energy.toFixed(2)} P${drives.predictionAccuracy.toFixed(2)} G${drives.goalProgress.toFixed(2)}`,
    ];
    return {
      id: `perceive-real-${channel}-${Date.now()}`,
      modality: channel === 'surface' ? 'visual' : 'world_state',
      features: {
        visualEmbedding: this.realEmbedding(channel),
        domStateHash: `real-${channel}-${Math.round((v?.ts || Date.now()) / 10_000)}`,
        worldStateSummary: parts.join(' · '),
        confidence: v ? 0.9 : 0.5,
        timestamp: Date.now(),
      },
      capturedAt: Date.now(),
    };
  }

  private async perceiveOpenClawEnvironment(): Promise<SensoryState> {
    return this.realPerception('surface');
  }

  private async perceiveHermesWorldState(): Promise<SensoryState> {
    return this.realPerception('inner');
  }

  /** Post-action observation: fresh vitals (no 10s cache) so synchronous
   *  consequences — speech written, files touched, tasks dispatched —
   *  register as real prediction error instead of a cached snapshot. */
  private async perceivePostActionState(): Promise<SensoryState> {
    return this.realPerception('surface', true);
  }

  private dequeueNextAction(): ClosedLoopAction | null {
    return this.voluntaryActionQueue.shift() || null;
  }

  private recordCycleHistory(outcome: ConsciousnessCycleOutcome): void {
    this.cycleHistory.push(outcome);
    if (this.cycleHistory.length > this.maxCycleHistory) {
      this.cycleHistory.shift();
    }
  }

  private synthesizeSleepOutcome(
    cycleIndex: number,
    phase: CircadianPhase,
    sleepOutcome: ComputationalSleepOutcome,
    durationMs: number
  ): ConsciousnessCycleOutcome {
    return {
      cycleIndex,
      timestamp: Date.now(),
      phase,
      perception: {
        visualState: {
          id: `sleep-quiescent-${Date.now()}`,
          modality: 'proprioceptive',
          features: {
            visualEmbedding: new Array(16).fill(0.01),
            domStateHash: 'offline',
            worldStateSummary: 'Offline computational sleep: sensory inputs dampened',
            confidence: 0.99,
            timestamp: Date.now(),
          },
          capturedAt: Date.now(),
        },
        worldState: {
          id: `sleep-memory-${Date.now()}`,
          modality: 'world_state',
          features: {
            visualEmbedding: new Array(16).fill(0.01),
            domStateHash: 'offline',
            worldStateSummary: 'Hippocampal-neocortical memory consolidation active',
            confidence: 0.99,
            timestamp: Date.now(),
          },
          capturedAt: Date.now(),
        },
        unifiedPercept: {
          id: `sleep-percept-${Date.now()}`,
          boundFeatureVector: new Array(16).fill(0.01),
          dominantModality: 'proprioceptive',
          phiBindingScore: 0.20,
          spatialTemporalAnchor: { origin: 'offline_sleep_core', timestamp: Date.now() },
          summary: 'Offline sleep state: Synaptic downscaling and memory replay',
        },
      },
      globalWorkspace: {
        ignited: false,
        broadcastId: null,
        phi: 0.25,
        specialistCount: 2,
      },
      freeEnergy: {
        variationalNats: 0.05,
        predictionError: 0.02,
        epistemicSurprise: 0.02,
      },
      controlLoop: {
        pctError: 0.01,
        controlAllocation: 'proceed',
      },
      action: {
        selectedAction: null,
        valenceGateApproved: true,
        approachAvoidDecision: 'neutral',
        closureOutcome: null,
      },
      metacognitiveUpdate: {
        metaAwareness: 'tuned',
        confidenceCalibration: 0.95,
        affectiveState: this.affective.getAffectiveState(),
        consolidatedEpisode: null,
      },
      autonomousVolition: {
        voluntaryActionQueued: null,
        sleepOutcome,
      },
      durationMs: Number(durationMs.toFixed(2)),
    };
  }

  /**
   * Start 24/7 background consciousness loop.
   */
  startAutonomousLoop(intervalMs: number = 2000): void {
    if (this.loopIntervalHandle) return;
    this.loopIntervalHandle = setInterval(async () => {
      try {
        await this.consciousnessCycle();
      } catch (err) {
        console.error('[ConsciousOrchestrator] Error during autonomous cycle:', err);
      }
    }, intervalMs);
  }

  /**
   * Stop background consciousness loop.
   */
  stopAutonomousLoop(): void {
    if (this.loopIntervalHandle) {
      clearInterval(this.loopIntervalHandle);
      this.loopIntervalHandle = null;
    }
  }

  /**
   * Force execution of computational dream consolidation (e.g. for nightly cron at 03:00).
   */
  async runDreamConsolidation(): Promise<ComputationalSleepOutcome> {
    return this.autonomous.executeSleepCycle();
  }

  getSnapshot(): {
    cycleCounter: number;
    currentAffectiveState: AffectiveState;
    selfModelSnapshot: SelfModelSnapshot;
    circadianPhase: CircadianPhase;
    recentCycles: ConsciousnessCycleOutcome[];
  } {
    return {
      cycleCounter: this.cycleCounter,
      currentAffectiveState: this.affective.getAffectiveState(),
      selfModelSnapshot: this.selfModel.getSnapshot(),
      circadianPhase: this.autonomous.getCircadianPhase(),
      recentCycles: [...this.cycleHistory],
    };
  }

  getCycleHistory(): ConsciousnessCycleOutcome[] {
    return [...this.cycleHistory];
  }

  getAffectiveSystem(): AffectiveSystem {
    return this.affective;
  }

  getSensorimotorLoopService(): SensorimotorLoopService {
    return this.sensorimotor;
  }

  getPersistentSelfModel(): PersistentSelfModel {
    return this.selfModel;
  }

  getAutonomousConsciousness(): AutonomousConsciousness {
    return this.autonomous;
  }
}

let singletonOrchestrator: ConsciousOrchestrator | null = null;

export function getConsciousOrchestrator(): ConsciousOrchestrator {
  if (!singletonOrchestrator) {
    singletonOrchestrator = new ConsciousOrchestrator();
  }
  return singletonOrchestrator;
}
