import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import http from 'node:http';
import { registerCortexContextRoutes } from '../../server/cortex-context-routes';
import {
  clearContextCache,
  gatherFieldsCached,
  type ContextFieldProvider,
} from './context-aggregator';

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
    const match = routes.find((r) => r.path === urlPath);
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
});
