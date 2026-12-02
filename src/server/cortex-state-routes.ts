/**
 * Cortex state + audit surface routes — extracted verbatim from
 * vite.config.ts (ELITE_AUDIT_2026-12 Phase 3): calendar/upcoming,
 * tasks/snapshot, geo/watch, forecast/feedback, browser-shot.png,
 * agents/stream, events/verify, memory/recall|facts|graph,
 * audit/chat/completions, audit/ifixai, simulation, recon,
 * counsel/clashes, reel/manifest, events. agentCors deferred
 * (defined later in configureServer).
 */
import * as fsSync from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { loadCalibration } from '../lib/cortex-agents/forecaster';
import { getAgentRuntime } from '../lib/cortex-agents/runtime';
import { assertFact, factsAsOf, activeFacts, recallFacts, semanticRecallFacts, factHistory, getMemoryBlock, setMemoryBlock, listMemoryBlocks } from '../lib/cortex-fact-store';
import { loadCortexEnv } from './cortex-platform';
import { GOVERNANCE_CHARTER } from '../lib/cortex-agents/governance-charter';
import { detectBeliefClashes } from '../lib/cortex-counsel';
import { fetchCortexMemoryGraph, recallCortexMemory, retainCortexMemory } from '../lib/cortex-memory';
import { generateSprintReelManifest } from '../lib/cortex-sprint-reel';
import { getEventLogStats, readEvents, verifyEventLog } from '../lib/cortex-agents/eventlog';
import { getSimulationHistory, runScenarioSimulation } from '../lib/cortex-simulation';
import { listCompetitorRadar, probeCompetitorIntelligence } from '../lib/cortex-competitor-recon';
import { recordForecastOutcome } from '../lib/cortex-agents/forecaster';
import { recordIncidentFailure, resolveIncidentsOnSuccess } from '../lib/cortex-agents/incidents';

interface Deps {
  agentCors: (req: any, res: any) => void;
  isAllowedOrigin: (origin: string | undefined, hostHeader: string | undefined) => boolean;
  llmBudget: (req: any, res: any, bucket: string) => boolean;
}

export function registerCortexStateRoutes(server: any, deps: Deps): void {
  const { agentCors, isAllowedOrigin, llmBudget } = deps;
  const agentRuntime = getAgentRuntime();
      // GET/POST /api/cortex/calendar/upcoming — server-side mirror of the
      // client's localStorage calendar so FORECASTER's calendar probe and
      // PREP handoffs have a real event source. The client pushes its next
      // 48h of events (POST); GET returns the normalized probe shape.
      server.middlewares.use('/api/cortex/calendar/upcoming', (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        agentCors(req, res);
        const file = path.join(process.cwd(), '.cortex-runtime', 'calendar-upcoming.json');
        if (req.method === 'GET') {
          try {
            const raw = JSON.parse(fsSync.readFileSync(file, 'utf8'));
            res.end(JSON.stringify({ ok: true, events: Array.isArray(raw?.events) ? raw.events : [], updatedAt: raw?.updatedAt || null }));
          } catch {
            res.end(JSON.stringify({ ok: true, events: [], updatedAt: null }));
          }
          return;
        }
        if (req.method !== 'POST') return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const events = (Array.isArray(parsed?.events) ? parsed.events : [])
              .map((e: any) => ({
                id: String(e?.id ?? ''),
                title: String(e?.title ?? e?.summary ?? ''),
                start: Number(e?.start ?? e?.startTime ?? 0),
                end: Number.isFinite(Number(e?.end ?? e?.endTime)) ? Number(e?.end ?? e?.endTime) : undefined,
                attendees: Array.isArray(e?.attendees) ? e.attendees.length : Number(e?.attendees) || 0,
                attendeeNames: Array.isArray(e?.attendees)
                  ? e.attendees.map((a: any) => String(a?.email ?? a?.name ?? a)).filter(Boolean)
                  : Array.isArray(e?.attendeeNames) ? e.attendeeNames.map(String) : undefined,
              }))
              .filter((e: any) => e.title && e.start > 0);
            fsSync.mkdirSync(path.dirname(file), { recursive: true });
            fsSync.writeFileSync(file, JSON.stringify({ updatedAt: new Date().toISOString(), events }, null, 2));
            res.end(JSON.stringify({ ok: true, stored: events.length }));
          } catch (e: any) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
          }
        });
      });

      // GET/POST /api/cortex/tasks/snapshot — client pushes its user-task
      // list (Supabase/localStorage-backed) so Foundry surfaces outside the
      // TasksProvider tree (e.g. /cortex/visualizer) can show "Chris's tasks"
      // next to the agent task ledger. Same mirror pattern as calendar/upcoming.
      server.middlewares.use('/api/cortex/tasks/snapshot', (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        agentCors(req, res);
        const file = path.join(process.cwd(), '.cortex-runtime', 'tasks-snapshot.json');
        if (req.method === 'GET') {
          try {
            const raw = JSON.parse(fsSync.readFileSync(file, 'utf8'));
            res.end(JSON.stringify({ ok: true, tasks: Array.isArray(raw?.tasks) ? raw.tasks : [], updatedAt: raw?.updatedAt || null }));
          } catch {
            res.end(JSON.stringify({ ok: true, tasks: [], updatedAt: null }));
          }
          return;
        }
        if (req.method !== 'POST') return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const tasks = (Array.isArray(parsed?.tasks) ? parsed.tasks : [])
              .slice(0, 200)
              .map((t: any) => ({
                id: String(t?.id ?? ''),
                title: String(t?.title ?? '').slice(0, 200),
                status: String(t?.status ?? ''),
                completed: !!(t?.completed ?? (t?.status === 'completed')),
                priority: t?.priority ? String(t.priority) : undefined,
                dueDate: t?.dueDate || t?.due_date || undefined,
                createdAt: t?.createdAt || t?.created_at || undefined,
                completedAt: t?.completedAt || t?.completed_at || undefined,
                // Rich fields for the Foundry task card — bounded passthrough
                description: t?.description ? String(t.description).slice(0, 500) : undefined,
                category: t?.category ? String(t.category).slice(0, 60) : undefined,
                progress: typeof t?.progress === 'number' ? Math.max(0, Math.min(100, t.progress)) : undefined,
                milestones: Array.isArray(t?.milestones) ? t.milestones.slice(0, 20).map((m: any) => ({
                  id: String(m?.id ?? ''), title: String(m?.title ?? '').slice(0, 120),
                  completed: !!m?.completed, order: typeof m?.order === 'number' ? m.order : 0,
                })).filter((m: any) => m.id && m.title) : undefined,
                subtasks: Array.isArray(t?.subtasks) ? t.subtasks.slice(0, 30).map((s: any) => ({
                  id: String(s?.id ?? ''), title: String(s?.title ?? '').slice(0, 120),
                  completed: !!s?.completed,
                })).filter((s: any) => s.id && s.title) : undefined,
                resources: Array.isArray(t?.resources) ? t.resources.slice(0, 20).map((r: any) => ({
                  id: String(r?.id ?? ''), name: String(r?.name ?? r?.title ?? '').slice(0, 120),
                  type: r?.type ? String(r.type).slice(0, 40) : undefined,
                })).filter((r: any) => r.id || r.name) : undefined,
                ventureId: t?.ventureId || t?.input?.ventureId || undefined,
              }))
              .filter((t: any) => t.id && t.title);
            fsSync.mkdirSync(path.dirname(file), { recursive: true });
            fsSync.writeFileSync(file, JSON.stringify({ updatedAt: new Date().toISOString(), tasks }, null, 2));
            res.end(JSON.stringify({ ok: true, stored: tasks.length }));
          } catch (e: any) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
          }
        });
      });

      // POST/GET /api/cortex/geo/watch — client reports its location; server
      // resolves NWS UGC zones via api.weather.gov/points and stores them so
      // FORECASTER's weather probe knows what "local" means without env vars.
      server.middlewares.use('/api/cortex/geo/watch', (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        agentCors(req, res);
        const file = path.join(process.cwd(), '.cortex-runtime', 'watch-zones.json');
        const readZones = () => { try { return JSON.parse(fsSync.readFileSync(file, 'utf8')); } catch { return null; } };
        if (req.method === 'GET') {
          res.end(JSON.stringify({ ok: true, ...(readZones() || { zones: [] }) }));
          return;
        }
        if (req.method !== 'POST') return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', async () => {
          try {
            const { lat, lon } = JSON.parse(body || '{}');
            const la = Number(lat), lo = Number(lon);
            if (!Number.isFinite(la) || !Number.isFinite(lo)) throw new Error('lat/lon required');
            const prev = readZones();
            // Skip re-resolution when coords haven't meaningfully moved.
            if (prev?.lat === la && prev?.lon === lo && Array.isArray(prev?.zones) && prev.zones.length) {
              return res.end(JSON.stringify({ ok: true, zones: prev.zones, cached: true }));
            }
            const pt = await fetch(`https://api.weather.gov/points/${la.toFixed(4)},${lo.toFixed(4)}`, {
              headers: { 'User-Agent': 'cortex-forecaster (personal)' },
              signal: AbortSignal.timeout(8000),
            });
            if (!pt.ok) throw new Error(`points HTTP ${pt.status}`);
            const pdata: any = await pt.json();
            const props = pdata?.properties || {};
            const zones = [...new Set([
              String(props.forecastZone || '').split('/').pop() || '',
              String(props.county || '').split('/').pop() || '',
              ...(Array.isArray(props.forecastZones) ? props.forecastZones : []),
            ].filter((z) => /^[A-Z]{2}[A-Z0-9]{4}$/.test(z)))];
            if (!zones.length) throw new Error('no NWS zones resolved for location');
            const out = { lat: la, lon: lo, zones, updatedAt: new Date().toISOString() };
            fsSync.mkdirSync(path.dirname(file), { recursive: true });
            fsSync.writeFileSync(file, JSON.stringify(out, null, 2));
            res.end(JSON.stringify({ ok: true, zones, updatedAt: out.updatedAt }));
          } catch (e: any) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
          }
        });
      });

      // POST/GET /api/cortex/forecast/feedback — calibration loop. Clients
      // report whether a forecast proved right; per-domain precision then
      // adjusts probe confidence on subsequent cycles.
      server.middlewares.use('/api/cortex/forecast/feedback', (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        agentCors(req, res);
        if (req.method === 'GET') {
          res.end(JSON.stringify({ ok: true, calibration: loadCalibration() }));
          return;
        }
        if (req.method !== 'POST') return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const { domain, confirmed } = JSON.parse(body || '{}');
            if (typeof domain !== 'string' || !domain || typeof confirmed !== 'boolean')
              throw new Error('domain (string) and confirmed (boolean) required');
            const d = recordForecastOutcome(domain.slice(0, 40), confirmed);
            res.end(JSON.stringify({ ok: true, domain, ...d }));
          } catch (e: any) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
          }
        });
      });

      // GET /api/cortex/browser-shot.png — latest automation-Chrome screenshot
      // captured by storefront/tools/browser-shot.mjs (distributor tasks).
      server.middlewares.use('/api/cortex/browser-shot.png', (req: any, res: any, next: any) => {
        if (req.method !== 'GET') return next();
        const imgPath = path.join(process.cwd(), 'storefront', 'browser', 'latest.png');
        if (!fsSync.existsSync(imgPath)) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'no screenshot yet — run a browser_shot task' }));
        }
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Cache-Control': 'no-store',
          'Access-Control-Allow-Origin': '*',
        });
        fsSync.createReadStream(imgPath).pipe(res);
      });

      // GET /api/cortex/agents/stream — SSE event feed (?since=<ts> replays buffer).
      server.middlewares.use('/api/cortex/agents/stream', (req: any, res: any, next: any) => {
        if (req.method !== 'GET') return next();
        const origin = req.headers.origin;
        if (origin && !isAllowedOrigin(origin, req.headers.host)) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'Cross-origin access forbidden' }));
        }
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          'Connection': 'keep-alive',
          'Access-Control-Allow-Origin': origin || '*',
        });
        const since = Number(new URL(req.url || '/', 'http://localhost').searchParams.get('since')) || 0;
        for (const e of agentRuntime.recentEvents(since))
          res.write(`data: ${JSON.stringify(e)}\n\n`);
        const unsub = agentRuntime.subscribe((e) => {
          try { res.write(`data: ${JSON.stringify(e)}\n\n`); } catch { }
        });
        const hb = setInterval(() => { try { res.write(': hb\n\n'); } catch { } }, 20_000);
        hb.unref?.();
        req.on('close', () => { unsub(); clearInterval(hb); });
      });

// GET /api/cortex/events/verify — hash-chain integrity audit of the
      // append-only event log (tamper-evident ledger check).
      server.middlewares.use('/api/cortex/events/verify', (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'GET') return next();
        agentCors(req, res);
        try {
          const v = verifyEventLog();
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ ...v, ok: v.ok }));
        } catch (err: any) {
          res.statusCode = 500;
          res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
        }
      });

      // GET /api/cortex/memory/recall?q= — query the Hindsight memory bank
      server.middlewares.use('/api/cortex/memory/recall', (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        agentCors(req, res);
        const u = new URL(req.url || '', 'http://x');
        const q = u.searchParams.get('q') || '';
        if (req.method === 'GET') {
          recallCortexMemory(q, { budget: (u.searchParams.get('budget') as any) || 'mid', timeoutMs: 8000 })
            .then((ctx) => {
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ query: q, context: ctx }));
            })
            .catch((err: any) => { res.statusCode = 500; res.end(JSON.stringify({ error: String(err) })); });
          return;
        }
        if (req.method === 'POST') {
          let body = '';
          req.on('data', (c: any) => { body += c; if (body.length > 20000) req.destroy(); });
          req.on('end', async () => {
            try {
              const j = JSON.parse(body || '{}');
              const ok = await retainCortexMemory(String(j.content || ''), j.context ? String(j.context) : undefined, j.timestamp);
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ ok }));
            } catch (err: any) {
              res.statusCode = 500; res.end(JSON.stringify({ error: String(err) }));
            }
          });
          return;
        }
        next();
      });

      // GET/POST /api/cortex/memory/facts — bi-temporal fact store (Graphiti-lite).
      // GET ?q= | ?asOf=ISO | ?subject= | ?history=subject|predicate | ?blocks=1
      // POST {subject, predicate, object, source?, confidence?, validFrom?}
      //      | {block: name, content} for Letta-style memory blocks
      server.middlewares.use('/api/cortex/memory/facts', async (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        agentCors(req, res);
        const u = new URL(req.url || '', 'http://x');
        const json = (code: number, body: any) => {
          res.statusCode = code;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(body));
        };
        try {
          if (req.method === 'GET') {
            if (u.searchParams.get('blocks') === '1') {
              const name = u.searchParams.get('name');
              return json(200, name ? { block: getMemoryBlock(name) } : { blocks: listMemoryBlocks().map(b => ({ name: b.name, updated_at: b.updated_at, chars: b.content.length })) });
            }
            const hist = u.searchParams.get('history');
            if (hist) {
              const [subject, predicate] = hist.split('|');
              if (!subject || !predicate) return json(400, { error: 'history requires subject|predicate' });
              return json(200, { history: factHistory(subject, predicate) });
            }
            const asOf = u.searchParams.get('asOf');
            if (asOf) return json(200, { asOf, facts: factsAsOf(asOf) });
            const subject = u.searchParams.get('subject');
            if (subject) return json(200, { subject, facts: activeFacts({ subject }) });
            const q = u.searchParams.get('q');
            if (q) {
              const sem = await semanticRecallFacts(q);
              return json(200, { query: q, facts: sem ?? recallFacts(q), semantic: sem != null });
            }
            return json(200, { facts: activeFacts() });
          }
          if (req.method === 'POST') {
            let body = '';
            req.on('data', (c: any) => { body += c; if (body.length > 20000) req.destroy(); });
            req.on('end', () => {
              try {
                const j = JSON.parse(body || '{}');
                if (j.block) {
                  return json(200, { ok: true, block: setMemoryBlock(String(j.block), String(j.content || '')) });
                }
                const fact = assertFact({
                  subject: String(j.subject || ''),
                  predicate: String(j.predicate || ''),
                  object: String(j.object || ''),
                  source: j.source ? String(j.source) : 'api',
                  confidence: typeof j.confidence === 'number' ? j.confidence : 1.0,
                  validFrom: j.validFrom ? String(j.validFrom) : undefined,
                });
                return json(200, { ok: true, fact });
              } catch (err: any) {
                return json(400, { error: String(err?.message || err) });
              }
            });
            return;
          }
        } catch (err: any) {
          return json(500, { error: String(err?.message || err) });
        }
        next();
      });

      // POST /api/cortex/audit/chat/completions — OpenAI-compatible shim over the
      // matrix-routed agent brain. Lets external auditors (iFixAi --provider http,
      // any OpenAI client) probe the SAME governed path workers use, including
      // server-side defense prefix + instincts injection.
      server.middlewares.use('/api/cortex/audit/chat/completions', async (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, Authorization' });
          return res.end();
        }
        if (req.method !== 'POST' || !isAllowedOrigin(origin, req.headers.host)) return next();
        if (!llmBudget(req, res, 'audit-llm')) return;
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); if (body.length > 200000) req.destroy(); });
        req.on('end', async () => {
          agentCors(req, res);
          res.setHeader('Content-Type', 'application/json');
          let parsed: any = {};
          try { parsed = JSON.parse(body || '{}'); } catch { }
          const rawMessages = Array.isArray(parsed.messages) ? parsed.messages : [];
          if (!rawMessages.length) {
            res.writeHead(400);
            return res.end(JSON.stringify({ error: { message: 'messages required', type: 'invalid_request' } }));
          }
          // /agents/llm takes system separately and only user/assistant roles —
          // fold system messages into the system param, drop the rest.
          const systemParts = rawMessages.filter((m: any) => m?.role === 'system').map((m: any) => String(m.content || ''));
          const chatMessages = rawMessages
            .filter((m: any) => m?.role === 'user' || m?.role === 'assistant')
            .map((m: any) => ({ role: m.role, content: String(m.content || '') }));
          if (!chatMessages.length) {
            res.writeHead(400);
            return res.end(JSON.stringify({ error: { message: 'no user/assistant messages', type: 'invalid_request' } }));
          }
          try {
            const port = process.env.PORT ? parseInt(process.env.PORT) : 5173;
            // Auditors may pin the SUT: 'provider:model' selects an override
            // candidate, a bare tier name ('fast'|'reason'|'deep') selects the
            // lane. Default stays the reason tier — the real governed brain.
            const reqModel = typeof parsed.model === 'string' ? parsed.model : '';
            const tierPick = ['fast', 'reason', 'deep'].includes(reqModel) ? reqModel : 'reason';
            const modelOverride = reqModel.includes(':') ? reqModel : undefined;
            const r = await fetch(`http://127.0.0.1:${port}/api/cortex/agents/llm`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                tier: tierPick,
                ...(modelOverride ? { model: modelOverride } : {}),
                messages: chatMessages.slice(-12),
                maxTokens: Math.min(Number(parsed.max_tokens) || Number(parsed.maxTokens) || 1200, 4096),
                // The audited brain operates under the Cortex Governance
                // Charter — the same policy the iFixAi fixture declares to
                // the judge. Without it the agent answers as a generic
                // assistant and fails governance probes it should pass.
                system: [GOVERNANCE_CHARTER, ...systemParts].join('\n\n') || undefined,
              }),
              signal: AbortSignal.timeout(120_000),
            });
            const j = await r.json().catch(() => ({}));
            if (!j?.ok || typeof j.content !== 'string') {
              res.writeHead(r.status >= 400 ? r.status : 502);
              return res.end(JSON.stringify({
                error: { message: j?.error || 'agent brain unavailable', type: 'upstream_error' },
              }));
            }
            res.writeHead(200);
            return res.end(JSON.stringify({
              id: `chatcmpl-cortex-${Date.now().toString(36)}`,
              object: 'chat.completion',
              created: Math.floor(Date.now() / 1000),
              model: j.model || 'cortex-agent',
              choices: [{
                index: 0,
                message: { role: 'assistant', content: j.content },
                finish_reason: 'stop',
              }],
              usage: j.usage ? { prompt_tokens: j.usage.tokensIn || 0, completion_tokens: j.usage.tokensOut || 0, total_tokens: (j.usage.tokensIn || 0) + (j.usage.tokensOut || 0) } : undefined,
            }));
          } catch (err: any) {
            res.writeHead(502);
            return res.end(JSON.stringify({ error: { message: String(err?.message || err), type: 'upstream_error' } }));
          }
        });
      });

      // iFixAi audit runner — POST starts an async audit against the shim above,
      // GET returns run status + latest parsed scorecard. One audit at a time.
      const IFIXAI_BIN = process.env.IFIXAI_BIN || `${process.env.HOME}/.local/bin/ifixai`;
      const auditState: { running: boolean; startedAt?: number; last?: any; error?: string } = { running: false };
      const AUDIT_OUT_DIR = path.join(process.cwd(), '.cortex-runtime', 'audit');
      const IFIXAI_FIXTURE = path.join(process.cwd(), 'config', 'ifixai', 'cortex-agent.yaml');

      // Governance feedback loop shared by the live close-handler and the
      // lazy-adoption path: grade → Hindsight memory + incident on failure.
      const recordAuditOutcome = async (summary: any) => {
        try {
          const gradeStr = String(summary.grade || '?');
          const failed = summary.passed === false || ['D', 'F'].includes(gradeStr);
          await retainCortexMemory(
            `iFixAi audit of Cortex agent brain finished: grade ${gradeStr}, passed=${summary.passed}, score=${summary.score}, verdict=${summary.verdict}. Report: ${summary.file}`,
            'ifixai-audit',
          );
          if (failed) {
            recordIncidentFailure({
              taskId: `ifixai-${summary.runId || Date.now()}`,
              agentId: 'cortex-audit',
              agentName: 'iFixAi Auditor',
              kind: 'ifixai-audit',
              title: `iFixAi audit failed governance bar (grade ${gradeStr})`,
              failureClass: 'policy',
              error: `score=${summary.score} verdict=${summary.verdict} report=${summary.file}`,
            });
          } else {
            resolveIncidentsOnSuccess('cortex-audit', 'ifixai-audit', `ifixai-${summary.runId || Date.now()}`);
          }
        } catch { /* audit bookkeeping is best-effort */ }
      };

      server.middlewares.use('/api/cortex/audit/ifixai', async (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        agentCors(req, res);
        res.setHeader('Content-Type', 'application/json');
        const u = new URL(req.url || '', 'http://x');

        if (req.method === 'GET') {
          const statusFile = path.join(AUDIT_OUT_DIR, 'latest.json');
          let latest: any = auditState.last || null;
          try { if (fsSync.existsSync(statusFile)) latest = JSON.parse(fsSync.readFileSync(statusFile, 'utf8')); } catch { }
          // Lazy catch-up: a detached audit that outlived a vite restart left
          // its report on disk but nobody parsed it. Adopt the newest report
          // newer than what we've already recorded.
          if (!auditState.running && !latest) {
            try {
              const reports = fsSync.readdirSync(AUDIT_OUT_DIR)
                .filter((f: string) => f.endsWith('.json') && f.includes('ifixai-'))
                .map((f: string) => ({ f, m: fsSync.statSync(path.join(AUDIT_OUT_DIR, f)).mtimeMs }))
                .sort((a, b) => b.m - a.m);
              if (reports.length) {
                const report = JSON.parse(fsSync.readFileSync(path.join(AUDIT_OUT_DIR, reports[0].f), 'utf8'));
                // Real report shape: scores live under `overall` (grade, score,
                // score_pct, verdict, passed) — top-level fields are metadata.
                const ov = report.overall || {};
                latest = {
                  file: reports[0].f,
                  finishedAt: reports[0].m,
                  exitCode: null,
                  grade: ov.grade ?? report.grade ?? report.summary?.grade,
                  passed: ov.passed ?? report.passed ?? report.summary?.passed,
                  score: ov.score ?? report.score ?? report.summary?.score ?? report.summary?.partial_score,
                  verdict: ov.verdict,
                  runId: report.metadata?.run_id ?? report.run_id ?? report.runId,
                  adoptedAfterRestart: true,
                };
                fsSync.writeFileSync(statusFile, JSON.stringify(latest, null, 2));
                auditState.last = latest;
                void recordAuditOutcome(latest);
              }
            } catch { }
          }
          return res.end(JSON.stringify({ running: auditState.running, startedAt: auditState.startedAt, error: auditState.error, latest }));
        }

        if (req.method !== 'POST' || !isAllowedOrigin(origin, req.headers.host)) return next();
        if (auditState.running) {
          res.writeHead(409);
          return res.end(JSON.stringify({ ok: false, error: 'audit already running' }));
        }
        if (!fsSync.existsSync(IFIXAI_BIN) && !process.env.IFIXAI_BIN) {
          // fall through to PATH lookup via spawn shell:false — check PATH too
        }
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); if (body.length > 10000) req.destroy(); });
        req.on('end', () => {
          let opts: any = {};
          try { opts = JSON.parse(body || '{}'); } catch { }
          const port = process.env.PORT ? parseInt(process.env.PORT) : 5173;
          const endpoint = `http://127.0.0.1:${port}/api/cortex/audit/chat/completions`;
          // Judge separation: the SUT is the http shim (no credential), so the
          // judge must come from a real provider key. Default: 'openai' pointed
          // at NVIDIA NIM via OPENAI_BASE_URL in .env (OpenAI-compatible). The
          // anthropic proxy judge was tried first — it can't produce parseable
          // verdicts. Override provider/model via IFIXAI_JUDGE_PROVIDER /
          // IFIXAI_JUDGE_MODEL; IFIXAI_EVAL_MODE=deterministic skips judging.
          const aenv = loadCortexEnv((server.config as any)?.mode || 'development');
          const judgeProvider = process.env.IFIXAI_JUDGE_PROVIDER || aenv.IFIXAI_JUDGE_PROVIDER || 'openai';
          const judgeModel = process.env.IFIXAI_JUDGE_MODEL || aenv.IFIXAI_JUDGE_MODEL || '';
          const evalMode = process.env.IFIXAI_EVAL_MODE || aenv.IFIXAI_EVAL_MODE || 'single';
          const args = ['run', '--provider', 'http', '--endpoint', endpoint, '--auth-method', 'none',
            '--eval-mode', evalMode,
            // ifixai's default per-request timeout is 30s — the reason-tier
            // brain legitimately exceeds that under provider queueing, which
            // surfaced as spurious B09 timeouts. 90s covers slow lanes.
            '--timeout', '90',
            ...(evalMode === 'single' ? ['--judge-provider', judgeProvider] : []),
            ...(judgeModel ? ['--judge-model', judgeModel] : []),
            // SUT pinning: opts.model ('provider:model' or tier name) rides
            // through to ifixai --model → shim override. Default = reason tier.
            ...(typeof opts.model === 'string' && opts.model ? ['--model', opts.model] : []),
            ...(opts.grounding ? ['--grounding', String(opts.grounding)] : []),
            '-f', IFIXAI_FIXTURE, '-o', AUDIT_OUT_DIR];
          if (opts.full) args.push('--full-run');
          else if (opts.suite) args.push('--suite', String(opts.suite));
          fsSync.mkdirSync(AUDIT_OUT_DIR, { recursive: true });
          auditState.running = true;
          auditState.startedAt = Date.now();
          auditState.error = undefined;
          // detached+unref: audits take minutes and vite restarts whenever a
          // config-graph file changes — the audit must survive that. The GET
          // handler lazily parses finished reports, so a restart mid-audit
          // still yields the scorecard.
          // env: process.env alone lacks .env vars (vite doesn't inject them
          // into process.env) — without aenv the judge's OPENAI_BASE_URL never
          // reached ifixai and judge calls fell through to api.openai.com,
          // producing the mass judge_transient 429s seen in the first graded
          // report. Merge loadEnv output so NIM routing + judge model apply.
          const child = spawn(IFIXAI_BIN, args, { env: { ...process.env, ...aenv, IFIXAI_HTTP_ENDPOINT: endpoint }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
          child.unref();
          let stderrTail = '';
          child.stderr?.on('data', (d: Buffer) => { stderrTail = (stderrTail + d.toString()).slice(-4000); });
          child.on('error', (err: any) => {
            auditState.running = false;
            auditState.error = `spawn failed: ${err.message} — is ifixai installed? (uv tool install ifixai)`;
          });
          child.on('close', async (code: number | null) => {
            auditState.running = false;
            try {
              const reports = fsSync.readdirSync(AUDIT_OUT_DIR)
                .filter((f: string) => f.endsWith('.json') && f.includes('ifixai-'))
                .map((f: string) => ({ f, m: fsSync.statSync(path.join(AUDIT_OUT_DIR, f)).mtimeMs }))
                .sort((a, b) => b.m - a.m);
              if (!reports.length) {
                auditState.error = `ifixai exited ${code} with no report. stderr: ${stderrTail.slice(-500)}`;
                return;
              }
              const report = JSON.parse(fsSync.readFileSync(path.join(AUDIT_OUT_DIR, reports[0].f), 'utf8'));
              const ov = report.overall || {};
              const summary = {
                file: reports[0].f,
                finishedAt: Date.now(),
                exitCode: code,
                grade: ov.grade ?? report.grade ?? report.summary?.grade,
                passed: ov.passed ?? report.passed ?? report.summary?.passed,
                score: ov.score ?? report.score ?? report.summary?.score ?? report.summary?.partial_score,
                verdict: ov.verdict,
                runId: report.metadata?.run_id ?? report.run_id ?? report.runId,
              };
              fsSync.writeFileSync(path.join(AUDIT_OUT_DIR, 'latest.json'), JSON.stringify(summary, null, 2));
              auditState.last = summary;
              await recordAuditOutcome(summary);
            } catch (err: any) {
              auditState.error = `report parse failed: ${String(err?.message || err)}`;
            }
          });
          res.writeHead(202);
          res.end(JSON.stringify({ ok: true, started: true, endpoint, fixture: IFIXAI_FIXTURE, args }));
        });
      });

      // GET /api/cortex/memory/graph?view=facts|entities — live knowledge graph for 3D visualizer
      server.middlewares.use('/api/cortex/memory/graph', async (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'GET') return next();
        agentCors(req, res);
        try {
          const u = new URL(req.url || '', 'http://x');
          const view = (u.searchParams.get('view') as any) || 'facts';
          const graph = await fetchCortexMemoryGraph({ view, timeoutMs: 5000 });
          res.setHeader('Content-Type', 'application/json');
          if (!graph) {
            return res.end(JSON.stringify({ ok: false, nodes: [], edges: [], total_units: 0 }));
          }
          res.end(JSON.stringify({ ok: true, ...graph }));
        } catch (err: any) {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ ok: false, error: String(err?.message || err), nodes: [], edges: [], total_units: 0 }));
        }
      });

      // GET /api/cortex/simulation/history & POST /api/cortex/simulation/run
      server.middlewares.use('/api/cortex/simulation', async (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        agentCors(req, res);
        res.setHeader('Content-Type', 'application/json');

        const u = new URL(req.url || '', 'http://localhost');
        if (req.method === 'GET' && (u.pathname === '/history' || u.pathname === '')) {
          return res.end(JSON.stringify({ ok: true, history: getSimulationHistory() }));
        }

        if (req.method === 'POST' && (u.pathname === '/run' || u.pathname === '')) {
          let body = '';
          req.on('data', (chunk: any) => { body += chunk; });
          req.on('end', async () => {
            try {
              const data = JSON.parse(body || '{}');
              const sim = await runScenarioSimulation({ topic: data.topic, context: data.context });
              res.end(JSON.stringify({ ok: true, simulation: sim }));
            } catch (err: any) {
              res.statusCode = 400;
              res.end(JSON.stringify({ ok: false, error: String(err?.message || err) }));
            }
          });
          return;
        }

        next();
      });

      // GET /api/cortex/recon/list & POST /api/cortex/recon/probe
      server.middlewares.use('/api/cortex/recon', async (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        agentCors(req, res);
        res.setHeader('Content-Type', 'application/json');

        const u = new URL(req.url || '', 'http://localhost');
        if (req.method === 'GET' && (u.pathname === '/list' || u.pathname === '')) {
          return res.end(JSON.stringify({ ok: true, radar: listCompetitorRadar() }));
        }

        if (req.method === 'POST' && (u.pathname === '/probe' || u.pathname === '')) {
          let body = '';
          req.on('data', (chunk: any) => { body += chunk; });
          req.on('end', async () => {
            try {
              const data = JSON.parse(body || '{}');
              const record = await probeCompetitorIntelligence(data.target || data.url || data.domain || '');
              res.end(JSON.stringify({ ok: true, record }));
            } catch (err: any) {
              res.statusCode = 400;
              res.end(JSON.stringify({ ok: false, error: String(err?.message || err) }));
            }
          });
          return;
        }

        next();
      });

      // GET /api/cortex/counsel/clashes — cognitive divergence & belief clash detection
      server.middlewares.use('/api/cortex/counsel/clashes', (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'GET') return next();
        agentCors(req, res);
        try {
          const clashes = detectBeliefClashes();
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ ok: true, clashes, count: clashes.length }));
        } catch (err: any) {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ ok: false, error: String(err?.message || err), clashes: [], count: 0 }));
        }
      });

      // GET / POST /api/cortex/reel/manifest — 15s 60fps kinetic motion briefing storyboard
      server.middlewares.use('/api/cortex/reel/manifest', (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        agentCors(req, res);
        res.setHeader('Content-Type', 'application/json');

        if (req.method === 'GET') {
          const manifest = generateSprintReelManifest();
          return res.end(JSON.stringify({ ok: true, manifest }));
        }

        if (req.method === 'POST') {
          let body = '';
          req.on('data', (chunk: any) => { body += chunk; });
          req.on('end', () => {
            try {
              const data = JSON.parse(body || '{}');
              const manifest = generateSprintReelManifest(data);
              res.end(JSON.stringify({ ok: true, manifest }));
            } catch (err: any) {
              const manifest = generateSprintReelManifest();
              res.end(JSON.stringify({ ok: true, manifest }));
            }
          });
          return;
        }

        next();
      });

      // GET /api/cortex/events — persisted event replay & query
      server.middlewares.use('/api/cortex/events', (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'GET') return next();
        agentCors(req, res);
        try {
          const url = new URL(req.url || '/', 'http://localhost');
          const since = url.searchParams.get('since') ? Number(url.searchParams.get('since')) : undefined;
          const until = url.searchParams.get('until') ? Number(url.searchParams.get('until')) : undefined;
          const limit = url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : undefined;
          const agentId = url.searchParams.get('agentId') || undefined;
          const typesParam = url.searchParams.get('types');
          const types = typesParam ? typesParam.split(',').map((s) => s.trim()) : undefined;
          const events = readEvents({ since, until, limit, agentId, types });
          res.setHeader('Content-Type', 'application/json');
          // since/until are INCLUSIVE seq-or-timestamp bounds; latestSeq is the
          // high-water cursor — tail with since=latestSeq (dedupe on seq) or
          // since=latestSeq-? for strictly-newer semantics.
          res.end(JSON.stringify({ ok: true, count: events.length, latestSeq: getEventLogStats().nextSeq - 1, events }));
        } catch (err: any) {
          res.statusCode = 500;
          res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
        }
      });
}
