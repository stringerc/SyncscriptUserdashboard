import { describe, it, expect } from 'vitest';
import {
  gatherContext,
  memoryContextProvider,
  gmailContextProvider,
  type ContextProvider,
  type ContextSource,
} from './context-aggregator';

const src = (kind: string, ref: string, text = `text-${ref}`): ContextSource => ({
  kind, ref, label: `${kind}:${ref}`, text,
});

describe('context aggregator', () => {
  it('groups needs by kind and calls each provider once', async () => {
    const calls: string[] = [];
    const providers: ContextProvider[] = [
      {
        kind: 'memory',
        async fetchAll(needs) {
          calls.push(`memory:${needs.length}`);
          return needs.map((n) => src('memory', n.query || '?'));
        },
      },
      {
        kind: 'gmail',
        async fetchAll(needs) {
          calls.push(`gmail:${needs.length}`);
          return needs.map((n) => src('gmail', n.query || '?'));
        },
      },
    ];
    const bundle = await gatherContext(
      [
        { kind: 'memory', query: 'alice' },
        { kind: 'memory', query: 'bob' },
        { kind: 'gmail', query: 'alice' },
      ],
      providers,
    );
    expect(calls.sort()).toEqual(['gmail:1', 'memory:2']);
    expect(bundle.sources).toHaveLength(3);
    expect(bundle.errors).toEqual([]);
    expect(bundle.known.get('memory:alice')?.kind).toBe('memory');
    expect(bundle.byKind.gmail).toHaveLength(1);
  });

  it('dedupes sources by kind:ref across providers', async () => {
    const bundle = await gatherContext(
      [{ kind: 'memory', query: 'same' }],
      [{
        kind: 'memory',
        async fetchAll() { return [src('memory', 'same'), src('memory', 'same'), src('memory', 'other')]; },
      }],
    );
    expect(bundle.sources).toHaveLength(2);
  });

  it('enforces per-need limits via __needLimit', async () => {
    const bundle = await gatherContext(
      [{ kind: 'gmail', query: 'dana', limit: 2 }],
      [{
        kind: 'gmail',
        async fetchAll(needs) {
          return [1, 2, 3, 4, 5].map((i) => ({
            ...src('gmail', `t${i}`),
            __needQuery: needs[0].query,
            __needLimit: needs[0].limit,
          }));
        },
      }],
    );
    expect(bundle.sources).toHaveLength(2);
  });

  it('reports no-provider needs in errors — honest coverage', async () => {
    const bundle = await gatherContext(
      [{ kind: 'calendar', query: 'standup' }],
      [],
    );
    expect(bundle.sources).toEqual([]);
    expect(bundle.errors).toEqual([{ kind: 'calendar', query: 'standup', error: 'no-provider' }]);
  });

  it('captures provider failures per need without throwing', async () => {
    const bundle = await gatherContext(
      [
        { kind: 'memory', query: 'a' },
        { kind: 'memory', query: 'b' },
      ],
      [{
        kind: 'memory',
        async fetchAll() { throw new Error('endpoint down'); },
      }],
    );
    expect(bundle.sources).toEqual([]);
    expect(bundle.errors).toHaveLength(2);
    expect(bundle.errors[0].error).toContain('endpoint down');
  });

  it('times out a hung provider and records the error', async () => {
    const bundle = await gatherContext(
      [{ kind: 'memory', query: 'slow' }],
      [{ kind: 'memory', async fetchAll() { return new Promise(() => {}); } }],
      { timeoutMs: 50 },
    );
    expect(bundle.sources).toEqual([]);
    expect(bundle.errors[0].error).toContain('timeout');
  });

  it('digest carries [kind:ref] citation tags matching the PREP contract', async () => {
    const bundle = await gatherContext(
      [{ kind: 'memory', query: 'q' }],
      [{ kind: 'memory', async fetchAll() { return [src('memory', 'q', 'relevant fact')]; } }],
    );
    expect(bundle.digest).toContain('[memory:q]');
    expect(bundle.digest).toContain('relevant fact');
    expect(bundle.known.has('memory:q')).toBe(true);
  });
});

describe('memoryContextProvider', () => {
  it('parses array, {results}, and {memories} result shapes', async () => {
    const shapes: unknown[] = [
      [{ fact: 1 }],
      { results: [{ fact: 2 }] },
      { memories: [{ fact: 3 }] },
    ];
    for (const shape of shapes) {
      const provider = memoryContextProvider(async () => shape);
      const out = await provider.fetchAll([{ kind: 'memory', query: 'q' }]);
      expect(out).toHaveLength(1);
      expect(out[0].kind).toBe('memory');
      expect(out[0].text).toContain('fact');
    }
  });

  it('accepts an already-stringified digest (coach dep shape)', async () => {
    const provider = memoryContextProvider(async () => 'plain text memory hit');
    const out = await provider.fetchAll([{ kind: 'memory', query: 'q' }]);
    expect(out[0].text).toBe('plain text memory hit');
  });

  it('skips empty results honestly', async () => {
    const provider = memoryContextProvider(async () => []);
    const out = await provider.fetchAll([{ kind: 'memory', query: 'q' }]);
    expect(out).toEqual([]);
  });
});

describe('gmailContextProvider', () => {
  const inbox = {
    threads: [
      { id: 't1', sender: 'Dana Smith <dana@x.com>', subject: 'Contract review', date: 'Mon' },
      { id: 't2', sender: 'bob@y.com', subject: 'Lunch?', date: 'Tue' },
      { id: 't3', sender: 'alice@z.com', to: 'dana@x.com', subject: 'Intro', date: 'Wed' },
    ],
  };

  it('fetches the inbox once for all needs and matches on query+ref tokens', async () => {
    let fetches = 0;
    const provider = gmailContextProvider(async () => { fetches++; return inbox; });
    const out = await provider.fetchAll([
      { kind: 'gmail', query: 'Dana Smith', ref: 'dana@x.com' },
      { kind: 'gmail', query: 'bob' },
    ]);
    expect(fetches).toBe(1);
    const refs = out.map((s) => s.ref);
    expect(refs).toContain('t1'); // sender match
    expect(refs).toContain('t3'); // to-field match on ref token
    expect(refs).toContain('t2'); // bob query
  });

  it('respects per-need hit limits', async () => {
    const many = { threads: Array.from({ length: 10 }, (_, i) => ({ id: `m${i}`, sender: 'dana@x.com', subject: `s${i}` })) };
    const provider = gmailContextProvider(async () => many);
    const out = await provider.fetchAll([{ kind: 'gmail', query: 'dana', limit: 3 }]);
    expect(out).toHaveLength(3);
  });
});
