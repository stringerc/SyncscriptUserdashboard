/**
 * Unified context gather — the cross-domain context aggregator exposed
 * as a service (Cortex's architectural recommendation, phase 2).
 *
 * Agents declare ContextNeed[] / ContextFieldNeed[]; this route resolves
 * them against the registered providers in one call and returns the
 * cited bundle. Server-side consumers (workers, other routes) import the
 * aggregator directly; this endpoint serves external/UI callers and any
 * agent that can speak HTTP.
 *
 * Honesty contract inherited from the aggregator: provider failures land
 * in `errors`, never invented context.
 */
import {
  gatherContextCached,
  gatherFieldsCached,
  memoryContextProvider,
  gmailContextProvider,
  eventlogContextProvider,
  hindsightContextProvider,
  temporalContextProvider,
  signalsFieldProvider,
  recipientGraphFieldProvider,
  forecasterStateFieldProvider,
  agentGraphFieldProvider,
  agentDependencyProvider,
  worldModelFieldProvider,
  causalFieldProvider,
  getContextCacheStats,
  invalidateContextCache,
  detectTemporalDrift,
  type ContextNeed,
  type ContextFieldNeed,
} from '../lib/cortex-agents/context-aggregator';
import { getPassportTelemetry, recoverEmergencyContext, flushContextTelemetry } from '../lib/cortex-agents/context-passport';
import { readEvents } from '../lib/cortex-agents/eventlog';
import { recallCortexMemory } from '../lib/cortex-memory';

interface Deps {
  setCortexCors: (req: any, res: any) => boolean;
}

const MAX_NEEDS = 24;
const MAX_BODY = 256 * 1024;

function sendJson(res: any, code: number, body: unknown) {
  res.statusCode = code;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(body));
}

function readBody(req: any, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (c: Buffer) => {
      body += c.toString();
      if (body.length > maxBytes) { req.destroy(); reject(new Error('body too large')); }
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

async function fetchLiveInbox(): Promise<{ threads?: any[] } | null> {
  try {
    const { getLiveGmailInbox } = await import('../../scripts/cortex-gmail-live.mjs');
    return await getLiveGmailInbox();
  } catch {
    return null;
  }
}

export function registerCortexContextRoutes(server: any, deps: Deps): void {
  const { setCortexCors } = deps;

  void import('../lib/cortex-agent/meta-architecture')
    .then((m) => m.wireContextFabricPlasticity())
    .catch(() => {});

  const contextProviders = [
    memoryContextProvider((q) => recallCortexMemory(q, { budget: 'low' })),
    gmailContextProvider(fetchLiveInbox),
    eventlogContextProvider((opts) => readEvents(opts)),
    hindsightContextProvider(),
    temporalContextProvider(),
  ];

  const fieldProviders = [
    signalsFieldProvider(),
    recipientGraphFieldProvider(),
    forecasterStateFieldProvider(),
    agentGraphFieldProvider(),
    agentDependencyProvider(),
    worldModelFieldProvider(),
    causalFieldProvider(),
  ];

  // POST /api/cortex/context/gather — { needs: ContextNeed[], ttlMs? }
  server.middlewares.use('/api/cortex/context/gather', async (req: any, res: any) => {
    res.setHeader('Content-Type', 'application/json');
    if (!setCortexCors(req, res)) return sendJson(res, 403, { error: 'Cross-origin access forbidden' });
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' });
    try {
      const body = await readBody(req, MAX_BODY);
      const parsed = JSON.parse(body || '{}');
      const needs = Array.isArray(parsed?.needs) ? parsed.needs.slice(0, MAX_NEEDS) : [];
      if (!needs.length) return sendJson(res, 400, { error: 'needs[] required' });
      const valid = needs.filter((n: any) => n && typeof n.kind === 'string' && typeof n.kind === 'string' && n.kind.length <= 40);
      if (!valid.length) return sendJson(res, 400, { error: 'no valid needs' });
      const ttlMs = typeof parsed?.ttlMs === 'number' ? Math.max(0, Math.min(parsed.ttlMs, 300_000)) : undefined;
      const bundle = await gatherContextCached(valid as ContextNeed[], contextProviders, { ttlMs });
      res.setHeader('X-Context-Cache', bundle.cacheHit ? 'hit' : 'miss');
      sendJson(res, 200, {
        digest: bundle.digest,
        sources: bundle.sources.map((s) => ({ kind: s.kind, ref: s.ref, label: s.label, text: s.text })),
        errors: bundle.errors,
        elapsedMs: bundle.elapsedMs,
      });
    } catch (err) {
      sendJson(res, 500, { error: String((err as Error)?.message || err).slice(0, 200) });
    }
  });

  // POST /api/cortex/context/fields — { needs: ContextFieldNeed[], ttlMs? }
  server.middlewares.use('/api/cortex/context/fields', async (req: any, res: any) => {
    res.setHeader('Content-Type', 'application/json');
    if (!setCortexCors(req, res)) return sendJson(res, 403, { error: 'Cross-origin access forbidden' });
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' });
    try {
      const body = await readBody(req, MAX_BODY);
      const parsed = JSON.parse(body || '{}');
      const needs = Array.isArray(parsed?.needs) ? parsed.needs.slice(0, MAX_NEEDS) : [];
      if (!needs.length) return sendJson(res, 400, { error: 'needs[] required' });
      const valid = needs.filter((n: any) => n && typeof n.kind === 'string' && typeof n.name === 'string');
      if (!valid.length) return sendJson(res, 400, { error: 'no valid needs' });
      const ttlMs = typeof parsed?.ttlMs === 'number' ? Math.max(0, Math.min(parsed.ttlMs, 300_000)) : undefined;
      const bundle = await gatherFieldsCached(valid as ContextFieldNeed[], fieldProviders, { ttlMs });
      res.setHeader('X-Context-Cache', bundle.cacheHit ? 'hit' : 'miss');
      sendJson(res, 200, {
        digest: bundle.digest,
        fields: bundle.fields.map((f) => ({ provider: f.provider, name: f.name, label: f.label, text: f.text })),
        errors: bundle.errors,
        elapsedMs: bundle.elapsedMs,
      });
    } catch (err) {
      sendJson(res, 500, { error: String((err as Error)?.message || err).slice(0, 200) });
    }
  });

  // GET /api/cortex/context/telemetry — adaptive cache TTLs + passport boundary stats
  server.middlewares.use('/api/cortex/context/telemetry', (req: any, res: any) => {
    res.setHeader('Content-Type', 'application/json');
    if (!setCortexCors(req, res)) return sendJson(res, 403, { error: 'Cross-origin access forbidden' });
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'GET only' });
    flushContextTelemetry();
    sendJson(res, 200, {
      cache: getContextCacheStats(),
      passport: getPassportTelemetry(),
    });
  });

  // POST /api/cortex/context/invalidate — webhook/event hook for temporal drift & selective invalidation
  server.middlewares.use('/api/cortex/context/invalidate', async (req: any, res: any) => {
    res.setHeader('Content-Type', 'application/json');
    if (!setCortexCors(req, res)) return sendJson(res, 403, { error: 'Cross-origin access forbidden' });
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' });
    try {
      const body = await readBody(req, MAX_BODY);
      const parsed = JSON.parse(body || '{}');
      if (typeof parsed?.temporalMarker === 'string' && parsed.temporalMarker) {
        const drift = detectTemporalDrift({
          currentMarker: parsed.temporalMarker,
          reason: typeof parsed.reason === 'string' ? parsed.reason : undefined,
        });
        return sendJson(res, 200, drift);
      }
      const result = invalidateContextCache({
        kind: typeof parsed?.kind === 'string' ? parsed.kind : undefined,
        query: typeof parsed?.query === 'string' ? parsed.query : undefined,
        reason: typeof parsed?.reason === 'string' ? parsed.reason : undefined,
      });
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, 500, { error: String((err as Error)?.message || err).slice(0, 200) });
    }
  });

  // POST /api/cortex/context/recover — emergency context reconstruction from eventlog snapshots
  server.middlewares.use('/api/cortex/context/recover', async (req: any, res: any) => {
    res.setHeader('Content-Type', 'application/json');
    if (!setCortexCors(req, res)) return sendJson(res, 403, { error: 'Cross-origin access forbidden' });
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' });
    try {
      const body = await readBody(req, MAX_BODY);
      const parsed = JSON.parse(body || '{}');
      const agent = typeof parsed?.agent === 'string' && parsed.agent ? parsed.agent : 'unknown';
      const result = await recoverEmergencyContext({
        agent,
        query: typeof parsed?.query === 'string' ? parsed.query : undefined,
        limit: typeof parsed?.limit === 'number' ? parsed.limit : undefined,
      });
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, 500, { error: String((err as Error)?.message || err).slice(0, 200) });
    }
  });

  // POST /api/cortex/context/rehearsal — run dream-time cascade rehearsal & meta-architecture plasticity
  server.middlewares.use('/api/cortex/context/rehearsal', async (req: any, res: any) => {
    res.setHeader('Content-Type', 'application/json');
    if (!setCortexCors(req, res)) return sendJson(res, 403, { error: 'Cross-origin access forbidden' });
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' });
    try {
      const [{ rehearsePlanCascades }, meta] = await Promise.all([
        import('../lib/cortex-agent/generative-dream'),
        import('../lib/cortex-agent/meta-architecture'),
      ]);
      const [dream, plasticity] = await Promise.all([
        rehearsePlanCascades(),
        Promise.resolve(meta.runMetaArchitecture()),
      ]);
      sendJson(res, 200, { dream, plasticity });
    } catch (err) {
      sendJson(res, 500, { error: String((err as Error)?.message || err).slice(0, 200) });
    }
  });
}
