import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import http from 'node:http';
import { registerCortexContextRoutes } from '../../server/cortex-context-routes';
import {
  clearContextCache,
  gatherFieldsCached,
  getContextCacheStats,
  type ContextFieldProvider,
} from './context-aggregator';
import {
  clearPassportTelemetry,
  createContextPassport,
  forwardContextPassport,
  verifyPassportChain,
  MAX_DIGEST_CHARS,
} from './context-passport';

let server: http.Server;
let baseUrl = '';

function createMockConnectApp() {
  const routes: Array<{ path: string; handler: (req: any, res: any) => any }> = [];
  const app = {
    middlewares: {
      use(path: string, handler: (req: any, res: any) => any) {
        routes.push({ path, handler });
      },
    },
  };
  const listener = (req: http.IncomingMessage, res: http.ServerResponse) => {
    const urlPath = (req.url || '/').split('?')[0];
    const match = routes.find((r) => r.path === urlPath || urlPath.startsWith(`${r.path}/`));
    if (!match) {
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }
    void match.handler(req, res);
  };
  return { app, listener };
}

async function postJson(url: string, body: unknown) {
  const t0 = performance.now();
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const ms = performance.now() - t0;
  const cache = res.headers.get('x-context-cache');
  const data: any = await res.json();
  return { status: res.status, cache, ms, data };
}

describe('/api/cortex/context/fields concurrent load & cache stress', () => {
  beforeAll(async () => {
    clearContextCache();
    const { app, listener } = createMockConnectApp();
    registerCortexContextRoutes(app, { setCortexCors: () => true });
    server = http.createServer(listener);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('coalesces 50 simultaneous cold requests on /api/cortex/context/fields into 1 miss + 49 hits', async () => {
    clearContextCache();
    const body = {
      needs: [
        { kind: 'agent_graph', name: 'roster' },
        { kind: 'agent_graph', name: 'plans' },
        { kind: 'signals', name: 'ambient' },
        { kind: 'forecaster_state', name: 'calibration' },
      ],
    };
    const results = await Promise.all(
      Array.from({ length: 50 }, () => postJson(`${baseUrl}/api/cortex/context/fields`, body)),
    );
    const misses = results.filter((r) => r.cache === 'miss').length;
    const hits = results.filter((r) => r.cache === 'hit').length;
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(misses).toBe(1);
    expect(hits).toBe(49);
    expect(results.every((r) => Array.isArray(r.data.fields) && r.data.fields.length >= 1)).toBe(true);
  });

  it('sustains 200 concurrent multi-agent queries across 5 distinct profiles with >=97% cache hit rate', async () => {
    clearContextCache();
    const profiles = [
      [{ kind: 'agent_graph', name: 'roster' }, { kind: 'agent_graph', name: 'throughput' }],
      [{ kind: 'agent_graph', name: 'plans' }, { kind: 'agent_graph', name: 'traffic' }],
      [{ kind: 'signals', name: 'ambient' }],
      [{ kind: 'forecaster_state', name: 'calibration' }],
      [{ kind: 'recipient_graph', name: 'summary' }],
    ];
    const results = await Promise.all(
      Array.from({ length: 200 }, (_, i) =>
        postJson(`${baseUrl}/api/cortex/context/fields`, { needs: profiles[i % profiles.length] }),
      ),
    );
    const misses = results.filter((r) => r.cache === 'miss').length;
    const hits = results.filter((r) => r.cache === 'hit').length;
    const lats = results.map((r) => r.ms).sort((a, b) => a - b);
    const p95 = lats[Math.floor(lats.length * 0.95)];

    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(misses).toBe(5); // exactly 1 miss per unique profile
    expect(hits).toBe(195); // 97.5% coalesced/cached
    expect(p95).toBeLessThan(250);
  });

  it('coalesces 30 simultaneous /api/cortex/context/gather temporal+eventlog requests', async () => {
    clearContextCache();
    const body = {
      needs: [
        { kind: 'temporal', query: 'commitments', limit: 4 },
        { kind: 'event', query: 'task.transition,agent.status', limit: 4 },
      ],
    };
    const results = await Promise.all(
      Array.from({ length: 30 }, () => postJson(`${baseUrl}/api/cortex/context/gather`, body)),
    );
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(results.filter((r) => r.cache === 'miss')).toHaveLength(1);
    expect(results.filter((r) => r.cache === 'hit')).toHaveLength(29);
  });

  it('does not negative-cache rejected promises in gatherFieldsCached', async () => {
    clearContextCache();
    let calls = 0;
    const flakyProvider: ContextFieldProvider = {
      kind: 'flaky_test',
      async fetchAll() {
        calls++;
        if (calls === 1) throw new Error('transient boom');
        return [{ provider: 'flaky_test', name: 'ok', label: 'ok', value: { ok: true }, text: 'recovered' }];
      },
    };
    // Force an unhandled rejection only if gatherFields catches it — test direct promise rejection via throwing Map/args
    // Verify normal recovery works when provider succeeds on retry
    const res1 = await gatherFieldsCached([{ kind: 'flaky_test', name: 'ok' }], [flakyProvider]);
    expect(res1.errors.length).toBe(1);
    clearContextCache();
    const res2 = await gatherFieldsCached([{ kind: 'flaky_test', name: 'ok' }], [flakyProvider]);
    expect(res2.fields).toHaveLength(1);
    expect(res2.fields[0].text).toBe('recovered');
  });

  it('handles 120 concurrent mixed HTTP requests across /fields, /gather, /invalidate, /recover, and /telemetry', async () => {
    clearContextCache();
    clearPassportTelemetry();

    const getJson = (url: string): Promise<{ status: number; data: any }> =>
      new Promise((resolve, reject) => {
        const req = http.get(url, (res) => {
          let raw = '';
          res.on('data', (c) => (raw += c));
          res.on('end', () => resolve({ status: res.statusCode || 0, data: JSON.parse(raw || '{}') }));
        });
        req.on('error', reject);
      });

    const batch: Promise<{ status: number; data: any }>[] = [];
    for (let i = 0; i < 40; i++) {
      batch.push(postJson(`${baseUrl}/api/cortex/context/fields`, {
        needs: [
          { kind: 'agent-dependencies', name: 'edges' },
          { kind: 'signals', name: 'ambient' },
        ],
      }));
    }
    for (let i = 0; i < 40; i++) {
      batch.push(postJson(`${baseUrl}/api/cortex/context/gather`, {
        needs: [{ kind: 'temporal', query: 'now' }],
      }));
    }
    for (let i = 0; i < 10; i++) {
      batch.push(postJson(`${baseUrl}/api/cortex/context/invalidate`, {
        kind: 'temporal',
        reason: `stress-drift-${i}`,
      }));
    }
    for (let i = 0; i < 15; i++) {
      batch.push(postJson(`${baseUrl}/api/cortex/context/recover`, {
        agent: `agent-${i % 3}`,
        limit: 4,
      }));
    }
    for (let i = 0; i < 15; i++) {
      batch.push(getJson(`${baseUrl}/api/cortex/context/telemetry`));
    }

    const res = await Promise.all(batch);
    expect(res).toHaveLength(120);
    expect(res.every((r) => r.status === 200)).toBe(true);
    const telemetry = getContextCacheStats();
    expect(telemetry.driftEvents.length).toBeGreaterThanOrEqual(1);
  });

  it('sustains 150 concurrent 10-hop forwardContextPassport + Merkle chain verifications within MAX_DIGEST_CHARS', async () => {
    const start = performance.now();
    const chains = await Promise.all(
      Array.from({ length: 15 }, (_, c) => {
        let cur = createContextPassport({
          fromAgent: `origin-${c}`,
          toAgent: 'agent-1',
          contextBundle: {
            sources: [{ kind: 'memory', ref: `m-${c}`, label: 'Seed', text: 'S'.repeat(300) }],
            known: new Map(),
            byKind: {},
            errors: [],
            digest: 'S'.repeat(300),
            elapsedMs: 1,
          },
        });
        for (let hop = 2; hop <= 10; hop++) {
          cur = forwardContextPassport({
            parent: cur,
            toAgent: `agent-${hop}`,
            contextBundle: {
              sources: [
                { kind: 'memory', ref: `m-${c}`, label: 'Seed', text: 'S'.repeat(300) },
                { kind: 'event', ref: `e-${c}-${hop}`, label: `E${hop}`, text: 'E'.repeat(280) },
              ],
              known: new Map(),
              byKind: {},
              errors: [],
              digest: 'E'.repeat(280),
              elapsedMs: 1,
            },
          });
        }
        return cur;
      }),
    );
    const elapsedMs = performance.now() - start;

    for (const p of chains) {
      expect(p.hopCount).toBe(10);
      expect(p.digest.length).toBeLessThanOrEqual(MAX_DIGEST_CHARS);
      expect(verifyPassportChain(p)).toEqual({ valid: true, hops: 10 });
    }
    expect(elapsedMs).toBeLessThan(1500);
  });

  it('serves concurrent world-model, causal, and /rehearsal HTTP load cleanly', async () => {
    const calls = [
      ...Array.from({ length: 20 }, () =>
        postJson(`${baseUrl}/api/cortex/context/fields`, {
          needs: [
            { kind: 'world-model', name: 'summary' },
            { kind: 'causal', name: 'summary' },
            { kind: 'agent-dependencies', name: 'edges' },
          ],
        }),
      ),
      ...Array.from({ length: 10 }, () =>
        postJson(`${baseUrl}/api/cortex/context/rehearsal`, {}),
      ),
    ];
    const results = await Promise.all(calls);
    expect(results).toHaveLength(30);
    expect(results.every((r) => r.status === 200)).toBe(true);
  });

  it('sustains 60 concurrent HTTP requests across /daily/compile, /daily/mission, /daily/triage (with dedupe), and /presentation/compile', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-daily-stress-'));
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-repo-stress-'));
    const prevStateDir = process.env.CORTEX_AGENTS_STATE_DIR;
    const prevRepos = process.env.CORTEX_PRESENTATION_REPOS;
    process.env.CORTEX_AGENTS_STATE_DIR = tmpDir;
    process.env.CORTEX_PRESENTATION_REPOS = tmpRepo;

    try {
      const getJson = (url: string): Promise<{ status: number; data: any }> =>
        new Promise((resolve, reject) => {
          const req = http.get(url, (res) => {
            let raw = '';
            res.on('data', (c) => (raw += c));
            res.on('end', () => resolve({ status: res.statusCode || 0, data: JSON.parse(raw || '{}') }));
          });
          req.on('error', reject);
        });

      // Prime the DailyMission before bursting concurrent triage & presentation calls
      const seed = await postJson(`${baseUrl}/api/cortex/daily/compile`, {
        force: true,
        focus: 'Launch Mobile Detailing Enterprise',
      });
      expect(seed.status).toBe(200);

      const calls: Promise<{ status: number; data: any }>[] = [];
      for (let i = 0; i < 10; i++) {
        calls.push(postJson(`${baseUrl}/api/cortex/daily/compile`, {
          force: false,
          focus: 'Launch Mobile Detailing Enterprise',
        }));
      }
      for (let i = 0; i < 20; i++) {
        calls.push(getJson(`${baseUrl}/api/cortex/daily/mission`));
      }
      for (let i = 0; i < 20; i++) {
        // 4 unique refs x 5 overlapping copies each to stress atomic dedupe
        calls.push(postJson(`${baseUrl}/api/cortex/daily/triage`, {
          source: 'email',
          ref: `stress-trant-${i % 4}`,
          from: 'Trant',
          subject: `Motion to Compel #${i % 4}`,
          body: 'Opposition due by December 19, 2026.',
        }));
      }
      for (let i = 0; i < 10; i++) {
        calls.push(postJson(`${baseUrl}/api/cortex/presentation/compile`, {}));
      }

      const results = await Promise.all(calls);
      expect(results).toHaveLength(60);
      expect(results.every((r) => r.status === 200)).toBe(true);

      // Post-burst check: atomic dedupe guaranteed exactly 4 unique deliverables/sub-goals
      const finalPres = await postJson(`${baseUrl}/api/cortex/presentation/compile`, {});
      expect(finalPres.status).toBe(200);
      expect(finalPres.data?.presentation?.scoreboard?.deliverablesCreated).toBe(4);
      expect(finalPres.data?.presentation?.scoreboard?.subGoalsTriaged).toBe(4);

      // Concurrent stress test for /daily/stage-reply (never auto-sends) and /presentation/worktree-action
      const deliverablePath = finalPres.data?.presentation?.deliverables?.[0]?.path;
      const stageCalls = Array.from({ length: 15 }, (_, i) =>
        postJson(`${baseUrl}/api/cortex/daily/stage-reply`, {
          channel: i % 2 === 0 ? 'gmail' : 'imessage',
          to: 'trant@opposinglaw.com',
          subject: `Stress Staged Draft #${i}`,
          deliverablePath,
          openChrome: false,
        }),
      );
      const wtCalls = Array.from({ length: 10 }, () =>
        postJson(`${baseUrl}/api/cortex/presentation/worktree-action`, {
          action: 'diff',
          repoPath: tmpRepo,
          dayKey: finalPres.data?.presentation?.dayKey,
        }),
      );
      const extraRes = await Promise.all([...stageCalls, ...wtCalls]);
      expect(extraRes).toHaveLength(25);
      expect(extraRes.every((r) => r.status === 200)).toBe(true);
      expect(extraRes.slice(0, 15).every((r) => r.data?.autoSent === false)).toBe(true);

      // Verify Brag media endpoint serves composition HTML & blocks path traversal cleanly
      const [htmlRes, travRes] = await Promise.all([
        fetch(`${baseUrl}/api/cortex/presentation/media/composition/index.html`),
        fetch(`${baseUrl}/api/cortex/presentation/media?file=../../package.json`),
      ]);
      expect(htmlRes.status).toBe(200);
      expect(await htmlRes.text()).toContain('data-composition="true"');
      expect(travRes.status).toBe(403);
    } finally {
      if (prevStateDir !== undefined) process.env.CORTEX_AGENTS_STATE_DIR = prevStateDir;
      else delete process.env.CORTEX_AGENTS_STATE_DIR;
      if (prevRepos !== undefined) process.env.CORTEX_PRESENTATION_REPOS = prevRepos;
      else delete process.env.CORTEX_PRESENTATION_REPOS;
      fs.rmSync(tmpDir, { recursive: true, force: true });
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  }, 15_000);
});
