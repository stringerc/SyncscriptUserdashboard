/**
 * Agent computers + fleet console routes — extracted verbatim from
 * vite.config.ts (ELITE_AUDIT_2026-12 Phase 3): /api/cortex/agents/computers,
 * /computer-term + /computer-desk proxies (incl. WS upgrade), agents
 * messages/mesh/workspace/verifications/patrols/skills/learning/flux/signals/
 * investigations, and the /api/cortex/mission-control page. agentCors
 * deferred (defined later in configureServer).
 */
import { computerStatus, ensureComputer, computerExec, computerTerminal, computerPort, computerDesktop, computerDeskPort, computerScreenshot, stopComputer, destroyComputer, getSandboxProvider } from '../lib/cortex-agents/computer';
import { wsRead, wsWrite, wsDelete, wsList, workspaceStats, archiveMission, isValidNamespace } from '../lib/cortex-agents/agent-workspace';
import { MISSION_CONTROL_HTML } from '../lib/cortex-agents/mission-control-page';
import { openVerification, listVerifications, getVerification, verificationStats } from '../lib/cortex-agents/verification';
import { listPatrolSpecs, patrolState } from '../lib/cortex-agents/patrols';
import { registerSkill, getSkill, listSkills, acquireSkill, releaseSkill, composeSkills, recordSkillOutcome, skillStats } from '../lib/cortex-agents/skills';
import { selectPolicy, policyStats, POLICY_ARMS } from '../lib/cortex-agents/learning';
import { fluxMap, fluxRank } from '../lib/cortex-agents/flux';
import { ambientField, signalMap } from '../lib/cortex-agents/signals';
import { selfInvestigationTick, getRecentInvestigations, getInvestigationState, remediationStats } from '../lib/cortex-agents/self-investigate';
import { meshStats as meshBusStats } from '../lib/cortex-agents/mesh';
import { workspaceStats as wsStoreStats } from '../lib/cortex-agents/agent-workspace';
import { listMessages, sendMessage, meshStats, deadLetters, MESH_CHANNELS } from '../lib/cortex-agents/messages';
import { getAgentRuntime } from '../lib/cortex-agents/runtime';
import { heldResourceLocks, resourceWaitGraph, lockTelemetry, reclaimStaleResourceLocks } from '../lib/cortex-agents/resource-locks';
import { activeFleetIntents } from '../lib/cortex-agents/fleet-intents';
import { fleetFocusSnapshot } from '../lib/cortex-agents/fleet-scheduler';
import { fleetRhythm } from '../lib/cortex-agents/fleet-outcomes';

interface Deps {
  agentCors: (req: any, res: any) => void;
  isAllowedOrigin: (origin: string | undefined, hostHeader: string | undefined) => boolean;
}

export function registerCortexAgentSurfaceRoutes(server: any, deps: Deps): void {
  const { agentCors, isAllowedOrigin } = deps;
  const agentRuntime = getAgentRuntime();
      // ── Agent computers (/api/cortex/agents/computers) ──
      // Per-agent Docker sandboxes. GET lists container status; POST
      // {action:'ensure'|'exec'|'stop'|'destroy', agentId, command?}.
      server.middlewares.use('/api/cortex/agents/computers', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (!isAllowedOrigin(origin, req.headers.host)) return next();
        agentCors(req, res);
        if (req.method === 'GET') {
          computerStatus().then((computers) => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, docker: true, provider: getSandboxProvider().provider, computers }));
          }).catch((e: any) => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, docker: false, computers: [], error: String(e?.message || 'docker check failed').slice(0, 120) }));
          });
          return;
        }
        if (req.method !== 'POST') return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', async () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const action = String(parsed.action || 'ensure');
            const agentId = String(parsed.agentId || '');
            if (!agentId) { res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'agentId required' })); }
            if (action === 'ensure') {
              const r = await ensureComputer(agentId);
              res.writeHead(r.ok ? 200 : 502, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify(r.ok ? { ok: true, created: r.created } : { ok: false, error: r.error }));
            }
            if (action === 'exec') {
              const r = await computerExec(agentId, String(parsed.command || ''));
              res.writeHead(r.ok ? 200 : 200, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify(r));
            }
            if (action === 'terminal') {
              const r = await computerTerminal(agentId);
              res.writeHead(r.ok ? 200 : 502, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify(r));
            }
            if (action === 'desktop') {
              const r = await computerDesktop(agentId);
              res.writeHead(r.ok ? 200 : 502, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify(r));
            }
            if (action === 'screenshot') {
              const r = await computerScreenshot(agentId);
              res.writeHead(r.ok ? 200 : 502, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify(r));
            }
            if (action === 'stop') {
              const r = await stopComputer(agentId);
              res.writeHead(r.ok ? 200 : 502, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify(r));
            }
            if (action === 'destroy') {
              const r = await destroyComputer(agentId);
              res.writeHead(r.ok ? 200 : 502, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify(r));
            }
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: false, error: `unknown action: ${action}` }));
          } catch (e: any) {
            res.writeHead(500);
            res.end(JSON.stringify({ ok: false, error: e?.message || 'computer op failed' }));
          }
        });
      });

      // ── Computer terminal proxy (/computer-term/<agentId>/*) ──
      // Take-control surface (Rakazo-style): streams the agent computer's
      // ttyd web terminal. HTTP requests proxy to the container's
      // localhost-only port; the WebSocket upgrade is handled separately
      // below. Same origin policy as every other route — behind the edge
      // gate on Oracle, cookie/origin-checked locally.
      const termProxies = new Map<number, any>();
      const termProxyFor = async (port: number) => {
        let p = termProxies.get(port);
        if (!p) {
          const httpProxy = (await import('http-proxy')).default;
          p = httpProxy.createProxyServer({ target: `http://127.0.0.1:${port}`, changeOrigin: true, ws: true });
          p.on('error', () => { /* container stopped mid-stream — client retries */ });
          termProxies.set(port, p);
        }
        return p;
      };
      server.middlewares.use('/computer-term/', async (req: any, res: any, next: any) => {
        // connect strips the mount prefix — req.url is '/<agentId><rest>?<query>'
        const rawUrl = req.url || '';
        const m = /^\/([a-zA-Z0-9-]+)(\/.*)?$/.exec(rawUrl.split('?')[0]);
        if (!m) return next();
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': req.headers.origin || '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        const origin = req.headers.origin;
        if (!isAllowedOrigin(origin, req.headers.host)) {
          res.writeHead(403, { 'Content-Type': 'text/plain' });
          return res.end('forbidden');
        }
        const agentId = m[1];
        const rest = (m[2] || '/') + (rawUrl.includes('?') ? '?' + rawUrl.split('?').slice(1).join('?') : '');
        try {
          const t = await computerTerminal(agentId);
          if (!t.ok || !t.port) {
            res.writeHead(502, { 'Content-Type': 'text/plain' });
            return res.end(`terminal unavailable: ${t.error || 'no port'}`);
          }
          const proxy = await termProxyFor(t.port);
          req.url = rest;
          proxy.web(req, res);
        } catch (e: any) {
          res.writeHead(502, { 'Content-Type': 'text/plain' });
          res.end(`terminal proxy error: ${String(e?.message || e).slice(0, 120)}`);
        }
      });
      // ── Computer desktop proxy (/computer-desk/<agentId>/*) ──
      // Live GUI desktop (noVNC over websockify→x11vnc). Same trust model
      // as the terminal proxy: localhost-only container port, authenticated
      // same-origin route, interactive by nature = take control.
      server.middlewares.use('/computer-desk/', async (req: any, res: any, next: any) => {
        const rawUrl = req.url || '';
        const m = /^\/([a-zA-Z0-9-]+)(\/.*)?$/.exec(rawUrl.split('?')[0]);
        if (!m) return next();
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': req.headers.origin || '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        const origin = req.headers.origin;
        if (!isAllowedOrigin(origin, req.headers.host)) {
          res.writeHead(403, { 'Content-Type': 'text/plain' });
          return res.end('forbidden');
        }
        const agentId = m[1];
        const rest = (m[2] || '/') + (rawUrl.includes('?') ? '?' + rawUrl.split('?').slice(1).join('?') : '');
        try {
          const d = await computerDesktop(agentId);
          if (!d.ok || !d.port) {
            res.writeHead(502, { 'Content-Type': 'text/plain' });
            return res.end(`desktop unavailable: ${d.error || 'no port'}`);
          }
          const proxy = await termProxyFor(d.port);
          req.url = rest;
          proxy.web(req, res);
        } catch (e: any) {
          res.writeHead(502, { 'Content-Type': 'text/plain' });
          res.end(`desktop proxy error: ${String(e?.message || e).slice(0, 120)}`);
        }
      });
      // WebSocket upgrade for ttyd's /ws channel and noVNC's websockify.
      server.httpServer?.on('upgrade', (req: any, socket: any, head: any) => {
        try {
          const pathOnly = (req.url || '').split('?')[0];
          const tm = /^\/computer-term\/([a-zA-Z0-9-]+)(\/.*)?$/.exec(pathOnly);
          const dm = /^\/computer-desk\/([a-zA-Z0-9-]+)(\/.*)?$/.exec(pathOnly);
          const m = tm || dm;
          if (!m) return; // not ours — let other upgrade handlers see it
          const agentId = m[1];
          const port = tm ? computerPort(agentId) : computerDeskPort(agentId);
          if (!port) { socket.destroy(); return; }
          const rest = m[2] || '/';
          termProxyFor(port).then((proxy: any) => {
            req.url = rest;
            proxy.ws(req, socket, head);
          }).catch(() => socket.destroy());
        } catch { try { socket.destroy(); } catch {} }
      });

      // ── Agent→agent message bus (/api/cortex/agents/messages*) ──
      // Governed peer channel: typed envelopes (handoff/signal/request/ack),
      // durable, rate-limited, injected into the recipient's next LLM call.
      // GET lists; POST sends (from may be 'crew'/'cortex' for operators).
      server.middlewares.use('/api/cortex/agents/messages', (req: any, res: any, next: any) => {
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
            const status = url.searchParams.get('status') || undefined;
            const limit = Math.min(Number(url.searchParams.get('limit')) || 100, 300);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, messages: listMessages({ agentId, status, limit }) }));
          } catch (e: any) {
            res.writeHead(500);
            res.end(JSON.stringify({ ok: false, error: e?.message || 'messages read failed' }));
          }
          return;
        }
        if (req.method !== 'POST') return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const result = sendMessage({
              from: String(parsed.from || 'crew'),
              to: String(parsed.to || ''),
              type: String(parsed.type || ''),
              payload: String(parsed.payload || parsed.message || ''),
              correlationId: parsed.correlationId ? String(parsed.correlationId) : undefined,
              causationId: parsed.causationId ? String(parsed.causationId) : undefined,
              channel: parsed.channel ? String(parsed.channel) : undefined,
              requiresAck: parsed.requiresAck === true || undefined,
              evidenceRefs: Array.isArray(parsed.evidenceRefs) ? parsed.evidenceRefs.map(String) : undefined,
              priority: parsed.priority === 'urgent' ? 'urgent' : undefined,
              ventureId: parsed.ventureId ? String(parsed.ventureId) : undefined,
              dedupeKey: parsed.dedupeKey ? String(parsed.dedupeKey) : undefined,
              ttlMs: parsed.ttlMs ? Number(parsed.ttlMs) : undefined,
            });
            // Urgent wake: an idle agent never sees messages until its next
            // routine fires — submit a real task so the injection path runs
            // now. Never preempts running work; budget gates still apply.
            let woke = false;
            if (result.ok && !result.deduped && parsed.priority === 'urgent' && result.message) {
              const agent = agentRuntime.getAgent(result.message.to as any);
              if (agent && agent.status === 'idle') {
                const wakeText = `You have urgent pending agent message(s) — address them per the AGENT MESSAGES block in your context.`;
                const t = agentRuntime.submitTask(result.message.to as any, 'message_flush', 'Agent message wake-up', {
                  instruction: wakeText,
                  pendingCount: 1,
                });
                woke = t.ok === true;
              }
            }
            agentCors(req, res);
            res.writeHead(result.ok ? (result.deduped ? 200 : 201) : 400);
            res.end(JSON.stringify({ ok: result.ok, deduped: result.deduped, woke, message: result.message, error: result.error }));
          } catch (e: any) {
            agentCors(req, res);
            res.writeHead(400);
            res.end(JSON.stringify({ ok: false, error: e?.message || 'bad request' }));
          }
        });
      });

      // ── Agent Mesh observability (/api/cortex/agents/mesh) ──
      // Fleet spec §1: channel taxonomy, ack backlog, dead-letter queue.
      server.middlewares.use('/api/cortex/agents/mesh', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (!isAllowedOrigin(origin, req.headers.host)) return next();
        agentCors(req, res);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, channels: MESH_CHANNELS, ...meshStats(), deadLetters: deadLetters(50) }));
      });

      // ── Shared Workspace (/api/cortex/agents/workspace) ──
      // Fleet spec §2: namespaced KV. Crew/operator is admin (canWrite
      // bypasses agent ACLs for 'crew'/'cortex'). GET ?ns=&key= reads or
      // lists; POST {op:read|write|delete|list|archive-mission,...} mutates.
      server.middlewares.use('/api/cortex/agents/workspace', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        const isAllowed = isAllowedOrigin(origin, req.headers.host);
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (!isAllowed) return next();
        agentCors(req, res);
        const json = (code: number, body: any) => {
          res.writeHead(code, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(body));
        };
        if (req.method === 'GET') {
          try {
            const url = new URL(req.url || '/', 'http://localhost');
            const ns = url.searchParams.get('ns') || '';
            const key = url.searchParams.get('key') || '';
            if (!isValidNamespace(ns)) return json(400, { ok: false, error: `invalid namespace: ${ns}` });
            if (key) return json(200, wsRead(ns, key));
            return json(200, wsList(ns));
          } catch (e: any) {
            return json(500, { ok: false, error: e?.message || 'workspace read failed' });
          }
        }
        if (req.method !== 'POST') return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const p = JSON.parse(body || '{}');
            const op = String(p.op || '');
            const ns = String(p.ns || '');
            const key = String(p.key || '');
            const asAgent = String(p.agentId || 'crew');
            if (!isValidNamespace(ns)) return json(400, { ok: false, error: `invalid namespace: ${ns}` });
            if (op === 'write') return json(200, wsWrite(asAgent, ns, key, p.value, { expectVersion: typeof p.expectVersion === 'number' ? p.expectVersion : undefined, ttlMs: typeof p.ttlMs === 'number' ? p.ttlMs : undefined }));
            if (op === 'delete') return json(200, wsDelete(asAgent, ns, key));
            if (op === 'read') return json(200, wsRead(ns, key));
            if (op === 'list') return json(200, wsList(ns));
            if (op === 'archive-mission') return json(200, archiveMission(asAgent, String(p.missionId || key || ns.split(':')[1] || '')));
            if (op === 'stats') return json(200, { ok: true, ...workspaceStats() });
            return json(400, { ok: false, error: `unknown op: ${op}` });
          } catch (e: any) {
            return json(400, { ok: false, error: e?.message || 'bad request' });
          }
        });
      });

      // ── Verification Pipeline (/api/cortex/agents/verifications) ──
      // Fleet spec §5: peer-review requests dispatched over the mesh;
      // votes arrive as correlated verdict.request replies; consensus
      // resolves or escalates to the Initiative Inbox.
      server.middlewares.use('/api/cortex/agents/verifications', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        const isAllowed = isAllowedOrigin(origin, req.headers.host);
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (!isAllowed) return next();
        agentCors(req, res);
        const json = (code: number, body: any) => {
          res.writeHead(code, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(body));
        };
        if (req.method === 'GET') {
          try {
            const url = new URL(req.url || '/', 'http://localhost');
            const id = url.searchParams.get('id') || '';
            if (id) return json(200, { ok: true, verification: getVerification(id) ?? null });
            if (url.searchParams.get('stats')) return json(200, { ok: true, ...verificationStats() });
            const status = url.searchParams.get('status') || undefined;
            const limit = Math.min(Number(url.searchParams.get('limit')) || 50, 100);
            return json(200, { ok: true, verifications: listVerifications({ status: status as any, limit }) });
          } catch (e: any) {
            return json(500, { ok: false, error: e?.message || 'verifications read failed' });
          }
        }
        if (req.method !== 'POST') return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const p = JSON.parse(body || '{}');
            const r = openVerification({
              subject: String(p.subject || ''),
              claim: String(p.claim || ''),
              evidence: p.evidence ? String(p.evidence) : undefined,
              requestedBy: p.requestedBy ? String(p.requestedBy) : 'crew',
              verifierIds: Array.isArray(p.verifierIds) ? p.verifierIds.map(String) : undefined,
              windowMs: p.windowMs ? Number(p.windowMs) : undefined,
            });
            json(r.ok ? 201 : 400, r);
          } catch (e: any) {
            json(400, { ok: false, error: e?.message || 'bad request' });
          }
        });
      });

      // ── Patrols (/api/cortex/agents/patrols) ──
      // Fleet spec §3: patrol specs + verification-gate state.
      server.middlewares.use('/api/cortex/agents/patrols', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (!isAllowedOrigin(origin, req.headers.host)) return next();
        agentCors(req, res);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, state: patrolState(), specs: listPatrolSpecs() }));
      });

      // ── Resource locks (/api/cortex/agents/locks) ──
      // Coordination-layer observability: held leases, wait-for graph,
      // rolling telemetry. ?reclaim=1 forces a stale-lock sweep first.
      server.middlewares.use('/api/cortex/agents/locks', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (!isAllowedOrigin(origin, req.headers.host)) return next();
        agentCors(req, res);
        const json = (code: number, body: any) => {
          res.writeHead(code, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(body));
        };
        if (req.method !== 'GET') return next();
        try {
          const url = new URL(req.url || '/', 'http://localhost');
          const reclaimed = url.searchParams.get('reclaim') === '1' ? reclaimStaleResourceLocks() : undefined;
          return json(200, {
            ok: true,
            reclaimed,
            held: heldResourceLocks(),
            waitGraph: resourceWaitGraph(),
            telemetry: lockTelemetry(),
            intents: activeFleetIntents(undefined, 50),
            fleetFocus: fleetFocusSnapshot(agentRuntime.fleetPressure()),
            fleetRhythm: fleetRhythm(),
          });
        } catch (e: any) { return json(500, { ok: false, error: e?.message || 'locks read failed' }); }
      });

      // ── Handoff orchestration (/api/cortex/agents/handoffs) ──
      // Cross-team predictive load balancing: the scanner proposes
      // queue moves (crest→trough forecasts, skill fit, velocity,
      // shared context); nothing executes without explicit approval.
      // GET lists proposals; POST {taskId, action:'approve'|'reject'}
      // resolves one. Outcomes feed fleetRhythm().handoffs.
      server.middlewares.use('/api/cortex/agents/handoffs', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (!isAllowedOrigin(origin, req.headers.host)) return next();
        agentCors(req, res);
        const json = (code: number, body: any) => {
          res.writeHead(code, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(body));
        };
        if (req.method === 'GET') {
          try {
            return json(200, { ok: true, proposals: agentRuntime.listHandoffs(), rhythm: fleetRhythm().handoffs });
          } catch (e: any) { return json(500, { ok: false, error: e?.message || 'handoffs read failed' }); }
        }
        if (req.method !== 'POST') return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const p = JSON.parse(body || '{}');
            const taskId = String(p.taskId || '');
            const action = String(p.action || '');
            if (!taskId) return json(400, { ok: false, error: 'taskId required' });
            if (action === 'approve') return json(200, agentRuntime.approveHandoff(taskId));
            if (action === 'reject') return json(200, agentRuntime.rejectHandoff(taskId));
            return json(400, { ok: false, error: `unknown action: ${action}` });
          } catch (e: any) { return json(400, { ok: false, error: e?.message || 'bad request' }); }
        });
      });

      // ── Skill Marketplace (/api/cortex/agents/skills) ──
      // Fleet spec §4: manifest registry in the shared workspace.
      server.middlewares.use('/api/cortex/agents/skills', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        const isAllowed = isAllowedOrigin(origin, req.headers.host);
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (!isAllowed) return next();
        agentCors(req, res);
        const json = (code: number, body: any) => {
          res.writeHead(code, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(body));
        };
        if (req.method === 'GET') {
          try {
            const url = new URL(req.url || '/', 'http://localhost');
            const name = url.searchParams.get('name') || '';
            if (name) { const s = getSkill(name); return json(s ? 200 : 404, s ? { ok: true, skill: s } : { ok: false, error: 'not found' }); }
            if (url.searchParams.get('stats')) return json(200, { ok: true, ...skillStats() });
            return json(200, { ok: true, skills: listSkills() });
          } catch (e: any) { return json(500, { ok: false, error: e?.message || 'skills read failed' }); }
        }
        if (req.method !== 'POST') return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const p = JSON.parse(body || '{}');
            const op = String(p.op || '');
            const agentId = String(p.agentId || 'crew');
            if (op === 'register') return json(200, registerSkill(agentId, p.manifest));
            if (op === 'acquire') return json(200, acquireSkill(agentId, String(p.name || ''), p.version ? String(p.version) : undefined));
            if (op === 'release') return json(200, releaseSkill(agentId, String(p.name || '')));
            if (op === 'compose') return json(200, composeSkills(agentId, Array.isArray(p.names) ? p.names.map(String) : []));
            if (op === 'outcome') { recordSkillOutcome(String(p.name || ''), p.success === true); return json(200, { ok: true }); }
            return json(400, { ok: false, error: `unknown op: ${op}` });
          } catch (e: any) { return json(400, { ok: false, error: e?.message || 'bad request' }); }
        });
      });

      // ── Learning layer (/api/cortex/agents/learning) ──
      // Fleet spec §6: bandit policies per agent+task-class.
      server.middlewares.use('/api/cortex/agents/learning', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (!isAllowedOrigin(origin, req.headers.host)) return next();
        agentCors(req, res);
        const json = (code: number, body: any) => {
          res.writeHead(code, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(body));
        };
        if (req.method === 'GET') {
          try {
            const url = new URL(req.url || '/', 'http://localhost');
            const agentId = url.searchParams.get('agentId') || '';
            const kind = url.searchParams.get('kind') || '';
            if (agentId && kind) return json(200, { ok: true, ...selectPolicy(agentId, kind) });
            return json(200, { ok: true, arms: POLICY_ARMS, policies: agentId ? policyStats(agentId) : {} });
          } catch (e: any) { return json(500, { ok: false, error: e?.message || 'learning read failed' }); }
        }
        next();
      });

      // ── Flux routing (/api/cortex/agents/flux) ──
      // Slime-mold structural learning: which agent each task-kind
      // actually flows through. ?kind= returns the ranked candidate list.
      server.middlewares.use('/api/cortex/agents/flux', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (!isAllowedOrigin(origin, req.headers.host)) return next();
        agentCors(req, res);
        const json = (code: number, body: any) => {
          res.writeHead(code, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(body));
        };
        if (req.method === 'GET') {
          try {
            const url = new URL(req.url || '/', 'http://localhost');
            const kind = url.searchParams.get('kind') || '';
            if (kind) {
              const candidates = agentRuntime.listAgents()
                .filter((a: any) => a.status !== 'retired')
                .map((a: any) => String(a.id));
              return json(200, { ok: true, kind, ranked: fluxRank(kind, candidates) });
            }
            return json(200, { ok: true, edges: fluxMap() });
          } catch (e: any) { return json(500, { ok: false, error: e?.message || 'flux read failed' }); }
        }
        next();
      });

      // ── Ambient signals (/api/cortex/agents/signals) ──
      // Plant/fungal import: decaying peer pheromone traces — recent
      // success/strain/activity agents sense without asking.
      server.middlewares.use('/api/cortex/agents/signals', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (!isAllowedOrigin(origin, req.headers.host)) return next();
        agentCors(req, res);
        const json = (code: number, body: any) => {
          res.writeHead(code, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(body));
        };
        if (req.method === 'GET') {
          try {
            const url = new URL(req.url || '/', 'http://localhost');
            const agentId = url.searchParams.get('agentId') || undefined;
            if (agentId) return json(200, { ok: true, agentId, field: ambientField(agentId) });
            return json(200, { ok: true, traces: signalMap(), field: ambientField() });
          } catch (e: any) { return json(500, { ok: false, error: e?.message || 'signals read failed' }); }
        }
        next();
      });

      // ── Self-investigations (/api/cortex/agents/investigations) ──
      // The notice→investigate arc: anomalies she senses become governed
      // tasks; findings are what those tasks actually returned.
      server.middlewares.use('/api/cortex/agents/investigations', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (!isAllowedOrigin(origin, req.headers.host)) return next();
        agentCors(req, res);
        const json = (code: number, body: any) => {
          res.writeHead(code, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(body));
        };
        if (req.method === 'GET') {
          try {
            const url = new URL(req.url || '/', 'http://localhost');
            const tick = url.searchParams.get('tick') === '1';
            if (tick) return json(200, { ok: true, ...selfInvestigationTick(agentRuntime) });
            const limit = Math.min(Number(url.searchParams.get('limit')) || 10, 50);
            return json(200, { ok: true, findings: getRecentInvestigations(limit), state: getInvestigationState(), remediation: remediationStats() });
          } catch (e: any) { return json(500, { ok: false, error: e?.message || 'investigations read failed' }); }
        }
        next();
      });

      // ── Mission Control (/api/cortex/agents/mission-control) ──
      // Fleet spec §7 backend: one aggregate telemetry feed for the dashboard.
      server.middlewares.use('/api/cortex/agents/mission-control', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (!isAllowedOrigin(origin, req.headers.host)) return next();
        agentCors(req, res);
        try {
          const snap = agentRuntime.snapshot();
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            ok: true,
            at: Date.now(),
            agents: (snap.agents || []).map((a: any) => ({
              id: a.id, name: a.name, status: a.status,
              tasksCompleted: a.tasksCompleted, tasksFailed: a.tasksFailed,
              currentTaskId: a.currentTaskId ?? null,
            })),
            tasks: { queued: (snap.tasks || []).filter((t: any) => t.status === 'queued').length, running: (snap.tasks || []).filter((t: any) => t.status === 'running').length },
            // Honest recent window — lifetime counters accumulate old
            // dependency outages; this is the "right now" failure view.
            window24h: snap.runtime?.window24h ?? {},
            mesh: meshBusStats(),
            workspace: wsStoreStats(),
            skills: skillStats(),
            verifications: verificationStats(),
            patrols: patrolState(),
          }));
        } catch (e: any) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: e?.message || 'mission-control failed' }));
        }
      });

      // ── Mission Control page (/api/cortex/mission-control) ──
      // Fleet spec §7: self-contained dashboard polling the aggregate feed.
      server.middlewares.use('/api/cortex/mission-control', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (!isAllowedOrigin(origin, req.headers.host)) return next();
        if (req.method !== 'GET') return next();
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(MISSION_CONTROL_HTML);
      });
}
