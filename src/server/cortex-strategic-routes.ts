/**
 * Strategic routes — extracted verbatim from vite.config.ts
 * (ELITE_AUDIT_2026-12 Phase 3): strategic review, dashboard,
 * forecast simulator. Deps: CORS + JSON helpers only; lib calls are
 * dynamic imports inside the handlers (unchanged).
 */
import path from 'path';
import { jsonRes } from './cortex-http';

interface Deps {
  setCortexCors: (req: any, res: any) => boolean;
}

export function registerCortexStrategicRoutes(server: any, deps: Deps): void {
  const { setCortexCors } = deps;
  const jsonResLocal = jsonRes;
      // ── Strategic review on demand ──
      // POST /api/cortex/strategic/review → run the weekly ritual now.
      // GET → last run state. The 6-day cadence lives in self-regulation.
      server.middlewares.use('/api/cortex/strategic/review', async (req: any, res: any) => {
        if (!setCortexCors(req, res)) return jsonRes(res, 403, { ok: false, error: 'forbidden' });
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        try {
          const { runStrategicReview, strategicReviewDue } = await import('../lib/cortex-agent/strategic-review');
          if (req.method === 'GET') {
            const fsSync2 = await import('node:fs');
            let state: any = {};
            try { state = JSON.parse(fsSync2.readFileSync(path.join(process.cwd(), '.cortex-runtime', 'strategic-review.json'), 'utf8')); } catch {}
            return jsonRes(res, 200, { ok: true, due: strategicReviewDue(), state });
          }
          if (req.method === 'POST') {
            const port = process.env.PORT ? parseInt(process.env.PORT, 10) : 5173;
            const result = await runStrategicReview(port);
            return jsonRes(res, result.ok ? 200 : 500, result);
          }
          return jsonRes(res, 405, { ok: false, error: 'method not allowed' });
        } catch (e: any) {
          return jsonRes(res, 500, { ok: false, error: String(e?.message || e) });
        }
      });

      // ── Strategic dashboard (live Strategic Review surface) ──
      // GET /api/cortex/strategic/dashboard → per-goal health: status,
      // 30-day effort trend, drift findings, pre-mortems, verification
      // outcomes, corrective/escalation proposals. Read-only assembly
      // from the same records the drift watch writes.
      server.middlewares.use('/api/cortex/strategic/dashboard', async (req: any, res: any) => {
        if (!setCortexCors(req, res)) return jsonRes(res, 403, { ok: false, error: 'forbidden' });
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        if (req.method !== 'GET') return jsonRes(res, 405, { ok: false, error: 'method not allowed' });
        try {
          const { getStrategicDashboard } = await import('../lib/cortex-agent/strategic-dashboard');
          return jsonRes(res, 200, { ok: true, ...getStrategicDashboard() });
        } catch (e: any) {
          return jsonRes(res, 500, { ok: false, error: String(e?.message || e) });
        }
      });

      // ── Forecast what-if simulator ──
      // POST /api/cortex/strategic/forecast-simulate {goalId, weeklyRate?,
      // descopeOps?, sprintBoostWeekly?, sprintWeeks?} → recomputed
      // probability + projected finish under lever overrides. Same model
      // as the dashboard forecast — the decision cockpit math.
      server.middlewares.use('/api/cortex/strategic/forecast-simulate', async (req: any, res: any) => {
        if (!setCortexCors(req, res)) return jsonRes(res, 403, { ok: false, error: 'forbidden' });
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        if (req.method !== 'POST') return jsonRes(res, 405, { ok: false, error: 'method not allowed' });
        try {
          let body = '';
          req.on('data', (c: Buffer) => { body += c.toString(); if (body.length > 8192) req.destroy(); });
          await new Promise<void>((resolve) => req.on('end', () => resolve()));
          const parsed = JSON.parse(body || '{}');
          const { simulateGoalForecast } = await import('../lib/cortex-agent/goal-forecast');
          const result = simulateGoalForecast(String(parsed.goalId || ''), {
            weeklyRate: Number.isFinite(Number(parsed.weeklyRate)) ? Number(parsed.weeklyRate) : undefined,
            descopeOps: Number.isFinite(Number(parsed.descopeOps)) ? Number(parsed.descopeOps) : undefined,
            sprintBoostWeekly: Number.isFinite(Number(parsed.sprintBoostWeekly)) ? Number(parsed.sprintBoostWeekly) : undefined,
            sprintWeeks: Number.isFinite(Number(parsed.sprintWeeks)) ? Number(parsed.sprintWeeks) : undefined,
          });
          return jsonRes(res, result ? 200 : 404, { ok: !!result, forecast: result });
        } catch (e: any) {
          return jsonRes(res, 500, { ok: false, error: String(e?.message || e) });
        }
      });

      // ── Execution coach verdicts (Foundry COACH panel) ──
      // GET /api/cortex/coach/verdicts → recent pre-dispatch coaching
      // verdicts + recipient profiles. Read-only assembly from
      // .cortex-runtime/execution-coach.jsonl + recipient-graph.json.
      server.middlewares.use('/api/cortex/coach/verdicts', async (req: any, res: any) => {
        if (!setCortexCors(req, res)) return jsonRes(res, 403, { ok: false, error: 'forbidden' });
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        if (req.method !== 'GET') return jsonRes(res, 405, { ok: false, error: 'method not allowed' });
        try {
          const { recentCoachVerdicts, coachCalibrationReport } = await import('../lib/cortex-agents/execution-coach');
          const { listRecipients } = await import('../lib/cortex-agents/recipient-graph');
          return jsonRes(res, 200, { ok: true, verdicts: recentCoachVerdicts(50), recipients: listRecipients(50), calibration: coachCalibrationReport() });
        } catch (e: any) {
          return jsonRes(res, 500, { ok: false, error: String(e?.message || e) });
        }
      });

}
