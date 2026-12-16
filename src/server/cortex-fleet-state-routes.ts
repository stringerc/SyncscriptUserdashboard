/**
 * Trust policy + fleet state routes — extracted verbatim from
 * vite.config.ts (ELITE_AUDIT_2026-12 Phase 3): /api/cortex/trust/policy,
 * /api/cortex/agents/state (full fleet snapshot + 24h rollup),
 * /api/cortex/distribution/status. agentCors deferred; missionSourcesSafe
 * + hermesRepCache injected (shared with later routes).
 */
import * as fsSync from 'fs';
import path from 'path';
import { loadMission, verifyOps, goalProgress } from '../lib/cortex-agents/mission';
import { notifyPaceRelevantEvent } from '../lib/cortex-agent/goal-pace-watch';
import { getAgentRuntime } from '../lib/cortex-agents/runtime';
import { resonanceControlStatus } from '../lib/cortex-agents/resonance-controller';
import { registerCortexTraceRoutes } from './cortex-observability-routes';

interface Deps {
  agentCors: (req: any, res: any) => void;
  isAllowedOrigin: (origin: string | undefined, hostHeader: string | undefined) => boolean;
  llmBudget: (req: any, res: any, bucket: string) => boolean;
  aiProviders: any[];
  missionSourcesSafe: () => any;
  getHermesRepCache: () => { at: number; data: unknown };
  setCortexCors: (req: any, res: any) => boolean;
  keyProbeJobs: Map<number, { status: string; at: number; done: number; total: number; error?: string }>;
  runNimKeyProbe: (keyIdx: number) => unknown;
}

export function registerCortexFleetStateRoutes(server: any, deps: Deps): void {
  const { agentCors, isAllowedOrigin, llmBudget, aiProviders, missionSourcesSafe, getHermesRepCache, setCortexCors, keyProbeJobs, runNimKeyProbe } = deps;
  const agentRuntime = getAgentRuntime();
      server.middlewares.use('/api/cortex/trust/policy', (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type',
          });
          return res.end();
        }
        if (req.method !== 'GET') return next();
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify({
          ok: true,
          enabled: process.env.CORTEX_TRUST_ENABLED === '1' || process.env.VITE_CORTEX_TRUST === '1',
          serverEnforced: false,
          note: 'Client-side ledger is authoritative until server policy sync lands (spec 3.6).',
          timestamp: Date.now(),
        }));
      });


      server.middlewares.use('/api/cortex/agents/state', (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'GET') return next();
        agentCors(req, res);
        // Append the forecast ledger tail so clients can render Tier-1 globe
        // markers and Tier-3 notices without a second poll.
        let forecasts: unknown[] = [];
        try {
          const ledger = path.join(process.cwd(), '.cortex-runtime', 'forecasts.jsonl');
          const lines = fsSync.readFileSync(ledger, 'utf8').split('\n').filter(Boolean).slice(-40);
          forecasts = lines.map((l: string) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
        } catch { }
        // Mission-loop summary (CORTEX_MISSION_LOOP_SPEC.md) — goals progress,
        // ops verification counts, running A/B experiments. Read-only here;
        // mutations go through /api/cortex/mission POST actions.
        let mission: unknown = null;
        try {
          const ms = loadMission();
          const msrc = missionSourcesSafe();
          verifyOps(ms, msrc);
          try { notifyPaceRelevantEvent(); } catch {}
          const gp = goalProgress(ms, msrc.archive);
          // Item-level ops detail + today's verified accomplishments — the
          // visualizer's Today's Ops checklist renders THESE, not a static
          // file: done states come from verifyOps evidence checks, and the
          // today feed comes from the task archive / proposals / wishlist.
          const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
          const todayIso = new Date().toISOString().slice(0, 10);
          const opsItems = (ms.opsItems || []).map((o: any) => ({
            id: o.id, label: o.label, done: !!o.done,
            status: o.lastStatus || (o.done ? 'done' : 'pending'),
            goalId: o.goalId || null,
            evidenceType: o.evidence?.type || 'manual',
            verifiedAt: o.verifiedAt || null,
          }));
          const today: any = { tasks: [], proposals: [], wishes: [] };
          const wishlist: any[] = [];
          try {
            const arch = path.join(process.cwd(), '.cortex-runtime', 'task-archive.jsonl');
            const lines = fsSync.readFileSync(arch, 'utf8').split('\n').filter(Boolean).slice(-600);
            for (const l of lines) {
              try {
                const t = JSON.parse(l);
                if (t.status === 'completed' && (t.finishedAt || t.createdAt) >= dayStart.getTime()) {
                  today.tasks.push({ id: t.id, agentId: t.agentId, title: String(t.title || '').slice(0, 90), at: t.finishedAt || t.createdAt });
                }
              } catch { }
            }
            today.tasks = today.tasks.slice(-20).reverse();
          } catch { }
          try {
            const sp = path.join(process.cwd(), '.cortex-runtime', 'strategy-proposals.json');
            const arr = JSON.parse(fsSync.readFileSync(sp, 'utf8'));
            const list = Array.isArray(arr) ? arr : (arr.proposals || []);
            today.proposals = list
              .filter((p: any) => (p.status === 'executed' || p.status === 'approved') && (p.decidedAt || p.createdAt) >= dayStart.getTime())
              .slice(-15).reverse()
              .map((p: any) => ({ id: p.id, title: String(p.title || '').slice(0, 90), agentId: p.agentId, status: p.status, at: p.decidedAt || p.createdAt }));
          } catch { }
          try {
            const wl = path.join(process.cwd(), '.cortex-runtime', 'wishlist.json');
            const doc = JSON.parse(fsSync.readFileSync(wl, 'utf8'));
            for (const w of doc.wishes || []) {
              for (const v of w.verdictLog || []) {
                if (String(v.tsIso || '').slice(0, 10) === todayIso && v.verdict !== 'proposed') {
                  today.wishes.push({ id: w.id, verdict: v.verdict, note: String(v.note || '').slice(0, 90), at: v.tsIso });
                }
              }
            }
            today.wishes = today.wishes.slice(-15).reverse();
            // Full wishlist for the visualizer — every wish with status and
            // acceptance-criteria progress, sorted active-first then newest.
            const statusRank: Record<string, number> = { in_progress: 0, verifying: 1, accepted: 2, proposed: 3, failed: 4, rejected: 5, fulfilled: 6, rejected_fulfilled: 7 };
            wishlist.push(...(doc.wishes || []).map((w: any) => {
              const acs = Array.isArray(w.acceptanceCriteria) ? w.acceptanceCriteria : [];
              return {
                id: w.id,
                statement: String(w.wishStatement || w.title || '').slice(0, 140),
                status: w.status || 'proposed',
                agent: w.assignedAgent || null,
                goal: w.goal || null,
                acMet: acs.filter((a: any) => a && a.met === true).length,
                acTotal: acs.length,
                updatedAt: w.updatedAtIso || w.updatedAt || null,
              };
            }).sort((a: any, b: any) => (statusRank[a.status] ?? 9) - (statusRank[b.status] ?? 9) || String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))));
          } catch { }
          // Resonance control loop — live posture, math advisories, and
          // the recent actuation log so the visualizer can show WHAT she
          // detected and WHAT she did about it.
          let resonance: any = null;
          try {
            const rc = resonanceControlStatus();
            resonance = {
              live: rc.live, summary: rc.summary, ageMs: rc.ageMs,
              tailRisk: rc.tailRisk, noisy: rc.noisy, rigid: rc.rigid,
              capacityStress: rc.capacityStress,
              mathAdvisory: rc.mathAdvisory || null,
              params: rc.params || null,
            };
            try {
              const al = path.join(process.cwd(), '.cortex-runtime', 'resonance', 'actuations.jsonl');
              const lines = fsSync.readFileSync(al, 'utf8').split('\n').filter(Boolean).slice(-400);
              resonance.actuations = lines.slice(-8).reverse().map((l: string) => {
                try {
                  const a = JSON.parse(l);
                  return {
                    ts: a.ts, kind: a.kind || null, arm: a.arm || null,
                    extraDelayMs: a.extraDelayMs ?? a.shadowExtraMs ?? null,
                    reasons: a.reasons || a.shadowReasons || [],
                  };
                } catch { return null; }
              }).filter(Boolean);
            } catch { }
          } catch { }
          mission = {
            resonance,
            goals: gp.filter((g) => g.status === 'active').map((g) => ({ id: g.goalId, title: g.title.slice(0, 80), progress: g.progress, orphaned: g.orphaned })),
            ops: {
              total: ms.opsItems.length,
              done: ms.opsItems.filter((o) => o.done).length,
              stale: ms.opsItems.filter((o) => o.lastStatus === 'stale').length,
              pending: ms.opsItems.filter((o) => !o.done && o.lastStatus !== 'stale').length,
              items: opsItems,
            },
            today,
            wishlist,
            plannedBlocks: ms.blocks.filter((b) => b.status === 'planned').length,
            upcomingBlocks: ms.blocks
              .filter((b) => b.status === 'planned' && b.start > Date.now() - 3_600_000)
              .sort((a, b) => a.start - b.start)
              .slice(0, 12)
              .map((b) => ({ id: b.id, title: b.title, start: b.start, end: b.end, agentId: b.agentId, kind: b.kind, goalId: b.goalId, taskId: b.taskId, ventureId: b.ventureId })),
            experiments: ms.experiments.filter((e) => e.status === 'running').map((e) => ({ id: e.id, routineId: e.routineId, kind: e.kind, variantMin: e.variant.intervalMin })),
          };
        } catch { }
        const snap = agentRuntime.snapshot();
        // Flattened 24h rollup at top level — auditors kept quoting lifetime
        // failure counters (which accumulate old dependency outages) because
        // the honest window was nested under runtime.window24h. This is the
        // "how is the fleet doing right now" line, unmissable.
        const w24 = snap.runtime?.window24h || {};
        let w24Completed = 0, w24Failed = 0;
        const w24Worst: Array<{ agentId: string; failed: number; completed: number; byClass: Record<string, number> }> = [];
        const w24PerAgent: Array<{ agentId: string; completed: number; failed: number; failureRate: number | null }> = [];
        for (const [aid, s] of Object.entries(w24)) {
          w24Completed += s.completed; w24Failed += s.failed;
          const total = s.completed + s.failed;
          w24PerAgent.push({ agentId: aid, completed: s.completed, failed: s.failed, failureRate: total > 0 ? +(s.failed / total).toFixed(3) : null });
          if (s.failed > 0) w24Worst.push({ agentId: aid, ...s });
        }
        w24Worst.sort((a, b) => b.failed - a.failed);
        w24PerAgent.sort((a, b) => (b.failureRate ?? -1) - (a.failureRate ?? -1) || b.failed - a.failed);
        res.end(JSON.stringify({
          ok: true, ...snap, forecasts, mission, hermesReputation: getHermesRepCache().data,
          fleet24h: {
            completed: w24Completed, failed: w24Failed,
            failureRate: (w24Completed + w24Failed) > 0 ? +(w24Failed / (w24Completed + w24Failed)).toFixed(3) : null,
            // Every agent's 24h record — quote THIS for per-agent rates.
            // Lifetime tasksCompleted/tasksFailed on each agent are cumulative
            // history, not current health.
            perAgent: w24PerAgent,
            worst: w24Worst.slice(0, 6),
            note: 'Rolling 24h window over retained tasks — use fleet24h.perAgent for per-agent rates and this rollup for fleet health; lifetime tasksFailed counters are cumulative history, not current health.',
          },
        }));
      });

      // GET /api/cortex/traces + /api/cortex/replay — extracted to
      // src/server/cortex-observability-routes.ts (ELITE_AUDIT_2026-12).
      registerCortexTraceRoutes(server, { agentCors });

      // GET /api/cortex/distribution/status — live revenue-engine state for the
      // pinned dashboard panel: queue depth, recent distributor tasks, launch
      // log tail, and browser-shot freshness.
      server.middlewares.use('/api/cortex/distribution/status', (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'GET') return next();
        agentCors(req, res);
        try {
          const sf = path.join(process.cwd(), 'storefront');
          const readJson = (p: string) => { try { return JSON.parse(fsSync.readFileSync(p, 'utf8')); } catch { return null; } };
          const readTail = (p: string, max = 3000) => { try { return fsSync.readFileSync(p, 'utf8').slice(-max); } catch { return null; } };
          const queue = readJson(path.join(sf, 'distribution-queue.json')) || { items: [] };
          const counts: Record<string, number> = {};
          const typeCounts: Record<string, number> = {};
          for (const i of queue.items || []) {
            counts[i.status] = (counts[i.status] || 0) + 1;
            typeCounts[i.type] = (typeCounts[i.type] || 0) + 1;
          }
          // Attention queue: pending + failed items need Crew eyes — surface
          // them with error context instead of burying them in raw JSON.
          const attention = (queue.items || [])
            .filter((i: any) => i.status === 'pending' || i.status === 'failed')
            .map((i: any) => ({
              id: i.id, type: i.type, status: i.status,
              attempts: i.attempts || 0, createdAt: i.createdAt || null,
              notBefore: i.notBefore || null,
              error: i.error || i.lastError || null,
            }));
          const snap = agentRuntime.snapshot();
          const distributor = snap.agents.find((a: any) => a.id === 'distributor') || null;
          const distTasks = snap.tasks
            .filter((t: any) => t.agentId === 'distributor')
            .slice(0, 12)
            .map((t: any) => ({ id: t.id, kind: t.kind, title: t.title, status: t.status, progress: t.progress, createdAt: t.createdAt, error: t.error }));
          res.end(JSON.stringify({
            ok: true,
            checkedAt: new Date().toISOString(),
            queue: {
              counts, typeCounts, attention,
              recent: (queue.items || []).slice(-8).map((i: any) => ({ id: i.id, type: i.type, status: i.status, notBefore: i.notBefore || null })),
            },
            distributor: distributor ? { status: distributor.status, tasksCompleted: distributor.tasksCompleted, tasksFailed: distributor.tasksFailed } : null,
            tasks: distTasks,
            gumroadState: readJson(path.join(sf, '.gumroad-state.json')),
            omniStagingReport: readJson(path.join(sf, 'dist', 'omni-staging-report.json')),
            launchLogTail: readTail(path.join(sf, 'GUMROAD_LAUNCH_LOG.md')),
            browserShot: readTail(path.join(sf, 'browser', 'latest.txt'), 200),
          }));
        } catch (e: any) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
        }
      });
}
