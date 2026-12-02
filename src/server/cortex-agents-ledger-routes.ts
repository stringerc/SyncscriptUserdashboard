/**
 * Cortex agents work ledger routes — extracted verbatim from
 * vite.config.ts (ELITE_AUDIT_2026-12 Phase 3): agents/task(+cancel),
 * outcome, archive, memory, traces/search, self/evidence, agents/plans,
 * proposals/grants|batch-approve|proposals. agentCors deferred
 * (defined later in configureServer).
 */
import { readArchive } from '../lib/cortex-agents/archive';
import { interoceptiveGate } from '../lib/cortex-agent/interoceptive';
import { planCoherence, planGate } from '../lib/cortex-agent/plan-coherence';
import { speakInner } from '../lib/cortex-agent/inner-speech';
import { getConsciousOrchestrator } from '../lib/consciousness/conscious-orchestrator';
import { listStrategyProposals, decideStrategyProposal, reconcileStrategyProposals, fileBudgetProposal } from '../lib/cortex-agents/strategy-proposals';
import { getAgentRuntime } from '../lib/cortex-agents/runtime';
import { decideStrategyProposalWithDispatch } from './strategy-proposal-dispatch';
import { listGrants, createGrant, revokeGrant } from '../lib/cortex-agent/standing-grants';
import { recordAgentOutcome } from '../lib/cortex-agents/outcomes';
import { recordCommitment } from '../lib/cortex-agent/commitments';
import { searchTraces } from '../lib/cortex-agents/trace-search';

interface Deps {
  agentCors: (req: any, res: any) => void;
  isAllowedOrigin: (origin: string | undefined, hostHeader: string | undefined) => boolean;
  requeueTransientCasualties: (proposalId: string) => void;
}

export function registerCortexAgentsLedgerRoutes(server: any, deps: Deps): void {
  const { agentCors, isAllowedOrigin, requeueTransientCasualties } = deps;
  const agentRuntime = getAgentRuntime();
      // POST /api/cortex/agents/task — enqueue work. {agentId, kind, title, input?}
      // POST /api/cortex/agents/task/:id/cancel handled below via prefix match.
      server.middlewares.use('/api/cortex/agents/task', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        const isAllowed = isAllowedOrigin(origin, req.headers.host);
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'POST' || !isAllowed) return next();
        // Connect strips the mount path — '/api/cortex/agents/task/cancel'
        // arrives here as '/cancel'. Only the bare endpoint submits tasks;
        // subpaths (cancel, etc.) fall through to their own handlers.
        if (req.url && req.url !== '/' && req.url !== '') return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const agentId = String(parsed.agentId || '');
            const kind = String(parsed.kind || '');
            const title = String(parsed.title || parsed.query || '');
            const input = (parsed.input && typeof parsed.input === 'object') ? parsed.input : {};
            if (parsed.query && !input.query) input.query = parsed.query;
            // Interoceptive gate: vitals are a first-class free-energy term.
            // When the host is strained/critical, heavy discretionary work
            // defers instead of compounding the load — essential kinds
            // (patrol/status/comms) always pass.
            const iGate = interoceptiveGate(kind, title);
            if (!iGate.allow) {
              try {
                speakInner({ kind: 'reasoning', source: 'interoceptive-gate', text: `Deferring ${agentId}/${kind}: "${title.slice(0, 60)}" — ${iGate.reason}`, surprise: 0.4, valence: -0.3 });
              } catch {}
              agentCors(req, res);
              return res.end(JSON.stringify({ ok: false, error: iGate.reason, interoceptive: { level: iGate.level, capacity: iGate.capacity } }));
            }
            input.interoceptiveCapacity = iGate.capacity;
            // Strategic-coherence gate: when the plan is stalled, heavy
            // work with no explicit goalId defers — busywork stops
            // compounding drift. Correctives carry goalId → always pass.
            const pGate = planGate(kind, title, Boolean(input.goalId));
            if (!pGate.allow) {
              try {
                speakInner({ kind: 'reasoning', source: 'plan-coherence-gate', text: `Deferring ${agentId}/${kind}: "${title.slice(0, 60)}" — ${pGate.reason}`, surprise: 0.5, valence: -0.4 });
              } catch {}
              agentCors(req, res);
              return res.end(JSON.stringify({ ok: false, error: pGate.reason, planCoherence: { level: pGate.level, score: pGate.score } }));
            }
            const result = agentRuntime.submitTask(agentId as any, kind, title.slice(0, 200), input);
            if (result.ok && result.task && (input.commitment || input.dueAt)) {
              try {
                recordCommitment({
                  promiser: agentId, promisee: 'cortex',
                  text: String(input.commitment || title).slice(0, 180),
                  dueAt: Number(input.dueAt) || undefined,
                  taskId: result.task.id,
                });
              } catch {}
            }
            // Budget exhaustion is a governance event, not a silent dead end:
            // file an Inbox proposal (deduped per agent per day) so a human
            // can raise the cap instead of the work just disappearing.
            if (!result.ok && /budget exhausted/i.test(result.error || '')) {
              const agent = agentRuntime.getAgent(agentId as any);
              if (agent) {
                fileBudgetProposal({
                  agentId, agentName: agent.name,
                  currentBudget: agent.dailyBudget,
                  suggestedBudget: Math.min(200, agent.dailyBudget + 24),
                  error: result.error || '',
                });
              }
            }
            agentCors(req, res);
            res.writeHead(result.ok ? 200 : 400);
            res.end(JSON.stringify(result.ok ? { ok: true, task: result.task } : { ok: false, error: result.error }));
          } catch (e: any) {
            agentCors(req, res);
            res.writeHead(400);
            res.end(JSON.stringify({ ok: false, error: e?.message || 'bad request' }));
          }
        });
      });

      // POST /api/cortex/agents/outcome — universal learning capture.
      // Any agent, script, or manual session can record an outcome so the
      // distill loop sees it: {agentId, kind, title, outcome, summary?, model?, telemetry?, source?}
      server.middlewares.use('/api/cortex/agents/outcome', (req: any, res: any, next: any) => {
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
            const p = JSON.parse(body || '{}');
            const agentId = String(p.agentId || '').slice(0, 48);
            const kind = String(p.kind || '').slice(0, 40);
            const title = String(p.title || p.summary || 'manual outcome').slice(0, 200);
            const outcome = String(p.outcome || 'green').slice(0, 160);
            if (!agentId || !kind) {
              agentCors(req, res); res.writeHead(400);
              return res.end(JSON.stringify({ ok: false, error: 'agentId and kind required' }));
            }
            const tel = (p.telemetry && typeof p.telemetry === 'object') ? p.telemetry : null;
            const path = recordAgentOutcome({
              agentId,
              agentName: typeof p.agentName === 'string' ? p.agentName.slice(0, 60) : undefined,
              kind,
              title,
              outcome,
              summary: typeof p.summary === 'string' ? p.summary.slice(0, 300) : undefined,
              model: typeof p.model === 'string' ? p.model.slice(0, 80) : undefined,
              retryLine: typeof p.retryLine === 'string' ? p.retryLine.slice(0, 300) : undefined,
              telemetry: tel ? {
                llmCalls: Number(tel.llmCalls) || undefined,
                tokensIn: Number(tel.tokensIn) || undefined,
                tokensOut: Number(tel.tokensOut) || undefined,
                llmMs: Number(tel.llmMs) || undefined,
                toolCalls: Number(tel.toolCalls) || undefined,
                toolFailures: Number(tel.toolFailures) || undefined,
                durationMs: Number(tel.durationMs) || undefined,
                failureClass: typeof tel.failureClass === 'string' ? tel.failureClass.slice(0, 60) : undefined,
              } : null,
              source: typeof p.source === 'string' ? p.source.slice(0, 40) : 'manual',
            });
            try {
              const sm = getConsciousOrchestrator().getPersistentSelfModel();
              sm.noteAgencyAttempt(`agent:${agentId}`);
              sm.noteAgencyOutcome(`agent:${agentId}`, outcome.startsWith('green') ? 'executed' : outcome.startsWith('partial') ? 'partial' : 'failed');
            } catch { }
            agentCors(req, res);
            res.writeHead(path ? 200 : 500);
            res.end(JSON.stringify(path ? { ok: true, path } : { ok: false, error: 'vault write failed' }));
          } catch (e: any) {
            agentCors(req, res);
            res.writeHead(400);
            res.end(JSON.stringify({ ok: false, error: e?.message || 'bad request' }));
          }
        });
      });

      // GET /api/cortex/agents/archive?agentId=&kind=&status=&limit=&since=
      // Durable task history — survives the 200-task in-memory window.
      server.middlewares.use('/api/cortex/agents/archive', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'GET' || !isAllowedOrigin(origin, req.headers.host)) return next();
        try {
          const url = new URL(req.url || '/', `http://localhost`);
          const q = url.searchParams;
          const records = readArchive({
            agentId: q.get('agentId') || undefined,
            kind: q.get('kind') || undefined,
            status: q.get('status') || undefined,
            limit: q.get('limit') ? parseInt(q.get('limit')!) : undefined,
            since: q.get('since') ? parseInt(q.get('since')!) : undefined,
          });
          agentCors(req, res);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, count: records.length, records }));
        } catch (e: any) {
          agentCors(req, res);
          res.writeHead(500);
          res.end(JSON.stringify({ ok: false, error: e?.message || 'archive read failed' }));
        }
      });

      // GET /api/cortex/agents/memory?q=&agentId=&limit= — full-text search
      // over the durable task archive (title/kind/result/error). Engram v1:
      // lexical match, not semantic — honest scope until the librarian
      // vector store lands.
      server.middlewares.use('/api/cortex/agents/memory', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'GET' || !isAllowedOrigin(origin, req.headers.host)) return next();
        try {
          const url = new URL(req.url || '/', `http://localhost`);
          const q = String(url.searchParams.get('q') || '').toLowerCase().slice(0, 120);
          const agentId = url.searchParams.get('agentId') || undefined;
          const limit = Math.min(50, Math.max(1, parseInt(url.searchParams.get('limit') || '20', 10) || 20));
          const records = readArchive({ agentId, limit: 500 });
          const hits = records
            .map((r) => {
              const hay = `${r.title} ${r.kind} ${r.error || ''} ${typeof r.result === 'string' ? r.result : JSON.stringify(r.result ?? '')}`.toLowerCase();
              if (q && !hay.includes(q)) return null;
              const idx = q ? hay.indexOf(q) : 0;
              const snippet = hay.slice(Math.max(0, idx - 60), idx + 160).replace(/\s+/g, ' ').trim();
              return { id: r.id, kind: r.kind, title: r.title, status: r.status, createdAt: r.createdAt, model: r.model, error: r.error, snippet };
            })
            .filter(Boolean)
            .slice(0, limit);
          agentCors(req, res);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, query: q, agentId: agentId || null, count: hits.length, hits }));
        } catch (e: any) {
          agentCors(req, res);
          res.writeHead(500);
          res.end(JSON.stringify({ ok: false, error: e?.message || 'memory search failed' }));
        }
      });

      // GET /api/cortex/agents/traces/search?q=&agentId=&kind=&limit= —
      // semantic search over the whole fleet's task archive (Ollama
      // embeddings, disk-cached; keyword fallback when the embedder is
      // down). The ARTEX-style cross-agent trace search: any worker can
      // find what ANY agent tried before, not just its own silo.
      server.middlewares.use('/api/cortex/agents/traces/search', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'GET' || !isAllowedOrigin(origin, req.headers.host)) return next();
        (async () => {
          try {
            const url = new URL(req.url || '/', `http://localhost`);
            const q = String(url.searchParams.get('q') || '').slice(0, 300);
            const agentId = url.searchParams.get('agentId') || undefined;
            const kind = url.searchParams.get('kind') || undefined;
            const limit = Math.min(50, Math.max(1, parseInt(url.searchParams.get('limit') || '8', 10) || 8));
            const hits = await searchTraces(q, { agentId, kind, limit });
            agentCors(req, res);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              ok: true, query: q, count: hits.length,
              mode: hits[0]?.mode ?? 'semantic',
              hits: hits.map((h) => ({
                id: h.record.id, agentId: h.record.agentId, agentName: h.record.agentName,
                kind: h.record.kind, title: h.record.title, status: h.record.status,
                score: Math.round(h.score * 1000) / 1000,
                createdAt: h.record.createdAt, finishedAt: h.record.finishedAt,
                error: h.record.error, model: h.record.model,
                snippet: (typeof h.record.result === 'string' ? h.record.result : JSON.stringify(h.record.result ?? '')).slice(0, 300),
              })),
            }));
          } catch (e: any) {
            agentCors(req, res);
            res.writeHead(500);
            res.end(JSON.stringify({ ok: false, error: e?.message || 'trace search failed' }));
          }
        })();
      });

      // GET /api/cortex/self/evidence?id= — resolve a belief evidenceId to
      // the actual inspectable artifact (ARTEX evidence-bound findings):
      // episode records, dream narratives, acquired-skill findings, the
      // contact world model, or a task-archive record. A belief's proof
      // is re-readable, not just a cited string.
      server.middlewares.use('/api/cortex/self/evidence', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'GET' || !isAllowedOrigin(origin, req.headers.host)) return next();
        try {
          const url = new URL(req.url || '/', `http://localhost`);
          const id = String(url.searchParams.get('id') || '').slice(0, 120);
          if (!id) {
            agentCors(req, res);
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'id required' }));
            return;
          }
          const sm = getConsciousOrchestrator().getPersistentSelfModel();
          let artifact: unknown = null;
          let kind = 'unknown';
          const dreamMatch = id.match(/^dream-(\d+)$/);
          if (id === 'contact-model') {
            artifact = sm.getContactWorldModel();
            kind = 'contact-world-model';
          } else if (dreamMatch) {
            const n = parseInt(dreamMatch[1], 10);
            const dreams = sm.getLastDreamNarratives();
            artifact = dreams[n] ?? null;
            kind = 'dream-narrative';
          } else {
            const ep = sm.getRecentEpisodes(500).find((e: any) => e?.id === id);
            if (ep) { artifact = ep; kind = 'episode'; }
            else {
              const skill = sm.getAcquiredSkills().find((s: any) => s?.id === id);
              if (skill) { artifact = skill; kind = 'finding'; }
              else {
                const task = readArchive({ limit: 500 }).find((r) => r.id === id);
                if (task) { artifact = task; kind = 'task-trace'; }
              }
            }
          }
          agentCors(req, res);
          res.writeHead(artifact ? 200 : 404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: !!artifact, id, kind: artifact ? kind : 'unresolved', artifact }));
        } catch (e: any) {
          agentCors(req, res);
          res.writeHead(500);
          res.end(JSON.stringify({ ok: false, error: e?.message || 'evidence resolution failed' }));
        }
      });

      // /api/cortex/agents/plans — prerequisite-gated intent queue.
      // GET ?agentId= lists plans; POST {agentId,title,items:[{kind,title,
      // input,dependsOn}]} creates one (deps by item id or "#index");
      // DELETE ?id= cancels. Items dispatch through submitTask — budgets
      // and governance apply unchanged; the plan only sequences intent.
      server.middlewares.use('/api/cortex/agents/plans', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (!isAllowedOrigin(origin, req.headers.host)) return next();
        (async () => {
          try {
            const { listPlans, createPlan, cancelPlan, getPlan } = await import('../lib/cortex-agents/plan');
            const url = new URL(req.url || '/', `http://localhost`);
            if (req.method === 'GET') {
              const agentId = url.searchParams.get('agentId') || undefined;
              const id = url.searchParams.get('id') || undefined;
              const plans = id ? (getPlan(id) ? [getPlan(id)] : []) : listPlans(agentId as any);
              agentCors(req, res);
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ ok: true, count: plans.length, plans }));
              return;
            }
            if (req.method === 'DELETE') {
              const id = String(url.searchParams.get('id') || '');
              const ok = id ? cancelPlan(id) : false;
              agentCors(req, res);
              res.writeHead(ok ? 200 : 404, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ ok, id }));
              return;
            }
            if (req.method === 'POST') {
              const chunks: Buffer[] = [];
              for await (const c of req) chunks.push(c);
              const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
              const agentId = String(body.agentId || '');
              const items = Array.isArray(body.items) ? body.items.slice(0, 12) : [];
              // Sanitize item shape — strings only, no prototype tricks.
              const clean = items.map((i: any) => ({
                id: i?.id != null ? String(i.id).slice(0, 40) : undefined,
                agentId: i?.agentId != null ? String(i.agentId).slice(0, 40) : undefined,
                kind: String(i?.kind || '').slice(0, 60),
                title: String(i?.title || '').slice(0, 200),
                input: i?.input && typeof i.input === 'object' ? i.input : {},
                dependsOn: Array.isArray(i?.dependsOn) ? i.dependsOn.map(String).slice(0, 12) : [],
                route: i?.route === 'auto' ? 'auto' : undefined,
              }));
              const r = createPlan(agentId as any, String(body.title || ''), clean);
              agentCors(req, res);
              res.writeHead(r.ok ? 200 : 400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify(r.ok ? { ok: true, plan: r.plan } : { ok: false, error: r.error }));
              return;
            }
            agentCors(req, res);
            res.writeHead(405);
            res.end(JSON.stringify({ ok: false, error: 'method not allowed' }));
          } catch (e: any) {
            agentCors(req, res);
            res.writeHead(500);
            res.end(JSON.stringify({ ok: false, error: e?.message || 'plans failed' }));
          }
        })();
      });


      // /api/cortex/agents/proposals/grants — standing approvals (OpenSuperBot
      // "Always allow…" pattern): time-boxed, scope-bound auto-approval that
      // complements the streak ladder. GET lists, POST creates {proposalId|
      // match, duration:'hour'|'day'|'week'|ms}, DELETE {id} revokes.
      // MUST register before /api/cortex/agents/proposals — connect matches
      // by prefix and the proposals handler would swallow /grants.
      server.middlewares.use('/api/cortex/agents/proposals/grants', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (!isAllowedOrigin(origin, req.headers.host)) return next();
        agentCors(req, res);
        if (req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true, grants: listGrants() }));
        }
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const parsed = JSON.parse(body || '{}');
            if (req.method === 'DELETE') {
              const ok = revokeGrant(String(parsed.id || parsed.grantId || ''));
              res.writeHead(ok ? 200 : 404, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify(ok ? { ok: true } : { ok: false, error: 'grant not found or already revoked' }));
            }
            if (req.method === 'POST') {
              const proposal = parsed.proposalId
                ? listStrategyProposals().find((x) => x.id === parsed.proposalId) || undefined
                : undefined;
              if (parsed.proposalId && !proposal) {
                res.writeHead(404, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ ok: false, error: 'proposal not found' }));
              }
              const r = createGrant({
                proposal,
                match: parsed.match && typeof parsed.match === 'object' ? parsed.match : undefined,
                duration: parsed.duration,
                note: parsed.note,
              });
              res.writeHead(r.ok ? 200 : 400, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify(r.ok ? { ok: true, grant: r.grant } : { ok: false, error: r.error }));
            }
            return next();
          } catch (e: any) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: e?.message || 'grant op failed' }));
          }
        });
      });

      // POST /api/cortex/agents/proposals/batch-approve — batch approval for
      // strategy proposals. MUST register before /proposals — connect
      // matches by prefix and the proposals handler would 400 it.
      server.middlewares.use('/api/cortex/agents/proposals/batch-approve', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (!isAllowedOrigin(origin, req.headers.host)) return next();
        agentCors(req, res);
        if (req.method !== 'POST') return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', async () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const allProps = listStrategyProposals('pending');
            const targetIds: string[] = Array.isArray(parsed.ids) && parsed.ids.length > 0
              ? parsed.ids
              : parsed.all
                ? allProps.map((p) => p.id)
                : [];
            const results: Array<{ id: string; ok: boolean; note?: string }> = [];
            for (const id of targetIds) {
              const r = await decideStrategyProposalWithDispatch(id, 'approved');
              results.push({ id, ...r });
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, count: results.length, approved: results.filter((r) => r.ok).length, results }));
          } catch (e: any) {
            res.writeHead(500);
            res.end(JSON.stringify({ ok: false, error: e?.message || 'batch approve failed' }));
          }
        });
      });

      // GET /api/cortex/agents/proposals?status=pending — STRATEGIST action
      // plans awaiting human decision (the closed-loop approval bridge).
      server.middlewares.use('/api/cortex/agents/proposals', (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (!isAllowedOrigin(origin, req.headers.host)) return next();
        agentCors(req, res);
        if (req.method === 'GET') {
          try {
            const url = new URL(req.url || '/', `http://localhost`);
            const status = url.searchParams.get('status') || undefined;
            // Reconcile approved proposals against their dispatched tasks —
            // 'approved' must not linger when the task already finished.
            reconcileStrategyProposals((taskId) => {
              const t = agentRuntime.snapshot().tasks.find((x: any) => x.id === taskId);
              if (t) return { status: t.status, error: t.error, result: t.result };
              // Evicted from the 200-task window? The durable archive still has it.
              const a = readArchive({ limit: 500 }).find((r) => r.id === taskId);
              return a ? { status: a.status, error: a.error, result: a.result } : null;
            }, (p) => requeueTransientCasualties(p.id));
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: true, proposals: listStrategyProposals(status) }));
          } catch (e: any) {
            res.writeHead(500);
            return res.end(JSON.stringify({ ok: false, error: e?.message || 'proposals read failed' }));
          }
        }
        if (req.method === 'POST') {
          let body = '';
          req.on('data', (c: Buffer) => { body += c.toString(); });
          req.on('end', async () => {
            try {
              const parsed = JSON.parse(body || '{}');
              const decision = String(parsed.decision || '');
              if (!['approved', 'dismissed', 'executed', 'failed'].includes(decision)) {
                res.writeHead(400);
                return res.end(JSON.stringify({ ok: false, error: 'decision must be approved|dismissed|executed|failed' }));
              }
              // approved/dismissed go through the dispatch path so approval
              // actually runs the action; executed/failed are status corrections.
              if (decision === 'approved' || decision === 'dismissed') {
                const edit = parsed.edit && typeof parsed.edit === 'object'
                  ? { text: parsed.edit.text != null ? String(parsed.edit.text) : undefined, to: parsed.edit.to != null ? String(parsed.edit.to) : undefined }
                  : undefined;
                const r = await decideStrategyProposalWithDispatch(String(parsed.id || ''), decision, edit);
                res.writeHead(r.ok ? 200 : 404, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify(r.ok ? { ok: true, note: r.note } : { ok: false, error: r.note || 'proposal not found or already decided' }));
              }
              const p = decideStrategyProposal(String(parsed.id || ''), decision as any, parsed.note, parsed.taskId ? String(parsed.taskId) : undefined);
              res.writeHead(p ? 200 : 404, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify(p ? { ok: true, proposal: p } : { ok: false, error: 'proposal not found or already decided' }));
            } catch (e: any) {
              res.writeHead(500);
              res.end(JSON.stringify({ ok: false, error: e?.message || 'decide failed' }));
            }
          });
          return;
        }
        return next();
      });
}
