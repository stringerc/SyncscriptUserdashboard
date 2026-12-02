/**
 * Eval harness API — extracted verbatim from vite.config.ts
 * (ELITE_AUDIT_2026-12 Phase 3): /api/cortex/evals*. agentCors deferred.
 */
import { listEvals, getEval, fileEvalDefinition, runEval, readRuns, evalScorecard, evalComparison, type GraderSpec, type EvalArm } from '../lib/cortex-agents/evals';
import { isValidVenture } from '../lib/cortex-ventures';

interface Deps {
  agentCors: (req: any, res: any) => void;
}

export function registerCortexEvalRoutes(server: any, deps: Deps): void {
  const { agentCors } = deps;
      // ── Eval harness API (ECC eval-harness adaptation) ──────────
      // GET  /api/cortex/evals            → definitions (+ optional ?kind=&status=&ventureId=&agentId=)
      // GET  /api/cortex/evals/runs?evalId= → run receipts
      // GET  /api/cortex/evals/scorecard?agentId= → per-agent pass rates
      // POST /api/cortex/evals            → file a definition {kind,subject,prompt,arms,grader,k,ventureId?,agentId?,notes?}
      // POST /api/cortex/evals/run        → execute {evalId} (model/code graders only; human → pending-human)
      server.middlewares.use('/api/cortex/evals', async (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        const url = new URL(req.url || '/', `http://127.0.0.1`);
        const pathTail = url.pathname.replace('/api/cortex/evals', '') || '/';
        try {
          if (req.method === 'GET' && (pathTail === '/' || pathTail === '')) {
            const kind = url.searchParams.get('kind') as any;
            const status = url.searchParams.get('status') as any;
            const ventureId = url.searchParams.get('ventureId') || undefined;
            const agentId = url.searchParams.get('agentId') || undefined;
            const defs = listEvals({
              kind: ['capability', 'regression'].includes(kind) ? kind : undefined,
              status: ['active', 'retired'].includes(status) ? status : undefined,
              ventureId, agentId,
            });
            agentCors(req, res); res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: true, evals: defs, count: defs.length }));
          }
          if (req.method === 'GET' && pathTail === '/runs') {
            const evalId = url.searchParams.get('evalId') || undefined;
            const limit = Math.min(Number(url.searchParams.get('limit')) || 50, 200);
            const runs = readRuns(evalId, limit);
            agentCors(req, res); res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: true, runs }));
          }
          if (req.method === 'GET' && pathTail === '/scorecard') {
            const agentId = url.searchParams.get('agentId') || undefined;
            agentCors(req, res); res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: true, scorecard: evalScorecard(agentId) }));
          }
          if (req.method === 'GET' && pathTail === '/compare') {
            const b = url.searchParams.get('baseline');
            const c = url.searchParams.get('candidate');
            if (!b || !c) { agentCors(req, res); res.writeHead(400); return res.end(JSON.stringify({ ok: false, error: 'baseline & candidate evalIds required' })); }
            agentCors(req, res); res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: true, comparison: evalComparison(b, c) }));
          }
          if (req.method === 'POST') {
            let body = '';
            req.on('data', (c: Buffer) => { body += c.toString(); });
            req.on('end', async () => {
              let parsed: any = {};
              try { parsed = JSON.parse(body || '{}'); } catch { }
              if (pathTail === '/run') {
                const evalId = String(parsed.evalId || '');
                const def = evalId ? getEval(evalId) : null;
                if (!def) { agentCors(req, res); res.writeHead(404); return res.end(JSON.stringify({ ok: false, error: 'eval not found' })); }
                if (def.grader.type === 'human') {
                  agentCors(req, res); res.writeHead(200, { 'Content-Type': 'application/json' });
                  return res.end(JSON.stringify({ ok: true, note: 'human-graded evals never auto-run — file for Crew review', evalId: def.id }));
                }
                // Run through the same matrix bridge workers use.
                const llmFn = async (o: any) => {
                  const r = await fetch(`http://127.0.0.1:${process.env.PORT ? parseInt(process.env.PORT) : 5173}/api/cortex/agents/llm`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ ...o, agentId: def.agentId || 'evals' }),
                    signal: AbortSignal.timeout(90_000),
                  });
                  const j: any = await r.json();
                  if (!j?.ok) throw new Error(j?.error || `llm http ${r.status}`);
                  return { content: String(j.content || '') };
                };
                try {
                  const run = await runEval(def.id, { llm: llmFn });
                  agentCors(req, res); res.writeHead(200, { 'Content-Type': 'application/json' });
                  return res.end(JSON.stringify({ ok: true, run }));
                } catch (e: any) {
                  agentCors(req, res); res.writeHead(500);
                  return res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
                }
              }
              // POST /api/cortex/evals — file a definition.
              const { kind, subject, prompt, arms, grader, k, ventureId, agentId, notes } = parsed || {};
              if (!subject || !prompt || !Array.isArray(arms) || !arms.length || !grader?.type) {
                agentCors(req, res); res.writeHead(400);
                return res.end(JSON.stringify({ ok: false, error: 'subject, prompt, arms[], grader{type} required' }));
              }
              if (!['capability', 'regression'].includes(kind)) {
                agentCors(req, res); res.writeHead(400);
                return res.end(JSON.stringify({ ok: false, error: 'kind must be capability|regression' }));
              }
              if (!['code', 'model', 'human'].includes(grader.type)) {
                agentCors(req, res); res.writeHead(400);
                return res.end(JSON.stringify({ ok: false, error: 'grader.type must be code|model|human' }));
              }
              if (ventureId && !isValidVenture(ventureId)) {
                agentCors(req, res); res.writeHead(400);
                return res.end(JSON.stringify({ ok: false, error: `unknown venture: ${ventureId}` }));
              }
              if (grader.type === 'code' && (!Array.isArray(grader.assertions) || !grader.assertions.length)) {
                agentCors(req, res); res.writeHead(400);
                return res.end(JSON.stringify({ ok: false, error: 'code grader requires assertions[]' }));
              }
              const cleanArms: EvalArm[] = arms.slice(0, 6).map((a: any) => ({
                name: String(a.name || 'arm').slice(0, 40),
                system: typeof a.system === 'string' ? a.system.slice(0, 4000) : undefined,
                suffix: typeof a.suffix === 'string' ? a.suffix.slice(0, 2000) : undefined,
                model: typeof a.model === 'string' ? a.model.slice(0, 120) : undefined,
                tier: ['fast', 'reason', 'deep'].includes(a.tier) ? a.tier : undefined,
              }));
              const cleanGrader: GraderSpec = {
                type: grader.type,
                assertions: Array.isArray(grader.assertions) ? grader.assertions.slice(0, 20) : undefined,
                rubric: typeof grader.rubric === 'string' ? grader.rubric.slice(0, 2000) : undefined,
                threshold: typeof grader.threshold === 'number' ? grader.threshold : undefined,
                instructions: typeof grader.instructions === 'string' ? grader.instructions.slice(0, 1000) : undefined,
              };
              const def = fileEvalDefinition({
                kind, subject: String(subject).slice(0, 200), prompt: String(prompt).slice(0, 8000),
                arms: cleanArms, grader: cleanGrader,
                k: Math.max(1, Math.min(10, Number(k) || 1)),
                ventureId, agentId: typeof agentId === 'string' ? agentId.slice(0, 60) : undefined,
                createdBy: 'api', notes: typeof notes === 'string' ? notes.slice(0, 500) : undefined,
              });
              agentCors(req, res); res.writeHead(200, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ ok: true, eval: def }));
            });
            return;
          }
          next();
        } catch (e: any) {
          agentCors(req, res); res.writeHead(500);
          res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
        }
      });
}
