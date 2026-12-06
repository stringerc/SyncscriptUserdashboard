/**
 * /api/cortex/autonomy + /api/cortex/resonance — extracted verbatim from
 * vite.config.ts (ELITE_AUDIT_2026-12 Phase 3). Self-contained: imports its
 * own deps. MUST be registered at the same position in configureServer —
 * the edge-token gate ordering depends on it (gate at ~L470 runs first).
 */
import * as fsSync from 'fs';
import os from 'node:os';
import path from 'path';
import { getAutonomyMode, setAutonomyMode, type AutonomyMode } from '../lib/cortex-agent/autonomy';
import { ensureSidecar, probeSidecar, stopSidecar } from '../lib/cortex-agent/sidecars';
import {
  getUnrestrictedState,
  isMlxModelCached,
  MLX_ABLITERATED_PRESETS,
  sanitizeMlxModelId,
  setUnrestrictedState,
} from '../lib/cortex-agent/unrestricted-mode';

function applyLocalOriginCors(req: any, res: any): boolean {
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
  return allowed;
}

export function registerCortexAutonomyRoutes(server: any): void {
  // ── /api/cortex/autonomy — sovereign autonomy mode (bypass-permissions).
  // GET returns the mode; POST {mode:'autonomous'|'confirm'} toggles it.
  // Hard safety invariants are unaffected by this flag.
  server.middlewares.use('/api/cortex/autonomy', (req: any, res: any) => {
    const allowed = applyLocalOriginCors(req, res);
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

  // ── /api/cortex/unrestricted — local MLX Abliterated routing + lifecycle.
  // GET returns enabled state, active model, cache status, and sidecar liveness.
  // POST { enabled?, model?, allowPollinationsFallback?, warm?, stop? } updates & controls RAM.
  server.middlewares.use('/api/cortex/unrestricted', async (req: any, res: any) => {
    const allowed = applyLocalOriginCors(req, res);
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    if (!allowed) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error: 'origin not allowed' }));
    }

    const buildPayload = async () => {
      const state = getUnrestrictedState();
      const sidecarUp = await probeSidecar('mlx-abliterated').catch(() => false);
      return {
        ok: true,
        ...state,
        cached: isMlxModelCached(state.model),
        sidecarUp,
        hardware: {
          memoryGB: Math.round(os.totalmem() / 1073741824),
          backend: 'mlx_lm',
        },
        presets: MLX_ABLITERATED_PRESETS.map((p) => ({ ...p, cached: isMlxModelCached(p.model) })),
      };
    };

    if (req.method === 'POST') {
      let body = '';
      req.on('data', (c: Buffer) => { body += c.toString(); if (body.length > 8192) req.destroy(); });
      req.on('end', async () => {
        try {
          const parsed = JSON.parse(body || '{}');
          if (parsed?.model !== undefined && !sanitizeMlxModelId(parsed.model)) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: false, error: 'invalid HuggingFace MLX model identifier' }));
          }
          const prev = getUnrestrictedState();
          const state = setUnrestrictedState({
            enabled: typeof parsed?.enabled === 'boolean' ? parsed.enabled : undefined,
            model: typeof parsed?.model === 'string' ? parsed.model : undefined,
            allowPollinationsFallback:
              typeof parsed?.allowPollinationsFallback === 'boolean'
                ? parsed.allowPollinationsFallback
                : undefined,
          }, String(parsed?.by || 'api'));

          const modelChanged = state.model !== prev.model;
          if (parsed?.stop === true || modelChanged || (parsed?.enabled === false && parsed?.stop !== false)) {
            stopSidecar('mlx-abliterated');
          }
          if ((parsed?.warm === true || (parsed?.enabled === true && parsed?.warm !== false)) && state.enabled) {
            const waitBudget = Number(parsed?.waitMs) > 0 ? Math.min(Number(parsed.waitMs), 120_000) : 0;
            await ensureSidecar('mlx-abliterated', waitBudget).catch(() => false);
          }

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(await buildPayload()));
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'bad request' }));
        }
      });
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(await buildPayload()));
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
