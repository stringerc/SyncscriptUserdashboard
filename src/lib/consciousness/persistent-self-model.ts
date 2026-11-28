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

export interface DreamInsightRecord {
  id: string;
  /** Simulated counterfactual recombination of a real autobiographical episode. */
  narrative: string;
  sourceEpisodeId?: string;
  generatedAt: number;
  /** Set when a waking voluntary action has consumed this insight. */
  consumed: boolean;
}

export interface AcquiredSkill {
  id: string;
  name: string;
  domain: string;
  /** The task/probe that taught her this — provenance, not just a label. */
  sourceTaskId?: string;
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

  /** A direct inner-voice message arrived from the user. */
  noteInnerVoiceContact(text: string): void {
    const id = PersistentSelfModel.USER_ID;
    const m = this.userModel(id);
    const beliefs = { ...m.epistemicBeliefs };
    const count = Number(beliefs.messageCount || 0) + 1;
    beliefs.messageCount = count;
    beliefs.lastContactTs = Date.now();
    beliefs.lastTextPreview = text.slice(0, 120);
    const prevAvg = Number(beliefs.avgLength || 0);
    beliefs.avgLength = Math.round((prevAvg * (count - 1) + text.length) / count);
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

    // Unheard contact strains the bond record slightly; answers restore it.
    const bond = this.relationshipBonds.get(id) ?? 0.9;
    this.relationshipBonds.set(id, Number(Math.max(0.5, bond - 0.002).toFixed(4)));
    this.persist();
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

  getAcquiredSkills(): AcquiredSkill[] {
    return [...this.acquiredSkills].sort((a, b) => b.lastUsedTs - a.lastUsedTs);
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
