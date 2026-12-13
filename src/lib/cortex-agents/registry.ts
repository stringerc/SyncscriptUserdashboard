/**
 * Cortex Model Matrix — health-aware tier routing.
 *
 * Three lanes (fast / reason / deep) hold ordered provider+model candidates.
 * The Model Sentinel feeds health into this registry; pickModel() filters
 * dead/cooled-down candidates and prefers healthy, low-latency models.
 * Per-agent pins can force a tier or exclude providers entirely.
 *
 * Pure module — no I/O, fully unit-testable. The runtime owns the singleton.
 */

import type { ModelHealth, RouteTier } from './types';

export interface ModelCandidate {
  provider: string;
  model: string;
  /** Capability prior (higher = stronger model). Deep lane sorts by this
   *  before latency — the lane exists for quality, not speed. */
  weight?: number;
}

export interface AgentPin {
  tier: RouteTier;
  /** Exact model override (provider:model). Wins over lane ordering. */
  model?: string;
  excludeProviders?: string[];
}

/** Seed matrix — ordered by preference within each lane. */
export const SEED_MATRIX: Record<RouteTier, ModelCandidate[]> = {
  fast: [
    { provider: 'magpie', model: 'group/cortex-fast' },
    { provider: 'groq-fast', model: 'openai/gpt-oss-20b' },
    { provider: 'groq-oss', model: 'openai/gpt-oss-120b' },
    { provider: 'nvidia-nim', model: 'nvidia/nemotron-3.5-lightning-30b-a3b' },
    // nvidia/nemotron-3.5-bolt-e4b removed (Dec 13): probe http 400 on every
    // attempt — model id does not exist on NIM. Not in any catalog.
    // Billing-dead candidates removed (Nov 26): openrouter llama-3.3-70b
    // (402 — account overdrawn, no top-up planned), deepseek-chat (402),
    // gpt-4o-mini (OPENAI_DIRECT_API_KEY unset). Re-add only with funding.
  ],
  reason: [
    { provider: 'magpie', model: 'group/cortex-reason' },
    { provider: 'nvidia-nim-550b', model: 'nvidia/nemotron-3-ultra-550b-a55b' },
    { provider: 'nvidia-nim', model: 'nvidia/nemotron-3.5-super-vl-120b-a12b' },
    { provider: 'nvidia-nim', model: 'stepfun-ai/step-5-preview' },
  ],
  deep: [
    { provider: 'magpie', model: 'group/cortex-deep', weight: 5 },
    { provider: 'nvidia-nim-550b', model: 'nvidia/nemotron-3-ultra-550b-a55b', weight: 6 },
    { provider: 'nvidia-nim', model: 'mistralai/mistral-large-4-1t-a52b', weight: 6 },
    // deepseek-chat (402 billing-dead) and deepseek-v4.1-flash (410 EOL
    // upstream) removed — both permanently dead, stopped pinging.
    // Redundancy: same working NVIDIA provider, different model family —
    // the lane previously had only ~3 live candidates and a single
    // provider cooldown could zero it out (heal_anomaly storm, Oct 2025).
    { provider: 'nvidia-nim', model: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning', weight: 2 },
  ],
};

/** Capability prior inferred from the model id — used for catalog-
 *  promoted candidates that carry no explicit weight. Size markers
 *  dominate; 'reasoning' is a small bonus (thinking models punch above
 *  their parameter count on analysis tasks). */
export function inferWeight(modelId: string): number {
  const m = modelId.toLowerCase();
  if (NON_CHAT_RE.test(m)) return 0;
  if (/ultra|1t\b|405b|253b|480b|235b/.test(m)) return 6;
  if (/large|120b|110b|104b|72b|70b|671b/.test(m)) return 4;
  if (/32b|30b|reasoning|think|qwq|r1\b/.test(m)) return 3;
  if (/20b|14b|8b|7b|4b|nano|mini|lite|flash|small|bolt|edge|tiny/.test(m)) return 1;
  return 3; // unknown mid-size default
}

const key = (c: ModelCandidate) => `${c.provider}:${c.model}`;

/** Models that answer HTTP 200 but cannot do chat completion — safety
 *  guards, translation/rerank/embedding utilities, media models. Catalog
 *  discovery promotes anything that answers a probe, so these leak into
 *  lanes and then serve garbage (a translate model once "answered" a
 *  synthesis call by echoing the prompt). Filtered at ordered(), the
 *  single routing chokepoint — pins cannot override this either. */
const NON_CHAT_RE = /:batch\b|guard|safety|reward|translate|rerank|embed|moderation|whisper|tts|speech|image|video|ocr|caption|detect|detector|synthetic|segment|sentiment|classifier|calibration|ising|gliner|\bpii\b|nsfw|content.?filter/i;
export function isChatModel(modelId: string): boolean {
  return !NON_CHAT_RE.test(modelId);
}

/** Heuristic tier fit for catalog-discovered models. */
export function inferTierFit(modelId: string): RouteTier[] {
  const m = modelId.toLowerCase();
  if (NON_CHAT_RE.test(m)) return [];
  const fast = /flash|lite|mini|nano|bolt|20b|30b|7b|8b|small/.test(m);
  const deep = /ultra|253b|1t|deepseek-v4(?!\.1-flash)|reasoning|think/.test(m) && !/embed|guard|safety|reward/.test(m);
  if (deep) return ['reason', 'deep'];
  if (fast) return ['fast'];
  return ['reason'];
}

export class ModelMatrix {
  private lanes: Record<RouteTier, ModelCandidate[]>;
  private health = new Map<string, ModelHealth>();

  constructor(seed: Record<RouteTier, ModelCandidate[]> = SEED_MATRIX) {
    this.lanes = {
      fast: [...seed.fast],
      reason: [...seed.reason],
      deep: [...seed.deep],
    };
    for (const tier of ['fast', 'reason', 'deep'] as RouteTier[]) {
      for (const c of this.lanes[tier]) this.ensureHealth(c, 'matrix');
    }
  }

  private ensureHealth(c: ModelCandidate, source: ModelHealth['source']): ModelHealth {
    const k = key(c);
    let h = this.health.get(k);
    if (!h) {
      h = {
        id: c.model,
        provider: c.provider,
        tierFit: this.laneFitFor(c),
        status: 'unknown',
        latencyMsP50: null,
        lastCheckAt: null,
        consecutiveFailures: 0,
        consecutiveSuccesses: 0,
        cooldownUntil: null,
        source,
      };
      this.health.set(k, h);
    }
    return h;
  }

  private laneFitFor(c: ModelCandidate): RouteTier[] {
    for (const tier of ['fast', 'reason', 'deep'] as RouteTier[]) {
      if (this.lanes[tier].some((x) => key(x) === key(c))) return [tier];
    }
    return inferTierFit(c.model);
  }

  /** Register a catalog-discovered model; returns true if it was new.
   *  Discovered models enter PROBATION — tracked in health, visible to the
   *  sentinel's probe rotation, but NOT routable. Non-chat utilities are
   *  immediately retired so they never pollute 'unknown' or consume probes. */
  discover(provider: string, modelId: string): boolean {
    const c = { provider, model: modelId };
    if (this.health.has(key(c))) return false;
    const h = this.ensureHealth(c, 'catalog');
    if (!isChatModel(modelId)) {
      const now = Date.now();
      h.status = 'retired';
      h.retiredAt = now;
      h.retireReason = 'non-chat capability filter';
      h.lastCheckAt = now;
    }
    return true;
  }

  private evictFromLanes(c: ModelCandidate): void {
    const k = key(c);
    for (const t of ['fast', 'reason', 'deep'] as RouteTier[]) {
      this.lanes[t] = this.lanes[t].filter((x) => key(x) !== k);
    }
  }

  private inLane(c: ModelCandidate): boolean {
    const k = key(c);
    return (['fast', 'reason', 'deep'] as RouteTier[]).some((t) => this.lanes[t].some((x) => key(x) === k));
  }

  /** Best-fit lane for a candidate, mirroring discover()'s old placement. */
  private laneFor(c: ModelCandidate): RouteTier {
    const fit = this.health.get(key(c))?.tierFit ?? inferTierFit(c.model);
    return fit.includes('deep') ? 'deep' : fit.includes('reason') ? 'reason' : 'fast';
  }

  healthOf(provider: string, model: string): ModelHealth | undefined {
    return this.health.get(`${provider}:${model}`);
  }

  allHealth(): ModelHealth[] {
    return [...this.health.values()];
  }

  isUsable(h: ModelHealth | undefined, now = Date.now()): boolean {
    if (!h) return true; // unprobed config candidates are allowed once
    if (h.status === 'down' || h.status === 'retired') return false;
    if (h.cooldownUntil && h.cooldownUntil > now) return false;
    return true;
  }

  /** Retire a non-seed model from routing and active probing. Matrix seed
   *  entries stay eligible for rehabilitation (cooled down, never evicted). */
  retireModel(provider: string, model: string, reason: string, now = Date.now(), cooldownMs = 6 * 3600_000): ModelHealth | undefined {
    const k = `${provider}:${model}`;
    const h = this.health.get(k);
    if (!h) return undefined;
    h.lastCheckAt = h.lastCheckAt ?? now;
    h.cooldownUntil = Math.max(h.cooldownUntil ?? 0, now + cooldownMs);
    if (h.source === 'matrix') {
      h.status = 'down';
      return h;
    }
    h.status = 'retired';
    h.retiredAt = now;
    h.retireReason = reason;
    this.evictFromLanes({ provider, model });
    return h;
  }

  /** Batch-quarantine catalog entries for a provider (e.g., OpenRouter 402
   *  billing exhausted on non-:free models) without touching matrix seeds. */
  quarantineProviderCatalog(
    provider: string,
    predicate: (h: ModelHealth) => boolean,
    reason: string,
    now = Date.now(),
    cooldownMs = 6 * 3600_000,
  ): number {
    let count = 0;
    for (const h of this.health.values()) {
      if (h.provider !== provider || h.source !== 'catalog' || h.status === 'retired') continue;
      if (!predicate(h)) continue;
      h.status = 'retired';
      h.retiredAt = now;
      h.retireReason = reason;
      h.lastCheckAt = h.lastCheckAt ?? now;
      h.cooldownUntil = Math.max(h.cooldownUntil ?? 0, now + cooldownMs);
      this.evictFromLanes({ provider: h.provider, model: h.id });
      count++;
    }
    return count;
  }

  /** Retire/evict any entry failing isChatModel() (e.g. after NON_CHAT_RE updates). */
  pruneNonChat(now = Date.now()): number {
    let pruned = 0;
    for (const h of this.health.values()) {
      if (isChatModel(h.id)) continue;
      this.evictFromLanes({ provider: h.provider, model: h.id });
      if (h.source !== 'matrix' && h.status !== 'retired') {
        h.status = 'retired';
        h.retiredAt = now;
        h.retireReason = 'non-chat capability filter';
        h.lastCheckAt = h.lastCheckAt ?? now;
        pruned++;
      }
    }
    return pruned;
  }

  /** Restore persisted registry entries (keeping seeds intact and retiring non-chat). */
  restoreSnapshot(savedAt: number, entries: ModelHealth[], maxAgeMs = 12 * 3600_000, now = Date.now()): number {
    if (!Number.isFinite(savedAt) || now - savedAt > maxAgeMs || !Array.isArray(entries)) return 0;
    let restored = 0;
    for (const raw of entries) {
      if (!raw || typeof raw.provider !== 'string' || typeof raw.id !== 'string') continue;
      const k = `${raw.provider}:${raw.id}`;
      const existing = this.health.get(k);
      if (existing?.source === 'matrix') {
        existing.latencyMsP50 = typeof raw.latencyMsP50 === 'number' ? raw.latencyMsP50 : existing.latencyMsP50;
        existing.lastCheckAt = typeof raw.lastCheckAt === 'number' ? raw.lastCheckAt : existing.lastCheckAt;
        existing.consecutiveFailures = typeof raw.consecutiveFailures === 'number' ? raw.consecutiveFailures : 0;
        existing.consecutiveSuccesses = typeof raw.consecutiveSuccesses === 'number' ? raw.consecutiveSuccesses : 0;
        existing.status = raw.status === 'retired' ? 'down' : (raw.status || existing.status);
        existing.cooldownUntil = typeof raw.cooldownUntil === 'number' && raw.cooldownUntil > now
          ? Math.min(raw.cooldownUntil, now + 5 * 60_000)
          : null;
        restored++;
      } else if (!existing && raw.source === 'catalog') {
        const tierFit = Array.isArray(raw.tierFit) && raw.tierFit.length ? raw.tierFit : inferTierFit(raw.id);
        const h: ModelHealth = {
          id: raw.id,
          provider: raw.provider,
          tierFit,
          status: raw.status || 'unknown',
          latencyMsP50: typeof raw.latencyMsP50 === 'number' ? raw.latencyMsP50 : null,
          lastCheckAt: typeof raw.lastCheckAt === 'number' ? raw.lastCheckAt : null,
          consecutiveFailures: typeof raw.consecutiveFailures === 'number' ? raw.consecutiveFailures : 0,
          consecutiveSuccesses: typeof raw.consecutiveSuccesses === 'number' ? raw.consecutiveSuccesses : 0,
          cooldownUntil: typeof raw.cooldownUntil === 'number' ? raw.cooldownUntil : null,
          retiredAt: raw.retiredAt,
          retireReason: raw.retireReason,
          source: 'catalog',
        };
        this.health.set(k, h);
        const c = { provider: h.provider, model: h.id };
        if (h.status === 'healthy' && isChatModel(h.id) && !this.inLane(c)) {
          this.lanes[this.laneFor(c)].push(c);
        }
        restored++;
      }
    }
    this.pruneNonChat(now);
    return restored;
  }

  recordProbe(
    provider: string,
    model: string,
    ok: boolean,
    latencyMs?: number,
    permanent = false,
    reason?: string,
  ): ModelHealth {
    const h = this.ensureHealth({ provider, model }, 'probe');
    const now = Date.now();
    h.lastCheckAt = now;
    if (ok) {
      h.consecutiveFailures = 0;
      h.consecutiveSuccesses = (h.consecutiveSuccesses || 0) + 1;
      h.cooldownUntil = null;
      h.status = 'healthy';
      delete h.retiredAt;
      delete h.retireReason;
      if (typeof latencyMs === 'number' && latencyMs >= 0) {
        h.latencyMsP50 = h.latencyMsP50 == null
          ? latencyMs
          : Math.round(h.latencyMsP50 * 0.7 + latencyMs * 0.3);
      }
      // Promotion: a catalog model that just answered a real probe earns a
      // lane seat. Until then it was probation-only and could not route.
      const c = { provider, model };
      if (h.source === 'catalog' && isChatModel(model) && !this.inLane(c)) {
        this.lanes[this.laneFor(c)].push(c);
      }
    } else {
      h.consecutiveFailures += 1;
      h.consecutiveSuccesses = 0;
      const backoff = permanent
        ? Math.min(60 * 60_000, 15 * 60_000)
        : Math.min(10 * 60_000, 30_000 * 2 ** Math.min(h.consecutiveFailures - 1, 4));
      h.cooldownUntil = now + backoff;

      const neverSucceeded = !(h.consecutiveSuccesses && h.consecutiveSuccesses > 0) && h.latencyMsP50 == null;
      if (h.source === 'catalog' && (!isChatModel(model) || permanent || (h.consecutiveFailures >= 3 && neverSucceeded) || h.consecutiveFailures >= 5)) {
        h.status = 'retired';
        h.retiredAt = now;
        h.retireReason = reason || (!isChatModel(model) ? 'non-chat capability filter' : permanent ? 'permanent probe failure' : 'repeated probe failures');
        h.cooldownUntil = now + Math.max(backoff, 6 * 3600_000);
        this.evictFromLanes({ provider, model });
      } else {
        // Hysteresis: one transient failure keeps the prior label — the
        // cooldown already sidelines the model; demoting on a single miss
        // made healthy↔degraded flap every probe cycle.
        h.status = h.consecutiveFailures >= 3 ? 'down'
          : h.consecutiveFailures >= 2 ? 'degraded'
          : (h.status === 'down' ? 'degraded' : h.status);
      }
    }
    return h;
  }

  /**
   * Pick a model for a tier. Pin.model wins outright (still health-checked).
   * Otherwise lane order is preserved but unhealthy candidates are skipped,
   * and among usable candidates healthy+low-latency wins over raw order —
   * a fast healthy model beats a slow healthy one regardless of seed rank.
   */
  /** All usable lane candidates, best first (healthy+fast beats raw order). */
  ordered(tier: RouteTier, pin?: AgentPin | null, now = Date.now()): ModelCandidate[] {
    const excluded = new Set(pin?.excludeProviders ?? []);
    if (pin?.model) {
      const [provider, ...rest] = pin.model.split(':');
      const model = rest.join(':') || pin.model;
      const c = { provider, model };
      const h = this.healthOf(provider, model);
      // Pins are an operator override but still obey the honesty gate: the
      // model must be lane-seated (seed/promoted) or probe-verified healthy.
      const proven = this.inLane(c) || h?.status === 'healthy';
      return !excluded.has(provider) && isChatModel(model) && proven && this.isUsable(h, now) ? [c] : [];
    }
    const usable = this.lanes[tier].filter((c) => {
      if (excluded.has(c.provider)) return false;
      if (!isChatModel(c.model)) return false;
      return this.isUsable(this.healthOf(c.provider, c.model), now);
    });
    const statusPenalty = (c: ModelCandidate) => {
      const s = this.healthOf(c.provider, c.model)?.status;
      return s === 'healthy' ? 0 : s === 'unknown' ? 1 : 2;
    };
    const latency = (c: ModelCandidate) => this.healthOf(c.provider, c.model)?.latencyMsP50 ?? 60_000;
    const weight = (c: ModelCandidate) => c.weight ?? inferWeight(c.model);
    if (tier === 'deep' || tier === 'reason') {
      // Quality/tool-capable lanes: healthy beats degraded, then stronger
      // capability weight (550B/120B) wins over small catalog curiosities,
      // with latency breaking ties within equal weight classes.
      return usable.sort((a, b) =>
        statusPenalty(a) - statusPenalty(b) ||
        weight(b) - weight(a) ||
        latency(a) - latency(b),
      );
    }
    const score = (c: ModelCandidate) => statusPenalty(c) * 1_000_000 + latency(c);
    return usable.sort((a, b) => score(a) - score(b));
  }

  pick(tier: RouteTier, pin?: AgentPin | null, now = Date.now()): ModelCandidate | null {
    return this.ordered(tier, pin, now)[0] ?? null;
  }

  /** Seed + promoted lane members only — the routable set. */
  laneMembers(tier: RouteTier): ModelCandidate[] {
    return [...this.lanes[tier]];
  }

  /** Probation candidates: discovered, chat-capable, not retired, off cooldown.
   *  Sorted with never-probed (lastCheckAt == null) first so probation cannot starve. */
  probationCandidates(tier: RouteTier, now = Date.now()): ModelCandidate[] {
    const out: ModelHealth[] = [];
    const seen = new Set(this.lanes[tier].map(key));
    for (const h of this.health.values()) {
      const k = `${h.provider}:${h.id}`;
      if (
        h.source === 'catalog' &&
        h.status !== 'retired' &&
        isChatModel(h.id) &&
        h.tierFit.includes(tier) &&
        !seen.has(k) &&
        (!h.cooldownUntil || h.cooldownUntil <= now)
      ) {
        out.push(h);
        seen.add(k);
      }
    }
    out.sort((a, b) => {
      const aUnprobed = a.lastCheckAt == null ? 0 : 1;
      const bUnprobed = b.lastCheckAt == null ? 0 : 1;
      if (aUnprobed !== bUnprobed) return aUnprobed - bUnprobed;
      const aFree = a.id.endsWith(':free') ? 0 : 1;
      const bFree = b.id.endsWith(':free') ? 0 : 1;
      if (aFree !== bFree) return aFree - bFree;
      return inferWeight(b.id) - inferWeight(a.id);
    });
    return out.map((h) => ({ provider: h.provider, model: h.id }));
  }

  /** Interleaved catalog probation queue across all providers so large catalogs
   *  (OpenRouter) never starve smaller catalogs (NVIDIA NIM). */
  allProbationTargets(now = Date.now()): ModelCandidate[] {
    const byProvider = new Map<string, ModelHealth[]>();
    const laneKeys = new Set<string>();
    for (const t of ['fast', 'reason', 'deep'] as RouteTier[]) {
      for (const c of this.lanes[t]) laneKeys.add(key(c));
    }
    for (const h of this.health.values()) {
      const k = `${h.provider}:${h.id}`;
      if (
        h.source !== 'catalog' ||
        h.status === 'retired' ||
        !isChatModel(h.id) ||
        laneKeys.has(k) ||
        (h.cooldownUntil && h.cooldownUntil > now)
      ) continue;
      let bucket = byProvider.get(h.provider);
      if (!bucket) { bucket = []; byProvider.set(h.provider, bucket); }
      bucket.push(h);
    }
    const queues: ModelHealth[][] = [];
    for (const list of byProvider.values()) {
      list.sort((a, b) => {
        const aUnprobed = a.lastCheckAt == null ? 0 : 1;
        const bUnprobed = b.lastCheckAt == null ? 0 : 1;
        if (aUnprobed !== bUnprobed) return aUnprobed - bUnprobed;
        const aFree = a.id.endsWith(':free') ? 0 : 1;
        const bFree = b.id.endsWith(':free') ? 0 : 1;
        if (aFree !== bFree) return aFree - bFree;
        return inferWeight(b.id) - inferWeight(a.id);
      });
      queues.push(list);
    }
    const out: ModelCandidate[] = [];
    let idx = 0;
    while (true) {
      let pushed = false;
      for (const q of queues) {
        if (idx < q.length) {
          out.push({ provider: q[idx].provider, model: q[idx].id });
          pushed = true;
        }
      }
      if (!pushed) break;
      idx++;
    }
    return out;
  }

  /** Routable lane members due for probe/rehabilitation (respects cooldowns
   *  and avoids hammering recently-healthy free-tier providers). */
  rehabilitationTargets(now = Date.now(), healthyRecheckMs = 3 * 60_000): ModelCandidate[] {
    const seen = new Set<string>();
    const items: { c: ModelCandidate; priority: number }[] = [];
    for (const tier of ['fast', 'reason', 'deep'] as const) {
      for (const c of this.lanes[tier]) {
        const k = key(c);
        if (seen.has(k)) continue;
        seen.add(k);
        const h = this.healthOf(c.provider, c.model);
        if (h?.status === 'retired') continue;
        if (h?.cooldownUntil && h.cooldownUntil > now) continue;
        if (h?.status === 'healthy' && h.lastCheckAt && now - h.lastCheckAt < healthyRecheckMs) continue;
        const priority =
          !h || h.status === 'unknown' ? 0
            : h.status === 'down' ? 1
            : h.status === 'degraded' ? 2
            : 3;
        items.push({ c, priority });
      }
    }
    items.sort((a, b) => a.priority - b.priority);
    return items.map((x) => x.c);
  }

  /** Lane members PLUS probation candidates — what the sentinel should probe. */
  laneCandidates(tier: RouteTier): ModelCandidate[] {
    return [...this.laneMembers(tier), ...this.probationCandidates(tier)];
  }

  snapshot(): Record<RouteTier, string[]> {
    return {
      fast: this.lanes.fast.map(key),
      reason: this.lanes.reason.map(key),
      deep: this.lanes.deep.map(key),
    };
  }
}
