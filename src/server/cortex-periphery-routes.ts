/**
 * Cortex periphery routes — extracted verbatim from vite.config.ts
 * (ELITE_AUDIT_2026-12 Phase 3): ai-visualizer bridge (/viz/state,
 * /viz/config), Govee lights sync, self-heal escalation, local STT.
 * Dynamic import specifiers rewritten ./src/ → ../.
 */
import * as fsSync from 'fs';
import path from 'path';
import { warmSidecar } from '../lib/cortex-agent/sidecars';

interface Deps {
  setCortexCors: (req: any, res: any) => boolean;
  resolveEnvKey: (name: string) => string;
}

export function registerCortexPeripheryRoutes(server: any, deps: Deps): void {
  const { setCortexCors, resolveEnvKey } = deps;
      // ── ai-visualizer bridge (/viz/state + /viz/config) ──
      // Serves the jaredrhod/ai-visualizer signal-bus contract, translated
      // from Cortex's .cortex/bus/state.json so the real faces idle,
      // listen, think, and speak in sync with Cortex voice state.
      server.middlewares.use('/api/cortex/viz/state', (req: any, res: any) => {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Access-Control-Allow-Origin', '*');
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        if (req.method !== 'GET') { res.statusCode = 405; return res.end('{}'); }
        try {
          const statePath = path.join(process.cwd(), '.cortex', 'bus', 'state.json');
          let raw: any = { state: 'idle', level: 0 };
          if (fsSync.existsSync(statePath)) {
            raw = JSON.parse(fsSync.readFileSync(statePath, 'utf-8'));
          }
          // Map Cortex states onto the ai-visualizer contract
          const stateMap: Record<string, string> = {
            idle: 'idle', listening: 'listening', thinking: 'thinking',
            speaking: 'speaking', working: 'thinking',
          };
          const state = stateMap[String(raw.state || 'idle')] || 'idle';
          const level = Math.max(0, Math.min(1, Number(raw.level) || 0));
          // Synthesize a 64-sample waveform envelope from the level so the
          // faces get real amplitude data during speech.
          const samples = state === 'speaking'
            ? Array.from({ length: 64 }, (_, i) =>
              Math.sin(i * 0.55 + Date.now() / 90) * 9000 * level)
            : Array(64).fill(0);
          return res.end(JSON.stringify({
            state, level, samples,
            alert: false, loading: false, rate_limits: {},
          }));
        } catch {
          return res.end(JSON.stringify({ state: 'idle', level: 0, samples: Array(64).fill(0), alert: false, loading: false, rate_limits: {} }));
        }
      });

      server.middlewares.use('/api/cortex/viz/config', (req: any, res: any) => {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Access-Control-Allow-Origin', '*');
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        try {
          const facesDir = path.join(process.cwd(), 'public', 'viz', 'faces');
          const faces: any[] = [];
          if (fsSync.existsSync(facesDir)) {
            for (const d of fsSync.readdirSync(facesDir)) {
              const faceDir = path.join(facesDir, d);
              if (fsSync.existsSync(path.join(faceDir, 'index.html'))) {
                let meta: any = { id: d, title: d.charAt(0).toUpperCase() + d.slice(1), tagline: '' };
                try {
                  meta = { ...meta, ...JSON.parse(fsSync.readFileSync(path.join(faceDir, 'face.json'), 'utf-8')) };
                } catch { }
                meta.id = d;
                faces.push(meta);
              }
            }
          }
          faces.sort((a, b) => a.id.localeCompare(b.id));
          return res.end(JSON.stringify({
            name: 'CORTEX', badge: '', face: 'board',
            thinking_sound: true, faces,
          }));
        } catch {
          return res.end(JSON.stringify({ name: 'CORTEX', badge: '', face: 'board', thinking_sound: true, faces: [] }));
        }
      });

      // ── Real Govee Smart Lights Ambient Sync (/api/cortex/lights/sync) ──
      server.middlewares.use('/api/cortex/lights/sync', async (req: any, res: any) => {
        res.setHeader('Content-Type', 'application/json');
        if (!setCortexCors(req, res)) {
          res.statusCode = 403;
          return res.end(JSON.stringify({ error: 'Cross-origin access forbidden' }));
        }
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        if (req.method !== 'POST') { res.statusCode = 405; return res.end(JSON.stringify({ error: 'POST only' })); }

        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', async () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const apiKey = (await import('../utils/govee-client.ts')).getGoveeApiKey();
            if (!apiKey) {
              res.statusCode = 401;
              return res.end(JSON.stringify({ ok: false, error: 'GOVEE_API_KEY not configured in environment' }));
            }
            const { syncCortexMoodToLights, broadcastColor, hexToRgbInt } = await import('../utils/govee-client.ts');

            if (parsed.mood) {
              const result = await syncCortexMoodToLights(apiKey, parsed.mood);
              return res.end(JSON.stringify({ ok: true, ...result }));
            }
            if (parsed.color) {
              const c = hexToRgbInt(parsed.color);
              const result = await broadcastColor(apiKey, c.intVal);
              return res.end(JSON.stringify({ ok: true, ...result, color: c.hex }));
            }
            return res.end(JSON.stringify({ ok: true, skipped: 'no mood or color supplied' }));
          } catch (e: any) {
            res.statusCode = 500;
            return res.end(JSON.stringify({ ok: false, error: e.message }));
          }
        });
      });

      // ── Cortex Autonomous Headless Escalation & Multi-IDE Consensus Endpoint (/api/cortex/escalate) ──
      server.middlewares.use('/api/cortex/escalate', async (req: any, res: any) => {
        res.setHeader('Content-Type', 'application/json');
        if (!setCortexCors(req, res)) {
          res.statusCode = 403;
          return res.end(JSON.stringify({ error: 'Cross-origin access forbidden' }));
        }
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        if (req.method === 'GET') {
          try {
            const { listSelfHealTasks } = await import('../utils/cortex-self-heal.ts');
            const tasks = listSelfHealTasks();
            return res.end(JSON.stringify({ ok: true, tasks }));
          } catch (e: any) {
            return res.end(JSON.stringify({ ok: false, error: e.message }));
          }
        }
        if (req.method !== 'POST') { res.statusCode = 405; return res.end(JSON.stringify({ error: 'POST/GET only' })); }

        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', async () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const { escalateProblemToIde } = await import('../utils/cortex-self-heal.ts');
            const outcome = await escalateProblemToIde({
              problemDescription: parsed.problemDescription || parsed.problem || parsed.issue || 'Resolve anomaly',
              componentPath: parsed.componentPath || parsed.component,
              primaryTarget: parsed.primaryTarget || parsed.primary || 'antigravity',
              dryRun: Boolean(parsed.dryRun),
              autoDeploy: parsed.autoDeploy !== false && !parsed.dryRun,
              background: Boolean(parsed.background || parsed.async),
            });
            return res.end(JSON.stringify({ ok: outcome.success, ...outcome }));
          } catch (e: any) {
            res.statusCode = 500;
            return res.end(JSON.stringify({ ok: false, error: e.message }));
          }
        });
      });

      // ── Local Whisper.cpp STT (/api/cortex/stt) ──
      // Accepts raw audio body (WAV/WebM/Opus), forwards to the local
      // whisper-server on :8178 (ggml-base.en, Metal GPU). Zero-config,
      // no API keys — the backtalk-style speech path.
      server.middlewares.use('/api/cortex/stt', (req: any, res: any) => {
        res.setHeader('Access-Control-Allow-Origin', '*');
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'POST') { res.statusCode = 405; return res.end(JSON.stringify({ error: 'POST only' })); }

        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', async () => {
          try {
            // Wake the lazy parakeet sidecar in the background — by the
            // time the Groq rung resolves, the local fallback is booting.
            warmSidecar('parakeet-stt');
            const audio = Buffer.concat(chunks);
            if (audio.length < 100) {
              res.statusCode = 400;
              return res.end(JSON.stringify({ error: 'empty audio' }));
            }
            const ct = String(req.headers['content-type'] || 'audio/wav').split(';')[0];
            const ext = ct.includes('webm') ? 'webm' : ct.includes('ogg') ? 'ogg' : ct.includes('mp4') || ct.includes('m4a') ? 'm4a' : 'wav';
            const form = new FormData();
            form.append('file', new Blob([audio], { type: ct }), `speech.${ext}`);
            form.append('response-format', 'json');
            form.append('temperature', '0.0');

            // Primary: Groq whisper-large-v3-turbo (~300ms, same engine the
            // phone bridge uses). Fallback chain: parakeet-mlx :8179 (Parakeet
            // TDT 0.6B, ~2.5% WER — far better than whisper.cpp base.en), then
            // whisper.cpp :8178 as last resort.
            const groqKey = resolveEnvKey('GROQ_API_KEY');
            if (groqKey) {
              try {
                const gform = new FormData();
                gform.append('file', new Blob([audio], { type: ct }), `speech.${ext}`);
                gform.append('model', 'whisper-large-v3-turbo');
                gform.append('response_format', 'json');
                gform.append('temperature', '0.0');
                const gRes = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
                  method: 'POST',
                  headers: { Authorization: `Bearer ${groqKey}` },
                  body: gform,
                  signal: AbortSignal.timeout(8000),
                });
                if (gRes.ok) {
                  const gJson: any = await gRes.json().catch(() => ({}));
                  const transcript = String(gJson?.text || '').trim();
                  if (transcript) {
                    res.setHeader('Content-Type', 'application/json');
                    return res.end(JSON.stringify({ ok: true, transcript, engine: 'groq-whisper-large-v3-turbo' }));
                  }
                }
              } catch (groqErr: any) {
                console.warn('[stt] Groq transcription failed, falling back to local whisper:', groqErr?.message);
              }
            }

            // parakeet-mlx rung — OpenAI-compatible /v1/audio/transcriptions.
            try {
              const pform = new FormData();
              pform.append('file', new Blob([audio], { type: ct }), `speech.${ext}`);
              pform.append('model', 'parakeet-tdt-0.6b-v3');
              pform.append('response_format', 'json');
              const pRes = await fetch('http://127.0.0.1:8179/v1/audio/transcriptions', {
                method: 'POST',
                body: pform,
                signal: AbortSignal.timeout(8000),
              });
              if (pRes.ok) {
                const pJson: any = await pRes.json().catch(() => ({}));
                const transcript = String(pJson?.text || '').trim();
                if (transcript) {
                  res.setHeader('Content-Type', 'application/json');
                  return res.end(JSON.stringify({ ok: true, transcript, engine: 'parakeet-mlx-tdt-0.6b' }));
                }
              }
            } catch { /* parakeet-mlx offline — fall through to whisper.cpp */ }

            const upstream = await fetch('http://127.0.0.1:8178/inference', {
              method: 'POST',
              body: form,
              signal: AbortSignal.timeout(20000),
            });
            const text = await upstream.text();
            if (!upstream.ok) {
              res.statusCode = 502;
              return res.end(JSON.stringify({ error: `whisper-server ${upstream.status}: ${text.slice(0, 200)}` }));
            }
            let transcript = '';
            try { transcript = JSON.parse(text).text || ''; } catch { transcript = text; }
            res.setHeader('Content-Type', 'application/json');
            return res.end(JSON.stringify({ ok: true, transcript: transcript.trim(), engine: 'whisper.cpp-base.en' }));
          } catch (e: any) {
            res.statusCode = 503;
            return res.end(JSON.stringify({ error: `STT unavailable: ${e?.message || e}` }));
          }
        });
      });
}
