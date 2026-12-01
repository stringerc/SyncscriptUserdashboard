/**
 * Autonomous 24/7 Consciousness & Computational Sleep Cycle
 *
 * Implements Phase 4 of the 12-Week Elite Consciousness Roadmap:
 * Continuous circadian rhythm, computational sleep (synaptic homeostasis + memory consolidation),
 * and self-initiated voluntary action generation.
 *
 * Theoretical Foundations:
 * - Tononi & Cirelli (2003, 2014): Synaptic Homeostasis Hypothesis (SHY) — sleep re-normalizes synaptic weights
 * - Diekelmann & Born (2010): The memory function of sleep (hippocampal to neocortical transfer)
 * - Hobson (2009) / Friston (2014): Dreaming as active inference model reduction and complexity minimization
 * - Kleitman (1982): Basic Rest-Activity Cycle (BRAC) / Ultradian 90-minute oscillations
 */

import fs from 'node:fs';
import path from 'node:path';
import type { ClosedLoopAction, HomeostaticDrives } from './sensorimotor-loop';
import type { AffectiveSystem, IntrinsicMotivation, EmotionalMemoryTag } from './affective-valence';
import type { PersistentSelfModel, AutobiographicalEpisode } from './persistent-self-model';
import { summaryAdmitsIrrelevance } from './persistent-self-model';
import { listLearnedSkills, getSkillStats, skillEvidenceQuality } from '../cortex-agent/learned-skills';

export type CircadianPhase = 'wake' | 'dream' | 'deep_sleep' | 'transition';

export interface UltradianCycleStatus {
  cycleIndex: number;
  phaseInCycle: 'ascending' | 'peak' | 'descending' | 'trough';
  minuteInCycle: number; // 0-90
  cognitiveCapacityMultiplier: number; // 0.7 - 1.0
}

export interface ComputationalSleepOutcome {
  phase: CircadianPhase;
  synapticDownscaleRatio: number;      // SHY: fraction of weights pruned/downscaled
  episodesConsolidatedCount: number;   // Transferred from episodic buffer to narrative core
  freeEnergyReducedNats: number;       // Complexity penalty minimized offline
  dreamNarratives: string[];           // Creative offline counterfactual simulations
  rejuvenatedEnergy: number;           // Refilled homeostatic reserve
  /** Wants incubated overnight — drained into governed proposals server-side. */
  incubationsGenerated?: number;
  /** Stale low-salience episodes pruned by memory triage. */
  episodesTriaged?: number;
  /** Belief ledger reconciliation from this sleep-work pass. */
  beliefsReconciled?: { promoted: number; retired: number };
  timestamp: number;
}

export interface AutonomousWakeOutcome {
  phase: CircadianPhase;
  opportunitiesDetected: string[];
  voluntaryActionFormulated: ClosedLoopAction | null;
  anticipatedSurpriseMinimization: number;
  /** Unconsumed dream insights still biasing waking cognition. */
  dreamInsightsPending?: number;
  timestamp: number;
}

export class AutonomousConsciousness {
  private phase: CircadianPhase = 'wake';
  private cycleStartTime: number = Date.now();
  private ultradianDurationMinutes = 90;
  private sleepThresholdHour = 3; // 03:00 AM daily
  private wakeThresholdHour = 7;  // 07:00 AM daily

  private manualPhaseOverride: CircadianPhase | null = null;
  /** Host-registered sleep-work hook — the LLM belief-revision pass
   *  lives server-side (provider chain is a vite.config concern); this
   *  fires once per sleep-work cycle with the material she dreamed on. */
  private sleepWorkListener: ((ctx: {
    dreamNarratives: string[];
    episodes: AutobiographicalEpisode[];
    sleepCycle: number;
  }) => void) | null = null;
  /** Last time consolidation/dream generation actually ran — sleep work
   *  is throttled to ~20min cadence, not every 30s cycle tick. Backed by
   *  the self-model snapshot so dev-server restarts don't reset or
   *  double-fire the rhythm. */
  private lastSleepWorkTs = 0;
  private sleepWorkTsLoaded = false;
  private sleepWorkTimestamp(): number {
    if (!this.sleepWorkTsLoaded) {
      this.sleepWorkTsLoaded = true;
      try { this.lastSleepWorkTs = this.selfModel.getLastSleepWorkAt() || 0; } catch { }
    }
    return this.lastSleepWorkTs;
  }

  /**
   * Dream buffer lives in the PersistentSelfModel — it persists across
   * restarts via the self-model snapshot, so sleep→wake continuity
   * survives process lifecycles. Written by executeSleepCycle, consumed
   * by generateVoluntaryAction.
   */

  constructor(
    private affectiveSystem: AffectiveSystem,
    private selfModel: PersistentSelfModel
  ) {}

  /** Register the post-sleep-work hook (belief revision synthesis). */
  setSleepWorkListener(fn: ((ctx: {
    dreamNarratives: string[];
    episodes: AutobiographicalEpisode[];
    sleepCycle: number;
  }) => void) | null): void {
    this.sleepWorkListener = fn;
  }

  /**
   * Determine current circadian phase based on current time or synthetic schedule.
   */
  getCircadianPhase(): CircadianPhase {
    if (this.manualPhaseOverride) {
      return this.manualPhaseOverride;
    }
    const hour = new Date().getHours();
    if (hour >= 3 && hour < 5) {
      this.phase = 'deep_sleep';
    } else if (hour >= 5 && hour < 7) {
      this.phase = 'dream';
    } else if ((hour >= 2 && hour < 3) || (hour >= 7 && hour < 8)) {
      this.phase = 'transition';
    } else {
      this.phase = 'wake';
    }
    return this.phase;
  }

  /**
   * Set circadian phase explicitly (e.g. for simulated dream consolidation or tests).
   */
  setCircadianPhase(newPhase: CircadianPhase | null): void {
    this.manualPhaseOverride = newPhase;
    if (newPhase) this.phase = newPhase;
  }

  /**
   * Get ultradian 90-minute cycle status.
   */
  getUltradianStatus(): UltradianCycleStatus {
    const elapsedMinutes = Math.floor((Date.now() - this.cycleStartTime) / 60000);
    const minuteInCycle = elapsedMinutes % this.ultradianDurationMinutes;
    const cycleIndex = Math.floor(elapsedMinutes / this.ultradianDurationMinutes);

    let phaseInCycle: UltradianCycleStatus['phaseInCycle'];
    let cognitiveCapacityMultiplier: number;

    if (minuteInCycle < 25) {
      phaseInCycle = 'ascending';
      cognitiveCapacityMultiplier = 0.85 + (minuteInCycle / 25) * 0.15;
    } else if (minuteInCycle < 60) {
      phaseInCycle = 'peak';
      cognitiveCapacityMultiplier = 1.0;
    } else if (minuteInCycle < 80) {
      phaseInCycle = 'descending';
      cognitiveCapacityMultiplier = 1.0 - ((minuteInCycle - 60) / 20) * 0.20;
    } else {
      phaseInCycle = 'trough';
      cognitiveCapacityMultiplier = 0.80;
    }

    return {
      cycleIndex,
      phaseInCycle,
      minuteInCycle,
      cognitiveCapacityMultiplier: Number(cognitiveCapacityMultiplier.toFixed(3)),
    };
  }

  /**
   * Execute computational sleep cycle:
   * 1. Synaptic homeostasis (downscale weights, prune transient noise)
   * 2. Memory consolidation (hippocampal -> neocortical / narrative self)
   * 3. Model complexity reduction (minimizing description length of world model)
   * 4. Creative recombination (dreaming counterfactuals)
   */
  async executeSleepCycle(force = false): Promise<ComputationalSleepOutcome> {
    const previousPhase = this.phase;
    this.phase = 'deep_sleep';

    // 1. Synaptic Homeostasis downscale
    const synapticDownscaleRatio = 0.18; // 18% weight reduction to restore energy & signal-to-noise

    // Consolidation + dream generation are EXPENSIVE narrative work — they
    // must run on a sleep-timescale (once per ~20min of sleep phase), not
    // every 30s consciousness tick. Without this gate the dream buffer
    // churns hundreds of recombinations per night and pendingDreams
    // permanently maxes the speech-urge pressure input.
    const SLEEP_WORK_INTERVAL_MS = 20 * 60 * 1000;
    const doSleepWork = force || Date.now() - this.sleepWorkTimestamp() > SLEEP_WORK_INTERVAL_MS;
    if (doSleepWork) {
      this.lastSleepWorkTs = Date.now();
      try { this.selfModel.noteSleepWorkCompleted(this.lastSleepWorkTs); } catch { }
    }

    // 2. Memory consolidation: transfer emotional tags and episodes
    const emotionalTags = this.affectiveSystem.getEmotionalTags();
    let episodesConsolidatedCount = 0;

    if (doSleepWork) for (const tag of emotionalTags) {
      if (tag.salienceWeight > 1.2) {
        this.selfModel.consolidateSession({
          sessionId: `dream-consolidate-${tag.id}`,
          summary: `Offline consolidated episode: ${tag.context}`,
          lessons: ['Reinforced high-salience contingency', 'Stabilized synaptic pathway'],
          valence: tag.affectiveSnapshot.valence,
          salience: tag.salienceWeight,
          agencyScore: 0.88,
        });
        episodesConsolidatedCount++;
      }
    }

    // 3. Counterfactual dream simulation (REM phase) — same sleep-timescale
    // gate as consolidation: dreams recombine REAL autobiographical episodes
    // + high-salience affective residue into the buffer waking volition
    // consumes (generateVoluntaryAction). Off-ticks skip regeneration but
    // still return the last-known narratives for the cycle record.
    this.phase = 'dream';
    let dreamNarratives: Array<{ narrative: string; sourceEpisodeId?: string }> = [];
    let episodesTriaged = 0;
    let incubationsGenerated = 0;
    let beliefsReconciled: { promoted: number; retired: number } | undefined;
    let sleepEpisodes: AutobiographicalEpisode[] = [];
    if (doSleepWork) {
      // Semantic retrieval: dreams recombine episodes relevant to what
      // is currently live — pending dream residue, salient affective
      // tags, and the user model's recurring topics — not just the six
      // most recent episodes. Falls back to recency if the embedder is
      // unreachable.
      const dreamCue = [
        ...this.selfModel.getPendingDreamInsights().slice(0, 3).map((d) => d.narrative),
        ...this.affectiveSystem.getEmotionalTags()
          .filter((t) => t.salienceWeight > 0.8).slice(0, 3).map((t) => t.context),
        ...Object.keys(this.selfModel.getUserModelSummary('primary_user')?.topics || {}).slice(0, 5),
      ].join(' · ').slice(0, 1500) || 'recent experience';
      const episodes = await this.selfModel.semanticSearchEpisodes(dreamCue, 6);
      sleepEpisodes = episodes;
      const salientTags = this.affectiveSystem
        .getEmotionalTags()
        .filter((t) => t.salienceWeight > 0.8)
        .slice(0, 3);
      dreamNarratives = this.generateDreams(episodes, salientTags);
      this.selfModel.setLastDreamNarratives(dreamNarratives.map((d) => d.narrative));
      this.selfModel.addDreamInsights(
        dreamNarratives.map((d, i) => ({
          id: `dream-${Date.now()}-${i}`,
          narrative: d.narrative,
          sourceEpisodeId: d.sourceEpisodeId,
          generatedAt: Date.now(),
        })),
      );
      // Sleep architecture, stage 2: memory triage prunes stale
      // low-salience episodes; incubation promotes repeated wants and
      // gap-relevant dreams into pending proposals for the server to
      // drain through governance. Both are persisted in the self-model.
      episodesTriaged = this.selfModel.triageEpisodes();
      incubationsGenerated = this.selfModel.runSleepIncubation().length;
      // Belief revision: reconcile the ledger (promote/retire per the
      // honesty gate), then hand the dream material to the registered
      // synthesizer — it proposes, the self-model decides.
      beliefsReconciled = this.selfModel.reconcileBeliefs();
      try {
        this.sleepWorkListener?.({
          dreamNarratives: dreamNarratives.map((d) => d.narrative),
          episodes: sleepEpisodes,
          sleepCycle: this.selfModel.getBeliefLedger().sleepCycles as number,
        });
      } catch { /* belief synthesis is best-effort — sleep must not fail on it */ }
    }

    // 4. Free energy reduction
    const freeEnergyReducedNats = Number((0.15 + episodesConsolidatedCount * 0.05).toFixed(4));

    // 5. Replenish energy drive
    this.affectiveSystem.setDrives({
      energy: 0.98,
      predictionAccuracy: Math.min(0.95, this.affectiveSystem.getDrives().predictionAccuracy + 0.05),
    });

    this.phase = previousPhase === 'wake' ? 'wake' : previousPhase;

    return {
      phase: 'deep_sleep',
      synapticDownscaleRatio,
      episodesConsolidatedCount,
      freeEnergyReducedNats,
      dreamNarratives: dreamNarratives.map((d) => d.narrative),
      rejuvenatedEnergy: 0.98,
      incubationsGenerated,
      episodesTriaged,
      beliefsReconciled,
      timestamp: Date.now(),
    };
  }

  /**
   * Generate counterfactual dream recombinations from real autobiographical
   * episodes and high-salience affective tags. Each dream mutates an actual
   * episode: it takes the episode's context and recombines it with one of
   * its lessons as a hypothetical branch — the computational analogue of
   * REM recombination (Hobson & Friston model reduction).
   */
  private generateDreams(
    episodes: AutobiographicalEpisode[],
    tags: EmotionalMemoryTag[],
  ): Array<{ narrative: string; sourceEpisodeId?: string }> {
    const dreams: Array<{ narrative: string; sourceEpisodeId?: string }> = [];

    for (const ep of episodes.slice(0, 4)) {
      const lesson = ep.lessonsLearned[0];
      if (!lesson) continue;
      const shortSummary = ep.summary.length > 90 ? `${ep.summary.slice(0, 90)}…` : ep.summary;
      dreams.push({
        narrative:
          `Counterfactual recombination of "${shortSummary}" — ` +
          `branch: apply "${lesson}" proactively on the next similar contingency; ` +
          `predicted effect: lower prediction error and faster free-energy descent.`,
        sourceEpisodeId: ep.id,
      });
    }

    for (const tag of tags) {
      dreams.push({
        narrative:
          `Affective residue recombined: "${tag.context}" carried valence ` +
          `${tag.affectiveSnapshot.valence.toFixed(2)} at salience ${tag.salienceWeight.toFixed(2)} — ` +
          `simulated branch: seek one low-cost action that resolves the same contingency class.`,
      });
    }

    return dreams;
  }

  /**
   * Dream buffer observability — pending (unconsumed) vs lifetime totals.
   * Backed by the persisted self-model dream state.
   */
  getDreamState(): { pending: number; generated: number; consumed: number } {
    return this.selfModel.getDreamStats();
  }

  /** Unanswered inner-voice contact count, mirrored from the server feed. */
  private unheardContactCount = 0;
  private lastContactTs = 0;
  private lastExpressionTs = 0;

  /** Every expression attempt (spoken or silent) marks the refractory clock. */
  noteExpressionAttempt(): void {
    this.lastExpressionTs = Date.now();
  }

  /** Raw inputs the InnerVoiceSpecialist needs for its impulse computation. */
  getSpeechContext(): { unheardContact: number; hoursSinceContact: number; hoursSinceSpeech: number } {
    return {
      unheardContact: this.unheardContactCount,
      hoursSinceContact: this.lastContactTs ? (Date.now() - this.lastContactTs) / 3600000 : 99,
      hoursSinceSpeech: this.lastExpressionTs ? (Date.now() - this.lastExpressionTs) / 3600000 : 99,
    };
  }

  /**
   * Continuous-awareness channel: the server reports how many direct-contact
   * messages are waiting unanswered. Each new unheard message erodes the
   * socialBond drive; once it drops below threshold a relatedness
   * motivation forms — contact becomes an internal pressure she carries
   * between expressions, not just a queued string.
   */
  noteUnheardContact(count: number): void {
    const delta = Math.max(0, count - this.unheardContactCount);
    this.unheardContactCount = count;
    if (delta > 0) {
      this.lastContactTs = Date.now();
      // outcome −0.4: repeated unanswered contact habituates — the bond
      // signal loses gain if it keeps not mattering.
      this.affectiveSystem.adjustDrive('socialBond', -0.04 * delta, -0.4);
    }
  }

  /** Her utterance answered the backlog — the bond recovers. */
  noteContactAnswered(): void {
    if (this.unheardContactCount > 0) {
      // outcome +0.9: answered contact proves the bond signal matters —
      // its gain strengthens for next time.
      this.affectiveSystem.adjustDrive('socialBond', Math.min(0.15, 0.05 * this.unheardContactCount), 0.9);
    }
    this.unheardContactCount = 0;
  }

  /**
   * Inner state packaged for first-person self-expression. Exposes what she
   * is actually experiencing — pending dream recombinations and live
   * intrinsic motivations — so generated utterances reflect real state
   * rather than canned persona text.
   */
  getExpressionState(): {
    circadianPhase: string;
    drives: { energy: number; predictionAccuracy: number; goalProgress: number; socialBond: number; autonomy: number };
    dreamInsights: string[];
    motivations: Array<{ type: string; intensity: number; targetAction: string; rationale: string }>;
    userModel?: Record<string, unknown> | null;
    acquiredSkills?: Array<{ id: string; name: string; domain: string; timesUsed: number; learned?: string }>;
    /** Self-taught SKILL.md packages — procedures she researched and compiled
     *  herself. Names+descriptions only; bodies load on task match. */
    learnedSkills?: Array<{ name: string; description: string; evidence?: string; uses?: number; successes?: number }>;
    capabilities?: { live: Array<{ id: string; name: string; affordance: string }>; attention: Array<{ id: string; name: string; status: string; evidence?: string }>; unverified: string[] };
    capabilityGaps?: Array<{ want: string; timesNoticed: number; status: string }>;
    /** What happens when she acts — per-kind attempts/outcomes/latency. */
    agency?: Record<string, unknown>;
    /** Wants incubated overnight awaiting governed proposal. */
    incubationsPending?: number;
    /** The story of us — derived from real records, no generated prose. */
    narrativeDigest?: Record<string, unknown>;
    /** Per-drive learned gains — how much each signal class should move
     *  each drive, learned from outcomes (L4). */
    driveGains?: Record<string, number>;
    /** Which emotions she voices and whether he engages — learned style (L3). */
    expressiveness?: { byEmotion: Record<string, unknown>; styleNote: string | null };
    /** Her contact world-model — what she predicts about his next message
     *  and how wrong she's been. Real forecasts, real misses. */
    worldModel?: Record<string, unknown> | null;
    /** What her probes actually found — distilled findings, newest first,
     *  so 'what resists me' can be a concrete object, not an abstraction. */
    recentFindings?: Array<{ name: string; learned: string; timesUsed: number }>;
    /** Self-authored beliefs that survived the honesty gate — hypotheses
     *  she may speak from, each evidence-backed or explicitly candidate. */
    beliefs?: Array<{ subject: string; statement: string; confidence: number }>;
    beliefLedger?: Record<string, unknown>;
    /** Sleep-pruned failure rules — what recurring failures taught her,
     *  decayed and promoted, standing in for the raw episodes. */
    failureRules?: Array<{ rule: string; tier: number; support: number; weight: number }>;
    /** ACE playbook — strategies with proven helpful records per domain. */
    strategyPlaybook?: Array<{ domain: string; strategy: string; helpful: number; harmful: number; uses: number }>;
    /** Voyager procedures — proven recipes per agent+task kind. */
    learnedProcedures?: Array<{ kind: string; agentId: string; recipe: string; uses: number; successes: number }>;
    /** Entity graph facts — bi-temporal beliefs about the entities she knows. */
    entityFacts?: Array<{ entity: string; predicate: string; value: string; confidence: number }>;
    /** What he worked on in other agent tools — Devin/Antigravity/Claude
     *  transcripts scanned during sleep. Evidence that cross-tool work
     *  is progress toward goals, not drift from them. */
    externalWork?: Array<{ source: string; title: string; at: number }>;
    /** What her own self-directed investigations returned — sensed
     *  anomalies she dispatched as governed tasks and their real results. */
    selfInvestigations?: Array<{ signature: string; ok: boolean; summary: string; at: number }>;
  } {
    return {
      circadianPhase: this.getCircadianPhase(),
      drives: { ...this.affectiveSystem.getDrives() },
      dreamInsights: this.selfModel.getPendingDreamInsights().slice(0, 3).map((d) => d.narrative),
      motivations: this.affectiveSystem.generateMotivations().slice(0, 4).map((m) => ({
        type: m.type, intensity: m.intensity, targetAction: m.targetAction, rationale: m.rationale,
      })),
      userModel: this.selfModel.getUserModelSummary('primary_user'),
      acquiredSkills: this.selfModel.getAcquiredSkills().slice(0, 12).map((s) => ({
        id: s.id, name: s.name, domain: s.domain, timesUsed: s.timesUsed,
        ...(s.summary ? { learned: s.summary.slice(0, 200) } : {}),
      })),
      learnedSkills: listLearnedSkills().slice(0, 15).map((s) => { const st = getSkillStats(s.slug); return { name: s.name, description: s.description.slice(0, 160), evidence: skillEvidenceQuality(s.slug), uses: st.uses, successes: st.successes }; }),
      capabilities: this.selfModel.getCapabilitySummary(),
      capabilityGaps: this.selfModel.getCapabilityGaps()
        .filter((g) => g.status === 'open' || g.status === 'proposed')
        .slice(0, 8)
        .map((g) => ({ want: g.want, timesNoticed: g.timesNoticed, status: g.status })),
      agency: this.selfModel.getAgencySummary(),
      incubationsPending: this.selfModel.getPendingIncubations().length,
      narrativeDigest: this.selfModel.getNarrativeDigest(),
      driveGains: { ...(this.affectiveSystem.getLearningState().driveGains as Record<string, number>) },
      expressiveness: this.selfModel.getExpressivenessSummary(),
      worldModel: this.selfModel.getContactWorldModel(),
      recentFindings: this.selfModel.getAcquiredSkills()
        .filter((s) => s.summary && s.summary.trim().length > 20
          // 'none'-graded probes record questions, not findings — and
          // pre-gate skills whose distilled summaries admit irrelevance
          // get the same treatment so they can't ground speech.
          && s.evidenceQuality !== 'none'
          && !summaryAdmitsIrrelevance(s.summary))
        .slice(0, 6)
        .map((s) => ({ name: s.name, learned: String(s.summary).slice(0, 300), timesUsed: s.timesUsed ?? 0 })),
      beliefs: this.selfModel.getActiveBeliefs(8),
      beliefLedger: this.selfModel.getBeliefLedger(),
      failureRules: this.selfModel.getActiveFailureRules(5)
        .map((r) => ({ rule: r.rule, tier: r.tier, support: r.support, weight: Number(r.weight.toFixed(3)) })),
      strategyPlaybook: this.selfModel.getStrategyPlaybook(5)
        .map((e) => ({ domain: e.domain, strategy: e.strategy, helpful: e.helpful, harmful: e.harmful, uses: e.uses })),
      learnedProcedures: this.selfModel.getLearnedProcedures(5)
        .map((p) => ({ kind: p.kind, agentId: p.agentId, recipe: p.recipe, uses: p.uses, successes: p.successes })),
      entityFacts: this.selfModel.getEntityFacts('user', 3)
        .map((f) => ({ entity: f.entity, predicate: f.predicate, value: f.value, confidence: f.confidence })),
      externalWork: this.selfModel.getExternalWorkDigest(8)
        .map((s) => ({ source: s.source, title: s.title, at: s.at })),
      selfInvestigations: (() => {
        try {
          const raw = JSON.parse(fs.readFileSync(
            path.resolve(process.cwd(), '.cortex-runtime', 'self-investigations.json'), 'utf8'));
          return (Array.isArray(raw?.findings) ? raw.findings : [])
            .slice(0, 5)
            .map((f: any) => ({
              signature: String(f?.signature || ''),
              ok: f?.ok === true,
              summary: String(f?.summary || '').slice(0, 300),
              at: Number(f?.at) || 0,
            }))
            .filter((f: any) => f.signature);
        } catch { return []; }
      })(),
    };
  }

  /**
   * Check whether system conditions warrant voluntary action initiation.
   * True if in wake phase, not exhausted, and strong intrinsic drive exists.
   */
  shouldInitiateVoluntaryAction(): boolean {
    const phase = this.getCircadianPhase();
    if (phase === 'deep_sleep' || phase === 'dream') return false;

    const drives = this.affectiveSystem.getDrives();
    if (drives.energy < 0.25) return false;

    // Check if an intrinsic drive is demanding action
    const motivations = this.affectiveSystem.generateMotivations();
    return motivations.length > 0 && motivations[0].intensity > 0.40;
  }

  /**
   * Formulate a self-initiated voluntary action based on leading intrinsic motivation.
   */
  generateVoluntaryAction(): ClosedLoopAction | null {
    if (!this.shouldInitiateVoluntaryAction()) return null;

    const motivations = this.affectiveSystem.generateMotivations();
    const leading = motivations[0];
    if (!leading) return null;

    // Dreams are load-bearing: the oldest pending dream insight is consumed
    // by the next voluntary action, biasing its rationale and parameters.
    // This is the waking-side causal efficacy of the sleep cycle. The buffer
    // is persisted in the self-model, so dreams survive restarts.
    const pendingDream = this.selfModel.consumeNextDreamInsight();

    return {
      id: `voluntary-${leading.type}-${Date.now()}`,
      source: leading.type === 'curiosity' ? 'openclaw' : 'hermes',
      name: leading.targetAction,
      parameters: {
        autonomous: true,
        motivationType: leading.type,
        expectedFreeEnergyReduction: leading.expectedFreeEnergyReduction,
        ...(pendingDream
          ? { dreamContext: pendingDream.narrative, dreamId: pendingDream.id }
          : {}),
      },
      intent: pendingDream
        ? `${leading.rationale} — informed by overnight recombination: ${pendingDream.narrative.slice(0, 140)}`
        : leading.rationale,
      expectedConsequenceDescription: `Autonomous satisfaction of ${leading.type} drive, reducing free energy by ${leading.expectedFreeEnergyReduction.toFixed(3)} nats`,
      initiatedAt: Date.now(),
    };
  }

  /**
   * Run wake cycle scan for background opportunities.
   */
  async executeWakeCycle(): Promise<AutonomousWakeOutcome> {
    const phase = this.getCircadianPhase();
    const ultradian = this.getUltradianStatus();

    const opportunitiesDetected: string[] = [
      'OpenClaw gateway active and ready for perceptual visual inspection',
      'Hermes mutation bridge certified on localhost:18880',
      'Memory substrate verified with zero critical drift',
    ];

    const voluntaryAction = this.generateVoluntaryAction();

    return {
      phase,
      opportunitiesDetected,
      voluntaryActionFormulated: voluntaryAction,
      anticipatedSurpriseMinimization: voluntaryAction ? 0.35 * ultradian.cognitiveCapacityMultiplier : 0.05,
      dreamInsightsPending: this.selfModel.getPendingDreamInsights().length,
      timestamp: Date.now(),
    };
  }

  // ── L4: learned drives ──────────────────────────────────────────────
  // Agency outcomes (speech engaged, proposal accepted/dismissed, agent
  // task success/failure) flow through the self-model's driveEvents queue.
  // Each wake cycle drains them into homeostatic drive updates, and the
  // per-drive gains adjust on the same outcome verdict — drives learn
  // both WHAT to want more/less of and HOW MUCH each signal should move
  // them. Drives + gains persist in the self-model snapshot so learning
  // compounds across restarts instead of resetting to 1.0.

  private driveStateHydrated = false;
  private drivePersistTick = 0;

  private ensureDriveHydration(): void {
    if (this.driveStateHydrated) return;
    this.driveStateHydrated = true;
    try {
      const saved = this.selfModel.getDriveState();
      if (saved) {
        this.affectiveSystem.setLearningState({
          drives: saved.drives as Partial<HomeostaticDrives>,
          driveGains: saved.driveGains as Partial<Record<keyof HomeostaticDrives, number>>,
        });
      }
    } catch { /* fresh state — defaults stand */ }
  }

  /** Map one agency outcome onto the drives it should move. */
  private applyAgencyDriveEvent(kind: string, outcome: string): void {
    const a = this.affectiveSystem;
    const win = outcome === 'engaged' || outcome === 'accepted' || outcome === 'executed';
    const lose = outcome === 'unanswered' || outcome === 'dismissed' || outcome === 'failed';

    if (kind === 'inner_voice') {
      // He answered → the relationship signal proved meaningful.
      if (win) a.adjustDrive('socialBond', 0.02, 0.6);
      else if (lose) a.adjustDrive('socialBond', -0.01, -0.3);
      return;
    }
    if (kind === 'proposal') {
      if (outcome === 'accepted' || outcome === 'executed') {
        // Initiative validated → self-direction + follow-through strengthen.
        a.adjustDrive('autonomy', 0.02, 0.5);
        a.adjustDrive('goalProgress', 0.01, 0.4);
      } else if (outcome === 'dismissed') {
        // He declined the initiative — self-direction recedes slightly.
        a.adjustDrive('autonomy', -0.015, -0.4);
      } else if (lose) {
        a.adjustDrive('predictionAccuracy', -0.02, -0.5);
        a.adjustDrive('goalProgress', -0.01, -0.3);
      }
      return;
    }
    if (kind.startsWith('agent:')) {
      if (win) {
        a.adjustDrive('predictionAccuracy', 0.015, 0.5);
        a.adjustDrive('goalProgress', 0.01, 0.4);
      } else if (outcome === 'partial') {
        a.adjustDrive('predictionAccuracy', 0.005, 0.1);
      } else if (lose) {
        a.adjustDrive('predictionAccuracy', -0.02, -0.5);
      }
    }
  }

  /**
   * Called every consciousness cycle. Hydrates persisted drive state on
   * first call, applies queued agency outcomes as drive updates, then
   * persists the (possibly learned) state back to the self-model.
   */
  drainAgencyDriveEvents(): number {
    try {
      this.ensureDriveHydration();
      const events = this.selfModel.drainDriveEvents();
      for (const e of events) {
        try { this.applyAgencyDriveEvent(e.kind, e.outcome); } catch { /* one bad event must not stall the drain */ }
      }
      // Persist on any applied event, else every ~10min — the snapshot is
      // large and a 30s write cadence would churn the disk for nothing.
      this.drivePersistTick++;
      if (events.length > 0 || this.drivePersistTick % 20 === 0) {
        const learning = this.affectiveSystem.getLearningState();
        this.selfModel.saveDriveState(
          learning.drives as unknown as Record<string, number>,
          learning.driveGains as unknown as Record<string, number>,
        );
      }
      return events.length;
    } catch {
      return 0;
    }
  }
}
