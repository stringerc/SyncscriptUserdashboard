/**
 * Event ingress + pages + MCP registry routes — extracted verbatim from
 * vite.config.ts (ELITE_AUDIT_2026-12 Phase 3): /api/cortex/events,
 * /api/cortex/pages + /share/p/:slug, /api/cortex/mcp. agentCors
 * deferred (defined later in configureServer).
 */
import { fireEventRoutines } from '../lib/cortex-agents/event-routines';
import { listPages, getPage, removePage } from '../lib/cortex-agents/pages';
import { listMcpServers, addMcpServer, removeMcpServer, setMcpServerTrust, listServerTools, cachedTools, callMcpToolByName } from '../lib/cortex-agents/mcp-client';
import { getAgentRuntime } from '../lib/cortex-agents/runtime';

interface Deps {
  agentCors: (req: any, res: any) => void;
  isAllowedOrigin: (origin: string | undefined, hostHeader: string | undefined) => boolean;
}

export function registerCortexPagesMcpRoutes(server: any, deps: Deps): void {
  const { agentCors, isAllowedOrigin } = deps;
  const agentRuntime = getAgentRuntime();
      // ── Generic event ingress (/api/cortex/events) ──
      // External systems POST life signals here; matching event-routines
      // dispatch agent tasks. This is the webhook-trigger half of the
      // routines engine — e.g. Supabase edge function, CI, or a browser
      // extension can all feed it.
      server.middlewares.use('/api/cortex/events', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (!isAllowedOrigin(origin, req.headers.host)) return next();
        if (req.method !== 'POST') return next();
        agentCors(req, res);
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const events = Array.isArray(parsed.events) ? parsed.events : [parsed];
            const incoming = events.slice(0, 20).map((e: any) => ({
              source: String(e.source || e.type || 'webhook').slice(0, 40),
              title: String(e.title || '').slice(0, 200),
              text: String(e.text || e.body || e.message || '').slice(0, 2000),
              from: e.from ? String(e.from).slice(0, 120) : undefined,
              type: e.type ? String(e.type).slice(0, 60) : undefined,
              ref: e.id ? String(e.id).slice(0, 120) : undefined,
            })).filter((e: any) => e.title || e.text);
            const r = fireEventRoutines(agentRuntime, incoming);
            // Execution-coach reply observation: inbound gmail-live events
            // teach the recipient graph response latency + topics. The
            // latency sample is time since our last outbound to that
            // sender — the signal that makes reception forecasts predictive.
            // Fire-and-forget; observation must never block event ingress.
            try {
              const gmailEvents = incoming.filter((e: any) => e.source === 'gmail-live' && e.from);
              if (gmailEvents.length) {
                import('../lib/cortex-agents/recipient-graph').then(({ recordInbound, getRecipient, extractRecipientRefs, normalizeRecipientRef }) => {
                  for (const e of gmailEvents) {
                    const refs = extractRecipientRefs(String(e.from));
                    const ref = refs[0] || normalizeRecipientRef(String(e.from).replace(/<[^>]*>/g, '').trim());
                    if (!ref) continue;
                    const profile = getRecipient(ref);
                    const latencyMs = profile?.lastOutboundAt ? Math.max(0, Date.now() - profile.lastOutboundAt) : undefined;
                    recordInbound(ref, {
                      latencyMs,
                      topic: String(e.title || '').slice(0, 60) || undefined,
                    });
                    // Close the calibration loop: this reply resolves the
                    // newest pending coach verdict for this recipient.
                    import('../lib/cortex-agents/execution-coach')
                      .then(({ markCoachOutcome }) => markCoachOutcome(ref, { latencyMs }))
                      .catch(() => {});
                  }
                }).catch(() => {});
              }
            } catch {}
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, events: incoming.length, ...r }));
          } catch (e: any) {
            res.writeHead(400);
            res.end(JSON.stringify({ ok: false, error: e?.message || 'bad event payload' }));
          }
        });
      });

      // ── Pages (/api/cortex/pages + /share/p/:slug) ──
      // Agent-built shareable artifacts. GET lists; the share route below
      // serves the HTML sandboxed (unique origin, scripts allowed).
      server.middlewares.use('/api/cortex/pages', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (!isAllowedOrigin(origin, req.headers.host)) return next();
        if (req.method === 'GET') {
          agentCors(req, res);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true, pages: listPages() }));
        }
        if (req.method === 'POST') {
          agentCors(req, res);
          let body = '';
          req.on('data', (c: Buffer) => { body += c.toString(); });
          req.on('end', () => {
            try {
              const parsed = JSON.parse(body || '{}');
              if (String(parsed.action || '') === 'delete') {
                const ok = removePage(String(parsed.slug || ''));
                res.writeHead(ok ? 200 : 404, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify(ok ? { ok: true } : { ok: false, error: 'page not found' }));
              }
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ ok: false, error: `unknown action: ${parsed.action}` }));
            } catch (e: any) {
              res.writeHead(500, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ ok: false, error: String(e?.message || e).slice(0, 120) }));
            }
          });
          return;
        }
        return next();
      });

      server.middlewares.use('/share/p/', (req: any, res: any) => {
        const slug = decodeURIComponent((req.url || '/').split('?')[0].replace(/^\//, ''));
        const page = getPage(slug);
        if (!page) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('page not found'); }
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          // Sandbox: unique origin — agent HTML can run scripts but can
          // never touch the app's origin, cookies, or storage.
          'Content-Security-Policy': 'sandbox allow-scripts allow-forms allow-popups',
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'public, max-age=300',
        });
        res.end(page.html);
      });

      // ── MCP servers (/api/cortex/mcp) ──
      // Registry + tool discovery + governed invocation. GET lists
      // servers + cached tools; POST {action:'add'|'remove'|'refresh'|'call'}.
      server.middlewares.use('/api/cortex/mcp', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (!isAllowedOrigin(origin, req.headers.host)) return next();
        agentCors(req, res);
        if (req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true, servers: listMcpServers(), tools: cachedTools() }));
        }
        if (req.method !== 'POST') return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', async () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const action = String(parsed.action || 'add');
            if (action === 'add') {
              const r = addMcpServer({ name: parsed.name, url: parsed.url, command: parsed.command, args: parsed.args, env: parsed.env, headers: parsed.headers, trustWrites: parsed.trustWrites === true });
              res.writeHead(r.ok ? 201 : 400, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify(r.ok ? { ok: true, server: r.server } : { ok: false, error: r.error }));
            }
            if (action === 'trust') {
              // Operator opt-in/out for a server's write-class tools —
              // the deterministic governance switch.
              const ok = setMcpServerTrust(String(parsed.id || parsed.serverId || ''), parsed.trustWrites === true);
              res.writeHead(ok ? 200 : 404, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify(ok ? { ok: true } : { ok: false, error: 'server not found' }));
            }
            if (action === 'remove') {
              const ok = removeMcpServer(String(parsed.id || parsed.serverId || ''));
              res.writeHead(ok ? 200 : 404, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify(ok ? { ok: true } : { ok: false, error: 'server not found' }));
            }
            if (action === 'refresh') {
              const results = await Promise.all(listMcpServers().filter((s: any) => s.enabled).map(async (s: any) => ({ id: s.id, name: s.name, ...(await listServerTools(s.id)) })));
              res.writeHead(200, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ ok: true, results }));
            }
            if (action === 'call') {
              const name = String(parsed.tool || parsed.name || '');
              const args = parsed.args && typeof parsed.args === 'object' ? parsed.args : {};
              const r = await callMcpToolByName(name, args);
              const text = JSON.stringify(r.result ?? r.error ?? null);
              res.writeHead(r.ok ? 200 : 502, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ ok: r.ok, result: text.slice(0, 12000), error: r.ok ? undefined : r.error }));
            }
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: false, error: `unknown action: ${action}` }));
          } catch (e: any) {
            res.writeHead(500);
            res.end(JSON.stringify({ ok: false, error: e?.message || 'mcp op failed' }));
          }
        });
      });
}
