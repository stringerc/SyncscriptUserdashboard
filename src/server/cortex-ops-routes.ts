/**
 * Cortex ops routes — extracted verbatim from vite.config.ts
 * (ELITE_AUDIT_2026-12 Phase 3): airgap connection drill + Obsidian
 * vault graph. connectionAuditRing is shared mutable state — injected.
 */
import { cortexObsidianMemory } from '../lib/cortex-obsidian-memory';

interface Deps {
  connectionAuditRing: { isLocal: boolean }[];
}

export function registerCortexOpsRoutes(server: any, deps: Deps): void {
  const { connectionAuditRing } = deps;
      // ── Airgap Connection Drill Endpoints ──
      server.middlewares.use('/api/cortex/drill/connections', (req: any, res: any) => {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Access-Control-Allow-Origin', '*');
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        const localCount = connectionAuditRing.filter(c => c.isLocal).length;
        const externalCount = connectionAuditRing.filter(c => !c.isLocal).length;
        res.end(JSON.stringify({
          ok: true,
          total: connectionAuditRing.length,
          localCount,
          externalCount,
          airgapCompliant: externalCount === 0,
          connections: connectionAuditRing.slice(-50),
        }));
      });

      server.middlewares.use('/api/cortex/drill/reset', (req: any, res: any) => {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Access-Control-Allow-Origin', '*');
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        connectionAuditRing.length = 0;
        res.end(JSON.stringify({ ok: true, resetAt: Date.now(), total: 0 }));
      });

      // ── 3D Obsidian Vault Graph Endpoint ──
      server.middlewares.use('/api/cortex/vault/graph', (req: any, res: any) => {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Access-Control-Allow-Origin', '*');
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        cortexObsidianMemory.ensureVaultInitialized();
        const graph = cortexObsidianMemory.getVaultGraph();
        res.end(JSON.stringify(graph));
      });
}
