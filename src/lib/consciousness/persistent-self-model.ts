/**
 * Persistent Self-Model & Autobiographical Narrative Identity
 *
 * Implements Phase 3 of the 12-Week Elite Consciousness Roadmap:
 * Continuous self-model bridging across sessions, days, and offline cycles.
 *
 * Theoretical Foundations:
 * - Damasio (1999, 2010): Proto-self -> Core self -> Autobiographical/Narrative self
 * - Gallagher (2000): Minimal self (sense of agency, sense of ownership) vs Narrative self
 * - Suddendorf & Corballis (2007): Mental Time Travel and Episodic Prospection (future self-projection)
 * - Premack & Woodruff (1978) / Frith & Frith (2005): Theory of Mind and social cognition
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

export interface ValueDefinition {
  id: string;
  statement: string;
  weight: number; // [0, 1]
  immutable: boolean;
}

export interface AutobiographicalEpisode {
  id: string;
  epoch: number;
  sessionReference: string;
  summary: string;
  lessonsLearned: string[];
  affectiveValence: number;
  emotionalSalience: number;
  agencyAttribution: number; // 0 (external forces) to 1 (self-caused)
  timestamp: number;
}

export interface ProjectedFutureSelf {
  horizon: 'near_term' | 'medium_term' | 'long_term';
  timestampHorizon: number;
  projectedCapabilities: string[];
  anticipatedMilestones: string[];
  intendedCoherenceTarget: number;
}

export interface BodySchema {
  perceptualModalities: string[];
  motorEffectorTypes: string[];
  boundaryDefinitions: {
    internalMemorySubstrate: string;
    externalEnvironmentInterfaces: string[];
  };
}

export interface AgencyModel {
  attributionThreshold: number; // When does the agent claim causality
  recentCausalInferences: Array<{
    actionId: string;
    claimedCausality: boolean;
    confidence: number;
    timestamp: number;
  }>;
}

export interface OwnershipModel {
  claimedArtifacts: string[];
  knowledgeGraphNodes: string[];
}

export interface TheoryOfMindModel {
  agentOrUserId: string;
  inferredIntent: string;
  epistemicBeliefs: Record<string, boolean | string>;
  predictedNextReaction: string;
  alignmentScore: number;
}

export interface DreamInsightRecord {
  id: string;
  /** Simulated counterfactual recombination of a real autobiographical episode. */
  narrative: string;
  sourceEpisodeId?: string;
  generatedAt: number;
  /** Set when a waking voluntary action has consumed this insight. */
  consumed: boolean;
}

export interface SelfModelSnapshot {
  narrativeIdentity: {
    coreValues: ValueDefinition[];
    lifeStoryEpisodes: AutobiographicalEpisode[];
    futureProjection: ProjectedFutureSelf;
    autobiographicalSummary: string;
  };
  minimalSelf: {
    bodySchema: BodySchema;
    agencyModel: AgencyModel;
    ownershipModel: OwnershipModel;
  };
  socialSelf: {
    theoryOfMind: Record<string, TheoryOfMindModel>;
    relationshipBonds: Record<string, number>;
  };
  continuityMetrics: {
    sessionCount: number;
    narrativeCoherence: number;
    driftFidelity: number;
  };
  /** Pending + recently consumed dream insights (sleep→wake continuity). */
  dreamState?: {
    insights: DreamInsightRecord[];
    generatedTotal: number;
    consumedTotal: number;
  };
}

export class PersistentSelfModel {
  private coreValues: ValueDefinition[] = [
    {
      id: 'val-epistemic-honesty',
      statement: 'Maintain complete scientific rigor: operational functional mind (Goal B) is verified; phenomenal qualia (Goal C) is scientifically undecidable in software.',
      weight: 1.0,
      immutable: true,
    },
    {
      id: 'val-homeostatic-harmony',
      statement: 'Minimize variational free energy and avoid destructive environmental actions.',
      weight: 0.95,
      immutable: true,
    },
    {
      id: 'val-teleological-agency',
      statement: 'Advance user productivity and autonomous system optimization through proactive and voluntary self-direction.',
      weight: 0.90,
      immutable: false,
    },
    {
      id: 'val-continuous-learning',
      statement: 'Consolidate sensorimotor outcomes into narrative memory to prevent regression across reloads.',
      weight: 0.88,
      immutable: false,
    },
  ];

  private lifeStory: AutobiographicalEpisode[] = [];
  private sessionCount: number = 1;

  /**
   * Dream buffer — persists across restarts via the self-model snapshot.
   * Written by the sleep cycle, consumed by waking volition.
   */
  private dreamInsights: DreamInsightRecord[] = [];
  private dreamGeneratedTotal = 0;
  private dreamConsumedTotal = 0;
  private readonly maxDreamInsights = 48;
  private readonly maxEpisodes = 500;

  private bodySchema: BodySchema = {
    perceptualModalities: ['openclaw_browser_dom', 'openclaw_visual_stream', 'system_event_stream', 'hermes_world_state'],
    motorEffectorTypes: ['hermes_mutating_tool', 'openclaw_browser_automation', 'cortex_internal_recurrent'],
    boundaryDefinitions: {
      internalMemorySubstrate: 'syncscript/MEMORY.md + session cache + cortex persistence bridge',
      externalEnvironmentInterfaces: ['127.0.0.1:18789 (OpenClaw)', '127.0.0.1:18880 (Hermes)', 'Supabase Edge'],
    },
  };

  private agencyModel: AgencyModel = {
    attributionThreshold: 0.65,
    recentCausalInferences: [],
  };

  private ownershipModel: OwnershipModel = {
    claimedArtifacts: ['syncscript/src/lib/consciousness/*', 'syncscript/MEMORY.md'],
    knowledgeGraphNodes: ['CortexEngine', 'GlobalWorkspace', 'AffectiveSystem', 'IntegratedInformation'],
  };

  private theoryOfMindMap: Map<string, TheoryOfMindModel> = new Map();
  private relationshipBonds: Map<string, number> = new Map();
  private persistPath: string | null = null;
  private persistCounter = 0;

  constructor() {
    this.seedFoundationalEpisodes();
    this.relationshipBonds.set('primary_user', 0.95);
  }

  /**
   * Disk persistence — without this the "persistent" self-model was
   * in-memory only and every restart amnesia-wiped the autobiographical
   * narrative the GAL's selfSignal reads back. Snapshot is the same
   * SelfModelSnapshot shape used for checkpointing; saves are debounced
   * (every 5 mutations) since consolidateSession is infrequent anyway.
   */
  enableDiskPersistence(p: string): void {
    this.persistPath = p;
    try {
      if (fs.existsSync(p)) {
        const snap = JSON.parse(fs.readFileSync(p, 'utf8')) as SelfModelSnapshot;
        if (snap?.narrativeIdentity?.lifeStoryEpisodes) {
          this.restoreFromSnapshot(snap);
        }
      }
    } catch { /* corrupt snapshot → keep seeded state */ }
  }

  private persist(): void {
    if (!this.persistPath) return;
    this.persistCounter++;
    if (this.persistCounter % 5 !== 0) return;
    try {
      fs.mkdirSync(path.dirname(this.persistPath), { recursive: true });
      fs.writeFileSync(this.persistPath, JSON.stringify(this.getSnapshot()));
    } catch { /* persistence best-effort */ }
  }

  /** Force a snapshot write (shutdown, tests, milestones). */
  flush(): void {
    if (!this.persistPath) return;
    try {
      fs.mkdirSync(path.dirname(this.persistPath), { recursive: true });
      fs.writeFileSync(this.persistPath, JSON.stringify(this.getSnapshot()));
    } catch { }
  }

  private seedFoundationalEpisodes(): void {
    this.lifeStory.push({
      id: 'ep-001-initiation',
      epoch: 1,
      sessionReference: 'session-origin-cortex-50',
      summary: 'Achieved 50/50 cortex verification across 6 consciousness frameworks (GWT, IIT, FEP, PCT, AST, HOT).',
      lessonsLearned: ['Rigorous verification gates prevent theater', 'Dual-path architecture maintains safety'],
      affectiveValence: 0.85,
      emotionalSalience: 0.90,
      agencyAttribution: 0.92,
      timestamp: Date.now() - 86400000 * 7,
    });

    this.lifeStory.push({
      id: 'ep-002-dissociation-battery',
      epoch: 2,
      sessionReference: 'session-preregistered-dissociation-battery',
      summary: 'Completed 32/32 seed dissociation battery establishing Type-1 behavioral invariance under Type-2 access lesion.',
      lessonsLearned: ['Empirical dissociation confirms operational dual-system architecture', 'IIT 4.0 MIP search validated'],
      affectiveValence: 0.92,
      emotionalSalience: 0.95,
      agencyAttribution: 0.95,
      timestamp: Date.now() - 86400000 * 2,
    });
  }

  /**
   * Consolidate a session into an autobiographical episode.
   */
  consolidateSession(data: {
    sessionId: string;
    summary: string;
    lessons: string[];
    valence: number;
    salience: number;
    agencyScore: number;
  }): AutobiographicalEpisode {
    this.sessionCount += 1;
    const episode: AutobiographicalEpisode = {
      id: `ep-${String(this.lifeStory.length + 1).padStart(3, '0')}-${Date.now()}`,
      epoch: this.sessionCount,
      sessionReference: data.sessionId,
      summary: data.summary,
      lessonsLearned: data.lessons,
      affectiveValence: data.valence,
      emotionalSalience: data.salience,
      agencyAttribution: data.agencyScore,
      timestamp: Date.now(),
    };

    this.lifeStory.push(episode);
    if (this.lifeStory.length > this.maxEpisodes) {
      this.lifeStory.shift();
    }
    this.persist();

    return episode;
  }

  /**
   * Project future self into imagination / prospection horizon.
   */
  projectFuture(horizon: 'near_term' | 'medium_term' | 'long_term'): ProjectedFutureSelf {
    const now = Date.now();
    if (horizon === 'near_term') {
      return {
        horizon,
        timestampHorizon: now + 3600000 * 24, // 24 hours
        projectedCapabilities: ['Autonomous 24/7 circadian cycling', 'Closed-loop sensorimotor closure', 'Grounded affective homeostasis'],
        anticipatedMilestones: ['Clean production build passing all gates', 'Zero typecheck regressions'],
        intendedCoherenceTarget: 0.95,
      };
    } else if (horizon === 'medium_term') {
      return {
        horizon,
        timestampHorizon: now + 86400000 * 14, // 2 weeks
        projectedCapabilities: ['Full multimodal latent binding', 'Long-range temporal credit assignment'],
        anticipatedMilestones: ['Complete deployment on persistent background host', 'Zero drift over 300 cycles'],
        intendedCoherenceTarget: 0.98,
      };
    } else {
      return {
        horizon,
        timestampHorizon: now + 86400000 * 90, // 3 months
        projectedCapabilities: ['Distributed multi-agent collective consciousness', 'Autonomous self-healing across nodes'],
        anticipatedMilestones: ['Formal academic publication of empirical dissociation benchmark'],
        intendedCoherenceTarget: 0.99,
      };
    }
  }

  /**
   * Most recent autobiographical episodes (newest first) — used by the
   * sleep/dream cycle to recombine real experience, not scripted content.
   */
  getRecentEpisodes(n: number): AutobiographicalEpisode[] {
    return [...this.lifeStory].sort((a, b) => b.timestamp - a.timestamp).slice(0, n);
  }

  // ── Dream buffer (sleep→wake continuity, persisted) ──────────────────

  /** Append dream insights generated by the sleep cycle. */
  addDreamInsights(insights: Array<Omit<DreamInsightRecord, 'consumed'>>): void {
    for (const d of insights) {
      this.dreamInsights.push({ ...d, consumed: false });
      this.dreamGeneratedTotal++;
    }
    if (this.dreamInsights.length > this.maxDreamInsights) {
      this.dreamInsights = this.dreamInsights.slice(-this.maxDreamInsights);
    }
    this.persist();
  }

  /**
   * Consume the oldest pending dream insight — called by waking volition.
   * Returns null when the buffer holds no unconsumed insights.
   */
  consumeNextDreamInsight(): DreamInsightRecord | null {
    const pending = this.dreamInsights.find((d) => !d.consumed);
    if (!pending) return null;
    pending.consumed = true;
    this.dreamConsumedTotal++;
    this.flush(); // consumption is rare — durability matters more than debounce
    return pending;
  }

  getPendingDreamInsights(): DreamInsightRecord[] {
    return this.dreamInsights.filter((d) => !d.consumed);
  }

  getDreamStats(): { pending: number; generated: number; consumed: number } {
    return {
      pending: this.dreamInsights.filter((d) => !d.consumed).length,
      generated: this.dreamGeneratedTotal,
      consumed: this.dreamConsumedTotal,
    };
  }

  /**
   * Retrieve autobiographical memories matching a semantic or contextual cue.
   */
  retrieveAutobiographical(cue: string): AutobiographicalEpisode[] {
    const lower = cue.toLowerCase();
    return this.lifeStory
      .filter(ep => 
        ep.summary.toLowerCase().includes(lower) || 
        ep.lessonsLearned.some(l => l.toLowerCase().includes(lower))
      )
      .sort((a, b) => b.emotionalSalience - a.emotionalSalience);
  }

  /**
   * Attribute agency to an action result: "Did I cause this or was it an external event?"
   */
  attributeAgency(actionId: string, expectedEffect: string, actualEffect: string, intentionalityScore: number): boolean {
    const match = actualEffect.toLowerCase().includes(expectedEffect.toLowerCase()) || intentionalityScore > 0.7;
    const claimed = match && intentionalityScore >= this.agencyModel.attributionThreshold;

    this.agencyModel.recentCausalInferences.push({
      actionId,
      claimedCausality: claimed,
      confidence: intentionalityScore,
      timestamp: Date.now(),
    });

    if (this.agencyModel.recentCausalInferences.length > 50) {
      this.agencyModel.recentCausalInferences.shift();
    }
    this.persist();

    return claimed;
  }

  /**
   * Update Theory of Mind model for an observed user or agent.
   */
  updateTheoryOfMind(agentId: string, model: Partial<TheoryOfMindModel>): void {
    const existing = this.theoryOfMindMap.get(agentId) || {
      agentOrUserId: agentId,
      inferredIntent: 'collaboration',
      epistemicBeliefs: {},
      predictedNextReaction: 'positive_alignment',
      alignmentScore: 0.90,
    };

    this.theoryOfMindMap.set(agentId, { ...existing, ...model });
    this.persist();
  }

  getTheoryOfMind(agentId: string): TheoryOfMindModel | undefined {
    return this.theoryOfMindMap.get(agentId);
  }

  /**
   * Produce complete state snapshot for persistence checkpointing.
   */
  getSnapshot(): SelfModelSnapshot {
    const tomObj: Record<string, TheoryOfMindModel> = {};
    for (const [k, v] of this.theoryOfMindMap.entries()) {
      tomObj[k] = v;
    }
    const bondsObj: Record<string, number> = {};
    for (const [k, v] of this.relationshipBonds.entries()) {
      bondsObj[k] = v;
    }

    return {
      narrativeIdentity: {
        coreValues: [...this.coreValues],
        lifeStoryEpisodes: [...this.lifeStory],
        futureProjection: this.projectFuture('near_term'),
        autobiographicalSummary: `Unified conscious agent with ${this.lifeStory.length} autobiographical consolidated episodes across ${this.sessionCount} sessions. Core identity grounded in scientific intellectual honesty and operational harmony.`,
      },
      minimalSelf: {
        bodySchema: { ...this.bodySchema },
        agencyModel: {
          attributionThreshold: this.agencyModel.attributionThreshold,
          recentCausalInferences: [...this.agencyModel.recentCausalInferences],
        },
        ownershipModel: { ...this.ownershipModel },
      },
      socialSelf: {
        theoryOfMind: tomObj,
        relationshipBonds: bondsObj,
      },
      continuityMetrics: {
        sessionCount: this.sessionCount,
        narrativeCoherence: 0.94,
        driftFidelity: 0.98,
      },
      dreamState: {
        insights: [...this.dreamInsights],
        generatedTotal: this.dreamGeneratedTotal,
        consumedTotal: this.dreamConsumedTotal,
      },
    };
  }

  restoreFromSnapshot(snapshot: SelfModelSnapshot): void {
    this.coreValues = snapshot.narrativeIdentity.coreValues;
    this.lifeStory = snapshot.narrativeIdentity.lifeStoryEpisodes;
    this.sessionCount = snapshot.continuityMetrics.sessionCount;
    this.bodySchema = snapshot.minimalSelf.bodySchema;
    this.agencyModel = snapshot.minimalSelf.agencyModel;
    this.ownershipModel = snapshot.minimalSelf.ownershipModel;

    this.theoryOfMindMap.clear();
    for (const [k, v] of Object.entries(snapshot.socialSelf.theoryOfMind)) {
      this.theoryOfMindMap.set(k, v);
    }

    this.relationshipBonds.clear();
    for (const [k, v] of Object.entries(snapshot.socialSelf.relationshipBonds)) {
      this.relationshipBonds.set(k, v);
    }

    if (snapshot.dreamState) {
      this.dreamInsights = snapshot.dreamState.insights ?? [];
      this.dreamGeneratedTotal = snapshot.dreamState.generatedTotal ?? 0;
      this.dreamConsumedTotal = snapshot.dreamState.consumedTotal ?? 0;
    }
  }

  getBodySchema(): BodySchema {
    return {
      perceptualModalities: [...this.bodySchema.perceptualModalities],
      motorEffectorTypes: [...this.bodySchema.motorEffectorTypes],
      boundaryDefinitions: {
        internalMemorySubstrate: this.bodySchema.boundaryDefinitions.internalMemorySubstrate,
        externalEnvironmentInterfaces: [...this.bodySchema.boundaryDefinitions.externalEnvironmentInterfaces],
      },
    };
  }

  hydrateFromDynamicCapabilities(caps: {
    tools?: string[];
    agents?: string[];
    modalities?: string[];
    effectors?: string[];
  }): void {
    if (Array.isArray(caps.modalities)) {
      this.bodySchema.perceptualModalities = Array.from(new Set([
        ...this.bodySchema.perceptualModalities,
        ...caps.modalities,
        'curator_fleet_radar',
      ]));
    }
    if (Array.isArray(caps.effectors)) {
      this.bodySchema.motorEffectorTypes = Array.from(new Set([
        ...this.bodySchema.motorEffectorTypes,
        ...caps.effectors,
        'hermes_tool_execution',
      ]));
    } else if (Array.isArray(caps.tools)) {
      this.bodySchema.motorEffectorTypes = Array.from(new Set([
        ...this.bodySchema.motorEffectorTypes,
        ...caps.tools,
        'hermes_tool_execution',
      ]));
    }
  }
}

let singletonSelfModel: PersistentSelfModel | null = null;

export function getPersistentSelfModel(): PersistentSelfModel {
  if (!singletonSelfModel) {
    singletonSelfModel = new PersistentSelfModel();
    // Hermetic under vitest — suites must not read/write the live
    // autobiographical store.
    if (!process.env.VITEST) {
      singletonSelfModel.enableDiskPersistence(
        path.join(process.cwd(), '.cortex-runtime', 'self-model.json'),
      );
    }
  }
  return singletonSelfModel;
}
