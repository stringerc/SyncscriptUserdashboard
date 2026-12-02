/**
 * Cortex agents ops routes — extracted verbatim from vite.config.ts
 * (ELITE_AUDIT_2026-12 Phase 3): incidents verify/dismiss/dismiss-all/
 * sweep/list, directives ack/cancel/list, rooms CRUD + post,
 * event-routines list/add/remove/fire. agentCors deferred.
 */
import { autoVerifyIncident, sweepIncidentTtl, listIncidents, dismissIncident, dismissAllIncidents } from '../lib/cortex-agents/incidents';
import { issueDirective, listDirectives, ackDirective, cancelDirective } from '../lib/cortex-agents/directives';
import { listRooms, getRoom, roomMessages, createRoom, postToRoom } from '../lib/cortex-agents/group-chat';
import { listEventRoutines, addEventRoutine, removeEventRoutine, fireEventRoutines } from '../lib/cortex-agents/event-routines';
import { getAgentRuntime } from '../lib/cortex-agents/runtime';

interface Deps {
  agentCors: (req: any, res: any) => void;
  isAllowedOrigin: (origin: string | undefined, hostHeader: string | undefined) => boolean;
}

export function registerCortexAgentsOpsRoutes(server: any, deps: Deps): void {
  const { agentCors, isAllowedOrigin } = deps;
  const agentRuntime = getAgentRuntime();
      // POST /api/cortex/agents/incidents/verify — active heal & verification probe.
      server.middlewares.use('/api/cortex/agents/incidents/verify', (req: any, res: any, next: any) => {
        agentCors(req, res);
        if (req.method === 'OPTIONS') return res.end();
        if (req.method !== 'POST') return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const result = autoVerifyIncident(agentRuntime, parsed.id);
            res.writeHead(result.ok ? 200 : 400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(result));
          } catch (e: any) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: e?.message || 'incident verify failed' }));
          }
        });
      });

      // POST /api/cortex/agents/incidents/dismiss — dismiss single incident.
      server.middlewares.use('/api/cortex/agents/incidents/dismiss', (req: any, res: any, next: any) => {
        agentCors(req, res);
        if (req.method === 'OPTIONS') return res.end();
        if (req.method !== 'POST') return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const changed = dismissIncident(parsed.id, parsed.note);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, changed }));
          } catch (e: any) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: e?.message || 'incident dismiss failed' }));
          }
        });
      });

      // POST /api/cortex/agents/incidents/dismiss-all — dismiss open incidents in bulk.
      server.middlewares.use('/api/cortex/agents/incidents/dismiss-all', (req: any, res: any, next: any) => {
        agentCors(req, res);
        if (req.method === 'OPTIONS') return res.end();
        if (req.method !== 'POST') return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const dismissed = dismissAllIncidents(parsed.ids, parsed.note);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, dismissed }));
          } catch (e: any) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: e?.message || 'bulk dismiss failed' }));
          }
        });
      });

      // POST /api/cortex/agents/incidents/sweep — force TTL sweep.
      server.middlewares.use('/api/cortex/agents/incidents/sweep', (req: any, res: any, next: any) => {
        agentCors(req, res);
        if (req.method === 'OPTIONS') return res.end();
        if (req.method !== 'POST') return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const expired = sweepIncidentTtl({ ttlHours: parsed.ttlHours });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, expired }));
          } catch (e: any) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: e?.message || 'incident sweep failed' }));
          }
        });
      });

      // GET /api/cortex/agents/incidents?status=open — incident ticket ledger.
      server.middlewares.use('/api/cortex/agents/incidents', (req: any, res: any, next: any) => {
        if (req.method !== 'GET') return next();
        agentCors(req, res);
        try {
          const url = new URL(req.url || '/', 'http://localhost');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, incidents: listIncidents(url.searchParams.get('status') || undefined) }));
        } catch (e: any) {
          res.writeHead(500);
          res.end(JSON.stringify({ ok: false, error: e?.message || 'incidents read failed' }));
        }
      });

      // ── Cortex→agent directive channel (/api/cortex/agents/directives*) ──
      // Orders-of-the-day: durable, deduped, TTL'd, injected into the
      // target agent's next LLM call. POST issues; GET lists; /ack and
      // /cancel act on a single directive id.
      server.middlewares.use('/api/cortex/agents/directives/ack', (req: any, res: any, next: any) => {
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
            const ok = ackDirective(String(parsed.id || ''), parsed.note ? String(parsed.note) : undefined);
            agentCors(req, res);
            res.writeHead(ok ? 200 : 404);
            res.end(JSON.stringify({ ok, id: parsed.id }));
          } catch (e: any) {
            agentCors(req, res);
            res.writeHead(400);
            res.end(JSON.stringify({ ok: false, error: e?.message || 'bad request' }));
          }
        });
      });

      server.middlewares.use('/api/cortex/agents/directives/cancel', (req: any, res: any, next: any) => {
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
            const ok = cancelDirective(String(parsed.id || ''));
            agentCors(req, res);
            res.writeHead(ok ? 200 : 404);
            res.end(JSON.stringify({ ok, id: parsed.id }));
          } catch (e: any) {
            agentCors(req, res);
            res.writeHead(400);
            res.end(JSON.stringify({ ok: false, error: e?.message || 'bad request' }));
          }
        });
      });

      server.middlewares.use('/api/cortex/agents/directives', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        const isAllowed = isAllowedOrigin(origin, req.headers.host);
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (!isAllowed) return next();
        if (req.method === 'GET') {
          agentCors(req, res);
          try {
            const url = new URL(req.url || '/', 'http://localhost');
            const agentId = url.searchParams.get('agentId') || undefined;
            const status = url.searchParams.get('status') as any;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, directives: listDirectives({ agentId, status }) }));
          } catch (e: any) {
            res.writeHead(500);
            res.end(JSON.stringify({ ok: false, error: e?.message || 'directives read failed' }));
          }
          return;
        }
        if (req.method !== 'POST') return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const to = String(parsed.to || parsed.agentId || '');
            const message = String(parsed.message || parsed.directive || '');
            if (!to || !message) {
              agentCors(req, res);
              res.writeHead(400);
              res.end(JSON.stringify({ ok: false, error: 'to and message are required' }));
              return;
            }
            // Reject directives to unknown/retired agents — honest failure
            // beats a directive that silently expires undelivered.
            const agent = agentRuntime.getAgent(to as any);
            if (!agent || agent.status === 'retired') {
              agentCors(req, res);
              res.writeHead(404);
              res.end(JSON.stringify({ ok: false, error: `unknown or retired agent: ${to}` }));
              return;
            }
            const { directive, created } = issueDirective({
              to,
              from: String(parsed.from || 'cortex'),
              channel: parsed.channel || 'directive',
              message,
              evidence: parsed.evidence ? String(parsed.evidence) : undefined,
              dedupeKey: parsed.dedupeKey ? String(parsed.dedupeKey) : undefined,
              ventureId: parsed.ventureId ? String(parsed.ventureId) : undefined,
              ttlMs: parsed.ttlMs ? Number(parsed.ttlMs) : undefined,
            });
            if (created) {
              agentRuntime.emit({
                type: 'agent.comm',
                from: (directive.from as any) || 'cortex',
                to: to as any,
                channel: directive.channel,
                message: directive.message.slice(0, 300),
                at: Date.now(),
              });
            }
            agentCors(req, res);
            res.writeHead(created ? 201 : 200);
            res.end(JSON.stringify({ ok: true, created, directive }));
          } catch (e: any) {
            agentCors(req, res);
            res.writeHead(400);
            res.end(JSON.stringify({ ok: false, error: e?.message || 'bad request' }));
          }
        });
      });

      // ── Group chat rooms (/api/cortex/agents/rooms*) ──
      // Shared channels where the Crew talks. GET ?room=<id> returns the
      // transcript; POST {action:'create'|'message'} mutates. Agent replies
      // dispatch real group_speak tasks — budgets/audit apply unchanged.
      server.middlewares.use('/api/cortex/agents/rooms', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (!isAllowedOrigin(origin, req.headers.host)) return next();
        agentCors(req, res);
        const url = new URL(req.url || '/', 'http://localhost');
        const sub = url.pathname.replace(/^\/api\/cortex\/agents\/rooms/, '');
        if (req.method === 'GET') {
          try {
            const roomId = url.searchParams.get('room') || '';
            if (roomId) {
              const room = getRoom(roomId);
              if (!room) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'room not found' })); }
              res.writeHead(200, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ ok: true, room, messages: roomMessages(roomId, Number(url.searchParams.get('limit')) || 100) }));
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: true, rooms: listRooms() }));
          } catch (e: any) {
            res.writeHead(500);
            return res.end(JSON.stringify({ ok: false, error: e?.message || 'rooms read failed' }));
          }
        }
        if (req.method !== 'POST') return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const action = String(parsed.action || (parsed.roomId ? 'message' : 'create'));
            if (action === 'create') {
              const r = createRoom({ name: String(parsed.name || ''), members: Array.isArray(parsed.members) ? parsed.members.map(String) : [] });
              res.writeHead(r.ok ? 201 : 400, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify(r.ok ? { ok: true, room: r.room } : { ok: false, error: r.error }));
            }
            if (action === 'message') {
              const r = postToRoom(agentRuntime, String(parsed.roomId || sub.replace(/^\//, '') || ''), 'user', String(parsed.text || parsed.message || ''));
              res.writeHead(r.ok ? 201 : 400, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify(r.ok ? { ok: true, message: r.message, tasks: r.tasks } : { ok: false, error: r.error }));
            }
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: false, error: `unknown action: ${action}` }));
          } catch (e: any) {
            res.writeHead(500);
            res.end(JSON.stringify({ ok: false, error: e?.message || 'room op failed' }));
          }
        });
      });

      // ── Event routines (/api/cortex/agents/event-routines) ──
      // Standing rules fired by events (radar harvest, webhooks) instead
      // of intervals. GET lists; POST {action:'add'|'remove'|'test'}.
      server.middlewares.use('/api/cortex/agents/event-routines', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (!isAllowedOrigin(origin, req.headers.host)) return next();
        agentCors(req, res);
        if (req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true, rules: listEventRoutines() }));
        }
        if (req.method !== 'POST') return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const action = String(parsed.action || 'add');
            if (action === 'remove') {
              const ok = removeEventRoutine(String(parsed.id || ''));
              res.writeHead(ok ? 200 : 404, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify(ok ? { ok: true } : { ok: false, error: 'rule not found' }));
            }
            if (action === 'test') {
              // Manual fire: {event:{source,title,text,from,type}} → dispatch
              // matching rules now. For verifying a rule without waiting
              // for a real event.
              const ev = parsed.event && typeof parsed.event === 'object' ? parsed.event : parsed;
              const r = fireEventRoutines(agentRuntime, [{
                source: String(ev.source || 'webhook'),
                title: String(ev.title || ''), text: String(ev.text || ''),
                from: ev.from ? String(ev.from) : undefined,
                type: ev.type ? String(ev.type) : undefined,
                ref: `test:${Date.now()}`,
              }]);
              res.writeHead(200, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ ok: true, ...r }));
            }
            const r = addEventRoutine({
              name: parsed.name, agentId: parsed.agentId, kind: parsed.kind, title: parsed.title,
              input: parsed.input, match: parsed.match,
              cooldownMinutes: parsed.cooldownMinutes, maxFires: parsed.maxFires,
              enabled: parsed.enabled,
            });
            res.writeHead(r.ok ? 201 : 400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify(r.ok ? { ok: true, rule: r.rule } : { ok: false, error: r.error }));
          } catch (e: any) {
            res.writeHead(500);
            res.end(JSON.stringify({ ok: false, error: e?.message || 'rule op failed' }));
          }
        });
      });
}
