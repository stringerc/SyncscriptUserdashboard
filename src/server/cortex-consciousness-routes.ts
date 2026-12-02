/**
 * Cortex consciousness surface routes — extracted verbatim from
 * vite.config.ts (ELITE_AUDIT_2026-12 Phase 3): monologue, workspace,
 * dynamics, simulate, valence, quantum, causal, self-mod, prospective,
 * binding, autobiography, meta-architecture, selfhood, fleet warm/status,
 * bus state. Dynamic import specifiers rewritten ./src/lib → ../lib.
 */
import * as fsSync from 'fs';
import path from 'path';
import { recentMonologue, monologueStats } from '../lib/cortex-agent/inner-speech';
import { getSelfhood } from '../lib/cortex-agent/selfhood';
import { sidecarStatus, warmSidecar, warmVoiceStack } from '../lib/cortex-agent/sidecars';
import { jsonRes, readBody } from './cortex-http';

interface Deps {
  setCortexCors: (req: any, res: any) => boolean;
}

export function registerCortexConsciousnessRoutes(server: any, deps: Deps): void {
  const { setCortexCors } = deps;
      server.middlewares.use('/api/cortex/monologue', (req: any, res: any) => {
        if (!setCortexCors(req, res)) return jsonRes(res, 403, { ok: false, error: 'forbidden' });
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        const limit = Math.min(100, Math.max(1, Number(req.url?.split('limit=')[1]) || 30));
        return jsonRes(res, 200, { ok: true, entries: recentMonologue(limit), stats: monologueStats() });
      });

      // ── Global workspace: ignition + broadcast stream ──
      server.middlewares.use('/api/cortex/workspace', (req: any, res: any) => {
        if (!setCortexCors(req, res)) return jsonRes(res, 403, { ok: false, error: 'forbidden' });
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        return import('../lib/cortex-agent/workspace').then((m) =>
          jsonRes(res, 200, { ok: true, stats: m.workspaceStats(), recent: m.broadcastHistory(15) }));
      });

      // ── Empirical dynamics: learned action→dim transitions ──
      server.middlewares.use('/api/cortex/dynamics', async (req: any, res: any) => {
        if (!setCortexCors(req, res)) return jsonRes(res, 403, { ok: false, error: 'forbidden' });
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        const { learnDynamics, dynamicsReport } = await import('../lib/cortex-agent/empirical-dynamics');
        const learned = learnDynamics();
        return jsonRes(res, 200, { ok: true, learned, report: dynamicsReport() });
      });

      // ── Counterfactual simulation: the imagination engine ──
      // GET → landscape over pending Libet intents. POST {candidates}
      // → landscape over arbitrary dispatch options.
      server.middlewares.use('/api/cortex/simulate', async (req: any, res: any) => {
        if (!setCortexCors(req, res)) return jsonRes(res, 403, { ok: false, error: 'forbidden' });
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        const sim = await import('../lib/cortex-agent/simulator');
        if (req.method === 'POST') {
          const body = JSON.parse(await readBody(req) || '{}');
          const cands = Array.isArray(body?.candidates) ? body.candidates : null;
          if (!cands?.length) return jsonRes(res, 400, { ok: false, error: 'provide candidates[{kind,title,agentId?}]' });
          const out = sim.simulateDispatches(cands.slice(0, 8));
          return jsonRes(res, 200, { ok: true, ...out });
        }
        const out = sim.simulatePendingLibet();
        return jsonRes(res, 200, { ok: true, ...out });
      });

      // ── Valence memory: affect-tagged outcome history ──
      server.middlewares.use('/api/cortex/valence', async (req: any, res: any) => {
        if (!setCortexCors(req, res)) return jsonRes(res, 403, { ok: false, error: 'forbidden' });
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        const vm = await import('../lib/cortex-agent/valence-memory');
        const added = vm.learnValence();
        return jsonRes(res, 200, { ok: true, added, stats: vm.valenceStats() });
      });


      server.middlewares.use('/api/cortex/quantum', async (req: any, res: any) => {
        if (!setCortexCors(req, res)) return jsonRes(res, 403, { ok: false, error: 'forbidden' });
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        const q = await import('../lib/cortex-agent/quantum-calibration');
        return jsonRes(res, 200, { ok: true, report: q.quantumCalibrationReport() });
      });

      // ── Causal inference: correlation vs causation ──
      server.middlewares.use('/api/cortex/causal', async (req: any, res: any) => {
        if (!setCortexCors(req, res)) return jsonRes(res, 403, { ok: false, error: 'forbidden' });
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        const c = await import('../lib/cortex-agent/causal-inference');
        return jsonRes(res, 200, { ok: true, ...c.causalReport() });
      });

      // ── Self-modification: gated architecture evolution ──
      server.middlewares.use('/api/cortex/self-mod', async (req: any, res: any) => {
        if (!setCortexCors(req, res)) return jsonRes(res, 403, { ok: false, error: 'forbidden' });
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        const sm = await import('../lib/cortex-agent/self-modification');
        if (req.method === 'POST') {
          const body = JSON.parse(await readBody(req) || '{}');
          if (body?.propose) {
            const p = sm.proposeSelfModification(
              String(body.surfaceId || ''), String(body.changeType || ''),
              String(body.description || ''), String(body.patch || ''), String(body.rationale || ''),
            );
            return jsonRes(res, 200, { ok: true, proposal: p });
          }
          if (body?.approve) {
            const p = sm.approveSelfModification(String(body.id || ''), String(body.by || 'user'));
            return jsonRes(res, p ? 200 : 404, { ok: !!p, proposal: p });
          }
          if (body?.apply) {
            const r = sm.applySelfModification(String(body.id || ''));
            return jsonRes(res, r.ok ? 200 : 400, { ...r, ok: r.ok });
          }
          if (body?.rollback) {
            const r = sm.rollbackSelfModification(String(body.id || ''));
            return jsonRes(res, r.ok ? 200 : 400, { ...r, ok: r.ok });
          }
        }
        return jsonRes(res, 200, { ok: true, ...sm.selfModReport() });
      });

      // ── Prospective memory: cue-bound intentions ──
      server.middlewares.use('/api/cortex/prospective', async (req: any, res: any) => {
        if (!setCortexCors(req, res)) return jsonRes(res, 403, { ok: false, error: 'forbidden' });
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        const pm = await import('../lib/cortex-agent/prospective-memory');
        if (req.method === 'POST') {
          const body = JSON.parse(await readBody(req) || '{}');
          if (body?.arm) {
            try {
              const i = pm.armIntention({ kinds: body.kinds, pattern: body.pattern || '' }, body.note || '');
              return jsonRes(res, 200, { ok: true, intention: i });
            } catch (e: any) { return jsonRes(res, 400, { ok: false, error: e.message }); }
          }
          if (body?.cancel) return jsonRes(res, 200, { ok: pm.cancelIntention(body.cancel) });
        }
        return jsonRes(res, 200, { ok: true, armed: pm.listIntentions('armed'), recent: pm.listIntentions().slice(-10) });
      });

      // ── Second-order ToM + binding moment ──
      server.middlewares.use('/api/cortex/binding', async (req: any, res: any) => {
        if (!setCortexCors(req, res)) return jsonRes(res, 403, { ok: false, error: 'forbidden' });
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        const b = await import('../lib/cortex-agent/binding');
        const tom = await import('../lib/cortex-agent/second-order-tom');
        const agentId = new URL(req.url || '', 'http://x').searchParams.get('agent') || 'warden';
        const action = new URL(req.url || '', 'http://x').searchParams.get('action') || 'patrol';
        return jsonRes(res, 200, {
          ok: true,
          moment: b.bindNow(),
          health: b.bindingHealth(),
          secondOrder: tom.socialStrategyCheck(agentId, action),
        });
      });

      // ── Autobiography: the rewritten life story ──
      server.middlewares.use('/api/cortex/autobiography', (req: any, res: any) => {
        if (!setCortexCors(req, res)) return jsonRes(res, 403, { ok: false, error: 'forbidden' });
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        return import('../lib/cortex-agent/autobiography').then((m) =>
          jsonRes(res, 200, { ok: true, autobiography: m.getAutobiography(req.method === 'POST') }));
      });

      // ── Meta-architecture: cognitive plasticity ──
      server.middlewares.use('/api/cortex/meta-architecture', async (req: any, res: any) => {
        if (!setCortexCors(req, res)) return jsonRes(res, 403, { ok: false, error: 'forbidden' });
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        const ma = await import('../lib/cortex-agent/meta-architecture');
        if (req.method === 'POST') {
          const body = JSON.parse(await readBody(req) || '{}');
          if (body?.run) {
            const result = ma.runMetaArchitecture();
            return jsonRes(res, 200, { ok: true, ...result });
          }
          return jsonRes(res, 200, { ok: true, report: ma.metaArchitectureReport() });
        }
        return jsonRes(res, 200, { ok: true, report: ma.metaArchitectureReport() });
      });

      // ── Selfhood: narrative self + metacognition + fleet ToM ──
      server.middlewares.use('/api/cortex/selfhood', (req: any, res: any) => {
        if (!setCortexCors(req, res)) return jsonRes(res, 403, { ok: false, error: 'forbidden' });
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        return jsonRes(res, 200, { ok: true, ...getSelfhood() });
      });

      // ── Fleet sidecar control (/api/cortex/fleet/*) ──
      // Lazy nodes are dark by design (RAM conservation) — this is the
      // wake-on-demand surface: clients warm the voice stack on session
      // start; status reports spawn state for observability.
      server.middlewares.use('/api/cortex/fleet/status', (req: any, res: any) => {
        if (!setCortexCors(req, res)) return jsonRes(res, 403, { ok: false, error: 'forbidden' });
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        return jsonRes(res, 200, { ok: true, sidecars: sidecarStatus() });
      });

      server.middlewares.use('/api/cortex/fleet/warm', async (req: any, res: any) => {
        if (!setCortexCors(req, res)) return jsonRes(res, 403, { ok: false, error: 'forbidden' });
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        try {
          const body = req.method === 'POST' ? JSON.parse(await readBody(req) || '{}') : {};
          const voice = body?.voice === true || body?.profile === 'voice';
          if (voice) warmVoiceStack();
          const named = Array.isArray(body?.nodes) ? body.nodes.map(String).slice(0, 8) : [];
          for (const n of named) warmSidecar(n);
          // Always report current spawn state — warming is async by design.
          return jsonRes(res, 200, { ok: true, warming: voice || named.length > 0, sidecars: sidecarStatus() });
        } catch (e: any) {
          return jsonRes(res, 500, { ok: false, error: String(e?.message || e) });
        }
      });

      // ── Cortex Visualizer Signal Bus Endpoint (/api/cortex/bus/state) ──
      server.middlewares.use('/api/cortex/bus/state', (req: any, res: any) => {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Access-Control-Allow-Origin', '*');
        if (req.method === 'OPTIONS') {
          res.writeHead(204);
          return res.end();
        }
        if (req.method === 'GET') {
          try {
            const statePath = path.join(process.cwd(), '.cortex', 'bus', 'state.json');
            if (fsSync.existsSync(statePath)) {
              const data = fsSync.readFileSync(statePath, 'utf-8');
              return res.end(data);
            }
          } catch { }
          return res.end(JSON.stringify({ state: 'idle', level: 0, text: '', agentName: 'CORTEX' }));
        }
        if (req.method === 'POST') {
          let body = '';
          req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
          req.on('end', () => {
            try {
              const payload = JSON.parse(body || '{}');
              if (payload.state === 'idle') {
                if (payload.missionProgress === undefined || payload.missionProgress >= 0) payload.missionProgress = -1;
                if (payload.missionTitle === undefined) payload.missionTitle = '';
                if (!payload.thought) delete payload.thought;
                if (!payload.tool) delete payload.tool;
                if (!payload.stage) delete payload.stage;
              }
              const busDir = path.join(process.cwd(), '.cortex', 'bus');
              if (!fsSync.existsSync(busDir)) fsSync.mkdirSync(busDir, { recursive: true });
              const statePath = path.join(busDir, 'state.json');
              fsSync.writeFileSync(statePath, JSON.stringify({ ...payload, ts: Date.now() }), 'utf-8');
              res.end(JSON.stringify({ ok: true }));
            } catch (e: any) {
              res.statusCode = 400;
              res.end(JSON.stringify({ error: e.message }));
            }
          });
          return;
        }
        res.statusCode = 405;
        res.end(JSON.stringify({ error: 'Method not allowed' }));
      });
}
