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

describe('eventlogContextProvider', () => {
  it('maps persisted events to citable sources with type#seq refs', async () => {
    const { eventlogContextProvider } = await import('./context-aggregator');
    const events = [
      { seq: 7, type: 'agent.run.completed', agentId: 'counsel', at: 1 },
      { seq: 8, type: 'task.failed', at: 2 },
    ];
    const provider = eventlogContextProvider(() => events);
    const out = await provider.fetchAll([{ kind: 'event', query: 'agent.run.completed,task.failed', limit: 10 }]);
    expect(out).toHaveLength(2);
    expect(out[0].ref).toBe('agent.run.completed#7');
    expect(out[0].kind).toBe('event');
  });

  it('passes agentId filter through to the reader', async () => {
    const { eventlogContextProvider } = await import('./context-aggregator');
    let seen: any = null;
    const provider = eventlogContextProvider((opts) => { seen = opts; return []; });
    await provider.fetchAll([{ kind: 'event', ref: 'forecaster', limit: 5 }]);
    expect(seen.agentId).toBe('forecaster');
    expect(seen.limit).toBe(5);
  });
});

describe('hindsightContextProvider', () => {
  it('POSTs recall and maps results to hindsight sources', async () => {
    const { hindsightContextProvider } = await import('./context-aggregator');
    const calls: any[] = [];
    const orig = globalThis.fetch;
    globalThis.fetch = (async (url: any, init: any) => {
      calls.push({ url: String(url), body: JSON.parse(init.body) });
      return new Response(JSON.stringify({
        results: [{ text: 'dana prefers async updates' }, { text: '' }, { text: 'second hit' }],
      }), { status: 200 });
    }) as any;
    try {
      const provider = hindsightContextProvider({ url: 'http://hs.test', bank: 'cortex', budget: 'low', timeoutMs: 2000 });
      const out = await provider.fetchAll([{ kind: 'hindsight', query: 'dana prefs', limit: 6 }]);
      expect(calls).toHaveLength(1);
      expect(calls[0].url).toBe('http://hs.test/v1/default/banks/cortex/memories/recall');
      expect(calls[0].body.query).toBe('dana prefs');
      expect(out).toHaveLength(2); // empty text skipped
      expect(out[0].kind).toBe('hindsight');
    } finally {
      globalThis.fetch = orig;
    }
  });

  it('returns honest-empty on engine failure', async () => {
    const { hindsightContextProvider } = await import('./context-aggregator');
    const orig = globalThis.fetch;
    globalThis.fetch = (async () => new Response('err', { status: 500 })) as any;
    try {
      const provider = hindsightContextProvider({ url: 'http://hs.test', timeoutMs: 2000 });
      const out = await provider.fetchAll([{ kind: 'hindsight', query: 'q' }]);
      expect(out).toEqual([]);
    } finally {
      globalThis.fetch = orig;
    }
  });
});

describe('gatherFields + built-in field providers', () => {
  const fieldProvider = {
    kind: 'test-state',
    async fetchAll(needs: any[]) {
      return needs.map((n) => ({
        provider: 'test-state', name: n.name, label: `field ${n.name}`,
        value: { n: n.name, arg: n.args?.x }, text: `text:${n.name}`,
      }));
    },
  };

  it('groups needs by kind and exposes byKey lookup + digest', async () => {
    const { gatherFields } = await import('./context-aggregator');
    const bundle = await gatherFields(
      [{ kind: 'test-state', name: 'alpha', args: { x: 1 } }, { kind: 'test-state', name: 'beta' }],
      [fieldProvider],
    );
    expect(bundle.fields).toHaveLength(2);
    expect(bundle.byKey.get('test-state:alpha')?.value).toEqual({ n: 'alpha', arg: 1 });
    expect(bundle.digest).toContain('## test-state:alpha');
    expect(bundle.errors).toEqual([]);
  });

  it('records no-provider errors honestly', async () => {
    const { gatherFields } = await import('./context-aggregator');
    const bundle = await gatherFields([{ kind: 'missing', name: 'x' }], [fieldProvider]);
    expect(bundle.fields).toEqual([]);
    expect(bundle.errors[0]).toMatchObject({ kind: 'missing', name: 'x', error: 'no-provider' });
  });

  it('recipientGraphFieldProvider returns typed profiles + digest text', async () => {
    process.env.CORTEX_AGENTS_STATE_DIR = `${process.cwd()}/.cortex-runtime-test-fields`;
    const { recipientGraphFieldProvider } = await import('./context-aggregator');
    const provider = recipientGraphFieldProvider();
    const out = await provider.fetchAll([{ kind: 'recipient-graph', name: 'profile', args: { ref: 'nobody@example.com' } }]);
    expect(out).toHaveLength(1);
    expect(out[0].name).toBe('profile:nobody@example.com');
    expect(out[0].text).toContain('NO HISTORY');
  });
});

describe('gatherContextCached / gatherFieldsCached', () => {
  it('serves identical need-sets from cache within TTL', async () => {
    const { gatherContextCached } = await import('./context-aggregator');
    let calls = 0;
    const counting: ContextProvider = {
      kind: 'counting',
      async fetchAll() { calls++; return [src('counting', 'a')]; },
    };
    const needs = [{ kind: 'counting', query: 'q' }];
    const b1 = await gatherContextCached(needs, [counting], { ttlMs: 60_000 });
    const b2 = await gatherContextCached(needs, [counting], { ttlMs: 60_000 });
    expect(calls).toBe(1);
    expect(b2.sources).toEqual(b1.sources);
    // ttlMs: 0 bypasses cache
    await gatherContextCached(needs, [counting], { ttlMs: 0 });
    expect(calls).toBe(2);
  });

  it('different need-sets do not collide', async () => {
    const { gatherContextCached } = await import('./context-aggregator');
    let calls = 0;
    const counting: ContextProvider = {
      kind: 'counting2',
      async fetchAll() { calls++; return []; },
    };
    await gatherContextCached([{ kind: 'counting2', query: 'a' }], [counting], { ttlMs: 60_000 });
    await gatherContextCached([{ kind: 'counting2', query: 'b' }], [counting], { ttlMs: 60_000 });
    expect(calls).toBe(2);
  });
});

describe('temporalContextProvider', () => {
  const now = Date.now();
  const readers = {
    readCommitments: async () => [
      { id: 'c1', promiser: 'user', promisee: 'Schwab', text: 'Pay invoice', dueAt: now - 86400_000, status: 'open' },
      { id: 'c2', promiser: 'cortex', promisee: 'user', text: 'Send recap', dueAt: now + 86400_000, status: 'open' },
      { id: 'c3', promiser: 'x', promisee: 'y', text: 'Done thing', status: 'resolved' },
    ],
    readCalendar: async () => ({ events: [
      { id: 'e1', title: 'Standup', start: now + 3600_000, attendees: 3 },
      { id: 'e0', title: 'Past meeting', start: now - 7200_000 },
    ] }),
    readTasks: async () => [
      { id: 't1', agentId: 'scout', title: 'Research X', status: 'completed', finishedAt: now - 1000, durationMs: 5000 },
      { id: 't2', agentId: 'scout', title: 'Old task', status: 'completed', finishedAt: now - 10 * 86400_000 },
    ],
  };

  it('surfaces open commitments ordered by due date with overdue flag', async () => {
    const { temporalContextProvider } = await import('./context-aggregator');
    const out = await temporalContextProvider(readers).fetchAll([{ kind: 'temporal', query: 'commitments', limit: 5 }]);
    expect(out).toHaveLength(2); // resolved excluded
    expect(out[0].ref).toBe('commitment:c1'); // earliest due first
    expect(out[0].text).toContain('OVERDUE');
    expect(out[0].text).toContain('Pay invoice');
  });

  it('filters past calendar events and recent tasks by window', async () => {
    const { temporalContextProvider } = await import('./context-aggregator');
    const p = temporalContextProvider(readers);
    const cal = await p.fetchAll([{ kind: 'temporal', query: 'calendar', limit: 5 }]);
    expect(cal).toHaveLength(1);
    expect(cal[0].text).toContain('Standup');
    const act = await p.fetchAll([{ kind: 'temporal', query: 'activity', limit: 5 }]);
    expect(act).toHaveLength(1);
    expect(act[0].text).toContain('Research X');
  });
});

describe('agentGraphFieldProvider', () => {
  const readers = {
    readAgentsState: async () => ({ agents: [{ id: 'scout', name: 'SCOUT', role: 'Research' }, { id: 'librarian', name: 'LIB', role: 'Memory' }] }),
    readFlux: async () => ({ research: { scout: { updates: 10, successes: 8, failures: 2, rewardSum: 8 } } }),
    readPlans: async () => [{ id: 'p1', agentId: 'librarian', title: 'plan', items: [{ dependsOn: [] }, { dependsOn: ['item-0'] }, { status: 'failed' }] }],
    readMessages: async () => [{ from: 'scout', to: 'librarian' }, { from: 'scout', to: 'librarian' }, { from: 'crew', to: 'scout' }],
    readTasks: async () => [{ agentId: 'scout', status: 'completed' }, { agentId: 'scout', status: 'failed' }],
  };

  it('returns typed roster + digest text', async () => {
    const { agentGraphFieldProvider, gatherFields } = await import('./context-aggregator');
    const bundle = await gatherFields(
      [{ kind: 'agent-graph', name: 'roster' }, { kind: 'agent-graph', name: 'flux' }, { kind: 'agent-graph', name: 'plans' }, { kind: 'agent-graph', name: 'traffic' }, { kind: 'agent-graph', name: 'tasks' }],
      [agentGraphFieldProvider(readers)],
    );
    expect(bundle.fields).toHaveLength(5);
    expect(bundle.byKey.get('agent-graph:roster')?.value).toHaveLength(2);
    expect((bundle.byKey.get('agent-graph:plans')?.value as any[])[0].edges).toBe(1);
    expect((bundle.byKey.get('agent-graph:traffic')?.value as any).pairs['scout→librarian']).toBe(2);
    expect(bundle.digest).toContain('agent-graph:tasks');
  });
});

describe('cacheHit flag', () => {
  it('marks cached bundles without mutating the original', async () => {
    const { gatherContextCached } = await import('./context-aggregator');
    const p: ContextProvider = { kind: 'chit', async fetchAll() { return [src('chit', 'x')]; } };
    const needs = [{ kind: 'chit', query: 'uniq-' + Math.random() }];
    const b1 = await gatherContextCached(needs, [p], { ttlMs: 60_000 });
    expect(b1.cacheHit).toBeUndefined();
    const b2 = await gatherContextCached(needs, [p], { ttlMs: 60_000 });
    expect(b2.cacheHit).toBe(true);
    expect(b1.cacheHit).toBeUndefined(); // original untouched
  });
});
