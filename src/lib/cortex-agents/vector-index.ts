/**
 * Cortex vector index — embedded semantic retrieval for the context
 * aggregator (pattern borrowed from mem0/Qdrant-class systems, minus
 * the infra: cosine ranking over persisted embeddings, Ollama
 * nomic-embed-text as the embedder in production).
 *
 * Storage: .cortex-runtime/vector-index.json — { id: { hash, vec } }.
 * Vectors are only re-embedded when the chunk text hash changes, so a
 * refresh scan costs embeddings only for new/edited chunks.
 *
 * Honest-empty contract: embed/search failures surface as errors[] in
 * the ContextBundle via the provider — never silently absorbed.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export interface VectorChunk {
  id: string;
  text: string;
  meta?: Record<string, string>;
}

export interface VectorHit {
  chunk: VectorChunk;
  score: number;
}

export interface VectorIndex {
  /** Embed one text → vector. Throws on failure (provider reports it). */
  embed(text: string): Promise<number[]>;
  /** Ensure every chunk is embedded; returns counts for telemetry. */
  sync(chunks: VectorChunk[]): Promise<{ added: number; updated: number; total: number }>;
  /** Cosine top-k over synced chunks. */
  search(queryVec: number[], limit: number): Promise<VectorHit[]>;
}

const RUNTIME_DIR = process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime');
const INDEX_FILE = path.join(RUNTIME_DIR, 'vector-index.json');
const CHUNK_META_FILE = path.join(RUNTIME_DIR, 'vector-index-meta.json');

function hashText(text: string): string {
  return crypto.createHash('sha1').update(text).digest('hex').slice(0, 16);
}

function cosine(a: number[], b: number[]): number {
  let dot = 0, na = 0, nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}

interface IndexEntry { hash: string; vec: number[] }

export function fileVectorIndex(opts: {
  embed: (text: string) => Promise<number[]>;
  indexFile?: string;
  metaFile?: string;
  /** Max chunks embedded per sync call — bounds Ollama burst load. */
  embedBudgetPerSync?: number;
}): VectorIndex {
  const indexFile = opts.indexFile || INDEX_FILE;
  const metaFile = opts.metaFile || CHUNK_META_FILE;
  const budget = opts.embedBudgetPerSync ?? 200;

  function loadIndex(): Record<string, IndexEntry> {
    try { return JSON.parse(fs.readFileSync(indexFile, 'utf-8')); } catch { return {}; }
  }
  function saveIndex(idx: Record<string, IndexEntry>) {
    fs.mkdirSync(path.dirname(indexFile), { recursive: true });
    fs.writeFileSync(indexFile, JSON.stringify(idx));
  }
  function loadMeta(): Record<string, VectorChunk> {
    try { return JSON.parse(fs.readFileSync(metaFile, 'utf-8')); } catch { return {}; }
  }
  function saveMeta(meta: Record<string, VectorChunk>) {
    fs.mkdirSync(path.dirname(metaFile), { recursive: true });
    fs.writeFileSync(metaFile, JSON.stringify(meta));
  }

  return {
    embed: opts.embed,

    async sync(chunks) {
      const idx = loadIndex();
      const meta = loadMeta();
      // Drop entries whose chunks disappeared.
      const liveIds = new Set(chunks.map((c) => c.id));
      for (const id of Object.keys(idx)) if (!liveIds.has(id)) { delete idx[id]; delete meta[id]; }

      // Collect chunks needing (re)embedding, bounded per sync.
      const pending: { chunk: VectorChunk; hash: string; isNew: boolean }[] = [];
      for (const chunk of chunks) {
        const hash = hashText(chunk.text);
        if (idx[chunk.id]?.hash === hash) continue; // unchanged
        pending.push({ chunk, hash, isNew: !idx[chunk.id] });
        if (pending.length >= budget) break;        // defer remainder to next sync
      }
      // Embed with bounded concurrency — Ollama handles ~8 parallel
      // nomic-embed calls fine and it cuts a 400-chunk first sync
      // from ~30s serial to ~4s.
      const CONCURRENCY = 12;
      let added = 0, updated = 0;
      for (let i = 0; i < pending.length; i += CONCURRENCY) {
        await Promise.all(pending.slice(i, i + CONCURRENCY).map(async (p) => {
          const vec = await opts.embed(p.chunk.text.slice(0, 4000));
          idx[p.chunk.id] = { hash: p.hash, vec };
          meta[p.chunk.id] = p.chunk;
          if (p.isNew) added++; else updated++;
        }));
        // Checkpoint per batch — a timeout or restart keeps progress
        // instead of losing the whole sync.
        saveIndex(idx); saveMeta(meta);
      }
      return { added, updated, total: Object.keys(idx).length };
    },

    async search(queryVec, limit) {
      const idx = loadIndex();
      const meta = loadMeta();
      const hits: VectorHit[] = [];
      for (const [id, entry] of Object.entries(idx)) {
        const chunk = meta[id];
        if (!chunk) continue;
        hits.push({ chunk, score: cosine(queryVec, entry.vec) });
      }
      hits.sort((a, b) => b.score - a.score);
      return hits.slice(0, limit);
    },
  };
}

/** Ollama embedder — nomic-embed-text, 768d, already running locally. */
export function ollamaEmbedder(opts: { url?: string; model?: string; timeoutMs?: number } = {}) {
  const url = opts.url || process.env.OLLAMA_URL || 'http://127.0.0.1:11434';
  const model = opts.model || 'nomic-embed-text';
  const timeoutMs = opts.timeoutMs ?? 15000;
  return async (text: string): Promise<number[]> => {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(`${url}/api/embeddings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, prompt: text.slice(0, 8000) }),
        signal: ctrl.signal,
      });
      if (!res.ok) throw new Error(`ollama embed ${res.status}`);
      const data: any = await res.json();
      const vec = data?.embedding;
      if (!Array.isArray(vec) || !vec.length) throw new Error('empty embedding');
      return vec;
    } finally { clearTimeout(t); }
  };
}
