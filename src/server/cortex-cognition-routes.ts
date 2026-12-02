/**
 * Cortex cognition routes — extracted verbatim from vite.config.ts
 * (ELITE_AUDIT_2026-12 Phase 3): interoceptive, libet veto window,
 * attention schema, proprioception, world model, planner, dreaming.
 * Includes the world-model (60s) and dream (30min) interval timers —
 * they arm at registration, same position as before.
 *
 * Shared closure state is injected via deps; lib functions imported directly.
 */
import { getInteroceptiveState, interoceptiveGate } from '../lib/cortex-agent/interoceptive';
import { armVeto, vetoLibet, amendLibet, holdLibet, releaseLibet, listLibetPending, libetTrace } from '../lib/cortex-agent/libet-veto';
import { getProprioception } from '../lib/cortex-agent/proprioception';
import { observeWorld, queryWorldModel, topLeverage, scoreDispatch } from '../lib/cortex-agent/world-model';
import { planDispatches } from '../lib/cortex-agent/planner';
import { runConsolidation, getDreamState } from '../lib/cortex-agent/consolidation';
import { attentionTrace, type AttentionCandidate } from '../lib/cortex-agent/attention-schema';

interface Deps {
  setCortexCors: (req: any, res: any) => boolean;
  jsonRes: (res: any, code: number, obj: any) => void;
  readBody: (req: any) => Promise<string>;
  agentRuntime: any;
  attentionPending: AttentionCandidate[];
  flushAttention: () => void;
}

export function registerCortexCognitionRoutes(server: any, deps: Deps): void {
  const { setCortexCors, jsonRes, readBody, agentRuntime, attentionPending, flushAttention } = deps;
      // ── Interoceptive state (somatic free-energy term) ──
      // GET /api/cortex/interoceptive → live vitals + error/capacity.
      server.middlewares.use('/api/cortex/interoceptive', (req: any, res: any) => {
        if (!setCortexCors(req, res)) return jsonRes(res, 403, { ok: false, error: 'forbidden' });
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        return jsonRes(res, 200, { ok: true, ...getInteroceptiveState() });
      });

      // ── Libet veto window: pending autonomous dispatches ──
      server.middlewares.use('/api/cortex/libet', async (req: any, res: any) => {
        if (!setCortexCors(req, res)) return jsonRes(res, 403, { ok: false, error: 'forbidden' });
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        if (req.method === 'GET') {
          return jsonRes(res, 200, { ok: true, pending: listLibetPending(), trace: libetTrace(15) });
        }
        if (req.method === 'POST') {
          const body = JSON.parse(await readBody(req) || '{}');
          const id = String(body?.id || '');
          if (body?.action === 'veto' || body?.veto) {
            const ok = vetoLibet(id, String(body?.by || 'api'));
            return jsonRes(res, ok ? 200 : 404, { ok, vetoed: ok });
          }
          if (body?.action === 'amend') {
            const ok = amendLibet(id, body?.patch || {}, String(body?.by || 'api'));
            return jsonRes(res, ok ? 200 : 404, { ok, amended: ok });
          }
          if (body?.action === 'hold') {
            const ok = holdLibet(id, Number(body?.extraMs) || 10_000, String(body?.by || 'api'));
            return jsonRes(res, ok ? 200 : 404, { ok, held: ok });
          }
          if (body?.action === 'release') {
            const ok = releaseLibet(id, String(body?.by || 'api'));
            return jsonRes(res, ok ? 200 : 404, { ok, released: ok });
          }
          return jsonRes(res, 400, { ok: false, error: 'action must be veto|amend|hold|release' });
        }
        return jsonRes(res, 405, { ok: false, error: 'method not allowed' });
      });

      // ── Attention schema: why signals won conscious access ──
      server.middlewares.use('/api/cortex/attention', (req: any, res: any) => {
        if (!setCortexCors(req, res)) return jsonRes(res, 403, { ok: false, error: 'forbidden' });
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        flushAttention();
        return jsonRes(res, 200, { ok: true, pending: attentionPending.length, trace: attentionTrace(15) });
      });

      // ── Proprioception: the body map ──
      server.middlewares.use('/api/cortex/proprioception', (req: any, res: any) => {
        if (!setCortexCors(req, res)) return jsonRes(res, 403, { ok: false, error: 'forbidden' });
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        return jsonRes(res, 200, { ok: true, ...getProprioception() });
      });

      // ── Living world model: latent strategic state ──
      // GET → latent dims + weights + leverage. POST {q} → NL query.
      // POST {kind,title} → governance advisory score for a dispatch.
      server.middlewares.use('/api/cortex/world-model', async (req: any, res: any) => {
        if (!setCortexCors(req, res)) return jsonRes(res, 403, { ok: false, error: 'forbidden' });
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        if (req.method === 'GET') {
          const state = observeWorld();
          return jsonRes(res, 200, {
            ok: true, observations: state.observations, lastUpdate: state.lastUpdate,
            dims: state.dims, weights: state.weights, evidence: state.evidence,
            outcomes: state.outcomes, leverage: topLeverage(state),
          });
        }
        if (req.method === 'POST') {
          const body = JSON.parse(await readBody(req) || '{}');
          if (body?.q) return jsonRes(res, 200, { ok: true, ...queryWorldModel(String(body.q)) });
          if (body?.kind || body?.title) {
            return jsonRes(res, 200, { ok: true, ...scoreDispatch(String(body.kind || ''), String(body.title || '')) });
          }
          return jsonRes(res, 400, { ok: false, error: 'provide q (query) or kind+title (dispatch score)' });
        }
        return jsonRes(res, 405, { ok: false, error: 'method not allowed' });
      });

      // World model refresh: fold new telemetry into the latent state
      // every 60s so "what matters right now" is never stale.
      const worldModelTimer = setInterval(() => { try { observeWorld(); } catch {} }, 60_000);
      worldModelTimer.unref?.();
      try { observeWorld(); } catch {}

      // ── Active inference planner: simulate → evaluate → commit ──
      // POST {candidates:[{kind,title,agentId}]} → ranked plans by
      // expected free energy. POST {commit:{agentId,kind,title}} →
      // winning action enters the Libet veto window before dispatch.
      server.middlewares.use('/api/cortex/plan', async (req: any, res: any) => {
        if (!setCortexCors(req, res)) return jsonRes(res, 403, { ok: false, error: 'forbidden' });
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        if (req.method !== 'POST') return jsonRes(res, 405, { ok: false, error: 'POST only' });
        const body = JSON.parse(await readBody(req) || '{}');
        const state = observeWorld();
        if (Array.isArray(body?.candidates)) {
          const { plans, recommended, baseline } = planDispatches(body.candidates.slice(0, 8), state);
          return jsonRes(res, 200, { ok: true, recommended, plans, baseline });
        }
        if (body?.commit && body.commit.agentId && body.commit.kind) {
          const c = body.commit;
          const gate = interoceptiveGate(String(c.kind), String(c.title || ''));
          if (!gate.allow) return jsonRes(res, 200, { ok: true, committed: false, gate, reason: gate.reason });
          const id = armVeto({
            agentId: String(c.agentId), kind: String(c.kind), title: String(c.title || 'planned dispatch'),
            reason: 'active-inference plan commitment', windowMs: 5000,
            input: { ...(c.input || {}), planned: true },
            origin: 'external',
            fire: (i) => agentRuntime.submitTask(i.agentId as any, i.kind, i.title, (i.input || {}) as any),
          });
          return jsonRes(res, 200, { ok: true, committed: true, vetoId: id, firesInMs: 5000 });
        }
        return jsonRes(res, 400, { ok: false, error: 'provide candidates[] or commit{agentId,kind,title}' });
      });

      // ── Dreaming: offline memory consolidation ──
      // GET → dream state + rewired threads + insights. POST {run:true}
      // forces a pass (20min cooldown otherwise). Top hypotheses surface
      // into the attention stream — dreams can win awareness.
      server.middlewares.use('/api/cortex/dream', async (req: any, res: any) => {
        if (!setCortexCors(req, res)) return jsonRes(res, 403, { ok: false, error: 'forbidden' });
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        if (req.method === 'GET') return jsonRes(res, 200, { ok: true, ...getDreamState() });
        if (req.method === 'POST') {
          const body = JSON.parse(await readBody(req) || '{}');
          const result = runConsolidation(Date.now(), body?.run === true);
          if (!result.skipped && result.topHypothesis) {
            attentionPending.push({
              id: `dream-${Date.now()}`, kind: 'ambient',
              text: `💭 Dream insight: ${result.topHypothesis.slice(0, 180)}`,
              ts: Date.now(), priority: 0.7, goalRelevance: 0.6,
            });
          }
          return jsonRes(res, 200, { ok: true, ...result });
        }
        return jsonRes(res, 405, { ok: false, error: 'method not allowed' });
      });
      const dreamTimer = setInterval(() => {
        try {
          const r = runConsolidation();
          if (!r.skipped && r.topHypothesis) {
            attentionPending.push({
              id: `dream-${Date.now()}`, kind: 'ambient',
              text: `💭 Dream insight: ${r.topHypothesis.slice(0, 180)}`,
              ts: Date.now(), priority: 0.7, goalRelevance: 0.6,
            });
          }
        } catch {}
      }, 30 * 60_000);
      dreamTimer.unref?.();
}
