/**
 * Semantic trace search — ARTEX-style `search_all_worker_traces`.
 *
 * The task archive is Cortex's execution-trace store: every terminal
 * task lands one JSONL record. Keyword filters (readArchive) miss
 * paraphrase — a scout looking for "why did the deploy fail" won't match
 * a record titled "vite middleware timeout". This module embeds archive
 * records once (disk-cached by content hash) and ranks by cosine
 * similarity against the query, so any agent can search the whole
 * fleet's work history — not just its own silo.
 *
 * Degrades honestly: when Ollama is unreachable it falls back to a
 * weighted keyword score so search never returns empty silently.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readArchive, type TaskArchiveRecord } from './archive';

const STATE_DIR = process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime');
const EMBED_CACHE_PATH = path.join(STATE_DIR, 'trace-embeddings.json');
const EMBED_ENDPOINT = () => ((process.env.OLLAMA_URL) || 'http://127.0.0.1:11434').replace(/\/$/, '');
const EMBED_MODEL = () => process.env.CORTEX_EMBED_MODEL || 'nomic-embed-text';
const ARCHIVE_SCAN_LIMIT = 400;

export interface TraceSearchHit {
  record: TaskArchiveRecord;
  score: number;
  /** 'semantic' | 'keyword-fallback' — callers can weight provenance. */
  mode: 'semantic' | 'keyword';
}

function recordText(r: TaskArchiveRecord): string {
  const res = typeof r.result === 'string' ? r.result : JSON.stringify(r.result ?? '');
  return [
    r.title, r.kind, r.status, r.agentId, r.agentName ?? '',
    r.error ?? '', res.slice(0, 600),
  ].filter(Boolean).join(' ').slice(0, 1800);
}

function recordKey(r: TaskArchiveRecord): string {
  return createHash('sha1').update(recordText(r)).digest('hex').slice(0, 16);
}

let embedCache: Record<string, number[]> | null = null;
function loadEmbedCache(): Record<string, number[]> {
  if (embedCache) return embedCache;
  try { embedCache = JSON.parse(fs.readFileSync(EMBED_CACHE_PATH, 'utf8')); }
  catch { embedCache = {}; }
  return embedCache!;
}

let cacheDirty = false;
let cacheTimer: ReturnType<typeof setTimeout> | null = null;
function persistEmbedCache(): void {
  if (cacheTimer) return;
  cacheTimer = setTimeout(() => {
    cacheTimer = null;
    if (!cacheDirty || !embedCache) return;
    cacheDirty = false;
    try {
      fs.mkdirSync(STATE_DIR, { recursive: true });
      const tmp = EMBED_CACHE_PATH + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(embedCache));
      fs.renameSync(tmp, EMBED_CACHE_PATH);
    } catch { /* best-effort */ }
  }, 5000);
  cacheTimer.unref?.();
}

async function embedBatch(texts: string[]): Promise<(number[] | null)[]> {
  try {
    const r = await fetch(`${EMBED_ENDPOINT()}/api/embed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: EMBED_MODEL(), input: texts.map((t) => t.slice(0, 1800)) }),
      signal: AbortSignal.timeout(20000),
    });
    if (!r.ok) return texts.map(() => null);
    const d: any = await r.json();
    const arr = d?.embeddings;
    if (!Array.isArray(arr)) return texts.map(() => null);
    return texts.map((_, i) => {
      const v = arr[i];
      return Array.isArray(v) && v.length > 8 ? v.map((x: number) => Number(x)) : null;
    });
  } catch {
    return texts.map(() => null);
  }
}

function cosine(a: number[], b: number[]): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}

/** Weighted keyword fallback — title hits outweigh body hits. */
function keywordScore(query: string, r: TaskArchiveRecord): number {
  const q = query.toLowerCase().split(/\s+/).filter((w) => w.length > 2);
  if (!q.length) return 0;
  const title = `${r.title} ${r.kind}`.toLowerCase();
  const body = recordText(r).toLowerCase();
  let score = 0;
  for (const w of q) {
    if (title.includes(w)) score += 3;
    else if (body.includes(w)) score += 1;
  }
  return score / q.length;
}

export interface TraceSearchOptions {
  limit?: number;
  agentId?: string;
  kind?: string;
  /** How many archive records to scan (newest first). Default 400. */
  scan?: number;
}

/**
 * Search the whole fleet's task archive by meaning. Returns hits with
 * cosine scores (semantic) or normalized keyword scores (fallback).
 */
export async function searchTraces(query: string, opts: TraceSearchOptions = {}): Promise<TraceSearchHit[]> {
  const q = String(query || '').trim();
  if (!q) return [];
  const limit = Math.min(Math.max(opts.limit ?? 8, 1), 50);
  const records = readArchive({
    agentId: opts.agentId, kind: opts.kind, limit: Math.min(Math.max(opts.scan ?? ARCHIVE_SCAN_LIMIT, 1), 2000),
  });
  if (!records.length) return [];

  const cache = loadEmbedCache();
  const keys = records.map(recordKey);
  const missingIdx: number[] = [];
  const texts: string[] = [];
  records.forEach((r, i) => {
    if (cache[keys[i]]) return;
    missingIdx.push(i);
    texts.push(recordText(r));
  });

  let queryVec: number[] | null = null;
  let semantic = false;
  if (missingIdx.length || !Object.keys(cache).length) {
    const all = await embedBatch([q, ...texts]);
    queryVec = all[0];
    if (queryVec) {
      semantic = true;
      all.slice(1).forEach((v, j) => {
        if (v) { cache[keys[missingIdx[j]]] = v; cacheDirty = true; }
      });
      if (cacheDirty) persistEmbedCache();
    }
  } else {
    const qv = await embedBatch([q]);
    queryVec = qv[0];
    semantic = !!queryVec;
  }

  const hits: TraceSearchHit[] = records.map((r, i) => {
    if (semantic && queryVec) {
      const v = cache[keys[i]];
      return { record: r, score: v ? cosine(queryVec, v) : -1, mode: 'semantic' as const };
    }
    return { record: r, score: keywordScore(q, r), mode: 'keyword' as const };
  });

  return hits
    .filter((h) => h.score > (semantic ? 0.15 : 0))
    .sort((a, b) => b.score - a.score || (b.record.finishedAt ?? 0) - (a.record.finishedAt ?? 0))
    .slice(0, limit);
}
