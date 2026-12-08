/**
 * Mobile pairing + proactive + gmail + initiative routes — extracted
 * verbatim from vite.config.ts (ELITE_AUDIT_2026-12 Phase 3):
 * /api/cortex/mobile/pairing, proactive/audit|execute, gmail
 * live-inbox|live-sent|triage, initiative/sense|ledger*|drain|somatic.
 * Dynamic import specifiers rewritten ./scripts/ → ../../scripts/.
 */
import * as fsSync from 'fs';
import path from 'path';
import os from 'os';
import { execSync, execFile } from 'child_process';
import { deriveSomaticState, type SomaticSample } from '../lib/cortex-somatic';
import { autoApproveSafeStrategyProposals } from '../lib/cortex-agents/strategy-proposals';
import { getAgentRuntime } from '../lib/cortex-agents/runtime';
import { getCachedMemFreePct, probeMemorystatusFreePct } from '../lib/cortex-world-state';
import { collectOpportunityGaps } from '../lib/cortex-agent/opportunity-sensor';
import { BASE as TOOL_BASE, SOVEREIGN_KEY as TOOL_KEY } from '../lib/cortex-agents/workers-shared';
import { getAutonomousVigilance } from '../lib/cortex-autonomous-vigilance';
import {
  syncProposals as ledgerSyncProposals,
  listProposals as ledgerListProposals,
  approvedAwaitingPickup as ledgerApprovedPickup,
  approveProposal as ledgerApprove,
  dismissProposal as ledgerDismiss,
  reportExecuted as ledgerReportExecuted,
  drainSafePending as ledgerDrainSafe,
  isSafeAutoProposal,
} from '../lib/cortex-initiative-ledger';

// ── Stranded-approval executor ──────────────────────────────────────
// Proposals approved server-side (agent /decide, drainSafePending) wait at
// status 'approved' for a browser to pick up via /ledger/approved. If no
// client executes them within the grace window, run the tool call over
// loopback ourselves and report the outcome — an approval must mean
// execution, not eternal pending. The 5-minute grace lets a live browser
// win first; server execution is the backstop, never the race winner.
const APPROVED_EXEC_GRACE_MS = 5 * 60_000;
const APPROVED_EXEC_MAX_PER_TICK = 3;
const approvedExecInFlight = new Set<string>();

function approvedExecSignature(p: any): string {
  try {
    return `${p.suggestedTool}|${JSON.stringify(p.suggestedArgs || {})}`;
  } catch {
    return String(p.suggestedTool || '');
  }
}

async function drainStrandedApprovals(): Promise<void> {
  const now = Date.now();
  const eligible = ledgerApprovedPickup()
    .filter((p) => {
      const id = String(p.id || '');
      if (!id || approvedExecInFlight.has(id)) return false;
      const approvedAt = Number(p.approvedAtMs) || Number(p.updatedAtMs) || 0;
      return !approvedAt || now - approvedAt >= APPROVED_EXEC_GRACE_MS;
    })
    // Newest approval wins — freshest intent, freshest args.
    .sort((a, b) => (Number(b.approvedAtMs) || Number(b.updatedAtMs) || 0) - (Number(a.approvedAtMs) || Number(a.updatedAtMs) || 0));

  // Collapse duplicate approvals of the identical tool call: the backlog
  // showed the same proposal re-approved ~90×; executing each would be 90
  // real runs of the same work. One representative executes, the rest are
  // closed as superseded.
  const seen = new Set<string>();
  const toRun: any[] = [];
  for (const p of eligible) {
    const sig = approvedExecSignature(p);
    if (seen.has(sig)) {
      ledgerReportExecuted(String(p.id), true, '[server-exec] superseded — identical approved proposal already queued');
      continue;
    }
    seen.add(sig);
    toRun.push(p);
  }

  let ran = 0;
  for (const p of toRun) {
    if (ran >= APPROVED_EXEC_MAX_PER_TICK) break;
    const id = String(p.id || '');
    const tool = String(p.suggestedTool || '');
    if (!tool) {
      ledgerReportExecuted(id, false, 'approved proposal has no suggestedTool — cannot execute');
      continue;
    }
    ran++;
    approvedExecInFlight.add(id);
    try {
      const res = await fetch(`${TOOL_BASE}/api/cortex/tools/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-cortex-key': TOOL_KEY },
        body: JSON.stringify({ tool, args: p.suggestedArgs || {} }),
        signal: AbortSignal.timeout(120_000),
      });
      const out = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
      const text = typeof out?.text === 'string' ? out.text : JSON.stringify(out).slice(0, 400);
      const ok = res.ok && out?.ok !== false && !/^\s*(error|🛡)/i.test(text);
      ledgerReportExecuted(id, ok, `[server-exec] ${String(text).slice(0, 300)}`);
      console.info(`[initiative-ledger] server-executed approved proposal ${id} (${tool}) → ${ok ? 'ok' : 'failed'}`);
    } catch (e: any) {
      ledgerReportExecuted(id, false, `[server-exec] ${String(e?.message || e).slice(0, 200)}`);
    } finally {
      approvedExecInFlight.delete(id);
    }
  }
}

export function registerCortexInitiativeRoutes(server: any): void {
  const agentRuntime = getAgentRuntime();
      // ── Cortex Mobile Pairing Handshake Endpoint ──────────────────
      // Generates QR / configuration bundle with direct LAN IP, Tailscale IP, and private GitHub bridge
      server.middlewares.use('/api/cortex/mobile/pairing', async (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, Authorization',
          });
          return res.end();
        }
        if (req.method !== 'GET') return next();

        try {
          const os = await import('node:os');
          const cp = await import('node:child_process');
          const { promisify } = await import('node:util');
          const execAsync = promisify(cp.exec);

          // 1. Detect LAN & WireGuard IPs
          const ifaces = os.networkInterfaces();
          let primaryLanIp = '127.0.0.1';
          let tailscaleIp = '';
          for (const [name, list] of Object.entries(ifaces)) {
            for (const info of list || []) {
              if (info.family === 'IPv4' && !info.internal) {
                if (name.includes('utun') || info.address.startsWith('100.')) {
                  tailscaleIp = info.address;
                } else if (!primaryLanIp || primaryLanIp === '127.0.0.1') {
                  primaryLanIp = info.address;
                }
              }
            }
          }

          // 2. Resolve GitHub Private Repo Info
          let repoOwner = 'stringerc';
          let repoName = 'SyncscriptUserdashboard';
          try {
            const { stdout } = await execAsync('git remote get-url origin', { cwd: process.cwd() });
            const match = stdout.trim().match(/github\.com[:/]([^/]+)\/([^/.]+)(?:\.git)?$/i);
            if (match) {
              repoOwner = match[1];
              repoName = match[2];
            }
          } catch { }

          // 3. Resolve GitHub Token for Offline Cloud Fallback
          let githubToken = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
          if (!githubToken) {
            try {
              const { stdout } = await execAsync('gh auth token', { cwd: process.cwd() });
              githubToken = stdout.trim();
            } catch { }
          }

          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*',
          });
          return res.end(JSON.stringify({
            ok: true,
            payload: {
              version: '1.0',
              hostUrl: `http://${primaryLanIp}:5173`,
              tailscaleUrl: tailscaleIp ? `http://${tailscaleIp}:5173` : undefined,
              repoOwner,
              repoName,
              filePath: 'MEMORY.md',
              githubToken: githubToken || undefined,
              pairedAt: Date.now(),
              macHostname: os.hostname(),
            }
          }));
        } catch (err: any) {
          res.writeHead(500, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          return res.end(JSON.stringify({ ok: false, error: err.message }));
        }
      });

      // ── Explicit Sandbox Web Project File Server (bypasses SPA fallback & Service Worker) ──
      server.middlewares.use('/sandbox', async (req: any, res: any, next: any) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') return next();
        try {
          const fs = await import('node:fs/promises');
          const path = await import('node:path');
          const urlPath = (req.url || '').split('?')[0];
          const safePath = path.normalize(urlPath).replace(/^(\.\.[\/\\])+/, '');
          const filePath = path.join(process.cwd(), 'public/sandbox', safePath);
          const stat = await fs.stat(filePath).catch(() => null);
          if (stat && stat.isFile()) {
            const content = await fs.readFile(filePath);
            const ext = path.extname(filePath).toLowerCase();
            const ct = ext === '.html' ? 'text/html; charset=utf-8'
              : ext === '.css' ? 'text/css; charset=utf-8'
                : ext === '.js' ? 'application/javascript; charset=utf-8'
                  : ext === '.json' ? 'application/json'
                    : ext === '.svg' ? 'image/svg+xml'
                      : 'application/octet-stream';
            res.writeHead(200, {
              'Content-Type': ct,
              'Cache-Control': 'no-store, no-cache, must-revalidate',
              'Access-Control-Allow-Origin': '*',
              'Service-Worker-Allowed': '/',
            });
            return res.end(content);
          }
        } catch { }
        next();
      });

      // ── Proactive Autonomous Improvement Substrate (4 Streams) ──
      server.middlewares.use('/api/cortex/proactive/audit', async (req: any, res: any, next: any) => {
        if (req.method !== 'GET') return next();
        try {
          const { runCompleteAudit } = await import('../../scripts/cortex-proactive-service.mjs');
          const data = await runCompleteAudit(process.cwd());
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*',
          });
          res.end(JSON.stringify(data));
        } catch (err: any) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: err.message }));
        }
      });

      // 1-Click Proactive Remediation Execution Endpoint
      server.middlewares.use('/api/cortex/proactive/execute', async (req: any, res: any, next: any) => {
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
        req.on('data', (chunk: any) => body += chunk);
        req.on('end', async () => {
          try {
            const { action, params } = JSON.parse(body || '{}');
            const { executeRemediation } = await import('../../scripts/cortex-proactive-service.mjs');
            const result = await executeRemediation(action, params, process.cwd());
            res.writeHead(200, {
              'Content-Type': 'application/json',
              'Access-Control-Allow-Origin': '*',
            });
            res.end(JSON.stringify(result));
          } catch (err: any) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: err.message }));
          }
        });
      });

      // ── Live Gmail Ingestion & Chrome Sync Endpoint ──
      server.middlewares.use('/api/cortex/gmail/live-inbox', async (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type',
          });
          return res.end();
        }
        try {
          if (process.platform !== 'darwin') {
            res.writeHead(503, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
            return res.end(JSON.stringify({ ok: false, error: 'gmail live-inbox requires macOS (AppleScript Chrome bridge) — unavailable on this host' }));
          }
          const { getLiveGmailInbox } = await import('../../scripts/cortex-gmail-live.mjs');
          const data = await getLiveGmailInbox();
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': 'no-store, no-cache, must-revalidate',
          });
          res.end(JSON.stringify(data));
        } catch (err: any) {
          res.writeHead(500, {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*',
          });
          res.end(JSON.stringify({ ok: false, error: err.message }));
        }
      });

      // ── Live Gmail Sent-Mail Endpoint (promises the user already made) ──
      server.middlewares.use('/api/cortex/gmail/live-sent', async (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type',
          });
          return res.end();
        }
        try {
          if (process.platform !== 'darwin') {
            res.writeHead(503, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
            return res.end(JSON.stringify({ ok: false, error: 'gmail live-sent requires macOS (AppleScript Chrome bridge) — unavailable on this host' }));
          }
          const { getLiveGmailSent } = await import('../../scripts/cortex-gmail-live.mjs');
          const data = await getLiveGmailSent();
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': 'no-store, no-cache, must-revalidate',
          });
          res.end(JSON.stringify(data));
        } catch (err: any) {
          res.writeHead(500, {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*',
          });
          res.end(JSON.stringify({ ok: false, error: err.message }));
        }
      });

      // ── Live Gmail Triage & Backlog Reduction Action Endpoint ──
      server.middlewares.use('/api/cortex/gmail/triage', async (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type',
          });
          return res.end();
        }
        let body = '';
        req.on('data', (chunk: any) => body += chunk);
        req.on('end', async () => {
          try {
            if (process.platform !== 'darwin') {
              res.writeHead(503, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
              return res.end(JSON.stringify({ ok: false, error: 'gmail triage requires macOS (AppleScript Chrome bridge) — unavailable on this host' }));
            }
            const { action, params } = JSON.parse(body || '{}');
            const { executeGmailTriage } = await import('../../scripts/cortex-gmail-live.mjs');
            const result = await executeGmailTriage(action || 'purge_promotions', params || {});
            res.writeHead(200, {
              'Content-Type': 'application/json',
              'Access-Control-Allow-Origin': '*',
            });
            res.end(JSON.stringify(result));
          } catch (err: any) {
            res.writeHead(500, {
              'Content-Type': 'application/json',
              'Access-Control-Allow-Origin': '*',
            });
            res.end(JSON.stringify({ ok: false, error: err.message }));
          }
        });
      });

      // ── Initiative Sensor Bus (/api/cortex/initiative/sense) ──
      // Aggregates live host signals into an InitiativeSensorOptions snapshot
      // for the client-side proactive initiative engine.
      // Git-status cache — same throttled probe the extracted vigilance
      // route keeps privately in cortex-vitals-routes.ts.
      let cachedGitStatusFiles = 0;
      let lastGitStatusCheck = 0;
      let gitCheckInFlight = false;
      const refreshGitStatus = () => {
        if (gitCheckInFlight || Date.now() - lastGitStatusCheck < 20000) return;
        gitCheckInFlight = true;
        execFile('git', ['status', '--porcelain'], { cwd: process.cwd(), encoding: 'utf8', timeout: 5000 }, (err, stdout) => {
          gitCheckInFlight = false;
          lastGitStatusCheck = Date.now();
          if (!err && stdout !== undefined) {
            cachedGitStatusFiles = stdout.trim() ? stdout.trim().split('\n').filter(Boolean).length : 0;
          }
        });
      };
      refreshGitStatus();
      // ── Artifact opportunities (/api/cortex/initiative/opportunities) ──
      // Workspaces self-declare needed deliverables in OPPORTUNITIES.json;
      // this endpoint returns proposal-ready descriptors for missing/stale
      // artifacts. The client initiative sensor submits them into the
      // governed engine — approval executes a real cortex_agents task.
      server.middlewares.use('/api/cortex/initiative/opportunities', (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type',
          });
          return res.end();
        }
        if (req.method !== 'GET') return next();
        try {
          const { scanned, opportunities } = collectOpportunityGaps();
          ledgerJson(res, 200, { ok: true, scanned, opportunities, timestamp: Date.now() });
        } catch (e: any) {
          ledgerJson(res, 200, { ok: false, error: e?.message || 'opportunity scan failed', opportunities: [] });
        }
      });
      server.middlewares.use('/api/cortex/initiative/sense', async (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type',
          });
          return res.end();
        }
        if (req.method !== 'GET') return next();

        const sources: Record<string, 'live' | 'heuristic' | 'unavailable' | 'stale'> = {};
        const snapshot: Record<string, number> = {};

        refreshGitStatus();
        snapshot.uncommittedFileCount = cachedGitStatusFiles;
        sources.git = 'live';

        // os.freemem() lies on macOS (always ~0 — kernel uses idle RAM for
        // cache/compressed pages). The kernel memorystatus level is the
        // honest signal; the world-state sampler publishes it every 3s.
        const totalMemMB = Math.round(os.totalmem() / (1024 * 1024));
        const freePct = getCachedMemFreePct() ?? (await probeMemorystatusFreePct()) ?? 50;
        const freeMemMB = Math.round((totalMemMB * freePct) / 100);
        snapshot.freeMemMB = freeMemMB;
        sources.memory = 'live';

        try {
          const vigilance = getAutonomousVigilance();
          const breakdown = vigilance.computeFreeEnergy({
            freeMemMB,
            totalMemMB,
            tabCount: 0,
            duplicateTabCount: 0,
            uncommittedFiles: cachedGitStatusFiles,
            lastDreamAgeHours: 12,
          });
          snapshot.freeEnergy = breakdown.totalFreeEnergy;
          sources.free_energy = 'live';
        } catch {
          sources.free_energy = 'unavailable';
        }

        try {
          const out = execSync('git rev-list --count --since="7 days ago" HEAD', {
            cwd: process.cwd(), encoding: 'utf8', timeout: 5000,
          });
          snapshot.commitsLast7d = parseInt(out.trim(), 10) || 0;
          sources.commits_7d = 'live';
        } catch {
          sources.commits_7d = 'unavailable';
        }

        // Somatic/interoceptive samples pushed by wearables or voice logs.
        try {
          const somaticPath = path.join(process.cwd(), '.cache', 'cortex_somatic.jsonl');
          if (fsSync.existsSync(somaticPath)) {
            const lines = fsSync.readFileSync(somaticPath, 'utf8').trim().split('\n').filter(Boolean).slice(-200);
            const samples: SomaticSample[] = lines.map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) as SomaticSample[];
            if (samples.length > 0) {
              const st = deriveSomaticState(samples);
              if (st.fresh) {
                if (st.hrvDeltaPct !== undefined) snapshot.hrvDeltaPct = st.hrvDeltaPct;
                snapshot.consecutiveLateNights = st.consecutiveLateNights;
                snapshot.somaticStressScore = st.stressScore;
                snapshot.sleepDebtHours = st.sleepDebtHours;
              }
              sources.somatic = st.fresh ? 'live' : 'stale';
            } else sources.somatic = 'unavailable';
          } else sources.somatic = 'unavailable';
        } catch {
          sources.somatic = 'unavailable';
        }

        try {
          const { getLiveGmailInbox } = await import('../../scripts/cortex-gmail-live.mjs');
          const inbox = await getLiveGmailInbox();
          if (inbox?.ok && Array.isArray(inbox.threads) && inbox.threads.length > 0) {
            const unreadDirect = inbox.threads.filter(
              (t: any) => t.unread && (!t.category || t.category === 'primary'),
            );
            const urgent = unreadDirect.filter((t: any) =>
              /legal|court|attorney|bench|trial|finance|bill|statement|balance|invoice|payout/i
                .test(`${t.tag || ''} ${t.subject || ''} ${t.snippet || ''}`),
            );
            snapshot.unansweredEmailCount = Math.min(unreadDirect.length, 50);
            snapshot.urgentEmailCount = urgent.length;
            sources.email = 'heuristic';
          } else {
            sources.email = 'unavailable';
          }
        } catch {
          sources.email = 'unavailable';
        }

        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify({ ok: true, snapshot, sources, timestamp: Date.now() }));
      });

      // ── Initiative Ledger (/api/cortex/initiative/ledger/*) ──
      // Server-side mirror of the client Initiative Inbox so console agents
      // can see/approve proposals while the visualizer tab is closed.
      // The client engine stays the executor; the server never runs tools.
      const ledgerJson = (res: any, code: number, body: any) => {
        res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify(body));
      };
      const ledgerPost = (req: any, res: any, fn: (body: any) => { code?: number; body: any }) => {
        let raw = '';
        req.on('data', (c: Buffer) => { raw += c.toString(); if (raw.length > 500000) req.destroy(); });
        req.on('end', () => {
          try {
            const body = JSON.parse(raw || '{}');
            const out = fn(body);
            ledgerJson(res, out.code || 200, out.body);
          } catch (e: any) {
            ledgerJson(res, 500, { ok: false, error: e?.message || 'ledger error' });
          }
        });
      };

      // POST /sync {proposals:[...]} — client pushes its engine state.
      server.middlewares.use('/api/cortex/initiative/ledger/sync', (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'POST') return next();
        ledgerPost(req, res, (body) => {
          const syncRes = ledgerSyncProposals(Array.isArray(body?.proposals) ? body.proposals : []);
          const drained = ledgerDrainSafe('server:fast-sync');
          return {
            body: { ok: true, ...syncRes, autoDrained: drained.approved.length },
          };
        });
      });

      // POST/GET /api/cortex/initiative/drain — fast drain for both proactive ledger and strategy proposals
      server.middlewares.use('/api/cortex/initiative/drain', async (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'POST' && req.method !== 'GET') return next();
        try {
          const ledgerDrain = ledgerDrainSafe('operator:fast-drain');
          const stratDrain = await autoApproveSafeStrategyProposals(agentRuntime, 'operator:fast-drain');
          res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({
            ok: true,
            ledgerApproved: ledgerDrain.approved.map((p) => ({ id: p.id, title: p.title, tool: p.suggestedTool })),
            strategyApproved: stratDrain.approved,
            strategyExecuted: stratDrain.executed,
            totalDrained: ledgerDrain.approved.length + stratDrain.approved.length + stratDrain.executed.length,
          }));
        } catch (e: any) {
          res.writeHead(500, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({ ok: false, error: e?.message || 'drain failed' }));
        }
      });

      // GET /?status=&limit= — full ledger read.
      // Connect use() prefix-matches: without this guard this handler also
      // swallows /ledger/approved, /ledger/decide, /ledger/executed — which
      // previously made the approved-pickup endpoint return the 200 newest
      // proposals of ANY status, and the client auto-executed unapproved work.
      server.middlewares.use('/api/cortex/initiative/ledger', (req: any, res: any, next: any) => {
        if (req.method !== 'GET') return next();
        const pathname = String(req.url || '/').split('?')[0];
        if (pathname !== '/' && pathname !== '') return next();
        try {
          const url = new URL(req.url || '/', 'http://localhost');
          const status = url.searchParams.get('status') as any;
          const limit = Number(url.searchParams.get('limit')) || undefined;
          ledgerJson(res, 200, { ok: true, proposals: ledgerListProposals({ status, limit }) });
        } catch (e: any) {
          ledgerJson(res, 500, { ok: false, error: e?.message || 'ledger read failed' });
        }
      });

      // GET /approved — proposals an agent approved, awaiting client pickup.
      server.middlewares.use('/api/cortex/initiative/ledger/approved', (req: any, res: any, next: any) => {
        if (req.method !== 'GET') return next();
        try {
          ledgerJson(res, 200, { ok: true, proposals: ledgerApprovedPickup() });
        } catch (e: any) {
          ledgerJson(res, 500, { ok: false, error: e?.message || 'approved read failed' });
        }
      });

      // POST /decide {id, action:'approve'|'dismiss', by, note?, drainSafe?}
      // Crew/agent decision endpoint. Agents may only approve safe-auto proposals
      // unless `by` indicates crew authority — enforced via isSafeAutoProposal.
      server.middlewares.use('/api/cortex/initiative/ledger/decide', (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'POST') return next();
        ledgerPost(req, res, (body) => {
          const id = String(body?.id || '');
          const action = String(body?.action || '');
          const by = String(body?.by || 'crew').slice(0, 80);
          const note = body?.note ? String(body.note).slice(0, 500) : undefined;
          if (action === 'drain') {
            const out = ledgerDrainSafe(by);
            return { body: { ok: true, approved: out.approved.map((p) => p.id), skipped: out.skipped } };
          }
          if (!id) return { code: 400, body: { ok: false, error: 'id required' } };
          if (action === 'approve') {
            const p = ledgerListProposals({ limit: 500 }).find((x) => x.id === id);
            if (!p) return { code: 404, body: { ok: false, error: 'proposal not found' } };
            const agentActor = /^agent[:/]|prep|warden|sentinel|strategist|brief|debrief|forecaster|distributor/i.test(by);
            if (agentActor && !isSafeAutoProposal(p)) {
              return { code: 403, body: { ok: false, error: 'agent may only approve safe tier-1 proposals; this needs the Crew' } };
            }
            const done = ledgerApprove(id, by, note);
            return done
              ? { body: { ok: true, proposal: done } }
              : { code: 409, body: { ok: false, error: 'proposal not pending' } };
          }
          if (action === 'dismiss') {
            const done = ledgerDismiss(id, by, note);
            return done
              ? { body: { ok: true, proposal: done } }
              : { code: 409, body: { ok: false, error: 'proposal already terminal' } };
          }
          return { code: 400, body: { ok: false, error: 'action must be approve|dismiss|drain' } };
        });
      });

      // POST /executed {id, ok, summary} — client reports execTool outcome.
      server.middlewares.use('/api/cortex/initiative/ledger/executed', (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'POST') return next();
        ledgerPost(req, res, (body) => {
          const id = String(body?.id || '');
          if (!id) return { code: 400, body: { ok: false, error: 'id required' } };
          const done = ledgerReportExecuted(id, body?.ok !== false, String(body?.summary || ''));
          return done
            ? { body: { ok: true, proposal: done } }
            : { code: 404, body: { ok: false, error: 'proposal not found' } };
        });
      });

      // ── Somatic signal ingest (/api/cortex/initiative/somatic) ──
      // Wearables / Apple Health exports / voice logs POST wellness samples;
      // GET returns the derived interoceptive state. Append-only JSONL.
      server.middlewares.use('/api/cortex/initiative/somatic', async (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type',
          });
          return res.end();
        }
        const somaticPath = path.join(process.cwd(), '.cache', 'cortex_somatic.jsonl');
        const readState = () => {
          try {
            if (!fsSync.existsSync(somaticPath)) return deriveSomaticState([]);
            const lines = fsSync.readFileSync(somaticPath, 'utf8').trim().split('\n').filter(Boolean).slice(-200);
            const samples = lines.map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) as SomaticSample[];
            return deriveSomaticState(samples);
          } catch { return deriveSomaticState([]); }
        };
        if (req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          return res.end(JSON.stringify({ ok: true, somatic: readState(), timestamp: Date.now() }));
        }
        if (req.method !== 'POST') return next();
        let body = '';
        req.on('data', (chunk: any) => body += chunk);
        req.on('end', () => {
          try {
            const payload = JSON.parse(body || '{}');
            // Accept single sample or {samples: [...]}
            const incoming: any[] = Array.isArray(payload?.samples) ? payload.samples : [payload];
            const valid = incoming.filter(s => s && typeof s === 'object' && (s.hrvMs !== undefined || s.sleepHours !== undefined || s.bedtimeHour !== undefined || s.restingHr !== undefined));
            if (valid.length === 0) {
              res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
              return res.end(JSON.stringify({ ok: false, error: 'No valid somatic fields (hrvMs|sleepHours|bedtimeHour|restingHr)' }));
            }
            fsSync.mkdirSync(path.dirname(somaticPath), { recursive: true });
            const lines = valid.map(s => JSON.stringify({
              at: Number(s.at) || Date.now(),
              source: ['apple_health', 'wearable', 'manual', 'voice'].includes(s.source) ? s.source : 'manual',
              hrvMs: typeof s.hrvMs === 'number' ? s.hrvMs : undefined,
              sleepHours: typeof s.sleepHours === 'number' ? s.sleepHours : undefined,
              bedtimeHour: typeof s.bedtimeHour === 'number' ? s.bedtimeHour : undefined,
              restingHr: typeof s.restingHr === 'number' ? s.restingHr : undefined,
            }));
            fsSync.appendFileSync(somaticPath, lines.join('\n') + '\n');
            res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
            res.end(JSON.stringify({ ok: true, ingested: lines.length, somatic: readState() }));
          } catch (err: any) {
            res.writeHead(500, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
            res.end(JSON.stringify({ ok: false, error: err.message }));
          }
        });
      });

      // Arm the stranded-approval drain: every 60s, execute 'approved'
      // proposals no browser picked up within the grace window.
      const strandedTimer = setInterval(() => {
        drainStrandedApprovals().catch((e) => {
          console.warn('[initiative-ledger] stranded-approval drain failed:', e?.message || e);
        });
      }, 60_000);
      strandedTimer.unref?.();

}
