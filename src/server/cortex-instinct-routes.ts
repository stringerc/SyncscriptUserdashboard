/**
 * Instincts read surface — extracted verbatim from vite.config.ts
 * (ELITE_AUDIT_2026-12 Phase 3): GET /api/cortex/instincts.
 * agentCors deferred.
 */
import { listInstincts, promotableInstincts } from '../lib/cortex-agents/instincts';

interface Deps {
  agentCors: (req: any, res: any) => void;
}

export function registerCortexInstinctRoutes(server: any, deps: Deps): void {
  const { agentCors } = deps;
      // GET /api/cortex/instincts?status=&ventureId=&agentId= — learned-behavior
      // candidates/actives with Beta confidence. Read-only surface for the
      // Foundry EVOLUTION panel; promotion stays behind strategy proposals.
      server.middlewares.use('/api/cortex/instincts', async (req: any, res: any, next: any) => {
        const origin = req.headers.origin;
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'GET') return next();
        try {
          const url = new URL(req.url || '/', `http://127.0.0.1`);
          const status = url.searchParams.get('status') as any;
          const ventureId = url.searchParams.get('ventureId') || undefined;
          const agentId = url.searchParams.get('agentId') || undefined;
          const instincts = listInstincts({
            status: ['candidate', 'active', 'promoted', 'retired', 'contradicted'].includes(status) ? status : undefined,
            ventureId, agentId,
          });
          agentCors(req, res); res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, instincts, promotable: promotableInstincts().length, count: instincts.length }));
        } catch (e: any) {
          agentCors(req, res); res.writeHead(500);
          res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
        }
      });
}
