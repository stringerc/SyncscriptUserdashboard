/**
 * Governance + fleet-ops routes — extracted verbatim from vite.config.ts
 * (ELITE_AUDIT_2026-12 Phase 3): /api/cortex/tower, agents/handoff,
 * agents/budget, agents/spec, self-model/capabilities, gateways/status,
 * hermes/reputation, standup/*, agents/task/cancel, agents/spawn/propose,
 * agents/routines, accomplishments/log. agentCors deferred.
 */
import path from 'path';
import * as fsSync from 'fs';
import { readFileSync, existsSync } from 'fs';
import { getAgentRuntime } from '../lib/cortex-agents/runtime';
import { listStrategyProposals } from '../lib/cortex-agents/strategy-proposals';
import { getWorldState, formatWorldStateHeader } from '../lib/cortex-world-state';
import { COUNSEL_CONSOLES, listCounselSessions, pollBoard } from '../lib/cortex-counsel';
import { listIncidents } from '../lib/cortex-agents/incidents';
import { expandTaskSpec } from '../lib/cortex-agents/workers';
import type { RouteTier } from '../lib/cortex-agents/types';
import { recordCortexAccomplishment } from './cortex-platform';

interface Deps {
  agentCors: (req: any, res: any) => void;
  isAllowedOrigin: (origin: string | undefined, hostHeader: string | undefined) => boolean;
}

export function registerCortexGovernanceRoutes(server: any, deps: Deps): void {
  const { agentCors, isAllowedOrigin } = deps;
  const agentRuntime = getAgentRuntime();
      // ── Tower board: composed Mission Control view for the Foundry deck ──
      server.middlewares.use('/api/cortex/tower', async (req: any, res: any, next: any) => {
        if (req.method !== 'GET') return next();
        agentCors(req, res);
        try {
          const ws = await getWorldState();
          const header = formatWorldStateHeader(ws);
          const snap = agentRuntime.snapshot();
          const agents = snap.agents || [];
          const sessions = listCounselSessions({});
          const polls = sessions
            .filter((s) => s.status === 'poll')
            .map((s) => ({ id: s.id, question: s.question, lane: s.lane, ageMinutes: Math.round((Date.now() - s.createdAt) / 60000), poll: pollBoard(s), synthesis: s.synthesis }));
          const activeSessions = sessions.filter((s) => ['positions', 'rebuttal', 'synthesis'].includes(s.status));

          // Console rows: counsel roster joined with live agent state.
          const consoles = COUNSEL_CONSOLES.map((c) => {
            const agent = agents.find((a: any) => a.id === c.id);
            const memberSessions = sessions.filter((s) => s.members.includes(c.id));
            return {
              id: c.id,
              callSign: c.callSign,
              role: c.role,
              adapter: c.adapter,
              lamp: agent ? agent.status : (c.id === 'user' ? 'manual' : 'idle'),
              agentStatus: agent?.status,
              tasksCompleted: agent?.tasksCompleted,
              tasksFailed: agent?.tasksFailed,
              counselSessions: memberSessions.length,
            };
          });

          const proposals = listStrategyProposals('pending').map((p: any) => ({
            id: p.id, title: p.title, agentId: p.agentId, createdAt: p.createdAt,
            waitMinutes: Math.round((Date.now() - p.createdAt) / 60000),
          }));

          const openIncidents = listIncidents('open');

          // Missions: distribution queue health as the pipeline proxy.
          let missions: any[] = [];
          try {
            const q = JSON.parse(fsSync.readFileSync(path.join(process.cwd(), 'storefront', 'distribution-queue.json'), 'utf8'));
            const counts: Record<string, number> = {};
            for (const i of q.items || []) counts[i.status] = (counts[i.status] || 0) + 1;
            missions = Object.entries(counts).map(([status, count]) => ({ name: 'distribution-queue', status, count }));
          } catch { }

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            ok: true,
            checkedAt: new Date().toISOString(),
            worldState: { header, topology: ws.topology, fleet: ws.fleet },
            flightDirector: { status: 'nominal', header },
            consoles,
            polls,
            activeSessions: activeSessions.map((s) => ({ id: s.id, question: s.question, status: s.status, lane: s.lane, members: s.members, positionsFiled: s.positions.length, ageMinutes: Math.round((Date.now() - s.createdAt) / 60000) })),
            clearanceQueue: proposals,
            missions,
            incidents: { open: openIncidents.length },
          }));
        } catch (e: any) {
          res.writeHead(500);
          res.end(JSON.stringify({ ok: false, error: e?.message || 'tower read failed' }));
        }
      });

      // GET /api/cortex/agents/handoff — The Relay Baton (Antigravity <-> Devin Failover)
      server.middlewares.use('/api/cortex/agents/handoff', async (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        const isAllowed = isAllowedOrigin(origin, req.headers.host);
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (!isAllowed) return next();
        const { readSessionHandoff, writeSessionHandoff, clearSessionHandoff } = await import('../lib/cortex-agents/handoff');
        if (req.method === 'GET') {
          agentCors(req, res);
          const handoff = readSessionHandoff();
          res.writeHead(200);
          return res.end(JSON.stringify({ ok: true, handoff }));
        }
        if (req.method === 'DELETE') {
          agentCors(req, res);
          const ok = clearSessionHandoff();
          res.writeHead(200);
          return res.end(JSON.stringify({ ok }));
        }
        if (req.method === 'POST') {
          let body = '';
          req.on('data', (c: Buffer) => { body += c.toString(); });
          req.on('end', () => {
            try {
              const parsed = JSON.parse(body || '{}');
              const handoff = writeSessionHandoff(parsed);
              agentCors(req, res);
              res.writeHead(200);
              res.end(JSON.stringify({ ok: true, handoff }));
            } catch (e: any) {
              agentCors(req, res);
              res.writeHead(400);
              res.end(JSON.stringify({ ok: false, error: e?.message || 'bad request' }));
            }
          });
          return;
        }
        next();
      });

      // POST /api/cortex/agents/budget — {agentId, budget} human-approved
      // daily-budget override. Deterministic governance action; no agent
      // dispatch. Approved budgetRaise proposals land here.
      server.middlewares.use('/api/cortex/agents/budget', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        const isAllowed = isAllowedOrigin(origin, req.headers.host);
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'POST' || !isAllowed) return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const ok = agentRuntime.setDailyBudget(String(parsed.agentId || '') as any, Number(parsed.budget));
            agentCors(req, res);
            res.writeHead(ok ? 200 : 404);
            res.end(JSON.stringify(ok ? { ok: true } : { ok: false, error: 'unknown agent or bad budget' }));
          } catch (e: any) {
            agentCors(req, res);
            res.writeHead(400);
            res.end(JSON.stringify({ ok: false, error: e?.message || 'bad request' }));
          }
        });
      });

      // POST /api/cortex/agents/spec — expand a terse instruction into a task
      // contract {objective,constraints,nonGoals,verification} via the
      // matrix-routed LLM. Used by the voice spec-confirmation gate; returns
      // spec:null on any failure so callers can fall back to raw execution.
      server.middlewares.use('/api/cortex/agents/spec', async (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'POST' || !isAllowedOrigin(origin, req.headers.host)) return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', async () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const instruction = String(parsed.instruction || '').slice(0, 1500);
            if (!instruction) {
              agentCors(req, res); res.writeHead(400);
              return res.end(JSON.stringify({ ok: false, error: 'instruction required' }));
            }
            const tier: RouteTier = ['fast', 'reason', 'deep'].includes(parsed.tier) ? parsed.tier : 'reason';
            const agentId = typeof parsed.agentId === 'string' ? parsed.agentId : undefined;
            const spec = await expandTaskSpec(async (opts) => {
              const r = await fetch(`http://127.0.0.1:${process.env.PORT ? parseInt(process.env.PORT) : 5173}/api/cortex/agents/llm`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ...opts, agentId, tier }),
                signal: AbortSignal.timeout(60_000),
              });
              const j: any = await r.json().catch(() => null);
              if (!r.ok || !j?.ok) throw new Error(j?.error || `llm http ${r.status}`);
              return String(j.content || '');
            }, instruction, tier);
            agentCors(req, res);
            res.writeHead(200);
            res.end(JSON.stringify({ ok: true, spec }));
          } catch (e: any) {
            agentCors(req, res);
            res.writeHead(500);
            res.end(JSON.stringify({ ok: false, error: String(e?.message || e).slice(0, 200) }));
          }
        });
      });

      // GET /api/cortex/self-model/capabilities — Dynamic capability reflection & self-model sync
      server.middlewares.use('/api/cortex/self-model/capabilities', async (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          agentCors(req, res);
          res.statusCode = 204;
          res.end();
          return;
        }
        if (req.method !== 'GET') return next();
        try {
          const capsPath = path.join(process.cwd(), '.cortex-runtime', 'dynamic-capabilities.json');
          let data: any = null;
          if (existsSync(capsPath)) {
            data = JSON.parse(readFileSync(capsPath, 'utf-8'));
          } else {
            const { curatorAuditSelf } = await import('../lib/cortex-agents/curator-tools');
            data = await curatorAuditSelf();
          }
          agentCors(req, res);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(data));
        } catch (err: any) {
          agentCors(req, res);
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
        }
      });

      // ── Sovereign Gateways Health & Monitoring (/api/cortex/gateways/status) ──
      server.middlewares.use('/api/cortex/gateways/status', async (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          agentCors(req, res);
          res.statusCode = 204;
          return res.end();
        }
        agentCors(req, res);
        if (req.method !== 'GET') return next();

        // 1. Probe OpenClaw (:18789)
        let openclawHealthy = false;
        let openclawLatency = 0;
        try {
          const t0 = Date.now();
          const r = await fetch('http://127.0.0.1:18789/', { signal: AbortSignal.timeout(1200) });
          openclawLatency = Date.now() - t0;
          openclawHealthy = r.ok || r.status < 500;
        } catch {
          openclawHealthy = false;
        }

        // 2. Probe Hermes — production path is Edge bridge → VM executor (:18880).
        //    Localhost :18880 is only a dev convenience; reporting it alone produced
        //    false "down" while Edge→VM was healthy. Probe both, report layers.
        let hermesLocalHealthy = false;
        let hermesLocalLatency = 0;
        try {
          const t0 = Date.now();
          const r = await fetch('http://127.0.0.1:18880/health', { signal: AbortSignal.timeout(1200) });
          hermesLocalLatency = Date.now() - t0;
          hermesLocalHealthy = r.ok;
        } catch {
          hermesLocalHealthy = false;
        }

        let hermesEdgeStatus = 'unreachable';
        let hermesEdgeHttp = 0;
        let hermesEdgeLatency = 0;
        try {
          const t0 = Date.now();
          const supabaseBase = process.env.VITE_SUPABASE_URL || 'https://kwhnrlzibgfedtxpkbgb.supabase.co';
          const anonKey = process.env.VITE_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY || '';
          const r = await fetch(`${supabaseBase}/functions/v1/make-server-57781ad9/hermes/health`, {
            signal: AbortSignal.timeout(5000),
            headers: {
              Accept: 'application/json',
              ...(anonKey ? { apikey: anonKey, Authorization: `Bearer ${anonKey}` } : {}),
            },
          });
          hermesEdgeLatency = Date.now() - t0;
          hermesEdgeHttp = r.status;
          const body = await r.json().catch(() => ({}));
          hermesEdgeStatus = body?.hermesStatus || (r.ok ? 'unknown' : `http_${r.status}`);
        } catch {
          hermesEdgeStatus = 'unreachable';
        }

        const hermesEdgeConnected = hermesEdgeStatus === 'connected';
        const hermesStatus = hermesEdgeConnected
          ? 'running'
          : hermesLocalHealthy
            ? 'degraded'
            : 'down';

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          gateways: {
            openclaw: {
              id: 'openclaw',
              name: 'OpenClaw Gateway',
              status: openclawHealthy ? 'running' : 'down',
              port: 18789,
              wsUrl: 'ws://127.0.0.1:18789',
              latencyMs: openclawLatency,
            },
            hermes: {
              id: 'hermes',
              name: 'Hermes Sovereign Host',
              status: hermesStatus,
              port: 18880,
              url: 'http://127.0.0.1:18880',
              edge: {
                status: hermesEdgeStatus,
                httpStatus: hermesEdgeHttp,
                latencyMs: hermesEdgeLatency,
              },
              local: {
                status: hermesLocalHealthy ? 'running' : 'down',
                latencyMs: hermesLocalLatency,
              },
            },
          },
          timestamp: Date.now(),
        }));
      });

      // GET /api/cortex/hermes/reputation — tool-level reliability from the
      // executor invoke journal (edge bridge → VM, or direct executor).
      server.middlewares.use('/api/cortex/hermes/reputation', async (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          agentCors(req, res);
          res.statusCode = 204;
          return res.end();
        }
        agentCors(req, res);
        if (req.method !== 'GET') return next();
        try {
          const { computeHermesReputation } = await import('../lib/cortex-agents/hermes-reputation');
          const rep = await computeHermesReputation();
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(rep));
        } catch (e: any) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
        }
      });

      // ── Cortex Fleet Standup REST Endpoints (/api/cortex/standup/*) ──
      server.middlewares.use('/api/cortex/standup/status', async (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          agentCors(req, res);
          res.statusCode = 204;
          return res.end();
        }
        if (req.method !== 'GET') return next();
        try {
          const { getLatestFleetStandup, ensureMorningFleetStandup } = await import('../lib/cortex-agents/standup');
          const morning = getLatestFleetStandup('morning') || await ensureMorningFleetStandup();
          const evening = getLatestFleetStandup('evening');
          agentCors(req, res);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, morning, evening }));
        } catch (err: any) {
          agentCors(req, res);
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
        }
      });

      server.middlewares.use('/api/cortex/standup/morning', async (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          agentCors(req, res);
          res.statusCode = 204;
          return res.end();
        }
        if (req.method !== 'POST') return next();
        try {
          const url = new URL(req.url, 'http://127.0.0.1');
          const arm = (url.searchParams.get('arm')?.toUpperCase() === 'B' ? 'B' : 'A') as 'A' | 'B';
          const { runMorningFleetStandup } = await import('../lib/cortex-agents/standup');
          const report = await runMorningFleetStandup({ arm, force: true });
          agentCors(req, res);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, report }));
        } catch (err: any) {
          agentCors(req, res);
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
        }
      });

      server.middlewares.use('/api/cortex/standup/evening', async (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          agentCors(req, res);
          res.statusCode = 204;
          return res.end();
        }
        if (req.method !== 'POST') return next();
        try {
          const url = new URL(req.url, 'http://127.0.0.1');
          const arm = (url.searchParams.get('arm')?.toUpperCase() === 'B' ? 'B' : 'A') as 'A' | 'B';
          const { runEveningFleetDebrief } = await import('../lib/cortex-agents/standup');
          const report = await runEveningFleetDebrief({ arm });
          agentCors(req, res);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, report }));
        } catch (err: any) {
          agentCors(req, res);
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
        }
      });

      server.middlewares.use('/api/cortex/standup/bid/approve', (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          agentCors(req, res);
          res.statusCode = 204;
          return res.end();
        }
        if (req.method !== 'POST') return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', async () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const proposalId = String(parsed.proposalId || '');
            const { decideStrategyProposal } = await import('../lib/cortex-agents/strategy-proposals');
            const result = decideStrategyProposal(proposalId, 'approved', 'operator-standup-ui');
            agentCors(req, res);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: !!result, proposal: result, error: result ? undefined : 'proposal not found' }));
          } catch (err: any) {
            agentCors(req, res);
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
          }
        });
      });

      // POST /api/cortex/agents/task/cancel — {taskId}
      server.middlewares.use('/api/cortex/agents/task/cancel', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'POST' || !isAllowedOrigin(origin, req.headers.host)) return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const ok = agentRuntime.cancelTask(String(parsed.taskId || ''));
            agentCors(req, res);
            res.end(JSON.stringify({ ok, cancelled: ok }));
          } catch {
            agentCors(req, res);
            res.end(JSON.stringify({ ok: false }));
          }
        });
      });

      // POST /api/cortex/agents/spawn/propose — {spec, evidence[], proposedBy}
      // Deterministic gate in runtime.proposeSpawn; pending proposals surface
      // in the snapshot and as agent.spawn_proposed SSE events.
      server.middlewares.use('/api/cortex/agents/spawn/propose', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'POST' || !isAllowedOrigin(origin, req.headers.host)) return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const result = agentRuntime.proposeSpawn(
              parsed.spec, Array.isArray(parsed.evidence) ? parsed.evidence : [],
              String(parsed.proposedBy || 'unknown'),
            );
            agentCors(req, res);
            res.writeHead(result.ok ? 200 : 422);
            res.end(JSON.stringify(result.ok ? { ok: true, proposal: result.proposal } : { ok: false, error: result.reason }));
          } catch (e: any) {
            agentCors(req, res);
            res.writeHead(400);
            res.end(JSON.stringify({ ok: false, error: e?.message || 'bad request' }));
          }
        });
      });

      // GET/POST /api/cortex/agents/routines — recurring agent assignments.
      // GET lists; POST {agentId, kind, title, input?, everyMinutes, enabled?}
      // creates; DELETE ?id= removes. Firing is internal to the runtime sweeper.
      server.middlewares.use('/api/cortex/agents/routines', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (!isAllowedOrigin(origin, req.headers.host)) return next();
        agentCors(req, res);
        if (req.method === 'GET') {
          return res.end(JSON.stringify({ ok: true, routines: agentRuntime.listRoutines() }));
        }
        if (req.method === 'DELETE') {
          const id = new URL(req.url || '/', 'http://localhost').searchParams.get('id') || '';
          return res.end(JSON.stringify({ ok: agentRuntime.removeRoutine(id) }));
        }
        if (req.method !== 'POST') return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const result = agentRuntime.addRoutine(parsed);
            res.writeHead(result.ok ? 200 : 422);
            res.end(JSON.stringify(result.ok ? { ok: true, routine: result.routine } : { ok: false, error: result.reason }));
          } catch (e: any) {
            res.writeHead(400);
            res.end(JSON.stringify({ ok: false, error: e?.message || 'bad request' }));
          }
        });
      });

      // POST /api/cortex/agents/spawn/approve — {proposalId, decidedBy?}
      // POST /api/cortex/agents/spawn/reject  — {proposalId, reason?}
      for (const [pathSuffix, action] of [['approve', 'approve'], ['reject', 'reject']] as const) {
        server.middlewares.use(`/api/cortex/agents/spawn/${pathSuffix}`, (req: any, res: any, next: any) => {
          const origin = req.headers.origin;
          if (req.method === 'OPTIONS') {
            res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
            return res.end();
          }
          if (req.method !== 'POST' || !isAllowedOrigin(origin, req.headers.host)) return next();
          let body = '';
          req.on('data', (c: Buffer) => { body += c.toString(); });
          req.on('end', () => {
            try {
              const parsed = JSON.parse(body || '{}');
              const proposalId = String(parsed.proposalId || '');
              const result = action === 'approve'
                ? agentRuntime.approveSpawn(proposalId, String(parsed.decidedBy || 'user'))
                : { ok: agentRuntime.rejectSpawn(proposalId, String(parsed.reason || 'rejected by user'), String(parsed.decidedBy || 'user')) };
              agentCors(req, res);
              res.writeHead(result.ok ? 200 : 400);
              res.end(JSON.stringify(result));
            } catch (e: any) {
              agentCors(req, res);
              res.writeHead(400);
              res.end(JSON.stringify({ ok: false, error: e?.message || 'bad request' }));
            }
          });
        });
      }

      // POST /api/cortex/accomplishments/log — {title, impact?, category?, source?}
      // External-agent bridge: IDE agents (Devin, Claude Code, Cursor) log real
      // completed work here so it lands in the same daily ledger the morning
      // brief reads. Source is allowlisted; everything else is sanitized.
      server.middlewares.use('/api/cortex/accomplishments/log', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'POST' || !isAllowedOrigin(origin, req.headers.host)) return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', async () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const title = String(parsed.title || '').trim().slice(0, 160);
            if (!title) {
              agentCors(req, res);
              res.writeHead(400);
              return res.end(JSON.stringify({ ok: false, error: 'title required' }));
            }
            const allowedSources = ['automated_tool', 'user_directive', 'dream_consolidation', 'devin', 'claude-code', 'cursor', 'antigravity', 'windsurf'];
            const source = allowedSources.includes(String(parsed.source)) ? String(parsed.source) : 'automated_tool';
            const category = ['productivity', 'engineering', 'system', 'strategy'].includes(String(parsed.category))
              ? String(parsed.category) : 'engineering';
            await recordCortexAccomplishment({
              title,
              impact: String(parsed.impact || 'Logged via IDE agent bridge.').slice(0, 300),
              category: category as any,
              source: source as any,
            });
            agentCors(req, res);
            res.end(JSON.stringify({ ok: true, logged: title }));
          } catch (e: any) {
            agentCors(req, res);
            res.writeHead(400);
            res.end(JSON.stringify({ ok: false, error: e?.message || 'bad request' }));
          }
        });
      });

}
