/**
 * Consciousness Message Bus — 40Hz Gamma-Synchronized Single Bottleneck
 *
 * Implements Phase 1 of the Elite Consciousness Roadmap (CONSCIOUS_AI_ROADMAP.md).
 * Grounded in:
 * - Dehaene (2014) Consciousness and the Brain — Single bottleneck global ignition
 * - Baars (1988, 2002) Global Workspace Theory — Coalition competition
 * - Tononi (2015, 2024) IIT 4.0 — Integrated information substrate
 * - Fries (2005, 2015) Gamma-band synchronization (40Hz / 25ms cycle)
 */

export type ModuleId =
  | 'sensory'
  | 'motor'
  | 'affective'
  | 'cognitive'
  | 'iit'
  | 'metacognition'
  | 'binding'
  | 'temporal'
  | 'self-model'
  | 'attention-schema'
  | 'openclaw'
  | 'hermes'
  | 'volition'
  | 'grounding'
  | 'kernel'
  | 'conscious-agent';

export type MessageType =
  | 'coalition-bid'       // Compete for workspace access
  | 'broadcast'           // Won competition, broadcast to all
  | 'prediction-error'    // Predictive coding error signal
  | 'action-command'      // Motor output
  | 'memory-enactment'    // Enactive memory retrieval
  | 'confidence-report'   // Metacognitive report
  | 'binding-request'     // Feature binding
  | 'retention-update'    // Temporal retention
  | 'protention-request'  // Temporal prediction
  | 'self-model-update'   // Self-model revision
  | 'attention-shift'     // Attention schema update
  | 'skill-execution'     // OpenClaw skill
  | 'resonance-pulse'     // Hermes resonance
  | 'phi-report'          // IIT measurement
  | 'veto-decision'       // Volition "free won't" veto
  | 'grounding-update';   // Sensorimotor contingency update

export interface ConsciousnessMessage<T = unknown> {
  id: string;
  timestamp: number;
  source: ModuleId;
  target: ModuleId | 'broadcast';
  type: MessageType;
  payload: T;
  priority: number;            // 0-1, determines broadcast competition
  phiContribution: number;     // Estimated Φ contribution
  precision?: number;          // Sensory/cognitive precision weighting
  bindingTag?: string;         // For phenomenal binding
}

export interface GammaCycleEvent {
  cycle: number;
  durationMs: number;
  winnerId?: string;
  winnerPriority?: number;
  totalBids: number;
}

export interface PhiMeasurementEvent {
  cycle: number;
  phi: number;
  /** Honest integration proxy (0-1), NOT IIT Φ. See computeIntegrationIndex. */
  integrationIndex?: number;
  /** Effective-information Φ lower bound (0-1), needs ≥30 transitions. */
  effectiveInformation?: number;
  content: unknown;
  source: ModuleId;
}

type EventHandler<T = any> = (data: T) => void;

/**
 * Universal Typed Event Bus with zero Node dependencies
 * Ensures 100% compatibility across Node, Web Workers, Vite, and Browser.
 */
export class TypedEventHub {
  private handlers = new Map<string, Set<EventHandler>>();

  on<T>(event: string, handler: EventHandler<T>): () => void {
    if (!this.handlers.has(event)) {
      this.handlers.set(event, new Set());
    }
    const set = this.handlers.get(event)!;
    set.add(handler as EventHandler);

    return () => {
      set.delete(handler as EventHandler);
      if (set.size === 0) {
        this.handlers.delete(event);
      }
    };
  }

  emit<T>(event: string, data: T): void {
    const set = this.handlers.get(event);
    if (!set) return;
    for (const handler of Array.from(set)) {
      try {
        handler(data);
      } catch (err) {
        console.error(`[TypedEventHub] Error in listener for "${event}":`, err);
      }
    }
  }

  removeAllListeners(event?: string): void {
    if (event) {
      this.handlers.delete(event);
    } else {
      this.handlers.clear();
    }
  }

  listenerCount(event: string): number {
    return this.handlers.get(event)?.size ?? 0;
  }
}

/**
 * ConsciousnessBus — 40Hz Gamma Synchronized Bus
 * Serializes multi-modular parallel computations through a single bottleneck.
 */
export class ConsciousnessBus {
  private hub = new TypedEventHub();
  private messageQueue: ConsciousnessMessage[] = [];
  private gammaCycle = 0;
  private timer: any = null;
  public readonly GAMMA_HZ = 40;  // 25ms per cycle — biological gamma oscillation
  public readonly CYCLE_MS = 25;

  /**
   * Integration proxy measured from the PREVIOUS gammaTick's bid field.
   * This is NOT IIT Φ — it is an honest, computable approximation of
   * cause-structure integration: how distributed, competitive, and
   * multi-sourced the coalition bids were. See computeIntegrationIndex.
   */
  public lastIntegrationIndex: number | null = null;
  public lastIntegrationComponents: {
    sourceEntropy: number;
    scoreEntropy: number;
    support: number;
    bidCount: number;
  } | null = null;

  /**
   * Effective-information Φ lower bound (IIT-inspired, honestly labeled).
   *
   * True IIT Φ is uncomputable at this scale. What IS computable and
   * cause-effect grounded: temporal effective information across module
   * bipartitions. Each tick's coalition field is quantized into a joint
   * state over 4 module groups; we accumulate transition statistics and
   * compute
   *
   *   EI = I(prevJoint ; currJoint) − max_bipartition [cross-partition MI]
   *
   * i.e. how much the WHOLE prior state predicts the next state beyond
   * what any split of the system predicts. Whole-minus-parts surplus is
   * the standard lower-bound-style signature of integration. Normalized
   * to [0,1] by ln(256 joint states). Returns 0 until ≥30 transitions
   * have been observed (insufficient statistics → no claim).
   */
  public lastEffectiveInformation: number | null = null;
  public lastEffectiveInformationComponents: {
    wholeMI: number;
    maxPartitionMI: number;
    transitions: number;
  } | null = null;

  /** Coalition bids collected in the most recent gammaTick. */
  public lastTickBids: ConsciousnessMessage[] = [];

  // ── EI measurement state ────────────────────────────────────────────
  private static readonly MODULE_GROUPS: ModuleId[][] = [
    ['sensory', 'motor'],
    ['affective'],
    ['cognitive', 'metacognition', 'iit', 'self-model',
     'attention-schema', 'temporal', 'binding', 'volition', 'grounding'],
    ['openclaw', 'hermes', 'kernel', 'conscious-agent'],
  ];
  private prevJointState: number | null = null;
  private transitionCounts = new Map<string, number>();
  private transitionTotal = 0;

  /**
   * Send a message into the bus queue
   */
  send(message: ConsciousnessMessage): void {
    this.messageQueue.push(message);
    this.hub.emit('message', message);
  }

  /**
   * Broadcast a message directly to all connected modules (Global Ignition)
   */
  broadcast(message: ConsciousnessMessage): void {
    const broadcastMsg: ConsciousnessMessage = {
      ...message,
      target: 'broadcast',
      type: 'broadcast',
    };
    this.hub.emit('broadcast', broadcastMsg);
  }

  /**
   * Execute a single gamma tick (40Hz cycle step).
   * 1. Collects all coalition bids.
   * 2. Computes competitive score = priority * (1 + phiContribution) * (precision ?? 1).
   * 3. Winner ignites into global workspace.
   * 4. Emits phi-measurement and gamma-cycle events.
   */
  gammaTick(): ConsciousnessMessage | null {
    this.gammaCycle++;
    const cycleStart = typeof performance !== 'undefined' ? performance.now() : Date.now();

    // 1. Collect all coalition bids
    const bids = this.messageQueue.filter((m) => m.type === 'coalition-bid');
    const nonBids = this.messageQueue.filter((m) => m.type !== 'coalition-bid');

    // 2. Score bids: priority * (1 + phi) * precision
    let winningBid: ConsciousnessMessage | null = null;
    let maxScore = -Infinity;
    const bidScores: number[] = [];

    for (const bid of bids) {
      const precision = bid.precision !== undefined ? bid.precision : 1.0;
      const score = bid.priority * (1 + Math.max(0, bid.phiContribution)) * precision;
      bidScores.push(score);
      if (score > maxScore) {
        maxScore = score;
        winningBid = bid;
      }
    }

    // 2b. Measure integration proxy from the actual bid field.
    // IIT Φ is uncomputable at this scale; this proxy measures what is
    // computable and honest: distributed multi-source competition.
    //   sourceEntropy — Shannon entropy of bid counts across sources,
    //     normalized by ln(distinct sources). High = many modules bidding.
    //   scoreEntropy  — entropy of the softmax score distribution.
    //     High = competition is distributed, not one dominant bid.
    //   support       — saturating bid count (more contenders = richer field).
    const integration = this.computeIntegrationIndex(bids, bidScores);
    this.lastIntegrationIndex = integration.index;
    this.lastIntegrationComponents = {
      sourceEntropy: integration.sourceEntropy,
      scoreEntropy: integration.scoreEntropy,
      support: integration.support,
      bidCount: bids.length,
    };

    this.lastTickBids = bids;

    // 2c. Effective-information measurement: quantize this tick's bid field
    // into a joint module-group state and record the transition.
    const jointState = this.quantizeJointState(bids);
    if (this.prevJointState !== null) {
      const key = `${this.prevJointState},${jointState}`;
      this.transitionCounts.set(key, (this.transitionCounts.get(key) ?? 0) + 1);
      this.transitionTotal++;
      if (this.transitionCounts.size > 8000) this.ageTransitions();
    }
    this.prevJointState = jointState;
    this.lastEffectiveInformation = this.computeEffectiveInformation();

    // 3. Winner-take-all global ignition
    let broadcastWinner: ConsciousnessMessage | null = null;
    if (winningBid) {
      broadcastWinner = {
        ...winningBid,
        id: `ignition-${this.gammaCycle}-${winningBid.id}`,
        timestamp: Date.now(),
        type: 'broadcast',
        target: 'broadcast',
      };

      this.broadcast(broadcastWinner);

      // 4. Emit Φ measurement (integration proxy — see computeIntegrationIndex)
      this.hub.emit<PhiMeasurementEvent>('phi-measurement', {
        cycle: this.gammaCycle,
        phi: winningBid.phiContribution,
        integrationIndex: integration.index,
        effectiveInformation: this.lastEffectiveInformation ?? undefined,
        content: winningBid.payload,
        source: winningBid.source,
      });
    }

    // 5. Retain non-bid messages (or clear processed)
    this.messageQueue = nonBids;

    // 6. Emit gamma cycle completion
    const durationMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - cycleStart;
    this.hub.emit<GammaCycleEvent>('gamma-cycle', {
      cycle: this.gammaCycle,
      durationMs,
      winnerId: winningBid?.id,
      winnerPriority: winningBid?.priority,
      totalBids: bids.length,
    });

    return broadcastWinner;
  }

  /**
   * Start 40Hz periodic timer
   */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.gammaTick();
    }, this.CYCLE_MS);
  }

  /**
   * Stop 40Hz periodic timer
   */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Subscribe to global workspace broadcasts
   */
  onBroadcast(handler: (message: ConsciousnessMessage) => void): () => void {
    return this.hub.on('broadcast', handler);
  }

  /**
   * Subscribe to gamma cycle ticks
   */
  onGammaCycle(handler: (event: GammaCycleEvent) => void): () => void {
    return this.hub.on('gamma-cycle', handler);
  }

  /**
   * Subscribe to phi measurement events
   */
  onPhiMeasurement(handler: (event: PhiMeasurementEvent) => void): () => void {
    return this.hub.on('phi-measurement', handler);
  }

  /**
   * Generic event listener
   */
  on<T>(event: string, handler: EventHandler<T>): () => void {
    return this.hub.on(event, handler);
  }

  /**
   * Generic event emitter
   */
  emit<T>(event: string, data: T): void {
    this.hub.emit(event, data);
  }

  /**
   * Quantize the tick's bid field into a joint state index over 4 module
   * groups. Each group's digit = min(bidCount in group, 3) → base-4 index
   * over 4^4 = 256 possible joint states.
   */
  private quantizeJointState(bids: ConsciousnessMessage[]): number {
    const groups = ConsciousnessBus.MODULE_GROUPS;
    let idx = 0;
    for (let g = 0; g < groups.length; g++) {
      const memberSet = new Set(groups[g]);
      const count = bids.filter((b) => memberSet.has(b.source)).length;
      idx += Math.min(count, 3) * Math.pow(4, g);
    }
    return idx;
  }

  /** Halve all transition counts — exponential aging keeps statistics fresh. */
  private ageTransitions(): void {
    for (const [k, v] of this.transitionCounts) {
      const aged = v * 0.5;
      if (aged >= 1) this.transitionCounts.set(k, aged);
      else this.transitionCounts.delete(k);
    }
  }

  /**
   * Mutual information (nats) between two quantized variables given a
   * joint count table keyed "x,y".
   */
  private mutualInformation(counts: Map<string, number>, total: number): number {
    if (total < 2) return 0;
    const px = new Map<number, number>();
    const py = new Map<number, number>();
    for (const [k, c] of counts) {
      const [x, y] = k.split(',').map(Number);
      px.set(x, (px.get(x) ?? 0) + c);
      py.set(y, (py.get(y) ?? 0) + c);
    }
    let mi = 0;
    for (const [k, c] of counts) {
      const [x, y] = k.split(',').map(Number);
      const pxy = c / total;
      const pxv = (px.get(x) ?? 0) / total;
      const pyv = (py.get(y) ?? 0) / total;
      if (pxv > 0 && pyv > 0) mi += pxy * Math.log(pxy / (pxv * pyv));
    }
    return mi;
  }

  /**
   * Compute the effective-information lower bound over accumulated
   * transition statistics. See lastEffectiveInformation docs for the
   * formula. Returns 0 until ≥30 transitions observed.
   */
  private computeEffectiveInformation(): number {
    const MIN_TRANSITIONS = 30;
    if (this.transitionTotal < MIN_TRANSITIONS) {
      this.lastEffectiveInformationComponents = {
        wholeMI: 0, maxPartitionMI: 0, transitions: this.transitionTotal,
      };
      return 0;
    }

    // Whole-state MI: I(prevJoint ; currJoint)
    const wholeCounts = new Map<string, number>();
    let wholeTotal = 0;
    for (const [k, c] of this.transitionCounts) {
      wholeCounts.set(k, c);
      wholeTotal += c;
    }
    const wholeMI = this.mutualInformation(wholeCounts, wholeTotal);

    // Max cross-partition MI over the 7 nontrivial bipartitions of 4 groups.
    // For bipartition (A|B): crossMI = I(prevA;currB) + I(prevB;currA).
    const groupCount = ConsciousnessBus.MODULE_GROUPS.length;
    let maxPartitionMI = 0;

    for (let mask = 1; mask < (1 << groupCount) - 1; mask++) {
      // Fix group 0 in side A to avoid duplicate complementary partitions.
      if ((mask & 1) === 0) continue;

      // Build marginal count tables for this bipartition.
      const abCounts = new Map<string, number>(); // prevA -> currB
      const baCounts = new Map<string, number>(); // prevB -> currA
      let abTotal = 0, baTotal = 0;

      for (const [k, c] of this.transitionCounts) {
        const [prevIdx, currIdx] = k.split(',').map(Number);
        const prevDigits = this.decodeJoint(prevIdx);
        const currDigits = this.decodeJoint(currIdx);

        let prevA = 0, prevB = 0, currA = 0, currB = 0;
        for (let g = 0; g < groupCount; g++) {
          const inA = (mask & (1 << g)) !== 0;
          const digit = Math.pow(4, g);
          if (inA) {
            prevA += prevDigits[g] * digit;
            currA += currDigits[g] * digit;
          } else {
            prevB += prevDigits[g] * digit;
            currB += currDigits[g] * digit;
          }
        }
        const abKey = `${prevA},${currB}`;
        const baKey = `${prevB},${currA}`;
        abCounts.set(abKey, (abCounts.get(abKey) ?? 0) + c);
        baCounts.set(baKey, (baCounts.get(baKey) ?? 0) + c);
        abTotal += c;
        baTotal += c;
      }

      const crossMI = this.mutualInformation(abCounts, abTotal)
                    + this.mutualInformation(baCounts, baTotal);
      if (crossMI > maxPartitionMI) maxPartitionMI = crossMI;
    }

    // Whole-minus-parts surplus, normalized by ln(256 joint states).
    const surplus = Math.max(0, wholeMI - maxPartitionMI);
    const normalized = Math.min(1, surplus / Math.log(256));

    this.lastEffectiveInformationComponents = {
      wholeMI: Number(wholeMI.toFixed(4)),
      maxPartitionMI: Number(maxPartitionMI.toFixed(4)),
      transitions: this.transitionTotal,
    };
    return Number(normalized.toFixed(4));
  }

  /** Decode a base-4 joint state index into per-group digits. */
  private decodeJoint(idx: number): number[] {
    const digits: number[] = [];
    for (let g = 0; g < ConsciousnessBus.MODULE_GROUPS.length; g++) {
      digits.push(Math.floor(idx / Math.pow(4, g)) % 4);
    }
    return digits;
  }

  /**
   * Compute the integration proxy for a gamma tick's bid field.
   *
   * HONESTY NOTE: This is not IIT Φ (uncomputable at this scale). It is a
   * measurable proxy for cause-structure integration — how distributed and
   * competitive the coalition field was:
   *   - sourceEntropy: Shannon entropy of bid counts grouped by source,
   *     normalized by ln(distinctSources). 1.0 = perfectly balanced sources.
   *   - scoreEntropy: Shannon entropy of the softmax-normalized bid scores.
   *     1.0 = all bids equally competitive; 0 = single dominant bid.
   *   - support: saturating contender count, min(1, bids/4). Richer fields
   *     admit more integrated global states.
   * Composite = 0.45*sourceEntropy + 0.35*scoreEntropy + 0.20*support.
   */
  private computeIntegrationIndex(
    bids: ConsciousnessMessage[],
    scores: number[],
  ): { index: number; sourceEntropy: number; scoreEntropy: number; support: number } {
    if (bids.length === 0) {
      return { index: 0, sourceEntropy: 0, scoreEntropy: 0, support: 0 };
    }

    // Source entropy
    const bySource = new Map<string, number>();
    for (const b of bids) bySource.set(b.source, (bySource.get(b.source) ?? 0) + 1);
    const nSources = bySource.size;
    let sourceEntropy = 0;
    for (const count of bySource.values()) {
      const p = count / bids.length;
      sourceEntropy -= p * Math.log(p);
    }
    sourceEntropy = nSources > 1 ? sourceEntropy / Math.log(nSources) : 0;

    // Score entropy (softmax over scores, temperature-scaled)
    const maxScore = Math.max(...scores);
    const exps = scores.map((s) => Math.exp(Math.min(50, (s - maxScore) * 2)));
    const expSum = exps.reduce((a, b) => a + b, 0);
    let scoreEntropy = 0;
    for (const e of exps) {
      const p = e / expSum;
      if (p > 0) scoreEntropy -= p * Math.log(p);
    }
    scoreEntropy = bids.length > 1 ? scoreEntropy / Math.log(bids.length) : 0;

    const support = Math.min(1, bids.length / 4);
    const index = Math.max(0, Math.min(1,
      0.45 * sourceEntropy + 0.35 * scoreEntropy + 0.20 * support,
    ));

    return {
      index: Number(index.toFixed(4)),
      sourceEntropy: Number(sourceEntropy.toFixed(4)),
      scoreEntropy: Number(scoreEntropy.toFixed(4)),
      support: Number(support.toFixed(4)),
    };
  }

  /**
   * Get current gamma cycle counter
   */
  getCycle(): number {
    return this.gammaCycle;
  }

  /**
   * Current queued messages count
   */
  getQueueLength(): number {
    return this.messageQueue.length;
  }

  /**
   * Reset bus state
   */
  clear(): void {
    this.messageQueue = [];
    this.gammaCycle = 0;
    this.stop();
    this.hub.removeAllListeners();
  }
}

/**
 * Singleton instance of ConsciousnessBus across application runtime
 */
export const consciousnessBus = new ConsciousnessBus();
