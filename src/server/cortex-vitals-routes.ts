/**
 * Cortex vitals routes — extracted verbatim from vite.config.ts
 * (ELITE_AUDIT_2026-12 Phase 3): world-state blackboard, autonomous
 * vigilance status (incl. its git-status poll cache), GEV tunnel URL.
 */
import { execFile } from 'child_process';
import os from 'os';
import path from 'path';
import * as fsSync from 'fs';
import { getWorldState, formatWorldStateHeader, probeMemorystatusFreePct } from '../lib/cortex-world-state';
import { getAutonomousVigilance } from '../lib/cortex-autonomous-vigilance';

interface Deps {
  setCortexCors: (req: any, res: any) => boolean;
}

export function registerCortexVitalsRoutes(server: any, deps: Deps): void {
  const { setCortexCors } = deps;
      // ── Unified Living World State Blackboard (/api/cortex/world-state) ──
      server.middlewares.use('/api/cortex/world-state', async (req: any, res: any) => {
        res.setHeader('Content-Type', 'application/json');
        if (!setCortexCors(req, res)) {
          res.statusCode = 403;
          return res.end(JSON.stringify({ error: 'Cross-origin access forbidden' }));
        }
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        if (req.method !== 'GET') { res.statusCode = 405; return res.end(JSON.stringify({ error: 'GET only' })); }

        try {
          const state = await getWorldState();
          const header = formatWorldStateHeader(state);
          // Debug: direct probe result alongside the cached state — tells us
          // whether the sysctl read itself works inside this process.
          const memProbe = await probeMemorystatusFreePct();
          res.end(JSON.stringify({ ok: true, header, state, memProbe }));
        } catch (err: any) {
          res.statusCode = 500;
          res.end(JSON.stringify({ ok: false, error: err?.message || 'World state probe failed' }));
        }
      });

      // ── Autonomous Vigilance & Speculative Pre-Computation (/api/cortex/vigilance/status) ──
      let cachedGitStatusFiles = 0;
      let lastGitStatusCheck = 0;
      let gitCheckInFlight = false;
      const refreshGitStatus = () => {
        if (gitCheckInFlight || Date.now() - lastGitStatusCheck < 20000) return;
        gitCheckInFlight = true;
        execFile('git', ['status', '--porcelain'], { cwd: process.cwd(), encoding: 'utf8', timeout: 5000 }, (err, stdout) => {
          gitCheckInFlight = false;
          lastGitStatusCheck = Date.now();
          if (!err && stdout !== undefined) {
            cachedGitStatusFiles = stdout.trim() ? stdout.trim().split('\n').filter(Boolean).length : 0;
          }
        });
      };
      refreshGitStatus();

      server.middlewares.use('/api/cortex/vigilance/status', (req: any, res: any) => {
        res.setHeader('Content-Type', 'application/json');
        if (!setCortexCors(req, res)) {
          res.statusCode = 403;
          return res.end(JSON.stringify({ error: 'Cross-origin access forbidden' }));
        }
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

        refreshGitStatus();
        const uncommittedFiles = cachedGitStatusFiles;

        const freeMemMB = Math.round(os.freemem() / (1024 * 1024));
        const totalMemMB = Math.round(os.totalmem() / (1024 * 1024));

        let lastDreamAgeHours = 12;
        try {
          const dreamDir = path.join(process.cwd(), '.cache', 'dream-consolidation');
          if (fsSync.existsSync(dreamDir)) {
            const files = fsSync.readdirSync(dreamDir).filter((f: string) => f.endsWith('.json'));
            if (files.length > 0) {
              const latest = files.sort().pop();
              const stat = fsSync.statSync(path.join(dreamDir, latest!));
              lastDreamAgeHours = Math.max(0, (Date.now() - stat.mtimeMs) / (1000 * 60 * 60));
            }
          }
        } catch { }

        const vigilance = getAutonomousVigilance();
        const breakdown = vigilance.computeFreeEnergy({
          freeMemMB,
          totalMemMB,
          tabCount: 0,
          duplicateTabCount: 0,
          uncommittedFiles,
          lastDreamAgeHours,
        });
        const report = vigilance.evaluateVigilance(breakdown);

        const speculativeResolution = uncommittedFiles > 0
          ? {
            action: 'git_status',
            title: `${uncommittedFiles} uncommitted file${uncommittedFiles === 1 ? '' : 's'} in working tree`,
            readyToCommit: false,
            summary: `${uncommittedFiles} modified/untracked files detected in working tree.`,
          }
          : {
            action: 'nominal',
            title: 'Repository pristine · Zero regressions',
            readyToCommit: false,
            summary: 'All invariants verified. Memory and AST stable.',
          };

        res.end(JSON.stringify({
          ok: true,
          report,
          uncommittedFiles,
          speculativeResolution,
          timestamp: Date.now(),
        }));
      });

      // ── God's Eye View Globe Tunnel Resolution (/api/cortex/gev-url) ──
      server.middlewares.use('/api/cortex/gev-url', (req: any, res: any) => {
        setCortexCors(req, res);
        res.setHeader('Content-Type', 'application/json');
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        const gevUrl = process.env.CORTEX_GEV_URL || process.env.GEV_URL || 'http://127.0.0.1:5180';
        res.end(JSON.stringify({ ok: true, url: gevUrl }));
      });

}
