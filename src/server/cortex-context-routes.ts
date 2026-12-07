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
  semanticContextProvider,
  getContextCacheStats,
  invalidateContextCache,
  detectTemporalDrift,
  type ContextNeed,
  type ContextFieldNeed,
} from '../lib/cortex-agents/context-aggregator';
import { getPassportTelemetry, recoverEmergencyContext, flushContextTelemetry } from '../lib/cortex-agents/context-passport';
import { readEvents } from '../lib/cortex-agents/eventlog';
import { recallCortexMemory } from '../lib/cortex-memory';
import { compileDailyMission, getAutonomousShiftWindow, loadDailyMission } from '../lib/cortex-agents/daily-mission';
import { triageSignalToGoalAndPlan, queryDocumentIndex, type DocumentPageIndex } from '../lib/cortex-agents/signal-triage';
import { compileEveningPresentation, loadEveningPresentation } from '../lib/cortex-agents/evening-presentation';
import { renderBragVideo } from '../lib/cortex-agents/brag-presentation';
import { prepareRepoWorktree, inspectRepoWorktree, mergeRepoWorktree, discardRepoWorktree } from '../lib/cortex-agents/repo-worktrees';
import { fileVectorIndex, ollamaEmbedder } from '../lib/cortex-agents/vector-index';
import { listSemanticChunks } from '../lib/cortex-agents/semantic-corpus';
import { listPlans } from '../lib/cortex-agents/plan';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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
    semanticContextProvider({
      index: fileVectorIndex({ embed: ollamaEmbedder(), embedBudgetPerSync: 2000 }),
      listChunks: listSemanticChunks,
    }),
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

  // GET /api/cortex/daily/mission — current Daily Goal, Tasks DAG, & 8am-6pm autonomous shift state
  server.middlewares.use('/api/cortex/daily/mission', async (req: any, res: any) => {
    res.setHeader('Content-Type', 'application/json');
    if (!setCortexCors(req, res)) return sendJson(res, 403, { error: 'Cross-origin access forbidden' });
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'GET only' });
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      const dayKey = url.searchParams.get('dayKey') || undefined;
      const autocompile = url.searchParams.get('autocompile') === '1';
      let mission = loadDailyMission(dayKey);
      if (!mission && autocompile) {
        mission = await compileDailyMission();
      }
      const plan = mission?.planId ? listPlans().find((p) => p.id === mission!.planId) : null;
      sendJson(res, 200, {
        ok: true,
        shift: getAutonomousShiftWindow(),
        mission,
        plan,
      });
    } catch (err) {
      sendJson(res, 500, { error: String((err as Error)?.message || err).slice(0, 200) });
    }
  });

  // POST /api/cortex/daily/compile — compile or refresh today's Daily North-Star Goal & plan DAG
  server.middlewares.use('/api/cortex/daily/compile', async (req: any, res: any) => {
    res.setHeader('Content-Type', 'application/json');
    if (!setCortexCors(req, res)) return sendJson(res, 403, { error: 'Cross-origin access forbidden' });
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' });
    try {
      const body = await readBody(req, MAX_BODY);
      const parsed = JSON.parse(body || '{}');
      const mission = await compileDailyMission({
        force: parsed?.force !== false,
        focus: typeof parsed?.focus === 'string' ? parsed.focus : undefined,
        researchTopic: typeof parsed?.researchTopic === 'string' ? parsed.researchTopic : undefined,
        externalSignals: Array.isArray(parsed?.externalSignals) ? parsed.externalSignals : undefined,
      });
      sendJson(res, 200, { ok: true, shift: getAutonomousShiftWindow(), mission });
    } catch (err) {
      sendJson(res, 500, { error: String((err as Error)?.message || err).slice(0, 200) });
    }
  });

  // POST /api/cortex/daily/triage — open Gmail thread (optional) + read PDF + create sub-goal & plan DAG
  server.middlewares.use('/api/cortex/daily/triage', async (req: any, res: any) => {
    res.setHeader('Content-Type', 'application/json');
    if (!setCortexCors(req, res)) return sendJson(res, 403, { error: 'Cross-origin access forbidden' });
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' });
    try {
      const body = await readBody(req, MAX_BODY);
      const parsed = JSON.parse(body || '{}');
      let payload = {
        source: String(parsed?.source || 'email'),
        ref: typeof parsed?.ref === 'string' ? parsed.ref : undefined,
        from: typeof parsed?.from === 'string' ? parsed.from : undefined,
        subject: typeof parsed?.subject === 'string' ? parsed.subject : undefined,
        title: typeof parsed?.title === 'string' ? parsed.title : undefined,
        body: typeof parsed?.body === 'string' ? parsed.body : undefined,
        text: typeof parsed?.text === 'string' ? parsed.text : undefined,
        attachments: Array.isArray(parsed?.attachments) ? parsed.attachments : undefined,
        attachmentPaths: Array.isArray(parsed?.attachmentPaths) ? parsed.attachmentPaths : undefined,
      };
      if (parsed?.openGmailQuery && !payload.body) {
        const gmailScript = await import('../../scripts/cortex-gmail-live.mjs');
        const liveThread = await gmailScript.openGmailThreadAndAttachments(parsed.openGmailQuery);
        if (liveThread?.found) {
          payload = {
            ...payload,
            source: 'gmail',
            from: payload.from || liveThread.from,
            subject: payload.subject || liveThread.subject,
            body: liveThread.body,
            attachments: liveThread.attachments || payload.attachments,
          };
        }
      }
      const result = await triageSignalToGoalAndPlan(payload, { force: Boolean(parsed?.force) });
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, 500, { error: String((err as Error)?.message || err).slice(0, 200) });
    }
  });

  // GET /api/cortex/presentation/latest — load today's or latest 6:30 PM proof-of-work presentation
  server.middlewares.use('/api/cortex/presentation/latest', async (req: any, res: any) => {
    res.setHeader('Content-Type', 'application/json');
    if (!setCortexCors(req, res)) return sendJson(res, 403, { error: 'Cross-origin access forbidden' });
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'GET only' });
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      const dayKey = url.searchParams.get('dayKey') || undefined;
      let presentation = loadEveningPresentation(dayKey);
      if (!presentation && url.searchParams.get('autocompile') === '1') {
        presentation = await compileEveningPresentation({ dayKey });
      }
      sendJson(res, 200, { ok: true, presentation });
    } catch (err) {
      sendJson(res, 500, { error: String((err as Error)?.message || err).slice(0, 200) });
    }
  });

  // POST /api/cortex/presentation/compile — compile fresh 6:30 PM interactive presentation
  server.middlewares.use('/api/cortex/presentation/compile', async (req: any, res: any) => {
    res.setHeader('Content-Type', 'application/json');
    if (!setCortexCors(req, res)) return sendJson(res, 403, { error: 'Cross-origin access forbidden' });
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' });
    try {
      const body = await readBody(req, MAX_BODY);
      const parsed = JSON.parse(body || '{}');
      const presentation = await compileEveningPresentation({
        dayKey: typeof parsed?.dayKey === 'string' ? parsed.dayKey : undefined,
        repos: Array.isArray(parsed?.repos) ? parsed.repos : undefined,
        sinceIso: typeof parsed?.sinceIso === 'string' ? parsed.sinceIso : undefined,
        renderVideo: Boolean(parsed?.renderVideo),
        bragDurationSec: typeof parsed?.bragDurationSec === 'number' ? parsed.bragDurationSec : undefined,
      });
      sendJson(res, 200, { ok: true, presentation });
    } catch (err) {
      sendJson(res, 500, { error: String((err as Error)?.message || err).slice(0, 200) });
    }
  });

  // POST /api/cortex/presentation/render-brag — render 6:30 PM Brag video (.mp4 + poster) via Chromium + ffmpeg
  server.middlewares.use('/api/cortex/presentation/render-brag', async (req: any, res: any) => {
    res.setHeader('Content-Type', 'application/json');
    if (!setCortexCors(req, res)) return sendJson(res, 403, { error: 'Cross-origin access forbidden' });
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' });
    try {
      const body = await readBody(req, MAX_BODY);
      const parsed = JSON.parse(body || '{}');
      const dayKey = typeof parsed?.dayKey === 'string' ? parsed.dayKey : undefined;
      let presentation = loadEveningPresentation(dayKey);
      if (!presentation) {
        presentation = await compileEveningPresentation({ dayKey });
      }
      const brag = await renderBragVideo(presentation, {
        durationSec: typeof parsed?.durationSec === 'number' ? parsed.durationSec : undefined,
        fps: typeof parsed?.fps === 'number' ? parsed.fps : undefined,
        width: typeof parsed?.width === 'number' ? parsed.width : undefined,
        height: typeof parsed?.height === 'number' ? parsed.height : undefined,
      });
      presentation.brag = brag;
      fs.writeFileSync(presentation.artifacts.jsonPath, JSON.stringify(presentation, null, 2));
      fs.writeFileSync(path.join(path.dirname(presentation.artifacts.jsonPath), 'latest.json'), JSON.stringify(presentation, null, 2));
      sendJson(res, 200, { ok: true, brag, presentation });
    } catch (err) {
      sendJson(res, 500, { error: String((err as Error)?.message || err).slice(0, 200) });
    }
  });

  // GET /api/cortex/presentation/media/... — serve brag.mp4, brag.jpg, composition/index.html & bundled audio safely
  server.middlewares.use('/api/cortex/presentation/media', (req: any, res: any) => {
    if (!setCortexCors(req, res)) { res.statusCode = 403; return res.end('Forbidden'); }
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.statusCode = 405; return res.end('GET only'); }
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      const strippedPath = url.pathname.replace(/^\/api\/cortex\/presentation\/media\/?/, '');
      const rawRel = decodeURIComponent((url.searchParams.get('file') || strippedPath || 'brag.mp4').replace(/^\/+/, ''));
      const stateDir = path.resolve(process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime'));
      const bragRoot = path.resolve(path.join(stateDir, 'presentations', 'brag'));
      const target = path.resolve(bragRoot, rawRel || 'brag.mp4');
      if (target !== bragRoot && !target.startsWith(bragRoot + path.sep)) {
        res.statusCode = 403;
        return res.end('Path traversal denied');
      }
      if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
        res.statusCode = 404;
        return res.end('Brag asset not found');
      }
      const ext = path.extname(target).toLowerCase();
      const mimeMap: Record<string, string> = {
        '.mp4': 'video/mp4',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.png': 'image/png',
        '.html': 'text/html; charset=utf-8',
        '.mp3': 'audio/mpeg',
        '.ogg': 'audio/ogg',
        '.md': 'text/markdown; charset=utf-8',
        '.txt': 'text/plain; charset=utf-8',
        '.json': 'application/json',
      };
      const mime = mimeMap[ext] || 'application/octet-stream';
      const stat = fs.statSync(target);
      res.setHeader('Content-Type', mime);
      res.setHeader('Accept-Ranges', 'bytes');

      const rangeHeader = String(req.headers?.range || '');
      const rangeMatch = rangeHeader.match(/^bytes=(\d+)-(\d*)$/);
      if (rangeMatch && stat.size > 0) {
        const start = Math.min(stat.size - 1, Number(rangeMatch[1]));
        const end = rangeMatch[2] ? Math.min(stat.size - 1, Number(rangeMatch[2])) : stat.size - 1;
        res.statusCode = 206;
        res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
        res.setHeader('Content-Length', String(end - start + 1));
        if (req.method === 'HEAD') return res.end();
        return fs.createReadStream(target, { start, end }).pipe(res);
      }

      res.statusCode = 200;
      res.setHeader('Content-Length', String(stat.size));
      if (req.method === 'HEAD') return res.end();
      return fs.createReadStream(target).pipe(res);
    } catch (err) {
      res.statusCode = 500;
      return res.end(String((err as Error)?.message || err));
    }
  });

  // POST /api/cortex/presentation/worktree-action — prepare, inspect, merge, or discard isolated daily repo worktrees
  server.middlewares.use('/api/cortex/presentation/worktree-action', async (req: any, res: any) => {
    res.setHeader('Content-Type', 'application/json');
    if (!setCortexCors(req, res)) return sendJson(res, 403, { error: 'Cross-origin access forbidden' });
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' });
    try {
      const body = await readBody(req, MAX_BODY);
      const parsed = JSON.parse(body || '{}');
      const action = String(parsed?.action || 'diff').toLowerCase();
      const repoPath = path.resolve(String(parsed?.repoPath || process.cwd()));
      const dayKey = typeof parsed?.dayKey === 'string' && parsed.dayKey ? parsed.dayKey : undefined;

      // Guard: allow only repos inside /Users/Apple, configured repos, or tmp test dirs
      const allowedRoots = [
        '/Users/Apple/',
        os.tmpdir() + path.sep,
        process.cwd(),
      ];
      if (!allowedRoots.some((root) => repoPath === root || repoPath.startsWith(root))) {
        return sendJson(res, 403, { error: 'Repository path outside allowed workspace roots' });
      }

      if (action === 'prepare') {
        return sendJson(res, 200, prepareRepoWorktree(repoPath, dayKey));
      }
      if (action === 'merge') {
        return sendJson(res, 200, mergeRepoWorktree(repoPath, dayKey));
      }
      if (action === 'discard') {
        return sendJson(res, 200, discardRepoWorktree(repoPath, dayKey));
      }
      return sendJson(res, 200, { ok: true, worktree: inspectRepoWorktree(repoPath, dayKey) });
    } catch (err) {
      sendJson(res, 500, { error: String((err as Error)?.message || err).slice(0, 200) });
    }
  });

  // POST /api/cortex/daily/stage-reply — stage a drafted response into Chrome Gmail Compose (never auto-sends)
  server.middlewares.use('/api/cortex/daily/stage-reply', async (req: any, res: any) => {
    res.setHeader('Content-Type', 'application/json');
    if (!setCortexCors(req, res)) return sendJson(res, 403, { error: 'Cross-origin access forbidden' });
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' });
    try {
      const body = await readBody(req, MAX_BODY);
      const parsed = JSON.parse(body || '{}');
      const channel = String(parsed?.channel || 'gmail').toLowerCase();
      let subject = String(parsed?.subject || '').trim();
      let draftBody = String(parsed?.body || '').trim();
      const to = String(parsed?.to || '').trim();

      if (typeof parsed?.deliverablePath === 'string' && parsed.deliverablePath) {
        const resolvedDeliv = path.resolve(parsed.deliverablePath);
        const stateRoot = path.resolve(process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime'));
        if (resolvedDeliv.startsWith(stateRoot) && fs.existsSync(resolvedDeliv)) {
          const md = fs.readFileSync(resolvedDeliv, 'utf8');
          if (!subject) subject = md.match(/^#\s+(.+)$/m)?.[1]?.trim() || 'Response Draft';
          if (!draftBody) {
            const idx = md.indexOf('## Draft Response Outline');
            draftBody = (idx >= 0 ? md.slice(idx) : md).slice(0, 5000);
          }
        }
      }

      const stateDir = process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime');
      const stagedDir = path.join(stateDir, 'staged-replies');
      fs.mkdirSync(stagedDir, { recursive: true });
      const stagedPath = path.join(stagedDir, `${Date.now()}-${channel}.json`);
      fs.writeFileSync(stagedPath, JSON.stringify({
        channel,
        to,
        subject,
        body: draftBody,
        proposalId: parsed?.proposalId,
        autoSent: false,
        stagedAt: Date.now(),
      }, null, 2));

      if (channel === 'gmail' && parsed?.openChrome !== false) {
        try {
          const gmailScript = await import('../../scripts/cortex-gmail-live.mjs');
          const gmail = await gmailScript.openGmailDraftCompose({ to, subject, body: draftBody });
          return sendJson(res, 200, { ok: true, channel, stagedPath, autoSent: false, gmail });
        } catch (err: any) {
          return sendJson(res, 200, { ok: true, channel, stagedPath, autoSent: false, gmailError: String(err?.message || err) });
        }
      }
      sendJson(res, 200, { ok: true, channel, stagedPath, autoSent: false });
    } catch (err) {
      sendJson(res, 500, { error: String((err as Error)?.message || err).slice(0, 200) });
    }
  });

  // POST /api/cortex/daily/search-doc — query page-cited sections inside an indexed large PDF
  server.middlewares.use('/api/cortex/daily/search-doc', async (req: any, res: any) => {
    res.setHeader('Content-Type', 'application/json');
    if (!setCortexCors(req, res)) return sendJson(res, 403, { error: 'Cross-origin access forbidden' });
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' });
    try {
      const body = await readBody(req, MAX_BODY);
      const parsed = JSON.parse(body || '{}');
      const indexPath = path.resolve(String(parsed?.indexPath || ''));
      const query = String(parsed?.query || '').trim();
      const topK = Math.max(1, Math.min(20, Number(parsed?.topK) || 6));
      const stateRoot = path.resolve(process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime'));
      if (!indexPath.startsWith(stateRoot) || !fs.existsSync(indexPath)) {
        return sendJson(res, 404, { error: 'Document index not found inside state directory' });
      }
      const idx = JSON.parse(fs.readFileSync(indexPath, 'utf8')) as DocumentPageIndex;
      const hits = queryDocumentIndex(idx, query, topK);
      sendJson(res, 200, { ok: true, totalPages: idx.totalPages, totalChars: idx.totalChars, hits });
    } catch (err) {
      sendJson(res, 500, { error: String((err as Error)?.message || err).slice(0, 200) });
    }
  });
}
