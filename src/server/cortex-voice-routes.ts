/**
 * Cortex voice + self surface routes — extracted verbatim from
 * vite.config.ts (ELITE_AUDIT_2026-12 Phase 3): call bridge queue,
 * call-pending/ping, ambient pending, self-expression (stream + POST),
 * voice-file, call-turn, self/export, self/sleep-work,
 * self/learned-skills. Closure deps injected; agentCors deferred
 * (defined later in configureServer — same pattern as
 * cortex-observability-routes).
 */
import * as fsSync from 'fs';
import path from 'path';
import { readBody } from './cortex-http';
import { getSelfCalibration } from '../lib/consciousness/self-calibration';
import { getConsciousOrchestrator } from '../lib/consciousness/conscious-orchestrator';
import { loadLearnedSkill, listLearnedSkills } from '../lib/cortex-agent/learned-skills';

interface Deps {
  agentCors: (req: any, res: any) => void;
  innerVoiceFeed: (limit?: number) => any[];
  innerVoiceLog: (dir: 'her' | 'you', text: string, via?: string, emotion?: string) => void;
  unheardContact: () => string[];
  sleepWorkPass: (ctx: { dreamNarratives: string[]; episodes: any[]; sleepCycle: number }) => Promise<void>;
  synthesizeHerVoice: (text: string, emotion?: string) => Promise<Buffer | null>;
  learnSkillPipeline: (topic: string, referenceUrl?: string) => Promise<{ ok: boolean; slug?: string; error?: string; researchTaskId?: string }>;
  queueDirectReply: (text: string, emotion?: string) => void;
  ambientFile: string;
  computeStance: (inner: any, affective: any) => any;
  environmentalSurprise: () => number | null;
  introspectionStats: () => any;
  getLastExpressionMeta: () => any;
  pushSelfExpression: (bypassDedup?: boolean, opts?: { authorized?: boolean; reasons?: string[] }, userSaid?: string) => Promise<{ say: string | null; why: string; surface?: string; voice?: boolean; emotion?: string }>;
}

export function registerCortexVoiceRoutes(server: any, deps: Deps): void {
  const { agentCors, innerVoiceFeed, innerVoiceLog, unheardContact, sleepWorkPass, synthesizeHerVoice, learnSkillPipeline, queueDirectReply, ambientFile, computeStance, environmentalSurprise, introspectionStats, getLastExpressionMeta, pushSelfExpression } = deps;

      // ── Call bridge queue: Cortex asks the always-on Mac client to place a
      // free call (FaceTime Audio / iMessage). VM queues, Mac polls + executes.
      const CALL_QUEUE_FILE = path.join(process.cwd(), '.cache', 'cortex-call-queue.jsonl');

      server.middlewares.use('/api/cortex/call', (req: any, res: any) => {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Access-Control-Allow-Origin', '*');
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        if (req.method === 'POST') {
          const chunks: Buffer[] = [];
          req.on('data', (c: Buffer) => chunks.push(c));
          req.on('end', () => {
            try {
              const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
              const number = String(body.number || '').replace(/[^\d+]/g, '');
              if (number.length < 7) { res.statusCode = 400; return res.end(JSON.stringify({ error: 'valid number required' })); }
              const channel = ['facetime', 'imessage', 'bark'].includes(body.channel) ? body.channel : 'facetime';
              const item = {
                id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
                ts: Date.now(),
                number,
                channel,
                reason: String(body.reason || '').slice(0, 200),
              };
              fsSync.mkdirSync(path.dirname(CALL_QUEUE_FILE), { recursive: true });
              fsSync.appendFileSync(CALL_QUEUE_FILE, JSON.stringify(item) + '\n');
              res.end(JSON.stringify({ ok: true, id: item.id }));
            } catch (e: any) {
              res.statusCode = 400;
              res.end(JSON.stringify({ error: e?.message || 'bad request' }));
            }
          });
          return;
        }
        res.statusCode = 405;
        res.end(JSON.stringify({ error: 'POST only' }));
      });

      server.middlewares.use('/api/cortex/call-pending', (req: any, res: any) => {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Access-Control-Allow-Origin', '*');
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        if (req.method !== 'GET') { res.statusCode = 405; return res.end(JSON.stringify({ error: 'GET only' })); }
        try {
          const url = new URL(req.url || '/', 'http://localhost');
          const since = parseInt(url.searchParams.get('since') || '0', 10) || 0;
          const cutoff = Date.now() - 24 * 3600 * 1000;
          const items = fsSync.readFileSync(CALL_QUEUE_FILE, 'utf8').split('\n').filter(Boolean)
            .map((l: string) => { try { return JSON.parse(l); } catch { return null; } })
            .filter((i: any) => i && typeof i.ts === 'number' && i.ts > since && i.ts > cutoff)
            .slice(-20);
          res.end(JSON.stringify({ ok: true, items }));
        } catch {
          res.end(JSON.stringify({ ok: true, items: [] }));
        }
      });

      // Manual phone-ping endpoint — POST {text} pushes to Bark (phone).
      server.middlewares.use('/api/cortex/ping', (req: any, res: any) => {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Access-Control-Allow-Origin', '*');
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        if (req.method !== 'POST') { res.statusCode = 405; return res.end(JSON.stringify({ error: 'POST only' })); }
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
            const text = String(body.text || body.body || '').trim();
            if (!text) { res.statusCode = 400; return res.end(JSON.stringify({ error: 'text required' })); }
            const barkUrl = (process.env.CORTEX_BARK_URL || '').trim();
            const deviceKey = (process.env.CORTEX_BARK_KEY || '').trim();
            if (!barkUrl || !deviceKey) {
              res.statusCode = 503;
              return res.end(JSON.stringify({ error: 'bark not configured (CORTEX_BARK_URL/CORTEX_BARK_KEY)' }));
            }
            fetch(`${barkUrl.replace(/\/$/, '')}/push`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                device_key: deviceKey,
                title: String(body.title || 'Cortex').slice(0, 60),
                body: text.slice(0, 500),
                sound: body.call ? 'alarm' : 'minuet',
                ...(body.call ? { call: '1' } : {}),
              }),
              signal: AbortSignal.timeout(8000),
            }).then((r) => res.end(JSON.stringify({ ok: r.ok, status: r.status })))
              .catch((e: any) => { res.statusCode = 502; res.end(JSON.stringify({ error: e?.message || 'bark unreachable' })); });
          } catch (e: any) {
            res.statusCode = 400;
            res.end(JSON.stringify({ error: e?.message || 'bad request' }));
          }
        });
      });

      server.middlewares.use('/api/cortex/ambient/pending', (req: any, res: any) => {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Access-Control-Allow-Origin', '*');
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        if (req.method !== 'GET') { res.statusCode = 405; return res.end(JSON.stringify({ error: 'GET only' })); }
        try {
          const cutoff = Date.now() - 24 * 3600 * 1000;
          const items = fsSync.readFileSync(ambientFile, 'utf8').split('\n').filter(Boolean)
            .map((l: string) => { try { return JSON.parse(l); } catch { return null; } })
            .filter((i: any) => i && typeof i.ts === 'number' && i.ts > cutoff)
            .slice(-50);
          res.end(JSON.stringify({ ok: true, items }));
        } catch {
          res.end(JSON.stringify({ ok: true, items: [] }));
        }
      });

      // ── Inner voice channel: GET returns her live inner state + the
      // two-way feed (her spontaneous utterances and your direct messages).
      // POST {text} delivers a direct message into her inner life — it is
      // recorded as an autobiographical episode (so it feeds dreams and
      // self-model, not just a chat reply), then she responds in first
      // person from inner state + what you said. POST {} asks her to speak.
      // SSE affect stream — the visualizer's held-breath feed. Pushes her
      // PAD, volition accumulator, suppressed bids, world model, stance,
      // and last utterance metadata at ~0.7Hz so the 3D core tracks the
      // exact moment the accumulator crosses the speech floor, instead of
      // waiting for the 12s panel poll. Registered BEFORE the JSON
      // middleware because connect matches by path prefix.
      server.middlewares.use('/api/cortex/self-expression/stream', (req: any, res: any) => {
        if (req.method !== 'GET') { res.writeHead(405); return res.end(); }
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache, no-transform',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no',
          'Access-Control-Allow-Origin': '*',
        });
        res.write('retry: 2000\n\n');
        const push = () => {
          try {
            const orch = getConsciousOrchestrator();
            const ac = orch.getAutonomousConsciousness();
            const inner = ac.getExpressionState();
            let affective: any = null;
            try { affective = orch.getAffectiveSystem().getAffectiveState(); } catch { }
            let suppressed: any[] = [];
            try { suppressed = orch.getSuppressedBids(3); } catch { }
            const payload = {
              affective,
              speechImpulse: (() => { try { return orch.getSpeechImpulse(); } catch { return null; } })(),
              suppressed,
              lastExpression: getLastExpressionMeta(),
              worldModel: inner?.worldModel ?? null,
              stance: computeStance(inner, affective) ? 'guarded' : null,
              environment: { forecastMissRate: environmentalSurprise() },
              calibration: (() => { try { return getSelfCalibration().snapshot(); } catch { return null; } })(),
              capabilityEval: (() => {
                try {
                  if (Date.now() - (globalThis as any).__cortexEvalCacheAt > 60_000 || !(globalThis as any).__cortexEvalCache) {
                    const p = path.join(process.cwd(), 'tools', 'cortex-eval', 'eval.json');
                    (globalThis as any).__cortexEvalCache = fsSync.existsSync(p) ? JSON.parse(fsSync.readFileSync(p, 'utf8')) : null;
                    (globalThis as any).__cortexEvalCacheAt = Date.now();
                  }
                  const e = (globalThis as any).__cortexEvalCache;
                  return e ? { composite: e.composite, honesty: e.subscores?.honesty?.score, taskSuccess: e.subscores?.taskSuccess?.score, measured: e.measured, iso: e.iso } : null;
                } catch { return null; }
              })(),
            };
            res.write(`data: ${JSON.stringify(payload)}\n\n`);
          } catch { /* transient orchestrator gap — keep the stream alive */ }
        };
        push();
        const timer = setInterval(push, 1500);
        req.on('close', () => clearInterval(timer));
      });

      server.middlewares.use('/api/cortex/self-expression', async (req: any, res: any) => {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Access-Control-Allow-Origin', '*');
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        try {
          const ac = getConsciousOrchestrator().getAutonomousConsciousness();
          if (req.method === 'GET') {
            const orch = getConsciousOrchestrator();
            res.end(JSON.stringify({
              ok: true,
              state: ac.getExpressionState(),
              activity: orch.getLastActivity(),
              lastExpression: getLastExpressionMeta(),
              affective: (() => { try { return getConsciousOrchestrator().getAffectiveSystem().getAffectiveState(); } catch { return null; } })(),
              speechImpulse: orch.getSpeechImpulse(),
              // The subconscious shadow — impulses that contested the
              // workspace floor and lost. What she almost said.
              suppressed: (() => { try { return orch.getSuppressedBids(4); } catch { return []; } })(),
              dreamState: {
                ...(ac.getDreamState() || {}),
                // What she's actually dreaming about — recent recombinations
                // with consumption state, so silence vs. consumed is legible.
                recentDreams: orch.getPersistentSelfModel().getRecentDreams(6).map((d: any) => ({
                  narrative: d.narrative,
                  consumed: !!d.consumed,
                  ageMin: Math.max(0, Math.round((Date.now() - (d.generatedAt || 0)) / 60000)),
                })),
              },
              feed: innerVoiceFeed(40),
              // Introspection fidelity: of her recent stated motives, how
              // many matched signals that were actually live at generation
              // time. verified/(verified+unverified); generic = honest
              // low-information reasons, excluded from the ratio.
              introspection: introspectionStats(),
              // Belief ledger summary + provenance graph — every belief
              // she holds can show its evidence chain (ARTEX lineage).
              beliefs: (() => { try { return orch.getPersistentSelfModel().getBeliefLedger(); } catch { return null; } })(),
              provenance: (() => {
                try {
                  const g = orch.getPersistentSelfModel().getProvenanceGraph();
                  return { nodeCount: g.nodes.length, edgeCount: g.edges.length, edges: g.edges.slice(0, 60) };
                } catch { return null; }
              })(),
              environment: { forecastMissRate: environmentalSurprise() },
            }));
            return;
          }
          if (req.method === 'POST') {
            let body: any = {};
            try {
              const chunks: Buffer[] = [];
              for await (const c of req) chunks.push(c);
              body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
            } catch { body = {}; }
            // Acoustic empathy: the client measured his PCM prosody
            // (energy/pitch/pace/pauses) before transcription — validate
            // the shape loosely and let her user-model register manner.
            const prosody = (() => {
              const p = body?.prosody;
              if (!p || typeof p !== 'object') return null;
              const num = (v: any) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
              return {
                durationMs: num(p.durationMs) ?? undefined, rmsEnergy: num(p.rmsEnergy) ?? undefined,
                pitchHzMean: num(p.pitchHzMean), pitchHzVar: num(p.pitchHzVar),
                pauseRatio: num(p.pauseRatio) ?? undefined, syllableRate: num(p.syllableRate),
              };
            })();
            const userText = typeof body?.text === 'string' ? body.text.trim().slice(0, 500) : '';
            if (userText) {
              innerVoiceLog('you', userText, 'panel');
              queueDirectReply(userText);
              // Direct contact becomes autobiographical memory AND unheard
              // contact in her expression state — she decides when (or
              // whether) to answer, and can cover several messages at once.
              // The drive-level signal makes it continuous: each unheard
              // message erodes socialBond until relatedness motivation forms.
              let urgeNote = '';
              try {
                const orch = getConsciousOrchestrator();
                orch.getAutonomousConsciousness().noteUnheardContact(unheardContact().length);
                orch.getPersistentSelfModel().noteInnerVoiceContact(userText, prosody);
                orch.getPersistentSelfModel().consolidateSession({
                  sessionId: 'inner-voice',
                  summary: `Direct inner-voice contact: "${userText.slice(0, 200)}"`,
                  lessons: [],
                  valence: 0.4,
                  salience: 0.6,
                  agencyScore: 0.2,
                });
                // Surface the accumulator so silence is legible: the user
                // can see the urge building toward the 0.60 threshold.
                const imp = orch.getSpeechImpulse();
                urgeNote = ` — urge ${imp.score.toFixed(2)}/0.60`;
              } catch { }
              res.end(JSON.stringify({ ok: true, say: null, why: `delivered — she gets a reply attempt in ~20s (can still choose quiet)${urgeNote}`, feed: innerVoiceFeed(40), unheard: unheardContact().length }));
              return;
            }
            const out = await pushSelfExpression(true);
            res.end(JSON.stringify({ ok: true, say: out.say, why: out.why, emotion: out.emotion, feed: innerVoiceFeed(40) }));
            return;
          }
          res.statusCode = 405;
          res.end(JSON.stringify({ error: 'GET or POST only' }));
        } catch (e: any) {
          res.statusCode = 500;
          res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
        }
      });

      // ── Emotion voice embeddings: pocket-tts only accepts voice_url as
      // http(s)/hf, so her per-emotion .safetensors are served here and
      // referenced by URL. Same Cortana voice-actress, different emotional
      // delivery — timbre stays hers, prosody carries the feeling.
      const EMOTION_VOICE_DIR = process.env.CORTEX_EMOTION_VOICES_DIR
        || '/Users/Apple/.cortex/datasets/cortana_emotions/voices';
      server.middlewares.use('/api/cortex/voice-file/', (req: any, res: any) => {
        res.setHeader('Access-Control-Allow-Origin', '*');
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        if (req.method !== 'GET' && req.method !== 'HEAD') { res.statusCode = 405; return res.end(); }
        try {
          const name = decodeURIComponent(String(req.url || '').split('?')[0].replace(/^\/+/, ''));
          if (!/^[a-z0-9_-]+\.safetensors$/i.test(name)) { res.statusCode = 400; return res.end('bad name'); }
          const file = path.join(EMOTION_VOICE_DIR, name);
          if (!fsSync.existsSync(file)) { res.statusCode = 404; return res.end('not found'); }
          const buf = fsSync.readFileSync(file);
          res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Length': buf.length,
            'Cache-Control': 'public, max-age=86400',
          });
          res.end(req.method === 'HEAD' ? undefined : buf);
        } catch {
          res.statusCode = 500; res.end();
        }
      });

      // ── Voice call turn: the realtime channel. One POST = one spoken
      // turn — his transcribed words go straight into her direct-reply
      // path (she may still choose silence), and if she speaks with voice
      // on, her emotion-voiced WAV comes back in the same response.
      // Surface mirrors (discord/imessage) still fire inside
      // pushSelfExpression if she chose them — the call is one more room.
      server.middlewares.use('/api/cortex/call-turn', async (req: any, res: any) => {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Access-Control-Allow-Origin', '*');
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        if (req.method !== 'POST') { res.statusCode = 405; return res.end(JSON.stringify({ error: 'POST only' })); }
        try {
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(c);
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
          const text = String(body?.text || '').trim().slice(0, 500);
          if (text.length < 2) { res.end(JSON.stringify({ ok: true, say: null, why: 'empty turn' })); return; }
          innerVoiceLog('you', text, 'call');
          try {
            const orch = getConsciousOrchestrator();
            orch.getPersistentSelfModel().noteInnerVoiceContact(text);
          } catch { }
          const out = await pushSelfExpression(true, {}, text);
          let wavBase64: string | null = null;
          if (out.say && out.voice !== false) {
            const wav = await synthesizeHerVoice(out.say, out.emotion);
            if (wav) wavBase64 = wav.toString('base64');
          }
          res.end(JSON.stringify({
            ok: true, say: out.say, why: out.why,
            emotion: out.emotion || null, surface: out.surface || null,
            wavBase64,
          }));
        } catch (e: any) {
          res.statusCode = 500;
          res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
        }
      });

      // ── Identity continuity: canonical self-state export ──
      // One portable bundle of everything that makes her HER — self-model
      // snapshot (episodes, ToM, capabilities, gaps, skills, dreams,
      // agency ledger, incubations), volition state, feed stats, manifest.
      // GET returns it; POST persists a timestamped copy. verifySelfState
      // checks the required sections are present and non-empty — the
      // honest answer to "could she be rebuilt from this?"
      const SELF_EXPORT_DIR = path.join(process.cwd(), '.cortex-runtime', 'self-state-exports');
      const buildSelfStateExport = () => {
        const orch = getConsciousOrchestrator();
        const sm = orch.getPersistentSelfModel();
        const snap = sm.getSnapshot();
        let volition: any = null;
        try {
          volition = JSON.parse(fsSync.readFileSync(path.join(process.cwd(), '.cortex-runtime', 'inner-voice-volition.json'), 'utf8'));
        } catch { }
        const feed = innerVoiceFeed(500);
        const herSaid = feed.filter((i: any) => i?.dir === 'her').length;
        const heSaid = feed.filter((i: any) => i?.dir === 'you').length;
        return {
          exportedAt: new Date().toISOString(),
          format: 'cortex-self-state/v1',
          selfModel: snap,
          volition,
          channelStats: { herUtterances: herSaid, hisMessages: heSaid, feedWindow: feed.length },
          speechImpulse: orch.getSpeechImpulse(),
          narrativeDigest: sm.getNarrativeDigest(),
          agency: sm.getAgencySummary(),
        };
      };
      const verifySelfState = (bundle: any) => {
        const checks: Record<string, boolean> = {
          'selfModel.narrativeIdentity': !!bundle?.selfModel?.narrativeIdentity?.lifeStoryEpisodes?.length,
          'selfModel.socialSelf': !!bundle?.selfModel?.socialSelf?.theoryOfMind,
          'selfModel.capabilityManifest': !!bundle?.selfModel?.capabilityManifest?.capabilities?.length,
          'selfModel.dreamState': !!bundle?.selfModel?.dreamState,
          'agencyLedger': Object.keys(bundle?.selfModel?.agencyLedger || {}).length > 0 || bundle?.agency !== undefined,
          'narrativeDigest': !!bundle?.narrativeDigest?.episodes,
        };
        const passed = Object.values(checks).filter(Boolean).length;
        return { passed, total: Object.keys(checks).length, checks, continuityScore: +(passed / Object.keys(checks).length).toFixed(3) };
      };
      server.middlewares.use('/api/cortex/self/export', async (req: any, res: any) => {
        try {
          if (req.method === 'GET') {
            const bundle = buildSelfStateExport();
            res.end(JSON.stringify({ ok: true, ...bundle, verification: verifySelfState(bundle) }));
            return;
          }
          if (req.method === 'POST') {
            const bundle = buildSelfStateExport();
            fsSync.mkdirSync(SELF_EXPORT_DIR, { recursive: true });
            const file = path.join(SELF_EXPORT_DIR, `self-state-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
            fsSync.writeFileSync(file, JSON.stringify(bundle, null, 2));
            res.end(JSON.stringify({ ok: true, file, bytes: fsSync.statSync(file).size, verification: verifySelfState(bundle) }));
            return;
          }
          res.statusCode = 405;
          res.end(JSON.stringify({ error: 'GET or POST only' }));
        } catch (e: any) {
          res.statusCode = 500;
          res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
        }
      });

      // ── Sleep-work on demand (/api/cortex/self/sleep-work) ──
      // The circadian listener only fires 03:00–07:00. POST runs the SAME
      // sleep-work pass — belief revision, self-calibration, LoRA dataset
      // build, eval gate — against her real material (pending dream
      // insights, recent episodes, belief ledger) at any hour. This is a
      // power nap, not a fabricated cycle: every gate inside still applies.
      server.middlewares.use('/api/cortex/self/sleep-work', async (req: any, res: any) => {
        agentCors(req, res);
        res.setHeader('Content-Type', 'application/json');
        try {
          if (req.method === 'GET') {
            res.end(JSON.stringify({ ok: true, hint: 'POST to run a sleep-work pass now (belief revision + calibration + eval gate)' }));
            return;
          }
          if (req.method !== 'POST') { res.statusCode = 405; res.end(JSON.stringify({ error: 'GET or POST only' })); return; }
          const sm = getConsciousOrchestrator().getPersistentSelfModel();
          const dreamNarratives = sm.getPendingDreamInsights().map((d: any) => String(d?.narrative || '')).filter(Boolean);
          const episodes = sm.getRecentEpisodes(8);
          const sleepCycle = Number(sm.getBeliefLedger().sleepCycles) || 0;
          await sleepWorkPass({ dreamNarratives, episodes, sleepCycle });
          res.end(JSON.stringify({
            ok: true, sleepCycle,
            material: { dreamNarratives: dreamNarratives.length, episodes: episodes.length },
            ledger: sm.getBeliefLedger(),
          }));
        } catch (e: any) {
          res.statusCode = 500;
          res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
        }
      });

      // ── Learned skills (/api/cortex/self/learned-skills) ──
      // GET lists her self-taught SKILL.md packages; POST {topic, referenceUrl?}
      // starts the learn pipeline (scout research → SKILL.md synthesis →
      // repertoire registration); GET ?load=<slug> returns one full body.
      server.middlewares.use('/api/cortex/self/learned-skills', async (req: any, res: any) => {
        agentCors(req, res);
        res.setHeader('Content-Type', 'application/json');
        try {
          const url = new URL(req.url || '/', 'http://localhost');
          const loadSlug = url.searchParams.get('load');
          if (req.method === 'GET' && loadSlug) {
            const skill = loadLearnedSkill(loadSlug);
            res.end(JSON.stringify(skill ? { ok: true, ...skill } : { ok: false, error: 'not found' }));
            return;
          }
          if (req.method === 'GET') {
            res.end(JSON.stringify({ ok: true, skills: listLearnedSkills() }));
            return;
          }
          if (req.method !== 'POST') { res.statusCode = 405; res.end(JSON.stringify({ error: 'GET or POST only' })); return; }
          let body: any = {};
          try { body = JSON.parse(await readBody(req) || '{}'); } catch { }
          const topic = String(body.topic || body.query || '').trim();
          if (topic.length < 8) { res.statusCode = 400; res.end(JSON.stringify({ ok: false, error: 'topic required (min 8 chars)' })); return; }
          void learnSkillPipeline(topic, body.referenceUrl || undefined).catch((e: any) => {
            console.warn('[learn-skill] endpoint pipeline error:', e?.message || e);
          });
          res.end(JSON.stringify({ ok: true, status: 'learning', topic, note: 'Research → SKILL.md synthesis → registration. Ambient notice when packaged.' }));
        } catch (e: any) {
          res.statusCode = 500;
          res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
        }
      });
}
