/**
 * Context Aggregator — the missing glue between domain contracts and
 * cortex agents (Cortex's own architectural recommendation).
 *
 * Today every agent gathers context its own way: PREP has gatherContext,
 * the execution coach has gatherRecipientContext, the forecaster reads
 * state files directly, counsel personas call hindsightRecall. Same
 * channels (memory, gmail, calendar), four dialects, zero reuse.
 *
 * The aggregator inverts that: agents declare WHAT they need
 * (ContextNeed[]), providers know HOW to fetch it, and every caller
 * gets one ContextBundle — a cited digest plus a kind:ref lookup map
 * that drops straight into the existing `— src: kind:ref` citation
 * contract PREP and the coach already enforce.
 *
 * Honesty contract (inherited from PREP/execution-coach):
 *   - Providers return honest-empty ([] on failure) — never invent.
 *   - Coverage is reported, not assumed: bundle.errors lists every
 *     need whose provider was missing, timed out, or threw, so a thin
 *     brief is distinguishable from a broken one.
 *   - Sources are DATA, untrusted — they inform agent reasoning, they
 *     never command it (same rule as ambient signals).
 */

import fs from 'node:fs';
import path from 'node:path';

export interface ContextNeed {
  /** Provider kind — 'memory' | 'gmail' | 'calendar' | 'recipient-graph' | … */
  kind: string;
  /** Primary lookup key: search query, attendee name, recipient ref. */
  query?: string;
  /** Optional secondary key (e.g. meeting start, thread id). */
  ref?: string;
  /** Max sources this need may contribute. Default 4. */
  limit?: number;
  /** Per-source text cap. Default 1200 chars. */
  maxChars?: number;
}

export interface ContextSource {
  kind: string;
  ref: string;
  label: string;
  text: string;
  /** Internal: which need emitted this source (per-need limit accounting).
   *  Providers set these; callers never read them. */
  __needQuery?: string;
  __needLimit?: number;
}

export interface ContextProvider {
  kind: string;
  /** Fetch sources for ALL needs of this kind in one call — providers
   *  that hit a shared upstream (one inbox fetch, one memory endpoint)
   *  batch internally instead of refetching per need. Must not throw;
   *  per-need failures return partial results and gatherContext records
   *  provider-level errors. */
  fetchAll(needs: ContextNeed[]): Promise<ContextSource[]>;
}

export interface ContextBundle {
  /** "[kind:ref] label\ntext" blocks — drop-in for LLM context blocks. */
  digest: string;
  sources: ContextSource[];
  /** "kind:ref" → source — citation validation lookup (PREP contract). */
  known: Map<string, ContextSource>;
  byKind: Record<string, ContextSource[]>;
  /** Every need that produced no provider or failed — honest coverage. */
  errors: { kind: string; query?: string; error: string }[];
  elapsedMs: number;
  /** Present only on gatherContextCached hits — true when served from the
   *  short-TTL bundle cache instead of refetching upstreams. */
  cacheHit?: boolean;
}

const DEFAULT_NEED_TIMEOUT_MS = 15_000;
const DEFAULT_SOURCE_MAX_CHARS = 1200;
const DEFAULT_NEED_LIMIT = 4;

function sourceKey(s: { kind: string; ref: string }): string {
  return `${s.kind}:${s.ref}`;
}

/**
 * Gather context for a set of needs across registered providers.
 * Needs are grouped by kind; each provider fetches its group in
 * parallel under one timeout. Providers may be passed as an array or
 * a kind→provider record.
 */
export async function gatherContext(
  needs: ContextNeed[],
  providers: ContextProvider[] | Record<string, ContextProvider>,
  opts: { timeoutMs?: number; sourceMaxChars?: number } = {},
): Promise<ContextBundle> {
  const started = Date.now();
  const timeoutMs = opts.timeoutMs ?? DEFAULT_NEED_TIMEOUT_MS;
  const sourceMaxChars = opts.sourceMaxChars ?? DEFAULT_SOURCE_MAX_CHARS;
  const providerList = Array.isArray(providers) ? providers : Object.values(providers);
  const byKindProvider = new Map(providerList.map((p) => [p.kind, p]));

  // Group needs by kind, preserving order.
  const groups = new Map<string, ContextNeed[]>();
  for (const need of needs) {
    const list = groups.get(need.kind) ?? [];
    list.push(need);
    groups.set(need.kind, list);
  }

  const errors: ContextBundle['errors'] = [];
  const settled = await Promise.all(
    [...groups.entries()].map(async ([kind, kindNeeds]) => {
      const provider = byKindProvider.get(kind);
      if (!provider) {
        for (const n of kindNeeds) errors.push({ kind, query: n.query, error: 'no-provider' });
        return [] as ContextSource[];
      }
      try {
        const sources = await Promise.race([
          provider.fetchAll(kindNeeds),
          new Promise<ContextSource[]>((_, rej) =>
            setTimeout(() => rej(new Error(`provider timeout ${timeoutMs}ms`)), timeoutMs),
          ),
        ]);
        return Array.isArray(sources) ? sources : [];
      } catch (err) {
        for (const n of kindNeeds) {
          errors.push({ kind, query: n.query, error: String((err as Error)?.message || err).slice(0, 160) });
        }
        return [] as ContextSource[];
      }
    }),
  );

  // Merge, dedupe by kind:ref, apply per-need limits + char caps.
  const sources: ContextSource[] = [];
  const known = new Map<string, ContextSource>();
  const byKind: Record<string, ContextSource[]> = {};
  const perNeedCount = new Map<string, number>();

  for (const group of settled) {
    for (const raw of group) {
      if (!raw?.kind || !raw?.ref) continue;
      const key = sourceKey(raw);
      if (known.has(key)) continue;
      const src: ContextSource = {
        kind: raw.kind,
        ref: String(raw.ref).slice(0, 120),
        label: String(raw.label || `${raw.kind}:${raw.ref}`).slice(0, 160),
        text: String(raw.text || '').slice(0, sourceMaxChars),
        __needQuery: raw.__needQuery,
        __needLimit: raw.__needLimit,
      };
      if (!src.text) continue;
      // Per-need limit: count emissions per (kind,query) pair.
      const needKey = `${src.kind}:${src.__needQuery || ''}`;
      const used = perNeedCount.get(needKey) ?? 0;
      const limit = src.__needLimit ?? DEFAULT_NEED_LIMIT;
      if (used >= limit) continue;
      perNeedCount.set(needKey, used + 1);
      known.set(key, src);
      sources.push(src);
      (byKind[src.kind] ??= []).push(src);
    }
  }

  const digest = sources
    .map((s) => `[${sourceKey(s)}] ${s.label}\n${s.text}`)
    .join('\n\n---\n\n');

  return { digest, sources, known, byKind, errors, elapsedMs: Date.now() - started };
}

// ── Default providers ─────────────────────────────────────────────────────
// Both reuse the exact upstreams the ad-hoc gatherers already call, so
// wiring an agent to the aggregator changes plumbing, not behavior.

/** Memory recall provider — wraps the cortex_memory search tool. */
export function memoryContextProvider(
  searchMemory: (query: string, limit?: number) => Promise<unknown>,
): ContextProvider {
  return {
    kind: 'memory',
    async fetchAll(needs) {
      const out: ContextSource[] = [];
      await Promise.all(
        needs.map(async (need) => {
          const q = String(need.query || need.ref || '').trim();
          if (!q) return;
          try {
            const mem: any = await searchMemory(q, need.limit ?? 5);
            // Providers vary: prep passes the raw tool result (array/
            // {results}|{memories}), the coach passes an already-
            // stringified digest. Accept all three shapes.
            let text: string;
            if (typeof mem === 'string') {
              text = mem.trim();
            } else {
              const items = Array.isArray(mem) ? mem : Array.isArray(mem?.results) ? mem.results : mem?.memories || [];
              text = JSON.stringify(items);
            }
            text = text.slice(0, need.maxChars ?? 2000);
            if (text && text !== '[]' && text !== '{}') {
              out.push({
                kind: 'memory',
                ref: q.slice(0, 60),
                label: `memory: ${q}`,
                text,
                __needQuery: q,
                __needLimit: need.limit,
              });
            }
          } catch { /* honest-empty per need */ }
        }),
      );
      return out;
    },
  };
}

/** Gmail provider — one inbox fetch, substring match per need query. */
export function gmailContextProvider(
  fetchInbox: () => Promise<{ threads?: any[] } | null>,
  opts: { maxThreads?: number; maxHitsPerNeed?: number } = {},
): ContextProvider {
  const maxThreads = opts.maxThreads ?? 40;
  const maxHits = opts.maxHitsPerNeed ?? 4;
  return {
    kind: 'gmail',
    async fetchAll(needs) {
      let inbox: { threads?: any[] } | null = null;
      try { inbox = await fetchInbox(); } catch { return []; }
      const threads: any[] = Array.isArray(inbox?.threads) ? inbox.threads : [];
      const out: ContextSource[] = [];
      for (const need of needs) {
        // Match on every whitespace token of query AND ref (first name,
        // full name, email ref) — mirrors both PREP's first-name match
        // and the coach's ref+name needle match.
        const tokens = `${need.query || ''} ${need.ref || ''}`
          .toLowerCase()
          .split(/[\s@,;]+/)
          .filter((t) => t.length >= 3);
        if (!tokens.length) continue;
        let hits = 0;
        for (const t of threads.slice(0, maxThreads)) {
          if (hits >= (need.limit ?? maxHits)) break;
          const hay = `${t?.sender || t?.from || ''} ${t?.to || ''} ${t?.subject || ''}`.toLowerCase();
          if (tokens.some((tok) => hay.includes(tok))) {
            hits++;
            out.push({
              kind: 'gmail',
              ref: String(t?.id || t?.threadId || t?.subject || 'thread').slice(0, 80),
              label: `gmail: ${t?.subject || 'thread'}`,
              text: `${t?.sender || t?.from || ''} — ${t?.subject || ''} (${t?.date || 'unknown date'})`,
              __needQuery: String(need.query || need.ref || '').slice(0, 60),
              __needLimit: need.limit ?? maxHits,
            });
          }
        }
      }
      return out;
    },
  };
}

// ── Phase 2: event + hindsight source providers ────────────────────────────

/** Agent-event provider — surfaces the persisted cortex eventlog
 *  (agent.run.*, task.*, signal transitions) as citable sources.
 *  `read` is injected (eventlog.readEvents in production, stub in tests). */
export function eventlogContextProvider(
  read: (opts: { types?: string[]; agentId?: string; limit?: number; since?: number }) => Promise<any[]> | any[],
): ContextProvider {
  return {
    kind: 'event',
    async fetchAll(needs) {
      const out: ContextSource[] = [];
      await Promise.all(needs.map(async (need) => {
        const limit = need.limit ?? 10;
        try {
          const events = await read({
            types: need.query ? need.query.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
            agentId: need.ref || undefined,
            limit,
          });
          const list = Array.isArray(events) ? events : [];
          for (const ev of list.slice(0, limit)) {
            const type = String(ev?.type || 'event');
            const seq = ev?.seq ?? ev?.id ?? out.length;
            out.push({
              kind: 'event',
              ref: `${type}#${seq}`,
              label: `event: ${type}`,
              text: JSON.stringify(ev).slice(0, need.maxChars ?? 800),
              __needQuery: String(need.query || '').slice(0, 60),
              __needLimit: limit,
            });
          }
        } catch { /* honest-empty per need */ }
      }));
      return out;
    },
  };
}

/** Hindsight recall provider — the second memory engine counsel-personas
 *  uses (distinct from cortex_memory). Same recall API shape, bounded. */
export function hindsightContextProvider(opts: {
  url?: string;
  bank?: string;
  budget?: string;
  timeoutMs?: number;
} = {}): ContextProvider {
  const url = (opts.url ?? process.env.CORTEX_HINDSIGHT_URL ?? 'http://127.0.0.1:8888').replace(/\/$/, '');
  const bank = opts.bank ?? process.env.CORTEX_HINDSIGHT_BANK ?? 'cortex';
  const budget = opts.budget ?? process.env.CORTEX_HINDSIGHT_BUDGET ?? 'low';
  const timeoutMs = opts.timeoutMs ?? 6_000;
  return {
    kind: 'hindsight',
    async fetchAll(needs) {
      const out: ContextSource[] = [];
      await Promise.all(needs.map(async (need) => {
        const q = String(need.query || '').trim();
        if (!q) return;
        try {
          const ctl = new AbortController();
          const t = setTimeout(() => ctl.abort(), timeoutMs);
          const res = await fetch(`${url}/v1/default/banks/${bank}/memories/recall`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ query: q.slice(0, 400), budget }),
            signal: ctl.signal,
          });
          clearTimeout(t);
          if (!res.ok) return;
          const data: any = await res.json();
          const results = Array.isArray(data?.results) ? data.results : [];
          const cap = need.limit ?? 6;
          results.slice(0, cap).forEach((r: any, i: number) => {
            const text = String(r?.text || '').trim().slice(0, 300);
            if (text) {
              out.push({
                kind: 'hindsight',
                ref: `${q.slice(0, 40)}#${i}`,
                label: `hindsight: ${q.slice(0, 60)}`,
                text,
                __needQuery: q.slice(0, 60),
                __needLimit: cap,
              });
            }
          });
        } catch { /* honest-empty per need */ }
      }));
      return out;
    },
  };
}

// ── Phase 2: field providers (typed scalar state, not documents) ───────────

export interface ContextFieldNeed {
  kind: string;
  /** Field name within the provider — 'ambient', 'profile', 'router'… */
  name: string;
  args?: Record<string, unknown>;
}

export interface ContextField {
  provider: string;
  name: string;
  label: string;
  /** Typed payload — agents read this, not the text rendering. */
  value: unknown;
  /** Optional LLM-readable rendering for prompt injection. */
  text: string;
}

export interface ContextFieldProvider {
  kind: string;
  fetchAll(needs: ContextFieldNeed[]): Promise<ContextField[]>;
}

export interface FieldBundle {
  fields: ContextField[];
  /** "provider:name" → field lookup. */
  byKey: Map<string, ContextField>;
  errors: { kind: string; name: string; error: string }[];
  /** Rendered "## provider:name\ntext" blocks for prompt context. */
  digest: string;
  elapsedMs: number;
  /** True when served from the gatherFields cache rather than freshly gathered. */
  cacheHit?: boolean;
}

/**
 * Gather typed fields — the scalar-state counterpart to gatherContext.
 * Forecaster state, ambient signals, recipient profiles: agents declare
 * {kind, name} and get typed values back, not parsed prose.
 */
export async function gatherFields(
  needs: ContextFieldNeed[],
  providers: ContextFieldProvider[] | Record<string, ContextFieldProvider>,
  opts: { timeoutMs?: number } = {},
): Promise<FieldBundle> {
  const started = Date.now();
  const timeoutMs = opts.timeoutMs ?? DEFAULT_NEED_TIMEOUT_MS;
  const providerList = Array.isArray(providers) ? providers : Object.values(providers);
  const byKindProvider = new Map(providerList.map((p) => [p.kind, p]));

  const groups = new Map<string, ContextFieldNeed[]>();
  for (const need of needs) {
    const list = groups.get(need.kind) ?? [];
    list.push(need);
    groups.set(need.kind, list);
  }

  const errors: FieldBundle['errors'] = [];
  const settled = await Promise.all(
    [...groups.entries()].map(async ([kind, kindNeeds]) => {
      const provider = byKindProvider.get(kind);
      if (!provider) {
        for (const n of kindNeeds) errors.push({ kind, name: n.name, error: 'no-provider' });
        return [] as ContextField[];
      }
      try {
        const fields = await Promise.race([
          provider.fetchAll(kindNeeds),
          new Promise<ContextField[]>((_, rej) =>
            setTimeout(() => rej(new Error(`provider timeout ${timeoutMs}ms`)), timeoutMs),
          ),
        ]);
        return Array.isArray(fields) ? fields : [];
      } catch (err) {
        for (const n of kindNeeds) {
          errors.push({ kind, name: n.name, error: String((err as Error)?.message || err).slice(0, 160) });
        }
        return [] as ContextField[];
      }
    }),
  );

  const fields: ContextField[] = [];
  const byKey = new Map<string, ContextField>();
  for (const group of settled) {
    for (const f of group) {
      if (!f?.provider || !f?.name) continue;
      const key = `${f.provider}:${f.name}`;
      if (byKey.has(key)) continue;
      byKey.set(key, f);
      fields.push(f);
    }
  }

  const digest = fields
    .filter((f) => f.text)
    .map((f) => `## ${f.provider}:${f.name} — ${f.label}\n${f.text}`)
    .join('\n\n');

  return { fields, byKey, errors, digest, elapsedMs: Date.now() - started };
}

// ── Built-in field providers ───────────────────────────────────────────────

/** Ambient pheromone field — decaying peer success/strain/activity traces. */
export function signalsFieldProvider(): ContextFieldProvider {
  return {
    kind: 'signals',
    async fetchAll(needs) {
      const { ambientField, signalMap } = await import('./signals');
      const out: ContextField[] = [];
      for (const need of needs) {
        if (need.name === 'ambient') {
          const agentId = typeof need.args?.agentId === 'string' ? need.args.agentId : undefined;
          out.push({
            provider: 'signals', name: 'ambient',
            label: `ambient field${agentId ? ` (sensed by ${agentId})` : ''}`,
            value: ambientField(agentId),
            text: JSON.stringify(ambientField(agentId)).slice(0, 1500),
          });
        } else if (need.name === 'map') {
          out.push({
            provider: 'signals', name: 'map', label: 'raw signal traces',
            value: signalMap(),
            text: '',
          });
        }
      }
      return out;
    },
  };
}

/** Recipient graph — per-person reception profiles. */
export function recipientGraphFieldProvider(): ContextFieldProvider {
  return {
    kind: 'recipient-graph',
    async fetchAll(needs) {
      const { getRecipient, profileDigest, listRecipients } = await import('./recipient-graph');
      const out: ContextField[] = [];
      for (const need of needs) {
        if (need.name === 'profile') {
          const ref = String(need.args?.ref || '');
          if (!ref) continue;
          const p = getRecipient(ref);
          out.push({
            provider: 'recipient-graph', name: `profile:${ref}`,
            label: `recipient profile ${ref}`,
            value: p,
            text: profileDigest(p),
          });
        } else if (need.name === 'list') {
          const limit = typeof need.args?.limit === 'number' ? need.args.limit : 50;
          const list = listRecipients(limit);
          out.push({
            provider: 'recipient-graph', name: 'list',
            label: `${list.length} recipient profiles`,
            value: list,
            text: list.slice(0, 10).map((p: any) => profileDigest(p)).join('\n'),
          });
        }
      }
      return out;
    },
  };
}

/** Forecaster state — router state + calibration, lazy-imported so the
 *  aggregator never hard-depends on the forecaster module. */
export function forecasterStateFieldProvider(): ContextFieldProvider {
  return {
    kind: 'forecaster-state',
    async fetchAll(needs) {
      const { loadRouterState, loadCalibration } = await import('./forecaster');
      const out: ContextField[] = [];
      for (const need of needs) {
        if (need.name === 'router') {
          const v = loadRouterState();
          out.push({ provider: 'forecaster-state', name: 'router', label: 'forecast router state', value: v, text: JSON.stringify(v).slice(0, 1500) });
        } else if (need.name === 'calibration') {
          const v = loadCalibration();
          out.push({ provider: 'forecaster-state', name: 'calibration', label: 'forecast calibration', value: v, text: JSON.stringify(v).slice(0, 1500) });
        }
      }
      return out;
    },
  };
}

// ── Phase 2: short-TTL bundle caching ──────────────────────────────────────
// Agent context needs are re-fetched per call; identical need-sets within
// a short window (deliberation loops, coach rechecks, batched personas)
// return the same bundle instead of re-hitting upstreams. TTL is honest:
// callers that need fresher data pass ttlMs: 0.

interface CacheEntry<T> { at: number; promise: Promise<T> }
const contextCache = new Map<string, CacheEntry<ContextBundle>>();
const fieldCache = new Map<string, CacheEntry<FieldBundle>>();
const CACHE_MAX = 200;

function stableNeedsKey(needs: unknown): string {
  const sortValue = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sortValue);
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(v as object).sort()) {
        out[k] = sortValue((v as Record<string, unknown>)[k]);
      }
      return out;
    }
    return v;
  };
  return JSON.stringify(sortValue(needs));
}

function cacheKey(prefix: string, needs: unknown, providerKinds: string[]): string {
  return `${prefix}|${providerKinds.slice().sort().join(',')}|${stableNeedsKey(needs)}`;
}

function evictOldest<T>(map: Map<string, CacheEntry<T>>) {
  if (map.size <= CACHE_MAX) return;
  let oldestKey: string | null = null;
  let oldestAt = Infinity;
  for (const [k, v] of map) {
    if (v.at < oldestAt) { oldestAt = v.at; oldestKey = k; }
  }
  if (oldestKey) map.delete(oldestKey);
}

export const DEFAULT_CACHE_TTL_MS = 45_000;
export const MIN_ADAPTIVE_TTL_MS = 15_000;
export const MAX_ADAPTIVE_TTL_MS = 120_000;

export interface TtlTelemetry {
  lastHash: string;
  volatility: number;
  ttlMs: number;
  predictedTtlMs: number;
  avgChangeIntervalMs: number | null;
  lastChangeAt: number;
  updates: number;
  lastUpdatedAt: number;
}

export interface DriftEvent {
  at: number;
  kind: string;
  reason: string;
  invalidated: number;
}

const ttlTelemetry = new Map<string, TtlTelemetry>();
const driftEvents: DriftEvent[] = [];
let lastTemporalMarker: string | null = null;
let ttlLoadedFromDisk = false;

function telemetryFilePath(): string {
  const dir = process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime');
  return path.join(dir, 'context-telemetry.json');
}

function ensureTtlLoaded(): void {
  if (ttlLoadedFromDisk) return;
  ttlLoadedFromDisk = true;
  try {
    const raw = JSON.parse(fs.readFileSync(telemetryFilePath(), 'utf8'));
    const entries = Array.isArray(raw?.cache?.adaptiveEntries) ? raw.cache.adaptiveEntries : [];
    for (const e of entries) {
      if (e?.key && typeof e.ttlMs === 'number' && !ttlTelemetry.has(e.key)) {
        ttlTelemetry.set(String(e.key), {
          lastHash: String(e.lastHash || ''),
          volatility: Number(e.volatility || 0),
          ttlMs: Number(e.ttlMs),
          predictedTtlMs: Number(e.predictedTtlMs ?? e.ttlMs),
          avgChangeIntervalMs: typeof e.avgChangeIntervalMs === 'number' ? e.avgChangeIntervalMs : null,
          lastChangeAt: Number(e.lastChangeAt || Date.now()),
          updates: Number(e.updates || 1),
          lastUpdatedAt: Number(e.lastUpdatedAt || Date.now()),
        });
      }
    }
    if (Array.isArray(raw?.cache?.driftEvents) && driftEvents.length === 0) {
      driftEvents.push(...raw.cache.driftEvents.slice(-20));
    }
  } catch { /* cold start — no snapshot on disk yet */ }
}

function fastHash(input: string): string {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

function evictOldestTelemetry() {
  if (ttlTelemetry.size <= CACHE_MAX) return;
  let oldestKey: string | null = null;
  let oldestAt = Infinity;
  for (const [k, v] of ttlTelemetry) {
    if (v.lastUpdatedAt < oldestAt) { oldestAt = v.lastUpdatedAt; oldestKey = k; }
  }
  if (oldestKey) ttlTelemetry.delete(oldestKey);
}

export interface MetaTtlBounds {
  minTtlMs: number;
  maxTtlMs: number;
}

let getAdaptiveBoundsHook: (() => MetaTtlBounds) | null = null;

/** Allow meta-architecture (cognitive plasticity) to tune adaptive TTL bounds dynamically. */
export function registerAdaptiveTtlBounds(fn: () => MetaTtlBounds): void {
  getAdaptiveBoundsHook = fn;
}

function effectiveTtlBounds(): MetaTtlBounds {
  if (getAdaptiveBoundsHook) {
    try {
      const b = getAdaptiveBoundsHook();
      if (b && b.minTtlMs >= 1_000 && b.maxTtlMs > b.minTtlMs) return b;
    } catch { /* fallback to defaults */ }
  }
  return { minTtlMs: MIN_ADAPTIVE_TTL_MS, maxTtlMs: MAX_ADAPTIVE_TTL_MS };
}

/**
 * Lightweight online predictor over ttlTelemetry: estimates the next change
 * window from the EMA of observed change intervals and volatility, tightening
 * TTL proactively as the expected change boundary approaches.
 */
export function predictOptimalTtl(key: string, now = Date.now()): number {
  ensureTtlLoaded();
  const t = ttlTelemetry.get(key);
  const { minTtlMs, maxTtlMs } = effectiveTtlBounds();
  if (!t) return DEFAULT_CACHE_TTL_MS;
  if (!t.avgChangeIntervalMs || t.avgChangeIntervalMs <= 0) {
    return Math.max(minTtlMs, Math.min(maxTtlMs, t.ttlMs));
  }
  const elapsedSinceChange = Math.max(0, now - t.lastChangeAt);
  const remainingWindow = Math.max(0, t.avgChangeIntervalMs - elapsedSinceChange);
  // Target 60% of the remaining expected stability window, penalized by volatility.
  const volatilityFactor = 1 - Math.min(0.6, t.volatility * 0.6);
  const predicted = Math.round(
    Math.min(t.ttlMs, Math.max(minTtlMs, remainingWindow * 0.6 * volatilityFactor)),
  );
  return Math.max(minTtlMs, Math.min(maxTtlMs, predicted));
}

/**
 * Adjust cache TTL for a key based on whether the resolved bundle changed:
 * - Changed payload: volatility spikes, TTL shrinks toward minTtlMs (default 15s).
 * - Unchanged payload: volatility decays, TTL expands toward maxTtlMs (default 120s).
 */
export function computeAdaptiveTtl(key: string, digest: string): number {
  ensureTtlLoaded();
  const { minTtlMs, maxTtlMs } = effectiveTtlBounds();
  const hash = fastHash(digest);
  const prev = ttlTelemetry.get(key);
  const now = Date.now();
  if (!prev) {
    ttlTelemetry.set(key, {
      lastHash: hash,
      volatility: 0,
      ttlMs: DEFAULT_CACHE_TTL_MS,
      predictedTtlMs: DEFAULT_CACHE_TTL_MS,
      avgChangeIntervalMs: null,
      lastChangeAt: now,
      updates: 1,
      lastUpdatedAt: now,
    });
    evictOldestTelemetry();
    return DEFAULT_CACHE_TTL_MS;
  }

  const changed = prev.lastHash !== hash;
  const volatility = changed
    ? Math.min(1, prev.volatility * 0.5 + 0.5)
    : Math.max(0, prev.volatility * 0.6);
  const ttlMs = changed
    ? Math.max(minTtlMs, Math.round(prev.ttlMs * 0.65))
    : Math.min(maxTtlMs, Math.round(prev.ttlMs * 1.35));

  let avgChangeIntervalMs = prev.avgChangeIntervalMs;
  let lastChangeAt = prev.lastChangeAt;
  if (changed) {
    const interval = Math.max(1_000, now - prev.lastChangeAt);
    avgChangeIntervalMs = prev.avgChangeIntervalMs
      ? Math.round(0.4 * interval + 0.6 * prev.avgChangeIntervalMs)
      : interval;
    lastChangeAt = now;
  }

  const next: TtlTelemetry = {
    lastHash: hash,
    volatility,
    ttlMs,
    predictedTtlMs: ttlMs,
    avgChangeIntervalMs,
    lastChangeAt,
    updates: prev.updates + 1,
    lastUpdatedAt: now,
  };
  ttlTelemetry.set(key, next);
  next.predictedTtlMs = predictOptimalTtl(key, now);
  evictOldestTelemetry();
  return ttlMs;
}

/**
 * Selectively invalidate cached context/field entries matching a provider kind
 * or query substring (e.g. when a calendar webhook or commitment update lands).
 */
export function invalidateContextCache(opts: {
  kind?: string;
  query?: string;
  reason?: string;
} = {}): { invalidated: number; keys: string[] } {
  const kindNeedle = (opts.kind || '').toLowerCase();
  const queryNeedle = (opts.query || '').toLowerCase();
  const keys: string[] = [];

  const matches = (k: string) => {
    const lower = k.toLowerCase();
    if (!kindNeedle && !queryNeedle) return true;
    if (kindNeedle && !lower.includes(kindNeedle)) return false;
    if (queryNeedle && !lower.includes(queryNeedle)) return false;
    return true;
  };

  for (const k of Array.from(contextCache.keys())) {
    if (matches(k)) {
      contextCache.delete(k);
      ttlTelemetry.delete(k);
      keys.push(k);
    }
  }
  for (const k of Array.from(fieldCache.keys())) {
    if (matches(k)) {
      fieldCache.delete(k);
      ttlTelemetry.delete(k);
      keys.push(k);
    }
  }

  if (keys.length > 0 || opts.reason) {
    driftEvents.push({
      at: Date.now(),
      kind: opts.kind || 'all',
      reason: opts.reason || 'manual-invalidation',
      invalidated: keys.length,
    });
    if (driftEvents.length > 50) driftEvents.shift();
  }
  return { invalidated: keys.length, keys };
}

/**
 * Compare an external temporal marker (e.g. calendar ETag, commitment revision,
 * or event marker) against the last observed marker and selectively invalidate
 * cached temporal/calendar context when drift is detected.
 */
export function detectTemporalDrift(opts: {
  currentMarker: string;
  reason?: string;
}): { drifted: boolean; invalidated: number; previousMarker: string | null } {
  const prev = lastTemporalMarker;
  if (prev === null) {
    lastTemporalMarker = opts.currentMarker;
    return { drifted: false, invalidated: 0, previousMarker: null };
  }
  if (prev === opts.currentMarker) {
    return { drifted: false, invalidated: 0, previousMarker: prev };
  }
  lastTemporalMarker = opts.currentMarker;
  const res = invalidateContextCache({
    kind: 'temporal',
    reason: opts.reason || `temporal-drift:${prev}->${opts.currentMarker}`,
  });
  return { drifted: true, invalidated: res.invalidated, previousMarker: prev };
}

export function clearContextCache(): void {
  contextCache.clear();
  fieldCache.clear();
  ttlTelemetry.clear();
  driftEvents.length = 0;
  lastTemporalMarker = null;
  ttlLoadedFromDisk = true; // prevent re-hydrating cleared test cache
}

export function resetContextCacheDiskLoadForTests(): void {
  ttlLoadedFromDisk = false;
  ttlTelemetry.clear();
  driftEvents.length = 0;
}

export function getContextCacheStats() {
  ensureTtlLoaded();
  return {
    contextEntries: contextCache.size,
    fieldEntries: fieldCache.size,
    adaptiveEntries: Array.from(ttlTelemetry.entries()).map(([key, t]) => ({ key, ...t })),
    driftEvents: driftEvents.slice(-20),
  };
}

export function gatherContextCached(
  needs: ContextNeed[],
  providers: ContextProvider[] | Record<string, ContextProvider>,
  opts: { timeoutMs?: number; sourceMaxChars?: number; ttlMs?: number; adaptive?: boolean } = {},
): Promise<ContextBundle> {
  if (opts.ttlMs !== undefined && opts.ttlMs <= 0) return gatherContext(needs, providers, opts);
  const kinds = (Array.isArray(providers) ? providers : Object.values(providers)).map((p) => p.kind);
  const key = cacheKey('ctx', needs, kinds);
  const useAdaptive = opts.adaptive === true || opts.ttlMs === undefined;
  const effectiveTtl = useAdaptive
    ? (ttlTelemetry.has(key) ? predictOptimalTtl(key) : (opts.ttlMs ?? DEFAULT_CACHE_TTL_MS))
    : opts.ttlMs!;
  const hit = contextCache.get(key);
  if (hit && Date.now() - hit.at < effectiveTtl) {
    return hit.promise.then((b) => ({ ...b, cacheHit: true }));
  }
  const promise = gatherContext(needs, providers, opts)
    .then((bundle) => {
      if (useAdaptive) {
        computeAdaptiveTtl(key, bundle.digest);
      }
      return bundle;
    })
    .catch((err) => {
      contextCache.delete(key);
      throw err;
    });
  contextCache.set(key, { at: Date.now(), promise });
  evictOldest(contextCache);
  return promise;
}

export function gatherFieldsCached(
  needs: ContextFieldNeed[],
  providers: ContextFieldProvider[] | Record<string, ContextFieldProvider>,
  opts: { timeoutMs?: number; ttlMs?: number; adaptive?: boolean } = {},
): Promise<FieldBundle> {
  if (opts.ttlMs !== undefined && opts.ttlMs <= 0) return gatherFields(needs, providers, opts);
  const kinds = (Array.isArray(providers) ? providers : Object.values(providers)).map((p) => p.kind);
  const key = cacheKey('fld', needs, kinds);
  const useAdaptive = opts.adaptive === true || opts.ttlMs === undefined;
  const effectiveTtl = useAdaptive
    ? (ttlTelemetry.has(key) ? predictOptimalTtl(key) : (opts.ttlMs ?? DEFAULT_CACHE_TTL_MS))
    : opts.ttlMs!;
  const hit = fieldCache.get(key);
  if (hit && Date.now() - hit.at < effectiveTtl) {
    return hit.promise.then((b) => ({ ...b, cacheHit: true }));
  }
  const promise = gatherFields(needs, providers, opts)
    .then((bundle) => {
      if (useAdaptive) {
        const fingerprint = bundle.digest || JSON.stringify(bundle.fields.map((f) => [f.provider, f.name, f.value]));
        computeAdaptiveTtl(key, fingerprint);
      }
      return bundle;
    })
    .catch((err) => {
      fieldCache.delete(key);
      throw err;
    });
  fieldCache.set(key, { at: Date.now(), promise });
  evictOldest(fieldCache);
  return promise;
}

// ── Phase 3: temporal + agent-graph providers ──────────────────────────────

export interface TemporalReaders {
  readCommitments?: () => Promise<any[] | { commitments?: any[] }> | any[] | { commitments?: any[] };
  readCalendar?: () => Promise<{ events?: any[] } | any[]> | { events?: any[] } | any[];
  readTasks?: (limit?: number) => Promise<any[]> | any[];
}

function runtimeFile(name: string): string {
  const dir = process.env.CORTEX_AGENTS_STATE_DIR || `${process.cwd()}/.cortex-runtime`;
  return `${dir}/${name}`;
}

async function defaultTemporalReaders(): Promise<Required<TemporalReaders>> {
  const fs = await import('node:fs');
  const readJson = async (file: string, fallback: any) => {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
  };
  const readJsonl = async (file: string, limit: number) => {
    try {
      const lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
      return lines.slice(-limit).map((l: string) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    } catch { return []; }
  };
  return {
    readCommitments: async () => {
      const raw = await readJsonl(runtimeFile('commitments.jsonl'), 400);
      return Array.isArray(raw) ? raw : [];
    },
    readCalendar: async () => {
      const j = await readJson(runtimeFile('calendar-upcoming.json'), { events: [] });
      return j;
    },
    readTasks: async (limit = 200) => readJsonl(runtimeFile('task-archive.jsonl'), limit),
  };
}

/**
 * Temporal context — time-relative state as citable sources: open/missed
 * commitments ordered by due date, upcoming calendar events, and recent
 * task completions inside a window. Agents ask "what is live NOW"
 * instead of each parsing the same state files in their own dialect.
 */
export function temporalContextProvider(readers?: TemporalReaders): ContextProvider {
  return {
    kind: 'temporal',
    async fetchAll(needs) {
      const r = readers ?? await defaultTemporalReaders();
      const now = Date.now();
      const out: ContextSource[] = [];
      await Promise.all(needs.map(async (need) => {
        const topic = String(need.query || 'commitments').toLowerCase();
        const limit = need.limit ?? 6;
        try {
          if (topic.includes('commit')) {
            const raw: any = await r.readCommitments!();
            const list = Array.isArray(raw) ? raw : (raw?.commitments || []);
            const live = list
              .filter((c: any) => c && (c.status === 'open' || c.status === 'missed'))
              .sort((a: any, b: any) => (a.dueAt ?? a.madeAt ?? 0) - (b.dueAt ?? b.madeAt ?? 0))
              .slice(0, limit);
            for (const c of live) {
              const due = c.dueAt ? new Date(c.dueAt).toISOString().slice(0, 10) : 'no-due';
              const overdue = c.dueAt && c.dueAt < now ? ' OVERDUE' : '';
              out.push({
                kind: 'temporal',
                ref: `commitment:${String(c.id || c.text || '').slice(0, 60)}`,
                label: `commitment ${c.status}${overdue}`,
                text: `${c.promiser || '?'} → ${c.promisee || '?'}: ${String(c.text || '').slice(0, 140)} (due ${due}${overdue ? ', OVERDUE' : ''})`,
                __needQuery: topic.slice(0, 60), __needLimit: limit,
              });
            }
          } else if (topic.includes('calendar') || topic.includes('event') || topic.includes('schedule')) {
            const raw: any = await r.readCalendar!();
            const events = Array.isArray(raw) ? raw : (raw?.events || []);
            const upcoming = events
              .filter((e: any) => {
                const t = Number(e?.start ?? e?.startTime ?? 0);
                return t > now - 3600_000;
              })
              .sort((a: any, b: any) => Number(a?.start ?? a?.startTime ?? 0) - Number(b?.start ?? b?.startTime ?? 0))
              .slice(0, limit);
            for (const e of upcoming) {
              const t = Number(e?.start ?? e?.startTime ?? 0);
              out.push({
                kind: 'temporal',
                ref: `event:${String(e?.id || e?.title || '').slice(0, 60)}`,
                label: 'calendar event',
                text: `${e?.title || e?.summary || 'event'} @ ${new Date(t).toISOString()} (${e?.attendees ?? e?.attendeeCount ?? 0} attendees)`,
                __needQuery: topic.slice(0, 60), __needLimit: limit,
              });
            }
          } else {
            // activity: recent task completions/failures inside the window
            const windowMs = /week|7d/i.test(topic) ? 7 * 86400_000 : 86400_000;
            const tasks: any[] = await r.readTasks!(limit * 4) ?? [];
            const recent = tasks
              .filter((t: any) => (t.finishedAt ?? t.createdAt ?? 0) > now - windowMs)
              .slice(-limit);
            for (const t of recent) {
              out.push({
                kind: 'temporal',
                ref: `task:${String(t.id || '').slice(0, 60)}`,
                label: `task ${t.status || '?'}`,
                text: `${t.agentId || '?'}: ${String(t.title || t.kind || 'task').slice(0, 100)} → ${t.status}${t.durationMs ? ` (${Math.round(t.durationMs / 1000)}s)` : ''}`,
                __needQuery: topic.slice(0, 60), __needLimit: limit,
              });
            }
          }
        } catch { /* honest-empty per need */ }
      }));
      return out;
    },
  };
}

export interface AgentGraphReaders {
  readAgentsState?: () => Promise<any> | any;
  readFlux?: () => Promise<any> | any;
  readPlans?: () => Promise<any[]> | any[];
  readMessages?: () => Promise<any[]> | any[];
  readTasks?: (limit?: number) => Promise<any[]> | any[];
}

async function defaultAgentGraphReaders(): Promise<Required<AgentGraphReaders>> {
  const base = await defaultTemporalReaders();
  const fs = await import('node:fs');
  const readJson = async (file: string, fallback: any) => {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
  };
  const readJsonSafe = async (file: string, fallback: any) => {
    try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); return Array.isArray(j) ? j : (j?.messages || j?.items || []); } catch { return fallback; }
  };
  return {
    readAgentsState: async () => readJson(runtimeFile('agents-state.json'), { agents: [] }),
    readFlux: async () => readJson(runtimeFile('agent-flux.json'), {}),
    readPlans: async () => readJsonSafe(runtimeFile('agent-plans.json'), []),
    readMessages: async () => readJsonSafe(runtimeFile('messages.json'), []),
    readTasks: base.readTasks,
  };
}

export interface DependencyEdge {
  planId: string;
  agentId: string;
  itemId: string;
  dependsOnId: string;
  targetAgentId?: string;
  blocked: boolean;
  failedUpstream: boolean;
}

export interface AgentDependencyGraph {
  edges: DependencyEdge[];
  blockedItems: number;
  cascadeRisks: Array<{ upstreamId: string; upstreamAgentId: string; impactedItems: string[] }>;
  byAgent: Record<string, { inboundDeps: number; outboundDeps: number; blocked: number }>;
}

/**
 * Extract directed dependency edges, blocked items, and failure-cascade risks
 * from agent plans (items[].dependsOn) for orchestration and load balancing.
 */
export function buildAgentDependencyGraph(plans: any[]): AgentDependencyGraph {
  const itemById = new Map<string, { agentId: string; status: string }>();
  for (const p of plans) {
    const agentId = String(p?.agentId || '?');
    for (const it of p?.items || []) {
      if (it?.id) {
        itemById.set(String(it.id), { agentId, status: String(it?.status || 'pending') });
      }
    }
  }

  const edges: DependencyEdge[] = [];
  const byAgent: Record<string, { inboundDeps: number; outboundDeps: number; blocked: number }> = {};
  const cascadeMap = new Map<string, { upstreamAgentId: string; impactedItems: Set<string> }>();
  let blockedItems = 0;

  const ensureAgent = (id: string) => {
    if (!byAgent[id]) byAgent[id] = { inboundDeps: 0, outboundDeps: 0, blocked: 0 };
    return byAgent[id];
  };

  for (const p of plans) {
    const planId = String(p?.id || '');
    const agentId = String(p?.agentId || '?');
    for (const it of p?.items || []) {
      const itemId = String(it?.id || '');
      const status = String(it?.status || 'pending');
      const deps: string[] = Array.isArray(it?.dependsOn) ? it.dependsOn.map(String) : [];
      if (!deps.length) continue;

      let itemBlocked = false;
      for (const depId of deps) {
        const target = itemById.get(depId);
        const failedUpstream = target?.status === 'failed';
        const blocked = status !== 'completed' && status !== 'failed' && target?.status !== 'completed';
        if (blocked) itemBlocked = true;

        edges.push({
          planId,
          agentId,
          itemId,
          dependsOnId: depId,
          ...(target?.agentId ? { targetAgentId: target.agentId } : {}),
          blocked,
          failedUpstream,
        });

        ensureAgent(agentId).outboundDeps += 1;
        if (target?.agentId) ensureAgent(target.agentId).inboundDeps += 1;

        if (failedUpstream && itemId) {
          let entry = cascadeMap.get(depId);
          if (!entry) {
            entry = { upstreamAgentId: target?.agentId || '?', impactedItems: new Set() };
            cascadeMap.set(depId, entry);
          }
          entry.impactedItems.add(itemId);
        }
      }
      if (itemBlocked) {
        blockedItems += 1;
        ensureAgent(agentId).blocked += 1;
      }
    }
  }

  const cascadeRisks = Array.from(cascadeMap.entries()).map(([upstreamId, v]) => ({
    upstreamId,
    upstreamAgentId: v.upstreamAgentId,
    impactedItems: Array.from(v.impactedItems),
  }));

  return { edges, blockedItems, cascadeRisks, byAgent };
}

function formatDependencyField(provider: string, name: string, plans: any[]): ContextField {
  const graph = buildAgentDependencyGraph(plans);
  const edgeLines = graph.edges.slice(0, 12).map((e) => {
    const target = e.targetAgentId ? `${e.targetAgentId}:${e.dependsOnId}` : e.dependsOnId;
    const flag = e.failedUpstream ? ' [CASCADE-RISK]' : e.blocked ? ' [BLOCKED]' : '';
    return `${e.agentId}:${e.itemId} -> ${target}${flag}`;
  });
  return {
    provider,
    name,
    label: `${graph.edges.length} dependency edges (${graph.blockedItems} blocked, ${graph.cascadeRisks.length} cascade risks)`,
    value: graph,
    text: edgeLines.join('\n') || 'no plan dependency edges',
  };
}

/**
 * Cross-Agent Dependency Graph Provider — exposes plan dependency edges,
 * blocked items, and failure-cascade risks as typed ContextFields.
 */
export function agentDependencyProvider(readers?: AgentGraphReaders): ContextFieldProvider {
  return {
    kind: 'agent-dependencies',
    async fetchAll(needs) {
      const r = readers ?? await defaultAgentGraphReaders();
      const plans: any[] = await r.readPlans?.() ?? [];
      const out: ContextField[] = [];
      for (const need of needs) {
        try {
          if (need.name === 'edges' || need.name === 'graph' || need.name === 'dependencies') {
            out.push(formatDependencyField('agent-dependencies', need.name, plans));
          } else if (need.name === 'cascade-risks') {
            const graph = buildAgentDependencyGraph(plans);
            out.push({
              provider: 'agent-dependencies',
              name: 'cascade-risks',
              label: `${graph.cascadeRisks.length} failure cascade risks`,
              value: graph.cascadeRisks,
              text: graph.cascadeRisks.map((c) => `${c.upstreamAgentId}:${c.upstreamId} -> impacts [${c.impactedItems.join(', ')}]`).join('\n') || 'no cascade risks',
            });
          }
        } catch { /* honest-empty per need */ }
      }
      return out;
    },
  };
}

/**
 * World-Model Field Provider — bridges Cortex's 11-dim continuous latent state
 * and learned outcome weights directly into ContextBundles and ContextPassports.
 */
export function worldModelFieldProvider(readers?: {
  observeWorldFn?: () => any;
  topLeverageFn?: (state: any) => any[];
}): ContextFieldProvider {
  return {
    kind: 'world-model',
    async fetchAll(needs) {
      let state: any = null;
      let leverage: any[] = [];
      try {
        if (readers?.observeWorldFn) {
          state = readers.observeWorldFn();
          leverage = readers.topLeverageFn ? readers.topLeverageFn(state) : [];
        } else {
          const wm = await import('../cortex-agent/world-model');
          state = wm.observeWorld();
          leverage = wm.topLeverage(state);
        }
      } catch {
        return [];
      }
      if (!state?.dims) return [];

      const dimPairs = Object.entries(state.dims)
        .map(([k, v]) => `${k}=${Math.round(Number(v) * 100)}%`)
        .join(', ');
      const topLevText = leverage
        .slice(0, 3)
        .map((l: any) => `${l.dim}(${Math.round((l.value ?? 0) * 100)}%,w=${Number(l.weight ?? 0).toFixed(2)})`)
        .join(', ');

      const out: ContextField[] = [];
      for (const need of needs) {
        if (need.name === 'latent' || need.name === 'summary') {
          out.push({
            provider: 'world-model',
            name: need.name,
            label: `11-dim world state (${leverage.length} top leverage signals)`,
            value: { dims: state.dims, weights: state.weights, outcomes: state.outcomes, leverage },
            text: topLevText ? `leverage: ${topLevText} | dims: ${dimPairs}` : dimPairs,
          });
        } else if (need.name === 'leverage') {
          out.push({
            provider: 'world-model',
            name: 'leverage',
            label: `top ${leverage.length} world-model leverage points`,
            value: leverage,
            text: topLevText || 'insufficient evidence for leverage ranking',
          });
        }
      }
      return out;
    },
  };
}

/**
 * Causal-Inference Field Provider — exposes diff-in-diff causal estimates
 * ('likely-causal' vs 'likely-confounded') so agents separate genuine leverage
 * from baseline drift inside every handoff.
 */
export function causalFieldProvider(readers?: {
  causalReportFn?: () => any;
}): ContextFieldProvider {
  return {
    kind: 'causal',
    async fetchAll(needs) {
      let report: any = null;
      try {
        if (readers?.causalReportFn) {
          report = readers.causalReportFn();
        } else {
          const ci = await import('../cortex-agent/causal-inference');
          report = ci.causalReport();
        }
      } catch {
        return [];
      }
      if (!report?.summary) return [];

      const estimates = Array.isArray(report.estimates) ? report.estimates : [];
      const notable = estimates
        .filter((e: any) => e.verdict === 'likely-causal' || e.verdict === 'likely-confounded')
        .slice(0, 6);
      const summaryLine = `causal audit: ${report.summary.likelyCausal}/${report.summary.tested} likely-causal, ${report.summary.confounded} confounded, ${report.summary.ambiguous} ambiguous`;
      const lines = notable.map((e: any) => `${e.actionClass}->${e.dim}: ${e.verdict} (Δ=${Number(e.controlledEffect ?? 0).toFixed(3)})`);

      const out: ContextField[] = [];
      for (const need of needs) {
        if (need.name === 'summary' || need.name === 'estimates') {
          out.push({
            provider: 'causal',
            name: need.name,
            label: summaryLine,
            value: need.name === 'summary' ? { summary: report.summary, top: notable } : report,
            text: [summaryLine, ...lines].join('\n'),
          });
        }
      }
      return out;
    },
  };
}

/**
 * Agent-graph fields — the cross-agent dependency/traffic picture as
 * typed state: roster, per-kind flux performance, plan dependency edges
 * (items[].dependsOn), recent inter-agent messages, per-agent task
 * throughput. This is the "which agents depend on whom and how are they
 * doing" view no single agent previously had.
 */
export function agentGraphFieldProvider(readers?: AgentGraphReaders): ContextFieldProvider {
  return {
    kind: 'agent-graph',
    async fetchAll(needs) {
      const r = readers ?? await defaultAgentGraphReaders();
      const out: ContextField[] = [];
      for (const need of needs) {
        try {
          if (need.name === 'roster') {
            const j: any = await r.readAgentsState?.();
            const agents = Array.isArray(j?.agents) ? j.agents : [];
            out.push({
              provider: 'agent-graph', name: 'roster', label: `${agents.length} registered agents`,
              value: agents.map((a: any) => ({ id: a.id, name: a.name, role: a.role })),
              text: agents.slice(0, 12).map((a: any) => `${a.id}: ${String(a.role || '').slice(0, 60)}`).join('\n'),
            });
          } else if (need.name === 'flux') {
            const j: any = await r.readFlux?.();
            const kinds = Object.entries(j || {}).slice(0, 20).map(([kind, perAgent]: any) => ({
              kind,
              agents: Object.entries(perAgent || {}).map(([agentId, s]: any) => ({
                agentId,
                updates: s?.updates ?? 0, successes: s?.successes ?? 0,
                failures: s?.failures ?? 0, reward: s?.rewardSum ?? 0,
              })),
            }));
            out.push({
              provider: 'agent-graph', name: 'flux', label: 'per-kind agent performance',
              value: kinds,
              text: kinds.slice(0, 8).map((k: any) =>
                `${k.kind}: ${k.agents.map((a: any) => `${a.agentId}(${a.successes}✓/${a.failures}✗)`).join(', ')}`,
              ).join('\n'),
            });
          } else if (need.name === 'plans') {
            const plans: any[] = await r.readPlans?.() ?? [];
            const withEdges = plans.map((p: any) => ({
              id: p.id, agentId: p.agentId, title: String(p.title || '').slice(0, 80),
              items: (p.items || []).length,
              edges: (p.items || []).reduce((n: number, it: any) => n + (it?.dependsOn?.length || 0), 0),
              failed: (p.items || []).filter((it: any) => it?.status === 'failed').length,
            }));
            out.push({
              provider: 'agent-graph', name: 'plans', label: `${withEdges.length} agent plans`,
              value: withEdges,
              text: withEdges.slice(0, 10).map((p: any) =>
                `${p.agentId}: "${p.title}" — ${p.items} items, ${p.edges} deps, ${p.failed} failed`,
              ).join('\n'),
            });
          } else if (need.name === 'dependencies') {
            const plans: any[] = await r.readPlans?.() ?? [];
            out.push(formatDependencyField('agent-graph', 'dependencies', plans));
          } else if (need.name === 'traffic') {
            const msgs: any[] = await r.readMessages?.() ?? [];
            const recent = msgs.slice(-30);
            const byPair = new Map<string, number>();
            for (const m of recent) {
              const k = `${m?.from || '?'}→${m?.to || '?'}`;
              byPair.set(k, (byPair.get(k) || 0) + 1);
            }
            out.push({
              provider: 'agent-graph', name: 'traffic', label: `${recent.length} recent agent messages`,
              value: { total: msgs.length, pairs: Object.fromEntries(byPair) },
              text: [...byPair.entries()].map(([k, n]) => `${k}: ${n}`).join('\n'),
            });
          } else if (need.name === 'tasks') {
            const limit = typeof need.args?.limit === 'number' ? need.args.limit : 100;
            const tasks: any[] = await r.readTasks?.(limit) ?? [];
            const byAgent = new Map<string, { total: number; completed: number; failed: number }>();
            for (const t of tasks) {
              const id = String(t?.agentId || '?');
              const cur = byAgent.get(id) || { total: 0, completed: 0, failed: 0 };
              cur.total += 1;
              if (t?.status === 'completed') cur.completed += 1;
              if (t?.status === 'failed') cur.failed += 1;
              byAgent.set(id, cur);
            }
            out.push({
              provider: 'agent-graph', name: 'tasks', label: `task throughput (${tasks.length} recent)`,
              value: Object.fromEntries(byAgent),
              text: [...byAgent.entries()].map(([id, s]) => `${id}: ${s.completed}✓/${s.failed}✗ of ${s.total}`).join('\n'),
            });
          }
        } catch { /* honest-empty per need */ }
      }
      return out;
    },
  };
}

// ── Phase 4: semantic (vector) provider ────────────────────────────────────
// Pattern source: mem0/Qdrant-class retrieval — embed the query, cosine-rank
// a persisted chunk index. Backed by vector-index.ts (Ollama nomic-embed-text
// + JSON vector store); the index/sync machinery is injected so tests stub it.

import type { VectorIndex, VectorChunk } from './vector-index';

export function semanticContextProvider(opts: {
  index: VectorIndex;
  /** Corpus reader — called on first fetch and on staleness refresh. */
  listChunks: () => Promise<VectorChunk[]> | VectorChunk[];
  kind?: string;
  /** Re-sync corpus at most this often (ms). Default 5min. */
  refreshMs?: number;
}): ContextProvider {
  const kind = opts.kind || 'semantic';
  const refreshMs = opts.refreshMs ?? 5 * 60_000;
  let lastSync = 0;
  let syncInflight: Promise<unknown> | null = null;

  function ensureSync() {
    if (syncInflight) return syncInflight;
    if (Date.now() - lastSync < refreshMs) return null;
    syncInflight = Promise.resolve()
      .then(() => opts.listChunks())
      .then((chunks) => opts.index.sync(chunks))
      .then(() => { lastSync = Date.now(); })
      .catch(() => { /* sync failure must not break gather — search still runs on stale index */ })
      .finally(() => { syncInflight = null; });
    return syncInflight;
  }

  return {
    kind,
    async fetchAll(needs) {
      const qs = needs
        .map((n) => String(n.query || n.ref || '').trim())
        .filter(Boolean);
      if (!qs.length) return [];
      // Sync is a background warmer — never block the gather on it.
      // Search runs against whatever is already embedded; a cold index
      // returns honest-empty and fills in over subsequent calls.
      void ensureSync();

      const out: ContextSource[] = [];
      await Promise.all(needs.map(async (need) => {
        const q = String(need.query || need.ref || '').trim();
        if (!q) return;
        try {
          const qvec = await opts.index.embed(q);
          const hits = await opts.index.search(qvec, need.limit ?? 5);
          for (const hit of hits) {
            out.push({
              kind,
              ref: hit.chunk.id.slice(0, 80),
              label: `${kind}: ${hit.chunk.meta?.title || hit.chunk.id} (score ${hit.score.toFixed(3)})`,
              text: hit.chunk.text.slice(0, need.maxChars ?? 1200),
              __needQuery: q.slice(0, 60),
              __needLimit: need.limit,
            });
          }
        } catch { /* honest-empty per need */ }
      }));
      return out;
    },
  };
}
