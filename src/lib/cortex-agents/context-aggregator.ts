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

export function gatherContextCached(
  needs: ContextNeed[],
  providers: ContextProvider[] | Record<string, ContextProvider>,
  opts: { timeoutMs?: number; sourceMaxChars?: number; ttlMs?: number } = {},
): Promise<ContextBundle> {
  const ttlMs = opts.ttlMs ?? 45_000;
  if (ttlMs <= 0) return gatherContext(needs, providers, opts);
  const kinds = (Array.isArray(providers) ? providers : Object.values(providers)).map((p) => p.kind);
  const key = cacheKey('ctx', needs, kinds);
  const hit = contextCache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.promise;
  const promise = gatherContext(needs, providers, opts);
  contextCache.set(key, { at: Date.now(), promise });
  evictOldest(contextCache);
  return promise;
}

export function gatherFieldsCached(
  needs: ContextFieldNeed[],
  providers: ContextFieldProvider[] | Record<string, ContextFieldProvider>,
  opts: { timeoutMs?: number; ttlMs?: number } = {},
): Promise<FieldBundle> {
  const ttlMs = opts.ttlMs ?? 45_000;
  if (ttlMs <= 0) return gatherFields(needs, providers, opts);
  const kinds = (Array.isArray(providers) ? providers : Object.values(providers)).map((p) => p.kind);
  const key = cacheKey('fld', needs, kinds);
  const hit = fieldCache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.promise;
  const promise = gatherFields(needs, providers, opts);
  fieldCache.set(key, { at: Date.now(), promise });
  evictOldest(fieldCache);
  return promise;
}
