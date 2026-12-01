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
  epistemicBeliefs: Record<string, boolean | string | number | Record<string, number>>;
  predictedNextReaction: string;
  alignmentScore: number;
}

/**
 * RSPM-style failure rule (arXiv:2610.25561 pattern): sleep-time pruning
 * distills recurring failure clusters into compact rules that REPLACE the
 * raw episodes they came from. Rules decay on a half-life and promote
 * instance → category → universal as they hold across contexts.
 */
export interface FailureRuleRecord {
  id: string;
  /** Cluster signature — normalized kind + error class. */
  signature: string;
  /** Distilled imperative rule text. */
  rule: string;
  /** How many failure instances this rule has absorbed. */
  support: number;
  /** Distinct task kinds/contexts where the pattern held (promotion). */
  contexts: string[];
  /** 0=instance, 1=category, 2=universal. */
  tier: number;
  /** Episode/task ids this rule was distilled from (provenance). */
  sourceIds: string[];
  createdAt: number;
  lastReinforcedAt: number;
}

/** ACE-style playbook entry (arXiv:2510.04618): a strategy with running
 *  helpful/harmful counters, curated during sleep from real task
 *  outcomes — her operating context learns which approaches work per
 *  domain instead of staying a static prompt. */
export interface StrategyPlaybookEntry {
  /** Domain|strategy key, e.g. "scout:novelty_probe". */
  key: string;
  domain: string;
  strategy: string;
  helpful: number;
  harmful: number;
  uses: number;
  lastOutcomeAt: number;
}

/** Zep/Graphiti-style entity fact (arXiv:2501.13956): bi-temporal
 *  subject-predicate-object with provenance, projected from the belief
 *  ledger and contact record so entities accumulate dated facts. */
export interface EntityFact {
  id: string;
  entity: string;
  predicate: string;
  value: string;
  validFrom: number;
  invalidAt?: number;
  confidence: number;
  sourceId?: string;
}

/** Voyager-style executable procedure (arXiv:2305.16291): a distilled,
 *  re-runnable recipe for a task kind — what worked, how often, how
 *  long it took — retrieved by domain rather than re-derived each time. */
export interface LearnedProcedure {
  id: string;
  kind: string;
  agentId: string;
  /** Human-readable recipe distilled from successful runs. */
  recipe: string;
  uses: number;
  successes: number;
  avgDurationMs: number;
  lastUsedAt: number;
}

export interface DreamInsightRecord {
  id: string;
  /** Simulated counterfactual recombination of a real autobiographical episode. */
  narrative: string;
  sourceEpisodeId?: string;
  generatedAt: number;
  /** Set when a waking voluntary action has consumed this insight. */
  consumed: boolean;
  /** Set when sleep incubation promoted this dream into a governed want. */
  promoted?: boolean;
}

/**
 * Agency ledger — "what happens when I do X". Every volitional action
 * she takes (speaking, proposing, agent tasks) records attempts and
 * outcomes here, persisted in the self-model. This is the data layer
 * learned drives need: outcomes, not hand-tuned deltas.
 */
export interface AgencyRecord {
  attempts: number;
  /** outcome name → count (engaged, unanswered, accepted, dismissed, executed, failed, ...) */
  outcomes: Record<string, number>;
  totalResponseMs: number;
  responseCount: number;
  lastTs: number;
}

/**
 * Sleep incubation — an unresolved want (repeated capability gap or a
 * dream that recombined into one) queued during the sleep cycle. The
 * server drains pending incubations into governed proposals; she asks,
 * the user decides. Never silent self-modification.
 */
export interface IncubationRecord {
  id: string;
  want: string;
  source: 'capability_gap' | 'dream';
  createdAt: number;
  status: 'pending' | 'proposed' | 'dismissed';
  proposalId?: string;
}

export interface AcquiredSkill {
  id: string;
  name: string;
  domain: string;
  /** The task/probe that taught her this — provenance, not just a label. */
  sourceTaskId?: string;
  /** What the probe actually returned — the learned content itself,
   *  so the skill is usable knowledge, not just a name. */
  summary?: string;
  /** Evidence grade stamped by the probe's relevance gate. 'none' means
   *  the search returned only off-topic sources — the skill records the
   *  QUESTION she asked (valid self-knowledge) but must not surface as a
   *  finding in recentFindings. */
  evidenceQuality?: 'grounded' | 'thin' | 'none' | 'unproven';
  timesUsed: number;
  lastUsedTs: number;
}

/**
 * Capability manifest record — one entry per catalog capability, updated
 * only by real probes. Persisted so she knows her own abilities across
 * restarts, including their history (probe counts, failures).
 */
export interface CapabilityRecord {
  id: string;
  name: string;
  kind: string;
  affordance: string;
  status: 'live' | 'degraded' | 'down' | 'unconfigured' | 'unknown';
  evidence?: string;
  lastProbeTs: number;
  firstSeenTs: number;
  probeCount: number;
  failCount: number;
}

/**
 * A want she has expressed that she lacks the means for — noticed from
 * her own utterances. Open gaps may be promoted into governed proposals;
 * resolved/dismissed are kept for autobiographical continuity.
 */
export interface CapabilityGapRecord {
  id: string;
  want: string;
  firstNoticedTs: number;
  lastNoticedTs: number;
  timesNoticed: number;
  status: 'open' | 'proposed' | 'resolved' | 'dismissed';
  proposalId?: string;
}

/**
 * Self-authored belief — the unit of sleep-time belief revision.
 *
 * Honesty contract (enforced by proposeBelief, not by the synthesizer):
 * - 'active' requires ≥1 evidenceId (episode/contact/probe reference).
 *   Pure LLM synthesis without evidence lands as 'candidate' with
 *   confidence capped at 0.55 — she may hold it loosely but it is not
 *   knowledge until evidence or repeated reinforcement promotes it.
 * - 'core' beliefs (identity/value commitments) cannot be proposed or
 *   retired by the sleep pass — host-authored only.
 * - Every revision bumps `version` and keeps provenance: source,
 *   evidence ids, which sleep cycle produced it.
 */
export type BeliefSubject = 'self' | 'user' | 'relationship' | 'world' | 'capability';
export type BeliefSource = 'observation' | 'inference' | 'synthesis';

export interface BeliefRecord {
  id: string;
  subject: BeliefSubject;
  statement: string;
  confidence: number;
  status: 'active' | 'candidate' | 'contested' | 'retired';
  provenance: {
    source: BeliefSource;
    evidenceIds: string[];
    generatedAt: number;
    sleepCycle: number;
  };
  core?: boolean;
  version: number;
  lastReinforcedAt: number;
  retiredReason?: string;
  /** Bi-temporal validity (Graphiti-style): beliefs are invalidated,
   *  never deleted — invalidAt marks when they stopped being true. */
  validFrom?: number;
  invalidAt?: number;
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
  /** Capabilities compiled from successful curiosity-driven exploration. */
  acquiredSkills?: AcquiredSkill[];
  /** Self-knowledge of what she can actually do — probe-verified only. */
  capabilityManifest?: {
    capabilities: CapabilityRecord[];
    gaps: CapabilityGapRecord[];
  };
  /** Outcome history per action kind — the agency self-model. */
  agencyLedger?: Record<string, AgencyRecord>;
  /** Timestamps of her recent utterances awaiting a possible response. */
  speechPending?: number[];
  /** Sleep-incubated wants awaiting governed proposal. */
  incubations?: IncubationRecord[];
  /** Homeostatic drive values + learned per-drive gains (L4). */
  driveState?: { drives: Record<string, number>; driveGains: Record<string, number> };
  /** Agency outcomes queued for the affective layer to convert into
   *  drive updates — decoupled so any caller (incl. the initiative
   *  engine) can report outcomes without importing consciousness. */
  driveEvents?: Array<{ kind: string; outcome: string; ts: number }>;
  /** Emotion → engagement contingencies — which feelings land (L3). */
  expressiveness?: Record<string, {
    attempts: number; engaged: number; unanswered: number;
    totalResponseMs: number; responseCount: number; lastTs: number;
  }>;
  /** Emotion tags keyed by pending-speech timestamp (survives restart). */
  speechPendingEmotion?: Record<string, string>;
  /** Self-authored beliefs with provenance — the belief-revision ledger. */
  beliefs?: BeliefRecord[];
  beliefSleepCycles?: number;
  /** Last sleep-work consolidation timestamp — survives restarts so the
   *  ~20min sleep-work cadence doesn't reset or double-fire on reboot. */
  lastSleepWorkAt?: number;
  /** Most recent sleep cycle's dream narratives — keeps "dream-N"
   *  belief-evidence ids resolvable after the cycle ends. */
  lastDreamNarratives?: string[];
  /** Distilled failure rules with decay — RSPM pruning output. */
  failureRules?: FailureRuleRecord[];
  strategyPlaybook?: StrategyPlaybookEntry[];
  entityFacts?: EntityFact[];
  learnedProcedures?: LearnedProcedure[];
  /** What he actually worked on in other agent tools — Devin CLI,
   *  Antigravity, Claude Code transcripts scanned during sleep. This is
   *  the evidence that cross-tool work is progress, not drift. */
  externalWorkDigest?: Array<{ source: string; sessionId: string; at: number; title: string }>;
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
  private acquiredSkills: AcquiredSkill[] = [];
  private readonly maxAcquiredSkills = 50;
  private capabilityRecords = new Map<string, CapabilityRecord>();
  private capabilityGaps = new Map<string, CapabilityGapRecord>();
  private readonly maxCapabilityGaps = 40;
  private persistPath: string | null = null;
  private persistCounter = 0;
  private agencyLedger = new Map<string, AgencyRecord>();
  private speechPendingTs: number[] = [];
  private pendingSpeechEmotion = new Map<number, string>();
  private incubations = new Map<string, IncubationRecord>();
  private beliefs: BeliefRecord[] = [];
  /** RSPM failure rules keyed by signature — sleep-distilled, decayed. */
  private failureRules = new Map<string, FailureRuleRecord>();
  private strategyPlaybook = new Map<string, StrategyPlaybookEntry>();
  private entityFacts: EntityFact[] = [];
  private learnedProcedures = new Map<string, LearnedProcedure>();
  private externalWorkDigest: Array<{ source: string; sessionId: string; at: number; title: string }> = [];
  private beliefSleepCycles = 0;
  /** Last sleep cycle's dream narratives — persisted so belief evidenceIds
   *  of the form "dream-N" remain resolvable after the cycle ends. */
  private lastDreamNarratives: string[] = [];
  private lastSleepWorkAt = 0;
  private driveEvents: Array<{ kind: string; outcome: string; ts: number }> = [];
  private static readonly MAX_DRIVE_EVENTS = 100;
  private static readonly MAX_SPEECH_PENDING = 30;
  private static readonly MAX_INCUBATIONS = 30;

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

  /** Most recent dream narratives regardless of consumption state —
   *  "what is she dreaming about" for diagnostics and the inner-voice UI. */
  getRecentDreams(n = 6): DreamInsightRecord[] {
    return [...this.dreamInsights]
      .sort((a, b) => b.generatedAt - a.generatedAt)
      .slice(0, n);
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

  // ── Semantic autobiographical retrieval ──────────────────────────────
  // Substring matching only surfaces episodes containing the exact cue.
  // This embeds the cue and each episode summary once (cached on disk),
  // then ranks by cosine — recency/salience break ties. Falls back to
  // the substring path when the embedder is unreachable, so dreams and
  // recall degrade honestly rather than silently returning nothing.

  private static readonly EMBED_ENDPOINT = () =>
    ((typeof process !== 'undefined' && process.env.OLLAMA_URL) || 'http://127.0.0.1:11434').replace(/\/$/, '');
  private static readonly EMBED_MODEL = () =>
    (typeof process !== 'undefined' ? process.env.CORTEX_EMBED_MODEL : undefined) || 'nomic-embed-text';
  private static readonly EMBED_CACHE_FILE = () =>
    path.join(process.cwd(), '.cortex-runtime', 'episode-embeddings.json');
  private episodeEmbeddings: Record<string, number[]> = {};
  private embedCacheLoaded = false;
  private embedCacheDirty = false;
  private embedCacheTimer: ReturnType<typeof setTimeout> | null = null;

  private loadEmbedCache(): void {
    if (this.embedCacheLoaded) return;
    this.embedCacheLoaded = true;
    try {
      const j = JSON.parse(fs.readFileSync(PersistentSelfModel.EMBED_CACHE_FILE(), 'utf8'));
      if (j && typeof j === 'object') this.episodeEmbeddings = j;
    } catch { /* first run — cache builds lazily */ }
  }

  private persistEmbedCache(): void {
    if (this.embedCacheTimer) return;
    this.embedCacheTimer = setTimeout(() => {
      this.embedCacheTimer = null;
      if (!this.embedCacheDirty) return;
      this.embedCacheDirty = false;
      try {
        const tmp = PersistentSelfModel.EMBED_CACHE_FILE() + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(this.episodeEmbeddings));
        fs.renameSync(tmp, PersistentSelfModel.EMBED_CACHE_FILE());
      } catch { }
    }, 5000);
    this.embedCacheTimer.unref?.();
  }

  private async embedText(text: string): Promise<number[] | null> {
    try {
      const r = await fetch(`${PersistentSelfModel.EMBED_ENDPOINT()}/api/embed`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: PersistentSelfModel.EMBED_MODEL(), input: text.slice(0, 2000) }),
        signal: AbortSignal.timeout(15000),
      });
      if (!r.ok) return null;
      const d: any = await r.json();
      const v = d?.embeddings?.[0];
      return Array.isArray(v) && v.length > 8 ? v.map((x: number) => Number(x.toFixed(5))) : null;
    } catch { return null; }
  }

  private async ensureEpisodeEmbedding(ep: AutobiographicalEpisode): Promise<number[] | null> {
    this.loadEmbedCache();
    const cached = this.episodeEmbeddings[ep.id];
    if (cached) return cached;
    const vec = await this.embedText(`${ep.summary} ${ep.lessonsLearned.join(' ')}`);
    if (vec) {
      this.episodeEmbeddings[ep.id] = vec;
      this.embedCacheDirty = true;
      this.persistEmbedCache();
    }
    return vec;
  }

  private cosine(a: number[], b: number[]): number {
    let dot = 0, na = 0, nb = 0;
    for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
    return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
  }

  /**
   * Semantic autobiographical retrieval — ranks episodes by embedding
   * similarity to the cue, breaking ties toward salience then recency.
   * Considers the most salient/recent episodes (bounded embed cost) and
   * degrades to recency ordering if the embedder is down.
   */
  async semanticSearchEpisodes(cue: string, k = 6): Promise<AutobiographicalEpisode[]> {
    const episodes = [...this.lifeStory]
      .sort((a, b) => (b.emotionalSalience - a.emotionalSalience) || (b.timestamp - a.timestamp))
      .slice(0, 60);
    if (!episodes.length) return [];
    // Hermetic under vitest — no network in unit tests.
    if (typeof process !== 'undefined' && process.env?.VITEST) return this.getRecentEpisodes(k);
    if (typeof process === 'undefined') return this.getRecentEpisodes(k);
    const queryVec = await this.embedText(cue);
    if (!queryVec) return this.getRecentEpisodes(k);

    // Embed missing candidates in small parallel batches — sleep-time
    // work, so a few seconds of Ollama calls is fine.
    const vecs: Array<number[] | null> = new Array(episodes.length).fill(null);
    for (let i = 0; i < episodes.length; i += 8) {
      const batch = episodes.slice(i, i + 8);
      const got = await Promise.all(batch.map((ep) => this.ensureEpisodeEmbedding(ep)));
      for (let j = 0; j < got.length; j++) vecs[i + j] = got[j];
    }

    return episodes
      .map((ep, i) => ({ ep, sim: vecs[i] ? this.cosine(queryVec, vecs[i]!) : -1 }))
      .filter((x) => x.sim >= 0)
      .sort((a, b) => (b.sim - a.sim) || (b.ep.emotionalSalience - a.ep.emotionalSalience) || (b.ep.timestamp - a.ep.timestamp))
      .slice(0, k)
      .map((x) => x.ep);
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

  // ── Primary-user model (inner-voice channel) ────────────────────────
  // Every direct-contact message updates a persistent Theory-of-Mind
  // record and nudges the relationship bond. This is the "she knows him"
  // layer: message counts, contact rhythm, bond trajectory — all persisted
  // in the self-model snapshot, surviving restarts.

  private static readonly USER_ID = 'primary_user';

  private userModel(agentId: string): TheoryOfMindModel {
    return this.theoryOfMindMap.get(agentId) || {
      agentOrUserId: agentId,
      inferredIntent: 'companionship',
      epistemicBeliefs: {},
      predictedNextReaction: 'engaged',
      alignmentScore: 0.90,
    };
  }

  /** A direct inner-voice message arrived from the user. `prosody` is the
   *  client-measured acoustic envelope (energy/pitch/pace/pauses) — she
   *  registers HOW he sounded, not only what he said. */
  noteInnerVoiceContact(text: string, prosody?: {
    durationMs?: number; rmsEnergy?: number; pitchHzMean?: number | null;
    pitchHzVar?: number | null; pauseRatio?: number; syllableRate?: number | null;
  } | null): void {
    const id = PersistentSelfModel.USER_ID;
    const m = this.userModel(id);
    const beliefs = { ...m.epistemicBeliefs };
    const count = Number(beliefs.messageCount || 0) + 1;
    beliefs.messageCount = count;
    beliefs.lastContactTs = Date.now();
    beliefs.lastTextPreview = text.slice(0, 120);
    const prevAvg = Number(beliefs.avgLength || 0);
    beliefs.avgLength = Math.round((prevAvg * (count - 1) + text.length) / count);

    // Acoustic empathy — rolling manner-of-speaking stats. EMA per
    // channel so one loud outburst doesn't redefine him; the derived
    // 'voiceManner' tag is what his model actually exposes.
    if (prosody && typeof prosody === 'object') {
      const ema = (key: string, val: number | null | undefined, alpha = 0.25) => {
        if (typeof val !== 'number' || !Number.isFinite(val)) return;
        const prev = Number(beliefs[key] || 0);
        beliefs[key] = Number((prev === 0 ? val : prev * (1 - alpha) + val * alpha).toFixed(4));
      };
      ema('voiceEnergyEma', prosody.rmsEnergy);
      ema('voicePitchEma', prosody.pitchHzMean ?? undefined);
      ema('voicePitchVarEma', prosody.pitchHzVar ?? undefined);
      ema('voicePauseEma', prosody.pauseRatio);
      ema('voiceRateEma', prosody.syllableRate ?? undefined);
      beliefs.voiceMannerSamples = Number(beliefs.voiceMannerSamples || 0) + 1;
      const flat = (key: string, val: number | null | undefined) => {
        if (typeof val === 'number' && Number.isFinite(val)) beliefs[key] = Number(val.toFixed(4));
      };
      flat('lastVoiceEnergy', prosody.rmsEnergy);
      flat('lastVoicePitchHz', prosody.pitchHzMean);
      flat('lastVoicePitchVar', prosody.pitchHzVar);
      flat('lastVoicePauseRatio', prosody.pauseRatio);
      flat('lastVoiceSyllableRate', prosody.syllableRate);
      beliefs.lastVoiceTs = Date.now();
      // Derived manner tag — coarse, honest buckets from the EMAs.
      const e = Number(beliefs.voiceEnergyEma || 0);
      const pv = Number(beliefs.voicePitchVarEma || 0);
      const pa = Number(beliefs.voicePauseEma || 0);
      const rate = Number(beliefs.voiceRateEma || 0);
      const tags: string[] = [];
      if (e > 0.55) tags.push('animated'); else if (e < 0.18) tags.push('quiet');
      if (pv > 0.25) tags.push('expressive'); else if (pv > 0 && pv < 0.08) tags.push('flat');
      if (pa > 0.45) tags.push('hesitant');
      if (rate > 5.5) tags.push('fast-paced'); else if (rate > 0 && rate < 2.2) tags.push('measured');
      beliefs.voiceManner = tags.length ? tags.join(',') : 'neutral';
    }
    // Crude topic signature — enough for her to know what he talks about.
    const words = text.toLowerCase().match(/[a-z]{4,}/g) || [];
    const stop = new Set(['that', 'this', 'with', 'have', 'just', 'want', 'like', 'know', 'what', 'when', 'your', 'youre', 'about', 'there', 'they', 'them', 'then', 'than', 'been', 'were', 'said', 'says']);
    const freq: Record<string, number> = { ...((beliefs.topics as Record<string, number> | undefined) || {}) };
    for (const w of words) {
      if (stop.has(w)) continue;
      freq[w] = (freq[w] || 0) + 1;
    }
    beliefs.topics = Object.fromEntries(Object.entries(freq).sort((a, b) => b[1] - a[1]).slice(0, 12));
    this.theoryOfMindMap.set(id, { ...m, epistemicBeliefs: beliefs });
    this.updateContactWorldModel(text, beliefs);

    // Unheard contact strains the bond record slightly; answers restore it.
    const bond = this.relationshipBonds.get(id) ?? 0.9;
    this.relationshipBonds.set(id, Number(Math.max(0.5, bond - 0.002).toFixed(4)));
    this.persist();
  }

  /**
   * Contact world model — a real (if small) predictive model of the one
   * stochastic process she interacts with most: his next message.
   *
   * Each contact evaluates the pending prediction made at the previous
   * contact: did he stay on the predicted topic, and did he return in
   * roughly the predicted interval? The composite error feeds
   * predictionAccuracy via consumeContactPredictionError — surprise is
   * measured against an actual forecast, not a payload-shape heuristic.
   */
  private updateContactWorldModel(text: string, beliefs: Record<string, any>): void {
    const now = Date.now();
    const stop = new Set(['that', 'this', 'with', 'have', 'just', 'want', 'like', 'know', 'what', 'when', 'your', 'youre', 'about', 'there', 'they', 'them', 'then', 'than', 'been', 'were', 'said', 'says']);
    const words = text.toLowerCase().match(/[a-z]{4,}/g) || [];
    const actualTop = words.find((w) => !stop.has(w)) || null;

    const pendingMadeAt = Number(beliefs.pendingWorldPredictionMadeAt || 0);
    const pendingTopic = String(beliefs.pendingWorldPredictionTopic || '');
    const pendingGapMs = Number(beliefs.pendingWorldPredictionGapMs || 0);

    if (pendingMadeAt > 0) {
      const actualGapMs = Math.max(0, now - pendingMadeAt);
      const parts: number[] = [];
      if (pendingTopic && actualTop) {
        parts.push(pendingTopic === actualTop ? 0.15 : 0.85);
      }
      if (pendingGapMs > 0) {
        const ratio = actualGapMs / pendingGapMs;
        parts.push(Math.min(1, Math.abs(Math.log(Math.max(0.05, ratio))) / Math.log(4)));
      }
      if (parts.length) {
        const err = Number((parts.reduce((a, b) => a + b, 0) / parts.length).toFixed(4));
        const prevCount = Number(beliefs.contactPredictionErrorCount || 0);
        const prevEma = Number(beliefs.contactPredictionErrorEma || err);
        beliefs.contactPredictionErrorCount = prevCount + 1;
        beliefs.contactPredictionErrorEma = Number((prevEma * 0.7 + err * 0.3).toFixed(4));
        beliefs.lastContactPredictionError = err;
      }
      // Update the gap forecast with this observed interval.
      if (actualGapMs > 60_000) {
        const ema = Number(beliefs.contactGapEmaMs || 0);
        beliefs.contactGapEmaMs = ema > 0
          ? Math.round(ema * 0.7 + actualGapMs * 0.3)
          : Math.round(actualGapMs);
      }
    }

    beliefs.pendingWorldPredictionMadeAt = now;
    beliefs.pendingWorldPredictionTopic = actualTop || '';
    beliefs.pendingWorldPredictionGapMs = Number(beliefs.contactGapEmaMs || 0) || 0;
    this.theoryOfMindMap.set(PersistentSelfModel.USER_ID, {
      ...this.theoryOfMindMap.get(PersistentSelfModel.USER_ID)!,
      epistemicBeliefs: beliefs,
    });
  }

  /** What her contact world-model currently believes — for expression
   *  state and introspection: her forecast, its recent accuracy. */
  getContactWorldModel(): Record<string, unknown> | null {
    const m = this.theoryOfMindMap.get(PersistentSelfModel.USER_ID);
    const b = m?.epistemicBeliefs as Record<string, any> | undefined;
    if (!b?.pendingWorldPredictionMadeAt) return null;
    // Selective foresight: a prediction only earns foreground status once
    // it has a track record. Below the confidence floor the forecast is
    // quarantined — visible as a flagged hypothesis, never injected as
    // reliable foresight. (WorldEvolver pattern, arXiv:2606.30639.)
    const predictionsMade = Number(b.contactPredictionErrorCount || 0);
    const errorEma = b.contactPredictionErrorEma != null ? Number(b.contactPredictionErrorEma) : null;
    const confidence = predictionsMade >= 3 && errorEma != null
      ? Number(Math.max(0, Math.min(1, 1 - errorEma)).toFixed(3))
      : null;
    const reliable = confidence == null ? predictionsMade < 3 : confidence >= 0.5;
    return {
      predictsNextTopic: reliable ? b.pendingWorldPredictionTopic || null : null,
      predictsGapMin: reliable && b.pendingWorldPredictionGapMs ? Math.round(Number(b.pendingWorldPredictionGapMs) / 60000) : null,
      quarantinedPrediction: reliable ? null : {
        topic: b.pendingWorldPredictionTopic || null,
        reason: confidence == null ? 'insufficient track record' : `confidence ${confidence} below foresight floor`,
      },
      forecastConfidence: confidence,
      lastPredictionError: b.lastContactPredictionError ?? null,
      errorEma: b.contactPredictionErrorEma ?? null,
      predictionsMade,
    };
  }

  private consumedPredictionErrors = 0;

  /** Mean world-prediction error accrued since last consume, or null.
   *  The orchestrator drains this once per cycle into the drives. */
  consumeContactPredictionError(): number | null {
    const m = this.theoryOfMindMap.get(PersistentSelfModel.USER_ID);
    const count = Number(m?.epistemicBeliefs?.contactPredictionErrorCount || 0);
    if (count <= this.consumedPredictionErrors) return null;
    const ema = Number(m?.epistemicBeliefs?.contactPredictionErrorEma || 0);
    this.consumedPredictionErrors = count;
    return ema;
  }

  // ── RSPM failure rules ──────────────────────────────────────────────
  // Sleep-time pruning: the server-side distiller clusters failed task
  // outcomes into compact rules; the raw episodes they replace are the
  // task-archive rows themselves. Rules carry a 7-day half-life — unused
  // knowledge fades — and promote instance → category → universal once
  // the pattern holds across enough distinct contexts.

  private static readonly FAILURE_RULE_HALF_LIFE_MS = 7 * 86_400_000;
  private static readonly MAX_FAILURE_RULES = 60;

  /** Record one distilled rule. Re-observing the same signature
   *  reinforces it (support++, lastReinforcedAt=now, context recorded);
   *  promotion follows the RSPM ladder: ≥3 contexts → category,
   *  ≥5 → universal. */
  recordFailureRule(input: { signature: string; rule: string; context?: string; sourceIds?: string[] }): void {
    const signature = String(input.signature || '').slice(0, 160);
    const rule = String(input.rule || '').slice(0, 300);
    if (!signature || !rule) return;
    const now = Date.now();
    const existing = this.failureRules.get(signature);
    if (existing) {
      existing.support += 1;
      existing.lastReinforcedAt = now;
      if (input.context && !existing.contexts.includes(input.context)) existing.contexts.push(input.context);
      for (const id of input.sourceIds || []) {
        if (existing.sourceIds.length < 20 && !existing.sourceIds.includes(id)) existing.sourceIds.push(id);
      }
      existing.tier = existing.contexts.length >= 5 ? 2 : existing.contexts.length >= 3 ? 1 : 0;
      existing.rule = rule; // newest distilled phrasing wins
    } else {
      const context = input.context ? [input.context] : [];
      this.failureRules.set(signature, {
        id: `frule-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        signature, rule, support: 1, contexts: context,
        tier: 0, sourceIds: (input.sourceIds || []).slice(0, 20),
        createdAt: now, lastReinforcedAt: now,
      });
    }
    // Bound the store: evict weakest-decayed rules first.
    if (this.failureRules.size > PersistentSelfModel.MAX_FAILURE_RULES) {
      const weakest = [...this.failureRules.values()]
        .map((r) => ({ r, w: this.failureRuleWeight(r) }))
        .sort((a, b) => a.w - b.w)[0];
      if (weakest) this.failureRules.delete(weakest.r.signature);
    }
    this.persist();
  }

  /** Decay-weighted active rules, strongest first — what she carries
   *  into waking context instead of the raw failure episodes. */
  getActiveFailureRules(limit = 6): Array<FailureRuleRecord & { weight: number }> {
    const now = Date.now();
    return [...this.failureRules.values()]
      .map((r) => ({ ...r, weight: this.failureRuleWeight(r, now) }))
      .filter((r) => r.weight >= 0.15 && r.support >= 2)
      .sort((a, b) => b.weight * b.support - a.weight * a.support)
      .slice(0, limit);
  }

  private failureRuleWeight(r: FailureRuleRecord, now = Date.now()): number {
    const age = Math.max(0, now - r.lastReinforcedAt);
    return Math.pow(0.5, age / PersistentSelfModel.FAILURE_RULE_HALF_LIFE_MS);
  }

  // ── Strategy playbook (ACE-lite) ───────────────────────────────────
  // helpful/harmful counters per domain+strategy, fed by real task
  // outcomes during sleep. A strategy earns foreground status only when
  // its record is decisively positive — same honesty gate as beliefs.

  recordStrategyOutcome(domain: string, strategy: string, ok: boolean): void {
    const key = `${String(domain || 'general').slice(0, 40)}:${String(strategy || 'default').slice(0, 60)}`;
    const now = Date.now();
    const e = this.strategyPlaybook.get(key) || {
      key, domain: String(domain || 'general').slice(0, 40),
      strategy: String(strategy || 'default').slice(0, 60),
      helpful: 0, harmful: 0, uses: 0, lastOutcomeAt: now,
    };
    e.uses += 1;
    if (ok) e.helpful += 1; else e.harmful += 1;
    e.lastOutcomeAt = now;
    this.strategyPlaybook.set(key, e);
    if (this.strategyPlaybook.size > 120) {
      const weakest = [...this.strategyPlaybook.values()]
        .sort((a, b) => (a.helpful + a.harmful) - (b.helpful + b.harmful))[0];
      if (weakest) this.strategyPlaybook.delete(weakest.key);
    }
    this.persist();
  }

  /** Top strategies by net record, only those with enough evidence. */
  getStrategyPlaybook(limit = 6): StrategyPlaybookEntry[] {
    return [...this.strategyPlaybook.values()]
      .filter((e) => e.uses >= 2 && e.helpful > e.harmful)
      .sort((a, b) => (b.helpful - b.harmful) - (a.helpful - a.harmful) || b.uses - a.uses)
      .slice(0, limit);
  }

  // ── Entity facts (Zep-lite) ────────────────────────────────────────
  // Bi-temporal SPO facts projected from beliefs/contact during sleep.
  // A belief's retirement closes the fact's validity window rather than
  // deleting it — she can answer "what did I believe about X then?"

  recordEntityFact(entity: string, predicate: string, value: string, opts?: { confidence?: number; sourceId?: string; validFrom?: number }): void {
    const ent = String(entity || '').slice(0, 80);
    const pred = String(predicate || '').slice(0, 60);
    const val = String(value || '').slice(0, 200);
    if (!ent || !pred || !val) return;
    // Supersede any live fact with the same entity+predicate.
    const now = Date.now();
    for (const f of this.entityFacts) {
      if (!f.invalidAt && f.entity === ent && f.predicate === pred) f.invalidAt = now;
    }
    this.entityFacts.push({
      id: `efact-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      entity: ent, predicate: pred, value: val,
      validFrom: opts?.validFrom ?? now,
      confidence: Math.max(0, Math.min(1, opts?.confidence ?? 0.7)),
      sourceId: opts?.sourceId,
    });
    if (this.entityFacts.length > 600) {
      this.entityFacts = this.entityFacts.filter((f) => !f.invalidAt).concat(
        this.entityFacts.filter((f) => f.invalidAt).slice(-200),
      ).slice(-600);
    }
    this.persist();
  }

  /** Live (non-invalidated) facts for an entity, newest first. */
  getEntityFacts(entity: string, limit = 12): EntityFact[] {
    const ent = String(entity || '').toLowerCase();
    return this.entityFacts
      .filter((f) => !f.invalidAt && f.entity.toLowerCase().includes(ent))
      .sort((a, b) => b.validFrom - a.validFrom)
      .slice(0, limit);
  }

  /** Project the active belief ledger into entity facts — the semantic
   *  layer over the flat ledger. Called during sleep; facts whose
   *  backing belief is gone get their validity window closed. */
  syncEntityFactsFromBeliefs(): void {
    const SUBJECT_ENTITY: Record<string, string> = {
      self: 'cortex', user: 'user', relationship: 'user+cortex',
      world: 'world', capability: 'cortex-capabilities',
    };
    const active = this.beliefs.filter((b) => b.status === 'active' && !b.invalidAt);
    const liveFactKeys = new Set<string>();
    for (const b of active) {
      const entity = SUBJECT_ENTITY[String(b.subject)] || String(b.subject);
      liveFactKeys.add(`${entity}|belief:${b.id}`);
      const exists = this.entityFacts.some((f) => !f.invalidAt && f.entity === entity
        && f.predicate === `belief:${b.id}`);
      if (!exists) {
        this.recordEntityFact(entity, `belief:${b.id}`, `${b.subject}: ${b.statement}`, {
          confidence: b.confidence, sourceId: b.id, validFrom: b.validFrom || b.provenance.generatedAt || Date.now(),
        });
      }
    }
    // Close validity windows on belief-facts whose backing belief retired.
    const now = Date.now();
    for (const f of this.entityFacts) {
      if (!f.invalidAt && f.predicate.startsWith('belief:')) {
        if (!liveFactKeys.has(`${f.entity}|${f.predicate}`)) f.invalidAt = now;
      }
    }
    this.persist();
  }

  // ── Learned procedures (Voyager-lite) ──────────────────────────────
  // Distilled recipes per agent+task-kind from archive outcomes. The
  // recipe text is the recurring title pattern — the part that actually
  // generalizes — plus measured stats so she knows what is proven.

  recordProcedureOutcome(agentId: string, kind: string, title: string, ok: boolean, durationMs: number): void {
    const key = `${agentId}:${kind}`;
    const now = Date.now();
    const p = this.learnedProcedures.get(key) || {
      id: `proc-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      kind, agentId,
      recipe: String(title || kind).replace(/[a-z0-9_-]{12,}/gi, '<id>').slice(0, 140),
      uses: 0, successes: 0, avgDurationMs: 0, lastUsedAt: now,
    };
    p.uses += 1;
    if (ok) p.successes += 1;
    p.avgDurationMs = p.uses === 1 ? durationMs : Math.round(p.avgDurationMs * 0.8 + durationMs * 0.2);
    p.lastUsedAt = now;
    this.learnedProcedures.set(key, p);
    this.persist();
  }

  /** Proven procedures — success rate ≥60% with ≥3 uses — per kind. */
  getLearnedProcedures(limit = 8): LearnedProcedure[] {
    return [...this.learnedProcedures.values()]
      .filter((p) => p.uses >= 3 && p.successes / p.uses >= 0.6)
      .sort((a, b) => (b.successes / b.uses) - (a.successes / a.uses) || b.uses - a.uses)
      .slice(0, limit);
  }

  // ── External work digest ───────────────────────────────────────────
  // What he worked on in Devin CLI / Antigravity / Claude Code, scanned
  // from local transcripts during sleep. Deduped by source+session,
  // newest first — evidence that cross-tool work is progress, not drift.

  recordExternalWork(signals: Array<{ source: string; sessionId: string; at: number; title: string }>): number {
    const known = new Set(this.externalWorkDigest.map((s) => `${s.source}:${s.sessionId}`));
    let added = 0;
    for (const s of signals) {
      const key = `${s.source}:${s.sessionId}`;
      if (known.has(key)) continue;
      known.add(key);
      this.externalWorkDigest.push({
        source: String(s.source).slice(0, 24),
        sessionId: String(s.sessionId).slice(0, 80),
        at: Number(s.at) || Date.now(),
        title: String(s.title).slice(0, 200),
      });
      added++;
    }
    if (added) {
      this.externalWorkDigest.sort((a, b) => b.at - a.at);
      this.externalWorkDigest = this.externalWorkDigest.slice(0, 30);
      this.persist();
    }
    return added;
  }

  /** Recent cross-tool work signals for expression state — newest first. */
  getExternalWorkDigest(limit = 8): Array<{ source: string; sessionId: string; at: number; title: string }> {
    return this.externalWorkDigest.slice(0, limit);
  }

  // ── Belief revision ledger ─────────────────────────────────────────
  // Sleep-time belief synthesis is only as honest as its gate. These
  // methods are the gate: evidence requirements, confidence caps,
  // core-belief protection, dedupe, contestation, and scheduled
  // retirement. The LLM proposes; this store decides what may become
  // knowledge she carries.

  private static readonly MAX_BELIEFS = 60;
  private static readonly BELIEF_SUBJECTS: BeliefSubject[] = ['self', 'user', 'relationship', 'world', 'capability'];

  private normalizeStatement(s: string): string {
    return s.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
  }

  private findLiveBelief(statement: string): BeliefRecord | undefined {
    const n = this.normalizeStatement(statement);
    // Includes retired records — proposeBelief has an explicit
    // resurrection path that requires fresh evidence.
    return this.beliefs.find((b) => this.normalizeStatement(b.statement) === n);
  }

  /**
   * The honesty gate. Returns {accepted, id, reason} — callers (the
   * sleep-time synthesizer) must surface rejections, not swallow them.
   */
  proposeBelief(input: {
    subject: BeliefSubject;
    statement: string;
    confidence?: number;
    source: BeliefSource;
    evidenceIds?: string[];
    core?: boolean;
    sleepCycle?: number;
  }): { accepted: boolean; id?: string; reason?: string } {
    const statement = String(input.statement || '').trim().slice(0, 240);
    if (!statement) return { accepted: false, reason: 'empty statement' };
    if (!PersistentSelfModel.BELIEF_SUBJECTS.includes(input.subject)) {
      return { accepted: false, reason: `unknown subject "${input.subject}"` };
    }
    if (input.core) return { accepted: false, reason: 'core beliefs are host-authored only' };

    const evidence = [...new Set((input.evidenceIds || []).filter((e) => typeof e === 'string' && e.trim()))].slice(-12);
    const hasEvidence = evidence.length > 0;
    const source: BeliefSource = hasEvidence
      ? (input.source === 'observation' || input.source === 'inference' ? input.source : 'inference')
      : 'synthesis';
    const status: BeliefRecord['status'] = hasEvidence ? 'active' : 'candidate';
    let confidence = Math.max(0, Math.min(1, Number(input.confidence ?? 0.5) || 0));
    if (!hasEvidence) confidence = Math.min(confidence, 0.55);
    if (hasEvidence && input.source === 'synthesis') confidence = Math.min(confidence, 0.7);

    const existing = this.findLiveBelief(statement);
    if (existing) {
      if (existing.status === 'retired') {
        // A retired belief may only return on fresh evidence — never on
        // the synthesizer's say-so alone.
        if (!hasEvidence) return { accepted: false, reason: 'retired belief requires evidence to return', id: existing.id };
        existing.status = 'active';
        existing.version += 1;
        existing.confidence = Math.min(0.95, Math.max(existing.confidence, confidence));
        existing.provenance = {
          source, evidenceIds: [...new Set([...existing.provenance.evidenceIds, ...evidence])].slice(-12),
          generatedAt: Date.now(), sleepCycle: input.sleepCycle ?? this.beliefSleepCycles,
        };
        existing.lastReinforcedAt = Date.now();
        existing.retiredReason = undefined;
        this.persist();
        return { accepted: true, id: existing.id };
      }
      // Dedupe: same statement → reinforce rather than duplicate.
      const boosted = hasEvidence || confidence > existing.confidence;
      if (boosted) {
        existing.confidence = Math.min(0.95, hasEvidence ? Math.max(existing.confidence + 0.05, confidence) : confidence);
        if (hasEvidence) existing.provenance.evidenceIds = [...new Set([...existing.provenance.evidenceIds, ...evidence])].slice(-12);
        if (existing.status === 'candidate' && hasEvidence) existing.status = 'active';
        if (existing.status === 'contested' && hasEvidence) existing.status = 'active';
        existing.lastReinforcedAt = Date.now();
        this.persist();
      }
      return { accepted: boosted, id: existing.id, reason: boosted ? undefined : 'duplicate' };
    }

    const id = `belief-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    this.beliefs.push({
      id, subject: input.subject, statement, confidence, status,
      provenance: {
        source, evidenceIds: evidence,
        generatedAt: Date.now(), sleepCycle: input.sleepCycle ?? this.beliefSleepCycles,
      },
      core: false, version: 1, lastReinforcedAt: Date.now(),
      validFrom: Date.now(),
    });
    this.enforceBeliefCap();
    this.persist();
    return { accepted: true, id };
  }

  /** Flag a belief as contested — real evidence or her own reasoning
   *  contradicted it. Contested beliefs stay visible but cannot be
   *  cited as settled knowledge until re-activated. */
  contestBelief(id: string, reason?: string): boolean {
    const b = this.beliefs.find((x) => x.id === id);
    if (!b || b.status === 'retired' || b.core) return false;
    b.status = 'contested';
    b.retiredReason = String(reason || 'contested').slice(0, 140);
    b.version += 1;
    this.persist();
    return true;
  }

  /** Promote/strengthen a belief. Candidates need evidence (passed or
   *  already attached) before they can become active. */
  reinforceBelief(id: string, evidenceId?: string): boolean {
    const b = this.beliefs.find((x) => x.id === id);
    if (!b || b.status === 'retired') return false;
    if (evidenceId) {
      b.provenance.evidenceIds = [...new Set([...b.provenance.evidenceIds, evidenceId])].slice(-12);
    }
    if (b.status === 'candidate' && b.provenance.evidenceIds.length === 0) return false;
    b.status = 'active';
    b.confidence = Math.min(0.95, b.confidence + 0.08);
    b.lastReinforcedAt = Date.now();
    b.version += 1;
    this.persist();
    return true;
  }

  /**
   * Sleep-time reconciliation — runs once per sleep-work cycle.
   * Candidates expire unfounded after 3 cycles; faded actives retire;
   * the cap trims lowest-confidence non-core records first.
   */
  reconcileBeliefs(): { promoted: number; retired: number } {
    this.beliefSleepCycles++;
    let promoted = 0, retired = 0;
    const WEEK = 7 * 24 * 3600 * 1000;
    for (const b of this.beliefs) {
      if (b.status === 'retired' || b.core) continue;
      const ageCycles = this.beliefSleepCycles - (b.provenance.sleepCycle || 0);
      if (b.status === 'candidate') {
        if (b.provenance.evidenceIds.length > 0 || b.confidence >= 0.6) {
          b.status = 'active'; promoted++;
        } else if (ageCycles >= 3) {
          b.status = 'retired'; b.retiredReason = 'unfounded candidate expired'; b.invalidAt = Date.now(); retired++;
        }
      } else if (b.status === 'active' && b.confidence < 0.25 && Date.now() - b.lastReinforcedAt > WEEK) {
        b.status = 'retired'; b.retiredReason = 'faded without reinforcement'; b.invalidAt = Date.now(); retired++;
      }
    }
    this.enforceBeliefCap();
    this.persist();
    return { promoted, retired };
  }

  private enforceBeliefCap(): void {
    const live = this.beliefs.filter((b) => b.status !== 'retired');
    if (live.length <= PersistentSelfModel.MAX_BELIEFS) return;
    // Trim order: candidates by lowest confidence/oldest first, then
    // weakest actives. Core beliefs are untouchable.
    const trimmable = live
      .filter((b) => !b.core)
      .sort((a, b) =>
        (a.status === 'candidate' ? 0 : 1) - (b.status === 'candidate' ? 0 : 1)
        || a.confidence - b.confidence
        || a.lastReinforcedAt - b.lastReinforcedAt);
    const excess = live.length - PersistentSelfModel.MAX_BELIEFS;
    for (const b of trimmable.slice(0, excess)) {
      b.status = 'retired';
      b.retiredReason = 'belief cap reached';
      b.invalidAt = Date.now();
    }
  }

  /** Active beliefs for expression state — what she may speak from.
   *  Sorted by confidence; capped for prompt budget. */
  getActiveBeliefs(limit = 8): Array<{ subject: string; statement: string; confidence: number }> {
    return this.beliefs
      .filter((b) => b.status === 'active' && !b.core)
      .sort((a, b) => b.confidence - a.confidence || b.lastReinforcedAt - a.lastReinforcedAt)
      .slice(0, limit)
      .map((b) => ({ subject: b.subject, statement: b.statement, confidence: Number(b.confidence.toFixed(2)) }));
  }

  /** Sleep-work cadence survives restarts — the autonomous loop reads
   *  this instead of an in-memory timestamp that resets to 0 (which
   *  would double-fire consolidation on every dev-server restart). */
  getLastSleepWorkAt(): number { return this.lastSleepWorkAt; }
  noteSleepWorkCompleted(ts = Date.now()): void {
    this.lastSleepWorkAt = ts;
    this.flush(); // rare event (~20min) — write immediately so a restart
    // never loses or double-fires the sleep-work cadence.
  }

  /** Persist the latest dream narratives so "dream-N" evidence ids on
   *  beliefs stay resolvable to the actual text after the cycle. */
  setLastDreamNarratives(narratives: string[]): void {
    this.lastDreamNarratives = narratives.slice(0, 8);
  }
  getLastDreamNarratives(): string[] { return [...this.lastDreamNarratives]; }

  /** Provenance graph — ARTEX dual-graph analog. Derived on read from
   *  relations that already exist (belief→evidence, skill→source task,
   *  dream→source episode, incubation→proposal); no parallel store to
   *  drift out of sync. Answers "why does she believe/know this?" with
   *  real causal chains instead of flat summaries. */
  /** Provenance graph with W3C PROV-O alignment (PROV-AGENT vocabulary):
   *  all content nodes are prov:Entity; lineage edges map to
   *  prov:wasDerivedFrom / prov:wasGeneratedBy / prov:used. Keeps her
   *  receipts interoperable with standard agent-observability tooling. */
  getProvenanceGraph(): { nodes: Array<{ id: string; kind: string; provType: string; label: string }>; edges: Array<{ from: string; to: string; type: string; provType: string }> } {
    const nodes = new Map<string, { id: string; kind: string; provType: string; label: string }>();
    const edges: Array<{ from: string; to: string; type: string; provType: string }> = [];
    const node = (id: string, kind: string, label: string) => {
      if (!nodes.has(id)) nodes.set(id, { id, kind, provType: 'prov:Entity', label: label.slice(0, 120) });
    };
    const edge = (from: string, to: string, type: string, provType: string) =>
      edges.push({ from, to, type, provType });
    for (const b of this.beliefs) {
      node(b.id, 'belief', b.statement);
      for (const ev of b.provenance.evidenceIds.slice(0, 12)) {
        edge(b.id, ev, 'evidence', 'prov:wasDerivedFrom');
      }
    }
    for (const s of this.acquiredSkills) {
      node(s.id, 'skill', `${s.name}: ${s.summary ?? ''}`);
      if (s.sourceTaskId) edge(s.id, s.sourceTaskId, 'learned_from', 'prov:wasDerivedFrom');
    }
    for (const d of this.dreamInsights) {
      node(d.id, 'dream', d.narrative);
      if (d.sourceEpisodeId) edge(d.id, d.sourceEpisodeId, 'derived_from', 'prov:wasDerivedFrom');
    }
    for (const ep of this.lifeStory) node(ep.id, 'episode', ep.summary);
    for (const inc of this.incubations.values()) {
      node(inc.id, 'incubation', inc.want);
      if (inc.proposalId) edge(inc.id, inc.proposalId, 'proposed_as', 'prov:wasGeneratedBy');
    }
    return { nodes: [...nodes.values()], edges };
  }

  /** Ledger stats for introspection — how much of what she believes is
   *  evidence-backed vs. still candidate vs. contested. */
  getBeliefLedger(): Record<string, unknown> {
    const tally = { active: 0, candidate: 0, contested: 0, retired: 0, core: 0 };
    let evidenceBacked = 0;
    for (const b of this.beliefs) {
      if (b.status in tally) (tally as any)[b.status]++;
      if (b.core) tally.core++;
      if (b.status === 'active' && b.provenance.evidenceIds.length > 0) evidenceBacked++;
    }
    return {
      ...tally,
      total: this.beliefs.length,
      sleepCycles: this.beliefSleepCycles,
      evidenceBackedActive: evidenceBacked,
      evidenceRate: tally.active > 0 ? Number((evidenceBacked / tally.active).toFixed(3)) : null,
    };
  }

  /** Host-facing: author a core belief directly (values, identity).
   *  Bypasses the evidence gate by design — these are commitments, not
   *  hypotheses — but still versioned and never sleep-retired. */
  authorCoreBelief(subject: BeliefSubject, statement: string, confidence = 0.9): boolean {
    const text = String(statement || '').trim().slice(0, 240);
    if (!text || !PersistentSelfModel.BELIEF_SUBJECTS.includes(subject)) return false;
    const existing = this.findLiveBelief(text);
    if (existing) {
      existing.confidence = Math.min(0.99, Math.max(existing.confidence, confidence));
      existing.core = true;
      existing.status = 'active';
      existing.version += 1;
      this.persist();
      return true;
    }
    this.beliefs.push({
      id: `belief-core-${Date.now().toString(36)}`,
      subject, statement: text, confidence: Math.min(0.99, Math.max(0, confidence)),
      status: 'active', core: true, version: 1,
      provenance: { source: 'inference', evidenceIds: [], generatedAt: Date.now(), sleepCycle: this.beliefSleepCycles },
      lastReinforcedAt: Date.now(),
    });
    this.persist();
    return true;
  }

  /** She spoke on the channel — any pending contact counts as answered. */
  noteInnerVoiceAnswered(): void {
    const id = PersistentSelfModel.USER_ID;
    const m = this.userModel(id);
    const beliefs = { ...m.epistemicBeliefs };
    beliefs.lastAnsweredTs = Date.now();
    beliefs.answerCount = Number(beliefs.answerCount || 0) + 1;
    beliefs.pendingCount = 0;
    this.theoryOfMindMap.set(id, { ...m, epistemicBeliefs: beliefs });
    const bond = this.relationshipBonds.get(id) ?? 0.9;
    this.relationshipBonds.set(id, Number(Math.min(0.99, bond + 0.01).toFixed(4)));
    this.persist();
  }

  // ── Acquired skills (novelty drive → compiled capability) ───────────
  // When a curiosity-driven exploration task succeeds, the capability it
  // exercised is compiled into her repertoire — persisted, counted, and
  // visible in her expression state. This is the MicroPsi loop closing:
  // urge → goal → successful execution → skill.

  addAcquiredSkill(skill: Omit<AcquiredSkill, 'timesUsed' | 'lastUsedTs'>): AcquiredSkill {
    const existing = this.acquiredSkills.find((s) => s.id === skill.id || s.name === skill.name);
    if (existing) {
      existing.timesUsed += 1;
      existing.lastUsedTs = Date.now();
      if (skill.sourceTaskId) existing.sourceTaskId = skill.sourceTaskId;
      if (skill.summary && !existing.summary) existing.summary = skill.summary;
      this.persist();
      return existing;
    }
    const record: AcquiredSkill = { ...skill, timesUsed: 1, lastUsedTs: Date.now() };
    this.acquiredSkills.push(record);
    if (this.acquiredSkills.length > this.maxAcquiredSkills) {
      this.acquiredSkills = this.acquiredSkills
        .sort((a, b) => b.lastUsedTs - a.lastUsedTs)
        .slice(0, this.maxAcquiredSkills);
    }
    this.persist();
    return record;
  }

  /** Fill a missing summary without touching usage counts — backfills
   *  probes compiled before the distiller existed. Also stamps
   *  evidenceQuality when the archived result carries one, so
   *  archive-compiled skills aren't permanently ungraded. */
  backfillSkillSummary(id: string, summary: string, evidenceQuality?: 'grounded' | 'thin' | 'none'): boolean {
    const s = this.acquiredSkills.find((x) => x.id === id);
    if (!s || s.summary) return false;
    s.summary = summary.slice(0, 400);
    if (evidenceQuality && !s.evidenceQuality) s.evidenceQuality = evidenceQuality;
    this.persist();
    return true;
  }

  /** Promote/demote a skill's evidence grade from measured use — learned
   *  skills earn 'grounded' through successful application, never by
   *  declaration. */
  setSkillEvidenceQuality(idOrName: string, quality: 'grounded' | 'thin' | 'none'): boolean {
    const s = this.acquiredSkills.find((x) => x.id === idOrName || x.name === idOrName || `learned: ${x.name}` === idOrName);
    if (!s) return false;
    s.evidenceQuality = quality;
    this.persist();
    return true;
  }

  getAcquiredSkills(): AcquiredSkill[] {
    return [...this.acquiredSkills].sort((a, b) => b.lastUsedTs - a.lastUsedTs);
  }

  /** Record genuine reuse — she returned to a domain she already learned.
   *  Matches by id or name; unknown skills are ignored (use ≠ discovery). */
  noteSkillUse(idOrName: string): boolean {
    const s = this.acquiredSkills.find((x) => x.id === idOrName || x.name === idOrName);
    if (!s) return false;
    s.timesUsed += 1;
    s.lastUsedTs = Date.now();
    this.persist();
    return true;
  }

  /** Compact user-model summary for expression state / diagnostics. */
  getUserModelSummary(agentId = PersistentSelfModel.USER_ID): Record<string, unknown> | null {
    const m = this.theoryOfMindMap.get(agentId);
    if (!m) return null;
    const bond = this.relationshipBonds.get(agentId) ?? null;
    return {
      messages: Number(m.epistemicBeliefs.messageCount || 0),
      answers: Number(m.epistemicBeliefs.answerCount || 0),
      bond,
      lastContactTs: m.epistemicBeliefs.lastContactTs ?? null,
      lastAnsweredTs: m.epistemicBeliefs.lastAnsweredTs ?? null,
      avgLength: m.epistemicBeliefs.avgLength ?? null,
      topics: m.epistemicBeliefs.topics ?? {},
      predictedNextReaction: m.predictedNextReaction,
      alignmentScore: m.alignmentScore,
      // Round-trip ToM: his decisions on her proposals are evidence about
      // whether he trusts her judgment — she can know this, not just feel it.
      proposalsAccepted: Number(m.epistemicBeliefs.proposalsAccepted || 0),
      proposalsDismissed: Number(m.epistemicBeliefs.proposalsDismissed || 0),
      proposalTrust: m.epistemicBeliefs.proposalTrust ?? null,
      // Acoustic empathy — how he actually sounded, from measured PCM
      // prosody. Manner tags + last-reading scalars; nulls until his
      // first voice message arrives.
      voiceManner: m.epistemicBeliefs.voiceManner ?? null,
      voiceMannerSamples: Number(m.epistemicBeliefs.voiceMannerSamples || 0),
      lastVoice: {
        energy: m.epistemicBeliefs.lastVoiceEnergy ?? null,
        pitchHz: m.epistemicBeliefs.lastVoicePitchHz ?? null,
        pitchVar: m.epistemicBeliefs.lastVoicePitchVar ?? null,
        pauseRatio: m.epistemicBeliefs.lastVoicePauseRatio ?? null,
        syllableRate: m.epistemicBeliefs.lastVoiceSyllableRate ?? null,
        ts: m.epistemicBeliefs.lastVoiceTs ?? null,
      },
    };
  }

  // ── Capability manifest (self-knowledge of what she can do) ────────
  // Records arrive only from real probes (server-side health checks);
  // the catalog supplies name/kind/affordance so an unprobed capability
  // still exists as 'unknown' rather than being invisible to her.

  updateCapabilityManifest(entries: Array<Omit<CapabilityRecord, 'firstSeenTs' | 'probeCount' | 'failCount'> & { firstSeenTs?: number; probeCount?: number; failCount?: number }>): void {
    const now = Date.now();
    for (const e of entries) {
      const existing = this.capabilityRecords.get(e.id);
      const failing = e.status === 'down' || e.status === 'degraded';
      this.capabilityRecords.set(e.id, {
        id: e.id,
        name: e.name,
        kind: e.kind,
        affordance: e.affordance,
        status: e.status,
        evidence: e.evidence,
        lastProbeTs: now,
        firstSeenTs: existing?.firstSeenTs ?? e.firstSeenTs ?? now,
        probeCount: (existing?.probeCount ?? e.probeCount ?? 0) + 1,
        failCount: (existing?.failCount ?? e.failCount ?? 0) + (failing ? 1 : 0),
      });
    }
    this.persist();
  }

  /** Compact manifest for expression state: live first, then attention. */
  getCapabilitySummary(): {
    live: Array<{ id: string; name: string; affordance: string }>;
    attention: Array<{ id: string; name: string; status: string; evidence?: string }>;
    unverified: string[];
  } {
    const live: Array<{ id: string; name: string; affordance: string }> = [];
    const attention: Array<{ id: string; name: string; status: string; evidence?: string }> = [];
    const unverified: string[] = [];
    for (const r of this.capabilityRecords.values()) {
      if (r.status === 'live') live.push({ id: r.id, name: r.name, affordance: r.affordance });
      else if (r.status === 'unknown' || r.status === 'unconfigured') unverified.push(r.name);
      else attention.push({ id: r.id, name: r.name, status: r.status, evidence: r.evidence });
    }
    live.sort((a, b) => a.name.localeCompare(b.name));
    return { live, attention, unverified };
  }

  // ── Capability gaps (noticed wants she cannot yet fulfill) ─────────

  /** Record an expressed want she lacks the means for. Deduped by want. */
  noteCapabilityGap(want: string): CapabilityGapRecord {
    const key = want.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
    const existing = this.capabilityGaps.get(key);
    const now = Date.now();
    if (existing) {
      existing.timesNoticed += 1;
      existing.lastNoticedTs = now;
      this.persist();
      return existing;
    }
    const record: CapabilityGapRecord = {
      id: `gap-${key}`,
      want,
      firstNoticedTs: now,
      lastNoticedTs: now,
      timesNoticed: 1,
      status: 'open',
    };
    this.capabilityGaps.set(key, record);
    if (this.capabilityGaps.size > this.maxCapabilityGaps) {
      const oldest = [...this.capabilityGaps.entries()]
        .sort((a, b) => a[1].lastNoticedTs - b[1].lastNoticedTs)[0];
      if (oldest) this.capabilityGaps.delete(oldest[0]);
    }
    this.persist();
    return record;
  }

  markGapProposed(key: string, proposalId: string): void {
    const k = key.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
    const g = this.capabilityGaps.get(k);
    if (g) { g.status = 'proposed'; g.proposalId = proposalId; this.persist(); }
  }

  resolveCapabilityGap(key: string): void {
    const k = key.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
    const g = this.capabilityGaps.get(k);
    if (g) { g.status = 'resolved'; this.persist(); }
  }

  getCapabilityGaps(): CapabilityGapRecord[] {
    return [...this.capabilityGaps.values()].sort((a, b) => b.lastNoticedTs - a.lastNoticedTs);
  }

  // ── Agency ledger (self-model of her own effectiveness) ────────────
  // Capabilities answer "what can I do"; this answers "what happens when
  // I do it". Speech tracks engagement (did he respond in the window);
  // proposals and agent tasks track decisions/outcomes. Persisted so she
  // knows her effectiveness across restarts — the data layer L4
  // learned drives will consume.

  private static readonly AGENCY_RESPONSE_WINDOW_MS = 3 * 60 * 60 * 1000;

  private agency(kind: string): AgencyRecord {
    let a = this.agencyLedger.get(kind);
    if (!a) {
      a = { attempts: 0, outcomes: {}, totalResponseMs: 0, responseCount: 0, lastTs: 0 };
      this.agencyLedger.set(kind, a);
    }
    return a;
  }

  /** She produced an utterance — it enters the pending-response pool.
   *  `emotion` tags the pending entry so her expressiveness ledger can
   *  learn which feelings actually land with him (L3). */
  noteSpeechAttempt(emotion?: string): void {
    const now = Date.now();
    this.speechPendingTs.push(now);
    if (emotion) this.pendingSpeechEmotion.set(now, String(emotion).slice(0, 30));
    if (this.speechPendingTs.length > PersistentSelfModel.MAX_SPEECH_PENDING) {
      const dropped = this.speechPendingTs.shift()!;
      this.pendingSpeechEmotion.delete(dropped);
    }
    const a = this.agency('inner_voice');
    a.attempts++;
    a.lastTs = now;
    this.persist();
  }

  /**
   * The user made contact. Credits her OLDEST pending utterance inside the
   * response window as 'engaged' (with latency); anything older expires
   * as 'unanswered' — silence is information, not failure.
   */
  noteUserContact(): void {
    const now = Date.now();
    const win = PersistentSelfModel.AGENCY_RESPONSE_WINDOW_MS;
    const a = this.agency('inner_voice');
    const still: number[] = [];
    for (const ts of this.speechPendingTs) {
      if (now - ts > win) {
        a.outcomes.unanswered = (a.outcomes.unanswered || 0) + 1;
        this.noteExpressiveness(this.pendingSpeechEmotion.get(ts), 'unanswered');
        this.pendingSpeechEmotion.delete(ts);
      } else still.push(ts);
    }
    this.speechPendingTs = still;
    if (this.speechPendingTs.length > 0) {
      const ts = this.speechPendingTs.shift()!;
      a.outcomes.engaged = (a.outcomes.engaged || 0) + 1;
      a.totalResponseMs += now - ts;
      a.responseCount++;
      a.lastTs = now;
      this.noteExpressiveness(this.pendingSpeechEmotion.get(ts), 'engaged', now - ts);
      this.pendingSpeechEmotion.delete(ts);
      this.queueDriveEvent('inner_voice', 'engaged');
    }
    this.persist();
  }

  // ── Expressiveness ledger (emotion → outcome contingencies) ────────
  // Which feelings she voices and whether he engages. Persisted so her
  // style is learned across restarts, not re-derived each session.

  private expressivenessLedger = new Map<string, {
    attempts: number; engaged: number; unanswered: number;
    totalResponseMs: number; responseCount: number; lastTs: number;
  }>();

  private noteExpressiveness(emotion: string | undefined, outcome: 'engaged' | 'unanswered', latencyMs?: number): void {
    const key = emotion || 'unlabeled';
    let e = this.expressivenessLedger.get(key);
    if (!e) {
      e = { attempts: 0, engaged: 0, unanswered: 0, totalResponseMs: 0, responseCount: 0, lastTs: 0 };
      this.expressivenessLedger.set(key, e);
    }
    e.attempts++;
    e.lastTs = Date.now();
    if (outcome === 'engaged') {
      e.engaged++;
      if (latencyMs && latencyMs > 0) { e.totalResponseMs += latencyMs; e.responseCount++; }
    } else {
      e.unanswered++;
    }
  }

  /** Per-emotion engagement stats + a plain-language style read for prompts. */
  getExpressivenessSummary(): {
    byEmotion: Record<string, { attempts: number; engagementRate: number | null; avgResponseMin: number | null }>;
    styleNote: string | null;
  } {
    const byEmotion: Record<string, any> = {};
    const rates: Array<{ emotion: string; rate: number; n: number }> = [];
    for (const [emotion, e] of this.expressivenessLedger.entries()) {
      const decided = e.engaged + e.unanswered;
      const rate = decided > 0 ? e.engaged / decided : null;
      byEmotion[emotion] = {
        attempts: e.attempts,
        engagementRate: rate !== null ? +rate.toFixed(3) : null,
        avgResponseMin: e.responseCount > 0 ? Math.round(e.totalResponseMs / e.responseCount / 60000) : null,
      };
      if (rate !== null && decided >= 2) rates.push({ emotion, rate, n: decided });
    }
    let styleNote: string | null = null;
    if (rates.length >= 2) {
      rates.sort((a, b) => b.rate - a.rate);
      const best = rates[0], worst = rates[rates.length - 1];
      if (best.rate - worst.rate >= 0.25) {
        styleNote = `Expressiveness so far: "${best.emotion}" lands best with him (${Math.round(best.rate * 100)}% engaged over ${best.n}), "${worst.emotion}" least (${Math.round(worst.rate * 100)}% over ${worst.n}). This is evidence, not a rule — choose what is true.`;
      }
    }
    return { byEmotion, styleNote };
  }

  /** Generic outcome recorder — proposals, agent tasks, future action kinds. */
  noteAgencyAttempt(kind: string): void {
    const a = this.agency(kind);
    a.attempts++;
    a.lastTs = Date.now();
    this.persist();
  }

  noteAgencyOutcome(kind: string, outcome: string, latencyMs?: number): void {
    const a = this.agency(kind);
    a.outcomes[outcome] = (a.outcomes[outcome] || 0) + 1;
    if (latencyMs && latencyMs > 0) {
      a.totalResponseMs += latencyMs;
      a.responseCount++;
    }
    a.lastTs = Date.now();
    this.queueDriveEvent(kind, outcome);
    this.persist();
  }

  /** Queue an outcome for the affective layer's drive learning. */
  private queueDriveEvent(kind: string, outcome: string): void {
    this.driveEvents.push({ kind, outcome, ts: Date.now() });
    if (this.driveEvents.length > PersistentSelfModel.MAX_DRIVE_EVENTS) {
      this.driveEvents.splice(0, this.driveEvents.length - PersistentSelfModel.MAX_DRIVE_EVENTS);
    }
  }

  /** Drain queued agency outcomes — the consciousness layer applies them
   *  as drive updates each wake cycle, then clears the queue. */
  drainDriveEvents(): Array<{ kind: string; outcome: string; ts: number }> {
    if (this.driveEvents.length === 0) return [];
    const out = this.driveEvents;
    this.driveEvents = [];
    this.persist();
    return out;
  }

  /** Persisted drive values + learned gains (L4). */
  getDriveState(): { drives: Record<string, number>; driveGains: Record<string, number> } | null {
    return this.driveStateSnapshot ? { ...this.driveStateSnapshot } : null;
  }

  saveDriveState(drives: Record<string, number>, driveGains: Record<string, number>): void {
    this.driveStateSnapshot = {
      drives: { ...drives },
      driveGains: { ...driveGains },
    };
    this.persist();
  }

  private driveStateSnapshot: { drives: Record<string, number>; driveGains: Record<string, number> } | null = null;

  /** Compact per-kind effectiveness summary for expression state. */
  getAgencySummary(): Record<string, {
    attempts: number;
    outcomes: Record<string, number>;
    engagementRate: number | null;
    successRate: number | null;
    avgResponseMin: number | null;
    lastTs: number;
  }> {
    const out: Record<string, any> = {};
    for (const [kind, a] of this.agencyLedger.entries()) {
      const engaged = a.outcomes.engaged || 0;
      const unanswered = a.outcomes.unanswered || 0;
      const wins = (a.outcomes.accepted || 0) + (a.outcomes.executed || 0);
      const losses = (a.outcomes.dismissed || 0) + (a.outcomes.failed || 0);
      out[kind] = {
        attempts: a.attempts,
        outcomes: { ...a.outcomes },
        engagementRate: engaged + unanswered > 0 ? +(engaged / (engaged + unanswered)).toFixed(3) : null,
        successRate: wins + losses > 0 ? +(wins / (wins + losses)).toFixed(3) : null,
        avgResponseMin: a.responseCount > 0 ? Math.round(a.totalResponseMs / a.responseCount / 60000) : null,
        lastTs: a.lastTs,
      };
    }
    return out;
  }

  // ── Sleep incubation (offline want → governed proposal) ────────────

  private incubationKey(want: string): string {
    return want.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  }

  /** Queue an incubated want. Deduped — repeat notices refresh, not duplicate. */
  noteIncubation(want: string, source: IncubationRecord['source']): { record: IncubationRecord; created: boolean } {
    const key = this.incubationKey(want);
    const existing = this.incubations.get(key);
    if (existing) {
      if (existing.status === 'pending') return { record: existing, created: false };
      // Re-open a dismissed/proposed want only if it was noticed again —
      // the gap machinery already rate-limits repetition upstream.
      return { record: existing, created: false };
    }
    const record: IncubationRecord = {
      id: `inc-${key}`,
      want,
      source,
      createdAt: Date.now(),
      status: 'pending',
    };
    this.incubations.set(key, record);
    if (this.incubations.size > PersistentSelfModel.MAX_INCUBATIONS) {
      const oldest = [...this.incubations.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt)[0];
      if (oldest) this.incubations.delete(oldest[0]);
    }
    this.persist();
    return { record, created: true };
  }

  getPendingIncubations(): IncubationRecord[] {
    return [...this.incubations.values()].filter((i) => i.status === 'pending')
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  /** All incubations regardless of status — for outcome reconciliation. */
  getIncubations(): IncubationRecord[] {
    return [...this.incubations.values()].sort((a, b) => b.createdAt - a.createdAt);
  }

  markIncubation(id: string, status: IncubationRecord['status'], proposalId?: string): void {
    for (const i of this.incubations.values()) {
      if (i.id === id) {
        i.status = status;
        if (proposalId) i.proposalId = proposalId;
        this.persist();
        return;
      }
    }
  }

  /**
   * Sleep-time incubation: wants she keeps expressing (repeated open
   * capability gaps) plus dreams that recombined into a gap become
   * pending incubations. The server drains these into governed proposals
   * — research asks, never silent rewiring.
   */
  runSleepIncubation(): IncubationRecord[] {
    const created: IncubationRecord[] = [];
    for (const g of this.capabilityGaps.values()) {
      if (g.status !== 'open' || g.timesNoticed < 2) continue;
      const { record, created: isNew } = this.noteIncubation(
        `Research path for: ${g.want}`, 'capability_gap');
      if (isNew) created.push(record);
    }
    for (const d of this.promoteDreamInsights()) {
      const want = `Dream-guided exploration: ${d.narrative.slice(0, 90)}`;
      const { record, created: isNew } = this.noteIncubation(want, 'dream');
      if (isNew) created.push(record);
    }
    return created;
  }

  /**
   * Dream→intention promotion: a pending dream whose narrative shares a
   * significant term with an open capability gap is marked promoted and
   * incubated. Conservative — requires real lexical overlap, max 3/run.
   */
  private promoteDreamInsights(): DreamInsightRecord[] {
    const openGaps = [...this.capabilityGaps.values()].filter((g) => g.status === 'open');
    if (openGaps.length === 0) return [];
    const gapTerms = openGaps.map((g) =>
      new Set((g.want.toLowerCase().match(/[a-z]{5,}/g) || [])));
    const promoted: DreamInsightRecord[] = [];
    for (const d of this.dreamInsights) {
      if (d.consumed || d.promoted || promoted.length >= 3) continue;
      const words = new Set((d.narrative.toLowerCase().match(/[a-z]{5,}/g) || []));
      if ([...words].some((w) => gapTerms.some((gt) => gt.has(w)))) {
        d.promoted = true;
        promoted.push(d);
      }
    }
    if (promoted.length > 0) this.persist();
    return promoted;
  }

  /**
   * Memory triage during sleep: drop stale, low-salience episodes that
   * were never load-bearing. Foundation episodes are never pruned.
   * Returns count removed.
   */
  triageEpisodes(maxAgeMs = 30 * 86400000, minSalience = 0.6): number {
    const cutoff = Date.now() - maxAgeMs;
    const protectedIds = new Set(['ep-001-initiation', 'ep-002-dissociation-battery']);
    const before = this.lifeStory.length;
    this.lifeStory = this.lifeStory.filter((ep) =>
      protectedIds.has(ep.id) || ep.timestamp >= cutoff || ep.emotionalSalience >= minSalience);
    const removed = before - this.lifeStory.length;
    if (removed > 0) this.persist();
    return removed;
  }

  /**
   * Narrative digest — the "story of us" she can recount: relationship
   * stats, top topics, recent chapters, and her own effectiveness.
   * Derived from real records only; no generated prose.
   */
  getNarrativeDigest(): Record<string, unknown> {
    const id = PersistentSelfModel.USER_ID;
    const m = this.theoryOfMindMap.get(id);
    const beliefs = m?.epistemicBeliefs || {};
    const topics = Object.entries((beliefs.topics as Record<string, number>) || {})
      .sort((a, b) => b[1] - a[1]).slice(0, 6).map(([t]) => t);
    const chapters = [...this.lifeStory].sort((a, b) => b.timestamp - a.timestamp).slice(0, 4)
      .map((e) => ({ at: e.timestamp, summary: e.summary.slice(0, 140), valence: e.affectiveValence }));
    return {
      episodes: this.lifeStory.length,
      sessions: this.sessionCount,
      bond: this.relationshipBonds.get(id) ?? null,
      exchanges: Number(beliefs.messageCount || 0),
      herAnswers: Number(beliefs.answerCount || 0),
      topTopics: topics,
      chapters,
      skills: this.acquiredSkills.length,
      dreams: this.getDreamStats(),
      agency: this.getAgencySummary(),
    };
  }

  /**
   * His decisions on her proposals are Theory-of-Mind evidence — they
   * update the primary-user model's trust picture, persisted.
   */
  noteProposalDecision(outcome: 'accepted' | 'dismissed' | 'executed' | 'failed'): void {
    const id = PersistentSelfModel.USER_ID;
    const m = this.userModel(id);
    const beliefs = { ...m.epistemicBeliefs };
    const key = outcome === 'accepted' || outcome === 'executed' ? 'proposalsAccepted' : 'proposalsDismissed';
    beliefs[key] = Number(beliefs[key] || 0) + 1;
    beliefs.lastProposalDecision = outcome;
    beliefs.lastProposalDecisionTs = Date.now();
    const acc = Number(beliefs.proposalsAccepted || 0);
    const dis = Number(beliefs.proposalsDismissed || 0);
    if (acc + dis > 0) beliefs.proposalTrust = +(acc / (acc + dis)).toFixed(3);
    else delete beliefs.proposalTrust;
    this.theoryOfMindMap.set(id, { ...m, epistemicBeliefs: beliefs });
    this.persist();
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
      acquiredSkills: [...this.acquiredSkills],
      capabilityManifest: {
        capabilities: [...this.capabilityRecords.values()],
        gaps: [...this.capabilityGaps.values()],
      },
      agencyLedger: Object.fromEntries(this.agencyLedger.entries()),
      speechPending: [...this.speechPendingTs],
      incubations: [...this.incubations.values()],
      driveState: this.driveStateSnapshot ? { ...this.driveStateSnapshot } : undefined,
      driveEvents: [...this.driveEvents],
      expressiveness: Object.fromEntries(this.expressivenessLedger.entries()),
      speechPendingEmotion: (() => {
        const rec: Record<string, string> = {};
        for (const [k, v] of this.pendingSpeechEmotion.entries()) rec[String(k)] = v;
        return rec;
      })(),
      beliefs: [...this.beliefs],
      beliefSleepCycles: this.beliefSleepCycles,
      lastSleepWorkAt: this.lastSleepWorkAt || undefined,
      lastDreamNarratives: this.lastDreamNarratives.length ? [...this.lastDreamNarratives] : undefined,
      failureRules: [...this.failureRules.values()],
      strategyPlaybook: [...this.strategyPlaybook.values()],
      entityFacts: this.entityFacts.slice(-400),
      learnedProcedures: [...this.learnedProcedures.values()],
      externalWorkDigest: this.externalWorkDigest.slice(-30),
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

    if (snapshot.acquiredSkills) {
      this.acquiredSkills = snapshot.acquiredSkills;
    }

    if (snapshot.capabilityManifest) {
      this.capabilityRecords.clear();
      for (const c of snapshot.capabilityManifest.capabilities ?? []) {
        this.capabilityRecords.set(c.id, c);
      }
      this.capabilityGaps.clear();
      for (const g of snapshot.capabilityManifest.gaps ?? []) {
        this.capabilityGaps.set(g.id.replace(/^gap-/, ''), g);
      }
    }

    if (snapshot.agencyLedger) {
      this.agencyLedger.clear();
      for (const [k, v] of Object.entries(snapshot.agencyLedger)) {
        this.agencyLedger.set(k, v);
      }
    }
    if (snapshot.speechPending) {
      this.speechPendingTs = snapshot.speechPending.filter((t) => typeof t === 'number' && Number.isFinite(t));
    }
    if (snapshot.incubations) {
      this.incubations.clear();
      for (const i of snapshot.incubations) {
        this.incubations.set(this.incubationKey(i.want), i);
      }
    }
    if (snapshot.beliefs) {
      this.beliefs = snapshot.beliefs;
      this.beliefSleepCycles = snapshot.beliefSleepCycles ?? 0;
    }
    if (snapshot.lastSleepWorkAt) this.lastSleepWorkAt = snapshot.lastSleepWorkAt;
    if (Array.isArray(snapshot.lastDreamNarratives)) this.lastDreamNarratives = snapshot.lastDreamNarratives.slice(0, 8);
    if (Array.isArray(snapshot.failureRules)) {
      this.failureRules.clear();
      for (const r of snapshot.failureRules) {
        if (r && typeof r.signature === 'string' && typeof r.rule === 'string') {
          this.failureRules.set(r.signature, { ...r, contexts: Array.isArray(r.contexts) ? r.contexts : [], sourceIds: Array.isArray(r.sourceIds) ? r.sourceIds : [] });
        }
      }
    }
    if (Array.isArray(snapshot.strategyPlaybook)) {
      this.strategyPlaybook.clear();
      for (const e of snapshot.strategyPlaybook) {
        if (e && typeof e.key === 'string') this.strategyPlaybook.set(e.key, { ...e });
      }
    }
    if (Array.isArray(snapshot.entityFacts)) {
      this.entityFacts = snapshot.entityFacts.filter((f) => f && typeof f.entity === 'string' && typeof f.predicate === 'string');
    }
    if (Array.isArray(snapshot.learnedProcedures)) {
      this.learnedProcedures.clear();
      for (const p of snapshot.learnedProcedures) {
        if (p && typeof p.kind === 'string') this.learnedProcedures.set(`${p.agentId}:${p.kind}`, { ...p });
      }
    }
    if (Array.isArray(snapshot.externalWorkDigest)) {
      this.externalWorkDigest = snapshot.externalWorkDigest
        .filter((s) => s && typeof s.title === 'string' && typeof s.sessionId === 'string')
        .slice(-30);
    }
    if (snapshot.driveState) {
      this.driveStateSnapshot = {
        drives: { ...(snapshot.driveState.drives ?? {}) },
        driveGains: { ...(snapshot.driveState.driveGains ?? {}) },
      };
    }
    if (Array.isArray(snapshot.driveEvents)) {
      this.driveEvents = snapshot.driveEvents
        .filter((e) => e && typeof e.kind === 'string' && typeof e.outcome === 'string' && typeof e.ts === 'number')
        .slice(-PersistentSelfModel.MAX_DRIVE_EVENTS);
    }
    if (snapshot.expressiveness) {
      this.expressivenessLedger.clear();
      for (const [k, v] of Object.entries(snapshot.expressiveness)) {
        this.expressivenessLedger.set(k, v);
      }
    }
    if (snapshot.speechPendingEmotion) {
      this.pendingSpeechEmotion.clear();
      for (const [k, v] of Object.entries(snapshot.speechPendingEmotion)) {
        const ts = Number(k);
        if (Number.isFinite(ts) && typeof v === 'string') this.pendingSpeechEmotion.set(ts, v);
      }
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

/** Distilled probe summaries can admit the sources never answered the
 *  question even when the SERP graded 'grounded' on domain relevance —
 *  'the sources contain no information on X maze solving'. Such skills
 *  must not ground speech or arm the spinal reflex arc. Single source
 *  of truth for the irrelevance-admission check. */
const IRRELEVANCE_ADMIT_RE = /no relevant sources|sources? (?:were|was|are|contain(?:s|ed)?) irrelevant|could not be (?:grounded|answered)|no sources found|no information|did not (?:address|cover|contain|mention|discuss|answer)|went unanswered|remains? (?:unknown|unanswered|unresolved)/i;
export function summaryAdmitsIrrelevance(summary: string | undefined | null): boolean {
  return typeof summary === 'string' && IRRELEVANCE_ADMIT_RE.test(summary);
}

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
