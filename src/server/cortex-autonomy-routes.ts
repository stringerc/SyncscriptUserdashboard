/**
 * /api/cortex/autonomy + /api/cortex/resonance — extracted verbatim from
 * vite.config.ts (ELITE_AUDIT_2026-12 Phase 3). Self-contained: imports its
 * own deps. MUST be registered at the same position in configureServer —
 * the edge-token gate ordering depends on it (gate at ~L470 runs first).
 */
import * as fsSync from 'fs';
import path from 'path';
import { getAutonomyMode, setAutonomyMode, type AutonomyMode } from '../lib/cortex-agent/autonomy';

export function registerCortexAutonomyRoutes(server: any): void {
  // ── /api/cortex/autonomy — sovereign autonomy mode (bypass-permissions).
  // GET returns the mode; POST {mode:'autonomous'|'confirm'} toggles it.
  // Hard safety invariants are unaffected by this flag.
  server.middlewares.use('/api/cortex/autonomy', (req: any, res: any) => {
    // ELITE_AUDIT_2026-12 P0: never echo arbitrary Origin. This endpoint
    // flips the fleet to bypass-permissions mode — cross-origin writes
    // are rejected outright, reads get CORS only for local/host origins.
    const origin = String(req.headers.origin || '');
    const host = String(req.headers.host || '');
    const isLocalOrigin = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin);
    const isHostOrigin = !!host && (origin === `http://${host}` || origin === `https://${host}`);
    const allowed = !origin || isLocalOrigin || isHostOrigin;
    res.setHeader('Vary', 'Origin');
    if (origin && allowed) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-cortex-key');
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    if (!allowed) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error: 'origin not allowed' }));
    }
    if (req.method === 'POST') {
      let body = '';
      req.on('data', (c: Buffer) => { body += c.toString(); if (body.length > 4096) req.destroy(); });
      req.on('end', () => {
        try {
          const parsed = JSON.parse(body || '{}');
          const mode = parsed?.mode === 'confirm' ? 'confirm' : 'autonomous';
          const state = setAutonomyMode(mode as AutonomyMode, String(parsed?.by || 'api'));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, ...state }));
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'bad request' }));
        }
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, mode: getAutonomyMode() }));
  });
  // ── /api/cortex/resonance — fleet coherence snapshot from the
  // resonance-observer daemon (.cortex-runtime/resonance/latest.json).
  server.middlewares.use('/api/cortex/resonance', (_req: any, res: any) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    try {
      const snap = fsSync.readFileSync(
        path.join(process.cwd(), '.cortex-runtime', 'resonance', 'latest.json'), 'utf8');
      res.end(snap);
    } catch {
      res.end(JSON.stringify({ ok: false, error: 'resonance observer has not published a snapshot yet' }));
    }
  });
}
