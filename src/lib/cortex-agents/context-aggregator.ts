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
