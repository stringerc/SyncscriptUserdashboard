/**
 * Venture + mission routes — extracted verbatim from vite.config.ts
 * (ELITE_AUDIT_2026-12 Phase 3): /api/cortex/ventures/* (plan, assets,
 * tools, update) and /api/cortex/missions + /api/cortex/mission.
 * missionSourcesSafe deferred (defined earlier in configureServer).
 */
import path from 'path';
import * as fsSync from 'fs';
import { execSync } from 'child_process';
import { listStrategyProposals } from '../lib/cortex-agents/strategy-proposals';
import { loadMission, saveMission, upsertGoal, verifyOps, goalProgress, routineYield, suggestCadence, planBlocks, startExperiment, reportExperiments, ventureYieldBreakdown, type OpsItem, type CadenceEntry, type ScheduleBlock } from '../lib/cortex-agents/mission';
import { listVentures, isValidVenture, ventureFromQueueType, updateVenture, listPlanItems, upsertPlanItem, deletePlanItem } from '../lib/cortex-ventures';
import { notifyPaceRelevantEvent } from '../lib/cortex-agent/goal-pace-watch';
import { getAgentRuntime } from '../lib/cortex-agents/runtime';

interface Deps {
  agentCors: (req: any, res: any) => void;
  missionSourcesSafe: () => any;
}

export function registerCortexVentureRoutes(server: any, deps: Deps): void {
  const { agentCors, missionSourcesSafe } = deps;
  const agentRuntime = getAgentRuntime();
      server.middlewares.use('/api/cortex/ventures/plan', async (req: any, res: any, next: any) => {
        agentCors(req, res);
        if (req.method === 'GET') {
          try {
            const url = new URL(req.url || '', 'http://localhost');
            const ventureId = String(url.searchParams.get('venture') || '');
            if (!isValidVenture(ventureId)) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ ok: false, error: 'unknown venture' }));
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, items: listPlanItems(ventureId) }));
          } catch (e: any) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
          }
          return;
        }
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'POST') return next();
        try {
          let body = '';
          for await (const chunk of req) body += chunk;
          const p = JSON.parse(body || '{}');
          if (!isValidVenture(p.ventureId)) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: false, error: 'unknown venture' }));
          }
          if (p.action === 'delete') {
            const ok = deletePlanItem(String(p.ventureId), String(p.id || ''));
            res.writeHead(ok ? 200 : 404, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok, items: listPlanItems(String(p.ventureId)) }));
          }
          if (p.action === 'upsert') {
            const item = upsertPlanItem({
              ventureId: String(p.ventureId),
              id: p.id ? String(p.id) : undefined,
              title: p.title !== undefined ? String(p.title) : undefined,
              kind: p.kind !== undefined ? String(p.kind) : undefined,
              done: p.done !== undefined ? !!p.done : undefined,
              dueDate: p.dueDate !== undefined ? (p.dueDate === null ? null : Number(p.dueDate)) : undefined,
            });
            res.writeHead(item ? 200 : 400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify(item ? { ok: true, item, items: listPlanItems(String(p.ventureId)) } : { ok: false, error: 'invalid item' }));
          }
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'unknown action' }));
        } catch (e: any) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
        }
      });

      // ── Venture assets (/api/cortex/ventures/assets) ──
      // Per-venture file store — agents drop deliverables (images, docs,
      // exports) into .cortex-runtime/venture-assets/<ventureId>/. GET lists,
      // GET ?file= streams a file inline (image preview), POST upload
      // (base64, ≤10MB) or delete. Registered BEFORE /api/cortex/ventures.
      const VENTURE_ASSET_MAX = 10 * 1024 * 1024;
      const assetDir = (vid: string) => path.join(process.cwd(), '.cortex-runtime', 'venture-assets', vid);
      const safeAssetName = (n: string) => String(n || '').replace(/[/\\]/g, '_').replace(/\.\./g, '_').slice(0, 200);
      server.middlewares.use('/api/cortex/ventures/assets', (req: any, res: any, next: any) => {
        agentCors(req, res);
        const url = new URL(req.url || '', 'http://localhost');
        const ventureId = String(url.searchParams.get('venture') || '');
        const fileName = safeAssetName(url.searchParams.get('file') || '');
        // Stream a single file (inline for image preview).
        if (req.method === 'GET' && fileName) {
          try {
            if (!isValidVenture(ventureId)) throw new Error('unknown venture');
            const fp = path.join(assetDir(ventureId), fileName);
            if (!fp.startsWith(assetDir(ventureId)) || !fsSync.existsSync(fp)) throw new Error('not found');
            const ext = path.extname(fileName).toLowerCase();
            const mime: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.pdf': 'application/pdf', '.json': 'application/json', '.md': 'text/markdown', '.txt': 'text/plain', '.csv': 'text/csv', '.zip': 'application/zip' };
            res.writeHead(200, { 'Content-Type': mime[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
            return fsSync.createReadStream(fp).pipe(res);
          } catch (e: any) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
          }
        }
        if (req.method === 'GET') {
          try {
            if (!isValidVenture(ventureId)) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ ok: false, error: 'unknown venture' }));
            }
            const dir = assetDir(ventureId);
            const items = fsSync.existsSync(dir)
              ? fsSync.readdirSync(dir).filter((f: string) => fsSync.statSync(path.join(dir, f)).isFile()).map((f: string) => {
                  const st = fsSync.statSync(path.join(dir, f));
                  return { name: f, size: st.size, mtime: st.mtimeMs };
                }).sort((a: any, b: any) => b.mtime - a.mtime)
              : [];
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: true, items }));
          } catch (e: any) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
          }
        }
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'POST') return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); if (body.length > VENTURE_ASSET_MAX * 1.5) req.destroy(); });
        req.on('end', () => {
          try {
            const p = JSON.parse(body || '{}');
            if (!isValidVenture(p.ventureId)) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ ok: false, error: 'unknown venture' }));
            }
            const dir = assetDir(String(p.ventureId));
            fsSync.mkdirSync(dir, { recursive: true });
            if (p.action === 'delete') {
              const name = safeAssetName(String(p.name || ''));
              const fp = path.join(dir, name);
              if (!fp.startsWith(dir) || !fsSync.existsSync(fp)) throw new Error('not found');
              fsSync.unlinkSync(fp);
              res.writeHead(200, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ ok: true }));
            }
            if (p.action === 'upload') {
              const name = safeAssetName(String(p.name || ''));
              if (!name) throw new Error('name required');
              const b64 = String(p.dataBase64 || '');
              const buf = Buffer.from(b64, 'base64');
              if (!buf.length || buf.length > VENTURE_ASSET_MAX) throw new Error(`file empty or >${VENTURE_ASSET_MAX / 1024 / 1024}MB`);
              fsSync.writeFileSync(path.join(dir, name), buf);
              res.writeHead(200, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ ok: true, name, size: buf.length }));
            }
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'unknown action' }));
          } catch (e: any) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
          }
        });
      });

      // ── Venture tools (/api/cortex/ventures/tools) ──
      // Registry of the cortex-* component repos we are implementing —
      // scans the sibling cortex-repos directory and reports package.json
      // metadata + git remote state so the TOOLS tab shows real progress
      // (implemented / pushed / released) instead of a static list.
      server.middlewares.use('/api/cortex/ventures/tools', (req: any, res: any, next: any) => {
        if (req.method !== 'GET') return next();
        agentCors(req, res);
        try {
          const reposRoot = path.join(process.cwd(), '..', 'cortex-repos');
          const tools: any[] = [];
          if (fsSync.existsSync(reposRoot)) {
            for (const dir of fsSync.readdirSync(reposRoot)) {
              const pkgPath = path.join(reposRoot, dir, 'package.json');
              if (!fsSync.existsSync(pkgPath)) continue;
              let pkg: any = {};
              try { pkg = JSON.parse(fsSync.readFileSync(pkgPath, 'utf8')); } catch { }
              const readmePath = path.join(reposRoot, dir, 'README.md');
              let desc = '';
              try {
                const md = fsSync.readFileSync(readmePath, 'utf8');
                const m = md.match(/^#\s+(.+)$/m);
                desc = m ? m[1].trim() : '';
              } catch { }
              let remote = '';
              try {
                remote = execSync(`git -C "${path.join(reposRoot, dir)}" remote get-url origin 2>/dev/null || true`, { encoding: 'utf8' }).trim();
              } catch { }
              const testDir = path.join(reposRoot, dir, 'test');
              const hasTests = fsSync.existsSync(testDir) && fsSync.readdirSync(testDir).some((f: string) => f.endsWith('.test.ts'));
              tools.push({
                name: dir,
                packageName: pkg.name || dir,
                description: pkg.description || desc,
                version: pkg.version || '0.0.0',
                license: pkg.license || 'UNKNOWN',
                hasTests,
                hasReadme: fsSync.existsSync(readmePath),
                remote: remote || null,
                pushed: !!remote,
              });
            }
          }
          tools.sort((a, b) => a.name.localeCompare(b.name));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true, tools, root: reposRoot }));
        } catch (e: any) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
        }
      });

      // ── Venture registry (/api/cortex/ventures) ──
      // Enterprise console scope dimension. GET returns the registry plus
      // live counts derived from real state — tasks (input.ventureId),
      // goals/ops/blocks, distribution queue (type-prefix derivation),
      // and 7d yield attribution. Untagged work counts under 'cortex'.
      server.middlewares.use('/api/cortex/ventures', (req: any, res: any, next: any) => {
        if (req.method !== 'GET') return next();
        agentCors(req, res);
        try {
          const ventures = listVentures();
          const state = loadMission();
          const src = missionSourcesSafe();
          const yieldByVenture = ventureYieldBreakdown(src.archive);
          // Live task counts — agent runtime snapshot (open tasks only) PLUS
          // the user-task mirror (.cortex-runtime/tasks-snapshot.json), so
          // card numbers match what the console TASKS tab renders.
          const tasks: any[] = agentRuntime.snapshot().tasks as any[];
          const openByVenture: Record<string, number> = {};
          const agentOpenByVenture: Record<string, number> = {};
          const userOpenByVenture: Record<string, number> = {};
          for (const t of tasks) {
            if (t.status === 'completed' || t.status === 'failed' || t.status === 'cancelled') continue;
            const vid = String((t.input as any)?.ventureId || 'cortex');
            openByVenture[vid] = (openByVenture[vid] || 0) + 1;
            agentOpenByVenture[vid] = (agentOpenByVenture[vid] || 0) + 1;
          }
          try {
            const uts = JSON.parse(fsSync.readFileSync(path.join(process.cwd(), '.cortex-runtime', 'tasks-snapshot.json'), 'utf-8'));
            for (const t of (Array.isArray(uts?.tasks) ? uts.tasks : [])) {
              if (t.completed || t.status === 'completed') continue;
              const vid = String(t.ventureId || t.input?.ventureId || 'cortex');
              openByVenture[vid] = (openByVenture[vid] || 0) + 1;
              userOpenByVenture[vid] = (userOpenByVenture[vid] || 0) + 1;
            }
          } catch { /* mirror unreadable — agent counts still honest */ }
          // Distribution queue venture derivation (type prefixes).
          const distCounts: Record<string, { pending: number; done: number; failed: number }> = {};
          try {
            const q = JSON.parse(fsSync.readFileSync(path.join(process.cwd(), 'storefront', 'distribution-queue.json'), 'utf-8'));
            for (const item of (Array.isArray(q) ? q : q.items || [])) {
              const vid = ventureFromQueueType(item?.type);
              const c = distCounts[vid] ??= { pending: 0, done: 0, failed: 0 };
              const st = String(item?.status || '');
              if (st === 'done' || st === 'completed') c.done++;
              else if (st === 'failed' || st === 'error') c.failed++;
              else c.pending++;
            }
          } catch { /* queue unreadable — counts stay empty, honest */ }
          // Pending Crew decisions per venture — proposals carry ventureId
          // when filed from scoped work; unscoped proposals count under cortex.
          const pendingProps = listStrategyProposals('pending');
          const propsByVenture: Record<string, number> = {};
          for (const p of pendingProps) {
            const vid = String((p as any).ventureId || 'cortex');
            propsByVenture[vid] = (propsByVenture[vid] || 0) + 1;
          }
          // Stalled goals per venture — active goals with zero linked work.
          const gp = goalProgress(state, src.archive);
          const goalById = new Map(state.goals.map((g) => [g.id, g]));
          const stalledByVenture: Record<string, number> = {};
          for (const g of gp) {
            if (!g.orphaned && g.progress > 0) continue;
            const full = goalById.get(g.goalId);
            if (!full || full.status !== 'active') continue;
            const vid = String(full.ventureId || 'cortex');
            stalledByVenture[vid] = (stalledByVenture[vid] || 0) + 1;
          }
          // Phase 3 health score — computed only from real signals; a venture
          // with no activity data reports health:null ('no data'), never a
          // fabricated number. Components: 7d yield rate, distribution
          // success, goal progress, open-task flow.
          const healthOf = (v: any) => {
            const y = v.yield7d || { runs: 0, completions: 0 };
            const d = v.distribution || { pending: 0, done: 0, failed: 0 };
            const reasons: string[] = [];
            const parts: { w: number; v: number }[] = [];
            if (y.runs > 0) {
              const rate = y.completions / y.runs;
              parts.push({ w: 40, v: rate * 40 });
              reasons.push(`yield ${(rate * 100).toFixed(0)}% over ${y.runs} runs`);
            }
            const distTotal = d.done + d.failed + d.pending;
            if (distTotal > 0) {
              const dh = d.done / distTotal;
              parts.push({ w: 30, v: dh * 30 });
              if (d.failed > 0) reasons.push(`${d.failed} failed distribution items`);
            }
            if (v.goals > 0) {
              const stalled = stalledByVenture[v.id] || 0;
              const gh = stalled === 0 ? 1 : Math.max(0, 1 - stalled / v.goals);
              parts.push({ w: 20, v: gh * 20 });
              if (stalled > 0) reasons.push(`${stalled} stalled goal(s)`);
            }
            if (y.runs > 0 || distTotal > 0 || v.goals > 0 || v.openTasks > 0) {
              parts.push({ w: 10, v: v.openTasks === 0 ? 10 : 10 * Math.min(1, (y.runs / 7) / Math.max(1, v.openTasks)) });
            }
            if (!parts.length) return { score: null, band: 'no-data', reasons: ['no activity data yet'] };
            const wsum = parts.reduce((a, p) => a + p.w, 0);
            const score = Math.round(parts.reduce((a, p) => a + p.v, 0) / wsum * 100);
            const band = score >= 70 ? 'nominal' : score >= 40 ? 'degraded' : 'critical';
            return { score, band, reasons };
          };
          // OMNI outbound cadence — real posting windows from the storefront
          // catalog so the mission calendar can render scheduled drops.
          let omniPostingWindows: any = null;
          try {
            const cat = JSON.parse(fsSync.readFileSync(path.join(process.cwd(), 'storefront', 'products', 'catalog-v2.json'), 'utf-8'));
            omniPostingWindows = cat?.postingWindows || null;
          } catch { /* catalog unreadable — venture reports no windows, honest */ }
          const cards = ventures.map((v) => {
            const card = {
              ...v,
              postingWindows: v.id === 'omni' ? omniPostingWindows : undefined,
              goals: state.goals.filter((g) => (g.ventureId || 'cortex') === v.id).length,
              opsItems: state.opsItems.filter((o) => (o.ventureId || 'cortex') === v.id).length,
              openBlocks: state.blocks.filter((b) => (b.ventureId || 'cortex') === v.id && b.status === 'planned').length,
              openTasks: openByVenture[v.id] || 0,
              openAgentTasks: agentOpenByVenture[v.id] || 0,
              openUserTasks: userOpenByVenture[v.id] || 0,
              pendingProposals: propsByVenture[v.id] || 0,
              stalledGoals: stalledByVenture[v.id] || 0,
              yield7d: yieldByVenture[v.id] || { runs: 0, completions: 0, agents: {} },
              distribution: distCounts[v.id] || { pending: 0, done: 0, failed: 0 },
            };
            const health = healthOf(card);
            // Attention rank: pending Crew decisions weigh heaviest, then
            // failures/stalls, then raw backlog. Spec: sort by attention.
            const d = card.distribution;
            const attention = card.pendingProposals * 3 + d.failed * 2 + card.stalledGoals * 2 + card.openTasks + d.pending;
            return { ...card, health, attention };
          }).sort((a, b) => b.attention - a.attention || a.id.localeCompare(b.id));
          // Untagged-but-real ventures in yield data that aren't registered
          // still surface — nothing silently dropped.
          const unregistered = Object.keys(yieldByVenture).filter((id) => !ventures.some((v) => v.id === id));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, ventures: cards, unregisteredYield: unregistered }));
        } catch (e: any) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
        }
      });

      // POST /api/cortex/ventures/update — governance writes: pause/resume
      // (kill switch), schedule cadence, daily cycle budget.
      server.middlewares.use('/api/cortex/ventures/update', async (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'POST') return next();
        agentCors(req, res);
        try {
          let body = '';
          for await (const chunk of req) body += chunk;
          const { id, paused, scheduleMinutes, budgetPerDay, taskBudgetPerDay, status } = JSON.parse(body || '{}');
          if (!isValidVenture(id)) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: false, error: 'unknown venture' }));
          }
          const v = updateVenture(id, { paused, scheduleMinutes, budgetPerDay, taskBudgetPerDay, status });
          res.writeHead(v ? 200 : 400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(v ? { ok: true, venture: v } : { ok: false, error: 'invalid patch' }));
        } catch (e: any) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
        }
      });

      // ── Mission log (/api/cortex/missions) ──
      // Read-only feed of deep-work missions the client-side
      // CortexMissionEngine persists to .cortex/missions/*.json via the
      // write_file host tool. Powers the MISSION LOG panel in
      // CortexFoundryNav — the drawer on /cortex/chat only auto-opens,
      // this makes the log reachable from the Foundry menu.
      server.middlewares.use('/api/cortex/missions', (req: any, res: any, next: any) => {
        if (req.method !== 'GET') return next();
        agentCors(req, res);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        try {
          const dir = path.join(process.cwd(), '.cortex', 'missions');
          const files = fsSync.readdirSync(dir).filter((f: string) => f.endsWith('.json'));
          const missions = files
            .map((f: string) => {
              try {
                const m = JSON.parse(fsSync.readFileSync(path.join(dir, f), 'utf8'));
                return {
                  id: m.id, title: m.title, objective: m.objective,
                  status: m.status, overallProgress: m.overallProgress,
                  riskClass: m.riskClass,
                  createdAt: m.createdAt, updatedAt: m.updatedAt,
                  milestones: Array.isArray(m.milestones) ? m.milestones.length : 0,
                  steps: Array.isArray(m.executionTrace) ? m.executionTrace.length : 0,
                  resultSummary: m.resultSummary || '',
                  reportPath: m.reportPath || '',
                };
              } catch { return null; }
            })
            .filter(Boolean)
            .sort((a: any, b: any) => (b.updatedAt || 0) - (a.updatedAt || 0))
            .slice(0, 50);
          res.end(JSON.stringify({ ok: true, missions }));
        } catch (e: any) {
          res.end(JSON.stringify({ ok: true, missions: [], error: String(e?.message || e) }));
        }
      });

      // ── Mission loop (/api/cortex/mission/*) ──
      // Goals → tasks → calendar → agents → evidence. See CORTEX_MISSION_LOOP_SPEC.md.
      // GET  ?action=state|cadence  → verified state / cadence report
      // POST {action: upsert_goal|upsert_ops|set_prefs|verify_ops|plan_blocks|cadence_apply, ...}
      server.middlewares.use('/api/cortex/mission', (req: any, res: any, next: any) => {
        const send = (code: number, body: any) => {
          agentCors(req, res);
          res.writeHead(code, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(body));
        };
        const missionSources = missionSourcesSafe;
        const cadenceReport = (state: any, apply: boolean) => {
          const src = missionSources();
          const yields = routineYield(src.archive, src.now - 7 * 86_400_000);
          const routines = agentRuntime.listRoutines();
          // Rebuild cadence entries from live routines.
          const byId = new Map<string, CadenceEntry>(state.cadence.map((c: CadenceEntry) => [c.routineId, c]));
          const suggestions: any[] = [];
          const applied: any[] = [];
          const proposals: any[] = [];
          for (const r of routines) {
            let entry = byId.get(r.id);
            if (!entry) {
              entry = { routineId: r.id, agentId: r.agentId, kind: r.kind, intervalMin: r.everyMinutes, baseMin: r.everyMinutes, runs: 0, completions: 0, adjustments: [] };
              byId.set(r.id, entry);
            }
            entry.intervalMin = r.everyMinutes;
            const y = yields.get(r.id) ?? { runs: 0, completions: 0 };
            entry.runs = y.runs; entry.completions = y.completions;
            const s = suggestCadence(entry, y);
            if (!s) continue;
            suggestions.push(s);
            if (apply && s.autoApply) {
              const res = agentRuntime.updateRoutine(r.id, { everyMinutes: s.toMin });
              if (res.ok) {
                entry.intervalMin = s.toMin;
                entry.adjustments.push({ at: src.now, from: s.fromMin, to: s.toMin, reason: s.reason });
                applied.push({ routineId: r.id, from: s.fromMin, to: s.toMin });
              }
            } else if (apply && !s.autoApply) {
              // Out-of-bounds suggestions never auto-apply — reported for
              // Crew review instead of silently tuning past guardrails.
              proposals.push({ routineId: r.id, held: true, reason: s.reason, from: s.fromMin, to: s.toMin });
            }
          }
          state.cadence = [...byId.values()];
          return { suggestions, applied, proposals };
        };

        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method === 'GET') {
          const action = new URL(req.url || '/', 'http://localhost').searchParams.get('action') || 'state';
          try {
            const state = loadMission();
            const src = missionSources();
            verifyOps(state, src);
            try { notifyPaceRelevantEvent(); } catch {}
            if (action === 'cadence') {
              const report = cadenceReport(state, false);
              saveMission(state);
              return send(200, { ok: true, cadence: state.cadence, ...report });
            }
            saveMission(state);
            return send(200, {
              ok: true,
              goals: state.goals,
              opsItems: state.opsItems,
              blocks: state.blocks.filter((b) => b.status !== 'done' || Date.now() - b.end < 7 * 86_400_000).slice(-100),
              prefs: state.prefs,
              goalProgress: goalProgress(state, src.archive),
              cadence: state.cadence,
              updatedAt: state.updatedAt,
            });
          } catch (e: any) {
            return send(500, { ok: false, error: String(e?.message || e) });
          }
        }
        if (req.method !== 'POST') return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const p = JSON.parse(body || '{}');
            const state = loadMission();
            const src = missionSources();
            switch (String(p.action || '')) {
              case 'upsert_goal': {
                if (!p.title) return send(400, { ok: false, error: 'title required' });
                if (p.ventureId && !isValidVenture(String(p.ventureId))) return send(400, { ok: false, error: `unknown venture: ${String(p.ventureId).slice(0, 40)}` });
                const g = upsertGoal(state, {
                  id: p.id, title: String(p.title), description: p.description,
                  horizon: p.horizon, targetDate: p.targetDate, status: p.status,
                  ventureId: p.ventureId ? String(p.ventureId) : undefined,
                  taskIds: Array.isArray(p.taskIds) ? p.taskIds.map(String) : undefined,
                });
                break;
              }
              case 'upsert_ops': {
                if (p.ventureId && !isValidVenture(String(p.ventureId))) return send(400, { ok: false, error: `unknown venture: ${String(p.ventureId).slice(0, 40)}` });
                const item: OpsItem = {
                  id: String(p.id || `ops-${Date.now().toString(36)}`),
                  label: String(p.label || ''),
                  evidence: p.evidence || { type: 'manual' },
                  done: false,
                  staleAfterDays: p.staleAfterDays,
                  ventureId: p.ventureId ? String(p.ventureId) : undefined,
                  goalId: p.goalId ? String(p.goalId).slice(0, 60) : undefined,
                  createdAt: Date.now(),
                };
                if (!item.label) return send(400, { ok: false, error: 'label required' });
                state.opsItems = state.opsItems.filter((o) => o.id !== item.id);
                state.opsItems.push(item);
                break;
              }
              case 'ops_done': {
                // Crew manually checks a manual-evidence item — the only
                // legitimate hand-set done in the system.
                const it = state.opsItems.find((o) => o.id === p.id);
                if (!it) return send(404, { ok: false, error: 'unknown ops item' });
                it.done = !!p.done;
                it.verifiedAt = Date.now();
                it.lastStatus = it.done ? 'done' : 'pending';
                break;
              }
              case 'set_prefs': {
                state.prefs = { ...state.prefs, ...p.prefs };
                break;
              }
              case 'verify_ops': {
                verifyOps(state, src);
                try { notifyPaceRelevantEvent(); } catch {}
            try { notifyPaceRelevantEvent(); } catch {}
                break;
              }
              case 'upsert_block': {
                // Crew-scheduled mission block — explicit start/end, unlike
                // plan_blocks which auto-finds free slots. Powers the
                // venture console's NEW MISSION form.
                const title = String(p.title || '').trim().slice(0, 200);
                const start = Number(p.start);
                if (!title || !Number.isFinite(start)) return send(400, { ok: false, error: 'title and start required' });
                if (p.ventureId && !isValidVenture(String(p.ventureId))) return send(400, { ok: false, error: `unknown venture: ${String(p.ventureId).slice(0, 40)}` });
                const durMin = Number(p.durMin) > 0 ? Number(p.durMin) : (Number(p.end) > start ? (Number(p.end) - start) / 60_000 : 60);
                const block: ScheduleBlock = {
                  id: `blk-manual-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
                  title,
                  agentId: p.agentId ? String(p.agentId).slice(0, 60) : undefined,
                  kind: p.kind ? String(p.kind).slice(0, 40) : 'mission',
                  goalId: p.goalId ? String(p.goalId).slice(0, 60) : undefined,
                  taskId: p.taskId ? String(p.taskId).slice(0, 60) : undefined,
                  ventureId: p.ventureId ? String(p.ventureId) : undefined,
                  start,
                  end: Number(p.end) > start ? Number(p.end) : start + durMin * 60_000,
                  status: 'planned',
                  reason: 'manual — crew scheduled via venture console',
                  createdAt: Date.now(),
                };
                state.blocks.push(block);
                break;
              }
              case 'plan_blocks': {
                const items = Array.isArray(p.items) ? p.items : [];
                const badVenture = items.find((i: any) => i?.ventureId && !isValidVenture(String(i.ventureId)));
                if (badVenture) return send(400, { ok: false, error: `unknown venture: ${String(badVenture.ventureId).slice(0, 40)}` });
                const busy = [
                  ...src.calendarEvents.map((e: any) => ({ start: Number(e.start), end: Number(e.end) || Number(e.start) + 3_600_000 })),
                  ...state.blocks.filter((b) => b.status === 'planned').map((b) => ({ start: b.start, end: b.end })),
                ];
                const created = planBlocks(state, items, busy, src.now);
                saveMission(state);
                return send(200, { ok: true, created, blocks: state.blocks.slice(-50) });
              }
              case 'cadence_apply': {
                const report = cadenceReport(state, true);
                saveMission(state);
                return send(200, { ok: true, ...report, cadence: state.cadence });
              }
              case 'experiment_start': {
                // Before/after A/B on one routine's cadence. Applies the
                // variant interval immediately, then measures yield after
                // >=8 post-change runs (spec §3).
                const routineId = String(p.routineId || '');
                const variantMin = Number(p.variantMin);
                const routine = agentRuntime.listRoutines().find((r: any) => r.id === routineId);
                if (!routine) return send(404, { ok: false, error: 'unknown routine' });
                const res = startExperiment(state, routine, variantMin, src.archive, src.now);
                if (!res.ok) return send(400, { ok: false, error: res.reason });
                const applied = agentRuntime.updateRoutine(routineId, { everyMinutes: variantMin });
                if (!applied.ok) return send(500, { ok: false, error: `experiment recorded but interval update failed: ${applied.reason}` });
                break;
              }
              case 'experiment_report': {
                const reports = reportExperiments(state, src.archive, src.now);
                saveMission(state);
                return send(200, { ok: true, experiments: state.experiments, reports });
              }
              case 'experiment_conclude': {
                // Apply a concluded verdict: keep → no-op (variant already live),
                // revert → restore baseline interval.
                const exp = state.experiments.find((e: any) => e.id === p.id);
                if (!exp) return send(404, { ok: false, error: 'unknown experiment' });
                if (exp.status !== 'concluded') return send(400, { ok: false, error: 'experiment still running' });
                if (exp.verdict === 'revert') {
                  const r = agentRuntime.updateRoutine(exp.routineId, { everyMinutes: exp.baseline.intervalMin });
                  if (!r.ok) return send(500, { ok: false, error: `revert failed: ${r.reason}` });
                }
                break;
              }
              case 'dispatch_due_blocks': {
                // Calendar → agents: planned blocks whose start has arrived
                // (15m grace for scheduler jitter) become real agent tasks.
                const grace = 15 * 60_000;
                const due = state.blocks.filter((b) => b.status === 'planned' && b.start <= src.now + grace);
                const dispatched: any[] = [];
                const failed: any[] = [];
                for (const b of due) {
                  // user_task blocks are Crew-facing plan mirrors — their
                  // window arriving consumes the slot, no agent dispatch.
                  if (b.kind === 'user_task') { b.status = 'done'; continue; }
                  const agentId = (b.agentId || 'builder') as any;
                  const kind = b.kind || 'orchestrate';
                  const res = agentRuntime.submitTask(agentId, kind, b.title, {
                    blockId: b.id, goalId: b.goalId, missionBlock: true,
                    ventureId: b.ventureId,
                    // Manual mission blocks carry their intent in the title —
                    // workers like builder require input.instruction.
                    instruction: b.title,
                  });
                  if (res.ok) { b.status = 'dispatched'; dispatched.push({ blockId: b.id, taskId: res.task?.id }); }
                  else { failed.push({ blockId: b.id, error: res.error }); }
                }
                saveMission(state);
                return send(200, { ok: true, dispatched, failed, remaining: state.blocks.filter((b) => b.status === 'planned').length });
              }
              default:
                return send(400, { ok: false, error: `unknown action '${p.action}'` });
            }
            verifyOps(state, src);
            try { notifyPaceRelevantEvent(); } catch {}
            saveMission(state);
            return send(200, { ok: true, state: { goals: state.goals, opsItems: state.opsItems, blocks: state.blocks.slice(-50), cadence: state.cadence, goalProgress: goalProgress(state, src.archive) } });
          } catch (e: any) {
            return send(500, { ok: false, error: String(e?.message || e) });
          }
        });
      });
}
