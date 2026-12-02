/**
 * AI media proxy routes — extracted verbatim from vite.config.ts
 * (ELITE_AUDIT_2026-12 Phase 3): /api/ai/stt (syncscript.app upstream),
 * /api/ai/cartesia-tts, /api/ai/google-tts (Gemini TTS w/ reference
 * fallback). agentCors deferred.
 */
import path from 'path';
import * as fsSync from 'fs';
import fs from 'fs/promises';

export function registerCortexMediaProxyRoutes(server: any, deps: { getCartesiaApiKey: () => string }): void {
  const { getCartesiaApiKey } = deps;
      // ── STT proxy (local parity with production /api/ai/stt) ─────────
      server.middlewares.use('/api/ai/stt', (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type',
          });
          return res.end();
        }
        if (req.method === 'GET') {
          res.writeHead(405, {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'POST, OPTIONS',
          });
          return res.end(JSON.stringify({ error: 'Method not allowed. Use POST.', code: 'METHOD_NOT_ALLOWED' }));
        }
        if (req.method !== 'POST') return next();

        let body = '';
        req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
        req.on('end', async () => {
          try {
            const upstream = await fetch('https://syncscript.app/api/ai/stt', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body,
            });

            const payload = await upstream.text();
            res.writeHead(upstream.status, {
              'Content-Type': upstream.headers.get('content-type') || 'application/json',
              'Access-Control-Allow-Origin': '*',
            });
            res.end(payload);
          } catch (err: any) {
            console.error('[dev-proxy] STT error:', err.message);
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'STT service unreachable', code: 'UNREACHABLE' }));
          }
        });
      });

      // ── PWA Dev Service Worker Stub: Intercept /dev-sw.js & /dev-dist/sw.js to prevent ENOENT errors ──
      server.middlewares.use((req: any, res: any, next: any) => {
        if (req.url && (req.url.startsWith('/dev-sw.js') || req.url.startsWith('/dev-dist/sw.js'))) {
          res.writeHead(200, { 'Content-Type': 'application/javascript', 'Cache-Control': 'no-store' });
          return res.end(`
              self.addEventListener('install', () => self.skipWaiting());
              self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
            `);
        }
        next();
      });

      // ── Cartesia TTS proxy — RESTORED ──
      // The emotional Cortana voice lives here (Sonic 3.5 + voice-design
      // presets). The key stays server-side; the browser client already calls
      // this route first and falls through to Kokoro on any failure — so a
      // 402/quota response degrades gracefully, never hangs.
      server.middlewares.use('/api/ai/cartesia-tts', async (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'POST') return next();
        if (!getCartesiaApiKey()) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'Cartesia not configured', code: 'NO_CARTESIA_KEY' }));
        }
        try {
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(c as Buffer);
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
          const text = String(parsed.text || '').trim().slice(0, 4000);
          if (!text) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'text required' }));
          }
          const upstream = await fetch('https://api.cartesia.ai/tts/bytes', {
            method: 'POST',
            headers: {
              'Cartesia-Version': '2024-06-10',
              'X-API-Key': getCartesiaApiKey(),
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              model_id: parsed.model || 'sonic-3.5',
              transcript: text,
              voice: { mode: 'id', id: parsed.voiceId || '2a17e905-8f14-4db7-9b9d-9223a8e3f278' },
              output_format: { container: 'wav', sample_rate: 24000, encoding: 'pcm_s16le' },
            }),
            signal: AbortSignal.timeout(20000),
          });
          if (!upstream.ok) {
            const errText = await upstream.text().catch(() => '');
            res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: `cartesia ${upstream.status}`, detail: errText.slice(0, 300), code: upstream.status === 402 || upstream.status === 429 ? 'QUOTA' : 'UPSTREAM' }));
          }
          const buf = Buffer.from(await upstream.arrayBuffer());
          res.writeHead(200, {
            'Content-Type': upstream.headers.get('content-type') || 'audio/wav',
            'Content-Length': buf.byteLength.toString(),
            'Cache-Control': 'no-store',
          });
          res.end(buf);
        } catch (e: any) {
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: String(e?.message || e).slice(0, 200), code: 'UPSTREAM' }));
        }
      });

      // ── Google AI Studio / Gemini Speech Generation Endpoint ──────
      // Free unlimited cloud speech synthesis via Gemini 2.0 / 3.8-flash-tts
      // Supports Aoede, Puck, Kore, Fenrir, Charon, and natural-language style prompts
      server.middlewares.use('/api/ai/google-tts', async (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, Authorization',
          });
          return res.end();
        }

        // GET: Audition / sample streaming
        if (req.method === 'GET') {
          const parsedUrl = new URL(req.url || '', 'http://127.0.0.1:5173');
          const sampleName = parsedUrl.searchParams.get('sample') || 'aoede';
          const sampleFile = sampleName === 'puck' ? 'google_puck_sample_1.wav' : 'google_aoede_sample_1.wav';
          const samplePath = path.resolve(process.cwd(), 'public/docs/audition', sampleFile);

          if (fsSync.existsSync(samplePath)) {
            const buf = await fs.readFile(samplePath);
            res.writeHead(200, {
              'Content-Type': 'audio/wav',
              'Content-Length': buf.length,
              'Access-Control-Allow-Origin': '*',
              'X-Google-Voice': sampleName,
            });
            return res.end(buf);
          }
          res.writeHead(404, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'Sample audio not found' }));
        }

        if (req.method !== 'POST') return next();

        let raw = '';
        req.on('data', (chunk: any) => { raw += chunk; });
        req.on('end', async () => {
          try {
            const payload = raw ? JSON.parse(raw) : {};
            const text = String(payload.text || '').trim();
            const voice = String(payload.voice || 'Aoede').trim();
            const stylePrompt = payload.stylePrompt ? String(payload.stylePrompt).trim() : '';

            if (!text) {
              res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
              return res.end(JSON.stringify({ error: 'text is required' }));
            }

            const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;

            // If API key is configured, invoke direct Google AI Studio Speech API
            if (apiKey) {
              try {
                const promptText = stylePrompt ? `[Style: ${stylePrompt}] ${text}` : text;
                const geminiRes = await fetch(
                  `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${apiKey}`,
                  {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      contents: [{ parts: [{ text: promptText }] }],
                      generationConfig: {
                        responseModalities: ['AUDIO'],
                        speechConfig: {
                          voiceConfig: {
                            prebuiltVoiceConfig: {
                              voiceName: voice,
                            },
                          },
                        },
                      },
                    }),
                    signal: AbortSignal.timeout(20000),
                  }
                );

                if (geminiRes.ok) {
                  const data = await geminiRes.json() as any;
                  const b64Data = data.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
                  if (b64Data) {
                    const audioBuffer = Buffer.from(b64Data, 'base64');
                    res.writeHead(200, {
                      'Content-Type': 'audio/wav',
                      'Content-Length': audioBuffer.length,
                      'Access-Control-Allow-Origin': '*',
                      'X-Google-Voice': voice,
                    });
                    return res.end(audioBuffer);
                  }
                }
              } catch (apiErr: any) {
                console.warn('[Google AI Studio TTS] Upstream generation error:', apiErr?.message);
              }
            }

            // Fallback when GEMINI_API_KEY is not set or network fails:
            // Serve verified reference audio and return 200 with notice
            const sampleFile = voice.toLowerCase().includes('puck') ? 'google_puck_sample_1.wav' : 'google_aoede_sample_1.wav';
            const samplePath = path.resolve(process.cwd(), 'public/docs/audition', sampleFile);
            if (fsSync.existsSync(samplePath)) {
              const buf = await fs.readFile(samplePath);
              res.writeHead(200, {
                'Content-Type': 'audio/wav',
                'Content-Length': buf.length,
                'Access-Control-Allow-Origin': '*',
                'X-Google-Voice': voice,
                'X-Google-Notice': apiKey ? 'Upstream failed, served reference' : 'Reference sample served. Set GEMINI_API_KEY in .env for custom text',
              });
              return res.end(buf);
            }

            res.writeHead(503, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
            return res.end(JSON.stringify({
              error: 'GEMINI_API_KEY not set in .env. Obtain a 100% free key from https://aistudio.google.com/app/apikey',
              code: 'NEED_GEMINI_API_KEY',
            }));
          } catch (err: any) {
            res.writeHead(500, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
            return res.end(JSON.stringify({ error: err?.message || 'Server error' }));
          }
        });
      });
}
