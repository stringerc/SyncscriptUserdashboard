import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileVectorIndex, type VectorChunk } from '../cortex-agents/vector-index';
import { semanticContextProvider, gatherContext } from '../cortex-agents/context-aggregator';

// Deterministic fake embedder: bag-of-words hashing into 16 dims so
// cosine similarity reflects lexical overlap without an Ollama dep.
function fakeEmbed(text: string): number[] {
  const v = new Array(16).fill(0);
  for (const tok of text.toLowerCase().split(/\W+/).filter(Boolean)) {
    let h = 0;
    for (const c of tok) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    v[h % 16] += 1;
  }
  return v;
}

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'vec-'));

describe('fileVectorIndex', () => {
  it('syncs chunks once, skips unchanged, searches by cosine', async () => {
    const dir = tmp();
    const idx = fileVectorIndex({
      embed: async (t) => fakeEmbed(t),
      indexFile: path.join(dir, 'idx.json'),
      metaFile: path.join(dir, 'meta.json'),
    });
    const chunks: VectorChunk[] = [
      { id: 'a', text: 'cortex voice pipeline speech synthesis', meta: { title: 'voice' } },
      { id: 'b', text: 'gumroad storefront product launch pricing', meta: { title: 'store' } },
      { id: 'c', text: 'docker sandbox agent computer container', meta: { title: 'infra' } },
    ];
    const s1 = await idx.sync(chunks);
    expect(s1.added).toBe(3);
    const s2 = await idx.sync(chunks);
    expect(s2.added).toBe(0);
    expect(s2.updated).toBe(0);

    const qv = await idx.embed('voice speech audio');
    const hits = await idx.search(qv, 3);
    expect(hits[0].chunk.id).toBe('a');
    expect(hits[0].score).toBeGreaterThan(hits[1].score);
  });

  it('re-embeds only changed chunks and drops deleted ids', async () => {
    const dir = tmp();
    let calls = 0;
    const idx = fileVectorIndex({
      embed: async (t) => { calls++; return fakeEmbed(t); },
      indexFile: path.join(dir, 'idx.json'),
      metaFile: path.join(dir, 'meta.json'),
    });
    await idx.sync([{ id: 'a', text: 'alpha' }, { id: 'b', text: 'beta' }]);
    expect(calls).toBe(2);
    await idx.sync([{ id: 'a', text: 'alpha changed' }, { id: 'c', text: 'gamma' }]);
    expect(calls).toBe(4); // a re-embedded + c new; b dropped
    const qv = await idx.embed('gamma');
    const hits = await idx.search(qv, 5);
    expect(hits.map((h) => h.chunk.id)).toContain('c');
    expect(hits.map((h) => h.chunk.id)).not.toContain('b');
  });

  it('persists across instances (restart-safe)', async () => {
    const dir = tmp();
    const f = path.join(dir, 'idx.json');
    const m = path.join(dir, 'meta.json');
    await fileVectorIndex({ embed: async (t) => fakeEmbed(t), indexFile: f, metaFile: m })
      .sync([{ id: 'x', text: 'persistent memory fact' }]);
    const idx2 = fileVectorIndex({ embed: async (t) => fakeEmbed(t), indexFile: f, metaFile: m });
    const hits = await idx2.search(await idx2.embed('memory fact'), 5);
    expect(hits[0].chunk.id).toBe('x');
  });
});

describe('semanticContextProvider', () => {
  it('returns citable semantic sources ranked by similarity', async () => {
    const dir = tmp();
    const index = fileVectorIndex({
      embed: async (t) => fakeEmbed(t),
      indexFile: path.join(dir, 'i.json'),
      metaFile: path.join(dir, 'm.json'),
    });
    const chunks = [
      { id: 'c1', text: 'the voice pipeline schedules PCM audio gaplessly', meta: { title: 'voice' } },
      { id: 'c2', text: 'etsy listing drafts for print on demand', meta: { title: 'etsy' } },
    ];
    // Sync is a background warmer in production — pre-sync here so the
    // gather searches a warm index deterministically.
    await index.sync(chunks);
    const provider = semanticContextProvider({
      index,
      listChunks: () => chunks,
      refreshMs: 60_000,
    });
    const bundle = await gatherContext(
      [{ kind: 'semantic', query: 'voice audio pipeline' }],
      [provider],
    );
    expect(bundle.errors).toHaveLength(0);
    expect(bundle.sources.length).toBeGreaterThan(0);
    expect(bundle.sources[0].kind).toBe('semantic');
    expect(bundle.sources[0].text).toContain('PCM');
    expect(bundle.known.get('semantic:c1')).toBeDefined();
  });

  it('honest-empty when embed fails', async () => {
    const provider = semanticContextProvider({
      index: {
        embed: async () => { throw new Error('ollama down'); },
        sync: async () => ({ added: 0, updated: 0, total: 0 }),
        search: async () => [],
      },
      listChunks: () => [],
    });
    const bundle = await gatherContext([{ kind: 'semantic', query: 'anything' }], [provider]);
    expect(bundle.sources).toHaveLength(0);
  });
});
