/**
 * Semantic corpus — the chunk source for semanticContextProvider.
 * Real, bounded corpus: MEMORY.md (heading-aware chunks) + the
 * episodic memory store + hot memory snapshot. Each chunk carries
 * provenance meta so citations resolve back to file/section.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { VectorChunk } from './vector-index';

const ROOT = process.env.CORTEX_WORKSPACE_ROOT || process.cwd();
const EPISODIC = path.join(ROOT, '.cache/cortex-episodic-memory.json');
const TOPIC_LEDGER = path.join(ROOT, '.cortex-runtime', 'topic-ledger.jsonl');
const MAX_CHUNK = 1200;

function chunkMarkdown(text: string, source: string, idPrefix: string): VectorChunk[] {
  const chunks: VectorChunk[] = [];
  // Split on ATX headings; carry the heading as section title.
  const sections = text.split(/^(?=#{1,3} )/m).filter((s) => s.trim());
  let buf = '';
  let title = 'document';
  let idx = 0;
  const flush = () => {
    const t = buf.trim();
    if (t.length >= 80) {
      chunks.push({
        id: `${idPrefix}:${idx++}`,
        text: t.slice(0, MAX_CHUNK * 2),
        meta: { source, title },
      });
    }
    buf = '';
  };
  for (const sec of sections) {
    const head = sec.match(/^#{1,3} (.+)/);
    const body = head ? sec.slice(sec.indexOf('\n') + 1) : sec;
    if (head) { flush(); title = head[1].trim().slice(0, 80); }
    for (const para of body.split(/\n\s*\n/)) {
      const p = para.trim();
      if (!p) continue;
      if (buf.length + p.length > MAX_CHUNK) flush();
      buf += (buf ? '\n\n' : '') + p;
    }
  }
  flush();
  return chunks;
}

function chunkEpisodic(): VectorChunk[] {
  try {
    const raw = JSON.parse(fs.readFileSync(EPISODIC, 'utf-8'));
    const entries: any[] = Array.isArray(raw) ? raw : raw?.entries || raw?.memories || [];
    return entries.slice(-400).map((e: any, i: number) => ({
      id: `episodic:${i}`,
      text: JSON.stringify(e).slice(0, MAX_CHUNK * 2),
      meta: { source: 'episodic', title: String(e?.title || e?.summary || `entry ${i}`).slice(0, 80) },
    })).filter((c) => c.text.length >= 40);
  } catch { return []; }
}

/** Topic-resolution ledger — "we already handled this" is recallable
 *  knowledge, so semantic queries about a fixed subject hit the resolution. */
function chunkTopicLedger(): VectorChunk[] {
  try {
    const lines = fs.readFileSync(TOPIC_LEDGER, 'utf-8').split('\n').filter(Boolean).slice(-200);
    const events = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    if (!events.length) return [];
    // Group into ~800-char blocks preserving order; each block cites its span.
    const chunks: VectorChunk[] = [];
    let buf = '';
    let start = 0;
    for (let i = 0; i < events.length; i++) {
      const e = events[i];
      const line = `${new Date(e.ts).toISOString().slice(0, 16)} [${e.status}] ${e.topic}${e.note ? ` — ${e.note}` : ''}`;
      if (buf.length + line.length > 800 && buf) {
        chunks.push({ id: `topics:${start}-${i - 1}`, text: buf.trim(), meta: { source: 'topic-ledger', title: 'resolved topics' } });
        buf = '';
        start = i;
      }
      buf += line + '\n';
    }
    if (buf.trim()) chunks.push({ id: `topics:${start}-${events.length - 1}`, text: buf.trim(), meta: { source: 'topic-ledger', title: 'resolved topics' } });
    return chunks.filter((c) => c.text.length >= 40);
  } catch { return []; }
}

export function listSemanticChunks(): VectorChunk[] {
  const chunks: VectorChunk[] = [];
  try {
    const mem = fs.readFileSync(path.join(ROOT, 'MEMORY.md'), 'utf-8');
    chunks.push(...chunkMarkdown(mem, 'MEMORY.md', 'memory'));
  } catch { /* honest-empty */ }
  chunks.push(...chunkEpisodic());
  chunks.push(...chunkTopicLedger());
  return chunks;
}
