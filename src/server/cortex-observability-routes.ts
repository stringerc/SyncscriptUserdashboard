/**
 * Cortex observability routes — extracted verbatim from vite.config.ts
 * (ELITE_AUDIT_2026-12 Phase 3):
 *   /api/cortex/processes  — process-watch snapshot
 *   /api/cortex/traces     — LLM call trace tail
 *   /api/cortex/replay     — normalized event-log tail
 *
 * Register at the SAME positions the inline routes occupied — middleware
 * order is load-bearing (edge gate runs earlier in configureServer).
 */
import * as fsSync from 'fs';
import path from 'path';
import { processWatchStatus, getTopMemoryProcesses } from '../lib/cortex-agent/process-watch';
import { queryFleetTraces } from '../lib/cortex-agent/fleet-trace';
import { addWish, getWishlistSummary, loadWishlist, renderWishlistMarkdown, updateWish } from '../lib/cortex-agent/wishlist-ledger';
import { DEFAULT_CUSTODY_WORKSPACE, DEFAULT_HEARING_DATE_ISO, hearingDateSlug, synthesizeCustodyTrialBrief } from '../lib/cortex-agents/custody-synthesizer';
import { generateExhibitPacket } from '../lib/cortex-agents/exhibit-packet';
import { LLM_TRACES_FILE } from './llm-provider-trace';
import { inspectRuntimeWiring, kickstartLaunchAgent, pingAndTestHermes, setRuntimeWiring, unsetRuntimeWiring } from '../lib/cortex-agent/runtime-wiring';
import { getFormalMathStatus } from '../lib/cortex-agent/formal-math';

interface Deps {
  agentCors: (req: any, res: any) => void;
}

export function registerCortexProcessRoutes(server: any, deps: Deps): void {
  // ── /api/cortex/processes — process-watch snapshot for debugging ──
  server.middlewares.use('/api/cortex/processes', (req: any, res: any) => {
    deps.agentCors(req, res);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({
      ok: true,
      status: processWatchStatus(),
      top: getTopMemoryProcesses(10),
    }));
  });
}

export function registerCortexTraceRoutes(server: any, deps: Deps): void {
  // GET /api/cortex/traces — LLM call trace tail (read-only observability).
  // One record per outbound provider completion attempt; ?sessionId=
  // filters on the correlation id stamped by the call sites.
  server.middlewares.use('/api/cortex/traces', (req: any, res: any, next: any) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
      return res.end();
    }
    if (req.method !== 'GET') return next();
    deps.agentCors(req, res);
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const sessionId = url.searchParams.get('sessionId') || undefined;
      const file = LLM_TRACES_FILE();
      let traces: any[] = [];
      if (fsSync.existsSync(file)) {
        const lines = fsSync.readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-400);
        for (const l of lines) { try { traces.push(JSON.parse(l)); } catch { } }
        traces.reverse(); // newest first
      }
      const filtered = sessionId ? traces.filter((t) => t.sessionId === sessionId) : traces;
      res.end(JSON.stringify({ ok: true, traces: filtered.slice(0, 200), count: filtered.length }));
    } catch (e: any) {
      res.writeHead(500);
      res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
    }
  });

  // GET /api/cortex/replay?since=<ms>&limit=<n> — normalized event-log
  // tail for debugging/replay. Read-only; limit defaults to 200, capped
  // at 500. `since` is a millisecond timestamp compared against each
  // event's `at` field. Missing log dir → { ok: true, events: [] }.
  server.middlewares.use('/api/cortex/replay', (req: any, res: any, next: any) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
      return res.end();
    }
    if (req.method !== 'GET') return next();
    deps.agentCors(req, res);
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const sinceRaw = Number(url.searchParams.get('since'));
      const sinceMs = Number.isFinite(sinceRaw) && sinceRaw > 0 ? sinceRaw : undefined;
      const limit = Math.min(Math.max(1, Number(url.searchParams.get('limit')) || 200), 500);
      const normalizeEvent = (ev: any) => ({
        seq: typeof ev.seq === 'number' ? ev.seq : undefined,
        ts: typeof ev.at === 'number' ? ev.at : undefined,
        type: String(ev.type || 'unknown'),
        agentId: ev.agentId || ev.task?.agentId || ev.from || undefined,
        taskId: ev.taskId || ev.task?.id || undefined,
        summary: (() => {
          try {
            const t = ev.task || {};
            const m = ev.model || {};
            const head = String(t.title || m.id || ev.message || ev.reason || ev.status || ev.type || 'event');
            const tail = [t.status && `task:${t.status}`, m.status && `model:${m.status}`, ev.from && ev.to ? `${ev.from}>${ev.to}` : '']
              .filter(Boolean).join(' ');
            return `${head}${tail ? ` — ${tail}` : ''}`.slice(0, 200);
          } catch { return String(ev?.type || 'event'); }
        })(),
      });
      // Tail-read the newest log file(s) backwards so a `since` cutoff or
      // the limit cap never forces a full 50MB+ scan per request.
      const events: any[] = [];
      const logDir = path.join(process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime'), 'eventlog');
      if (fsSync.existsSync(logDir)) {
        const files = fsSync.readdirSync(logDir)
          .filter((f: string) => f.startsWith('events-') && f.endsWith('.jsonl'))
          .sort()
          .reverse();
        const MAX_TAIL_BYTES = 4 * 1024 * 1024;
        for (const file of files) {
          if (events.length >= limit) break;
          const full = path.join(logDir, file);
          let lines: string[] = [];
          try {
            const size = fsSync.statSync(full).size;
            if (size <= MAX_TAIL_BYTES) {
              lines = fsSync.readFileSync(full, 'utf8').split('\n');
            } else {
              const fd = fsSync.openSync(full, 'r');
              try {
                const buf = Buffer.alloc(MAX_TAIL_BYTES);
                fsSync.readSync(fd, buf, 0, MAX_TAIL_BYTES, size - MAX_TAIL_BYTES);
                lines = buf.toString('utf8').split('\n').slice(1); // drop partial first line
              } finally { fsSync.closeSync(fd); }
            }
          } catch { continue; }
          for (let i = lines.length - 1; i >= 0; i--) {
            const l = lines[i];
            if (!l || !l.trim()) continue;
            let ev: any = null;
            try { ev = JSON.parse(l); } catch { continue; }
            if (sinceMs && typeof ev.at === 'number' && ev.at < sinceMs) break; // files are chronological
            events.push(normalizeEvent(ev));
            if (events.length >= limit) break;
          }
        }
        events.reverse(); // chronological order for replay
      }
      res.end(JSON.stringify({ ok: true, events, count: events.length, since: sinceMs, limit }));
    } catch (e: any) {
      res.writeHead(500);
      res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
    }
  });

  // GET /api/cortex/fleet/traces — unified causal trace backbone across
  // tasks, locks, LLM calls, model health transitions, scheduler & SLO burns.
  server.middlewares.use('/api/cortex/fleet/traces', (req: any, res: any, next: any) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
      return res.end();
    }
    if (req.method !== 'GET') return next();
    deps.agentCors(req, res);
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const domainParam = url.searchParams.get('domain');
      const domains = domainParam ? domainParam.split(',').map((s) => s.trim()).filter(Boolean) as any[] : undefined;
      const result = queryFleetTraces({
        domain: domains?.length === 1 ? domains[0] : domains?.length ? domains : undefined,
        severity: (url.searchParams.get('severity') as any) || undefined,
        agentId: url.searchParams.get('agentId') || undefined,
        taskId: url.searchParams.get('taskId') || undefined,
        correlationId: url.searchParams.get('correlationId') || undefined,
        resource: url.searchParams.get('resource') || undefined,
        windowMinutes: Number(url.searchParams.get('windowMin')) || undefined,
        limit: Number(url.searchParams.get('limit')) || undefined,
      });
      res.end(JSON.stringify({ ok: true, ...result }));
    } catch (e: any) {
      res.writeHead(500);
      res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
    }
  });

  // GET / POST /api/cortex/wishlist — living WISHLIST.md ledger (readable
  // as JSON + Markdown and agent-updatable with fail-closed fulfillment checks).
  server.middlewares.use('/api/cortex/wishlist', (req: any, res: any, next: any) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
      return res.end();
    }
    if (req.method !== 'GET' && req.method !== 'POST') return next();
    deps.agentCors(req, res);
    if (req.method === 'GET') {
      try {
        const doc = loadWishlist();
        const summary = getWishlistSummary();
        const markdown = renderWishlistMarkdown(doc);
        return res.end(JSON.stringify({ ok: true, summary, wishes: doc.wishes, markdown }));
      } catch (e: any) {
        res.writeHead(500);
        return res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
      }
    }
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      try {
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
        const op = String(body?.action || (body?.wishId || body?.id ? 'update' : 'add')).toLowerCase();
        if (op === 'update') {
          const out = updateWish(String(body?.wishId || body?.id || ''), {
            status: body?.status || body?.wishStatus,
            assignedAgent: body?.assignedAgent,
            actor: body?.actor || 'api',
            verdict: body?.verdict,
            note: body?.note,
            addEvidence: Array.isArray(body?.addEvidence) ? body.addEvidence : (Array.isArray(body?.evidence) ? body.evidence : undefined),
            criteriaUpdates: Array.isArray(body?.criteriaUpdates) ? body.criteriaUpdates : undefined,
          });
          res.writeHead(out.ok ? 200 : 400);
          return res.end(JSON.stringify(out));
        }
        const out = addWish({
          id: body?.wishId || body?.id,
          wishStatement: String(body?.wishStatement || body?.statement || ''),
          origin: String(body?.origin || 'api'),
          assignedAgent: body?.assignedAgent,
          acceptanceCriteria: Array.isArray(body?.acceptanceCriteria) ? body.acceptanceCriteria : undefined,
          actor: body?.actor || 'api',
          status: body?.status || body?.wishStatus,
        });
        res.writeHead(out.ok ? 200 : 400);
        return res.end(JSON.stringify(out));
      } catch (e: any) {
        res.writeHead(400);
        return res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
      }
    });
  });

  // GET / POST /api/cortex/custody/synthesize — WISH-010: Custody-case-aware
  // evidence synthesizer producing TRIAL_BRIEF_<DATE>.md with verdict log.
  server.middlewares.use('/api/cortex/custody/synthesize', async (req: any, res: any, next: any) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
      return res.end();
    }
    if (req.method !== 'GET' && req.method !== 'POST') return next();
    deps.agentCors(req, res);
    if (req.method === 'GET') {
      try {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        const workspace = url.searchParams.get('workspace') || DEFAULT_CUSTODY_WORKSPACE;
        const hearingDate = url.searchParams.get('hearingDate') || DEFAULT_HEARING_DATE_ISO;
        if (url.searchParams.get('run') === '1') {
          const synth = await synthesizeCustodyTrialBrief({ workspace, hearingDate, agentId: 'api' });
          return res.end(JSON.stringify(synth));
        }
        const slug = hearingDateSlug(hearingDate);
        const target = path.join(path.resolve(workspace), `TRIAL_BRIEF_${slug}.md`);
        const exists = fsSync.existsSync(target);
        const st = exists ? fsSync.statSync(target) : null;
        return res.end(JSON.stringify({
          ok: true,
          hearingDate,
          workspace: path.resolve(workspace),
          outputPath: target,
          exists,
          bytes: st?.isFile() ? st.size : 0,
          mtimeIso: st?.isFile() ? new Date(st.mtimeMs).toISOString() : null,
          preview: exists ? fsSync.readFileSync(target, 'utf8').slice(0, 1600) : '',
        }));
      } catch (e: any) {
        res.writeHead(500);
        return res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
      }
    }
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', async () => {
      try {
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
        const synth = await synthesizeCustodyTrialBrief({
          workspace: body?.workspace ? String(body.workspace) : undefined,
          hearingDate: body?.hearingDate ? String(body.hearingDate) : undefined,
          asOfIso: body?.asOfIso ? String(body.asOfIso) : undefined,
          outputPath: body?.outputPath ? String(body.outputPath) : undefined,
          agentId: 'api',
        });
        return res.end(JSON.stringify(synth));
      } catch (e: any) {
        res.writeHead(500);
        return res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
      }
    });
  });

  // GET / POST /api/cortex/custody/exhibits — WISH-011: courtroom-ready exhibit
  // packet generator producing EXHIBIT_PACKET_<DATE>/ (index, Bates-stamped
  // PDFs, §24-9-901 affidavit template, court-rule checklist, manifest).
  server.middlewares.use('/api/cortex/custody/exhibits', async (req: any, res: any, next: any) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
      return res.end();
    }
    if (req.method !== 'GET' && req.method !== 'POST') return next();
    deps.agentCors(req, res);
    if (req.method === 'GET') {
      try {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        const workspace = url.searchParams.get('workspace') || DEFAULT_CUSTODY_WORKSPACE;
        const hearingDate = url.searchParams.get('hearingDate') || DEFAULT_HEARING_DATE_ISO;
        if (url.searchParams.get('run') === '1') {
          const packet = await generateExhibitPacket({ workspace, hearingDate, agentId: 'api' });
          return res.end(JSON.stringify(packet));
        }
        const slug = hearingDateSlug(hearingDate);
        const target = path.join(path.resolve(workspace), `EXHIBIT_PACKET_${slug}`);
        const exists = fsSync.existsSync(target);
        const indexPath = path.join(target, 'EXHIBIT_INDEX.md');
        const idxExists = fsSync.existsSync(indexPath);
        const st = idxExists ? fsSync.statSync(indexPath) : null;
        return res.end(JSON.stringify({
          ok: true,
          hearingDate,
          workspace: path.resolve(workspace),
          outputDir: target,
          exists,
          indexExists: idxExists,
          indexBytes: st?.isFile() ? st.size : 0,
          manifestPath: path.join(target, 'MANIFEST.json'),
          preview: idxExists ? fsSync.readFileSync(indexPath, 'utf8').slice(0, 1600) : '',
        }));
      } catch (e: any) {
        res.writeHead(500);
        return res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
      }
    }
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', async () => {
      try {
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
        const packet = await generateExhibitPacket({
          workspace: body?.workspace ? String(body.workspace) : undefined,
          hearingDate: body?.hearingDate ? String(body.hearingDate) : undefined,
          briefPath: body?.briefPath ? String(body.briefPath) : undefined,
          outputDir: body?.outputDir ? String(body.outputDir) : undefined,
          caseNumber: body?.caseNumber ? String(body.caseNumber) : undefined,
          agentId: 'api',
        });
        return res.end(JSON.stringify(packet));
      } catch (e: any) {
        res.writeHead(500);
        return res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
      }
    });
  });

  // ── /api/cortex/runtime-wiring — secret-safe runtime binding inspection & updates ──
  server.middlewares.use('/api/cortex/runtime-wiring', async (req: any, res: any) => {
    deps.agentCors(req, res);
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET') {
      try {
        const snapshot = await inspectRuntimeWiring();
        return res.end(JSON.stringify(snapshot));
      } catch (e: any) {
        res.writeHead(500);
        return res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
      }
    }
    if (req.method !== 'POST') {
      res.writeHead(405);
      return res.end(JSON.stringify({ ok: false, error: 'Method not allowed' }));
    }
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', async () => {
      try {
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
        const action = String(body?.action || 'inspect');
        if (action === 'inspect') {
          return res.end(JSON.stringify(await inspectRuntimeWiring()));
        }
        if (action === 'set') {
          const out = setRuntimeWiring({
            key: String(body?.key || ''),
            value: String(body?.value ?? ''),
            actor: String(body?.actor || 'api'),
            reason: body?.reason ? String(body.reason) : undefined,
          });
          res.writeHead(out.ok ? 200 : 400);
          return res.end(JSON.stringify(out));
        }
        if (action === 'unset') {
          const out = unsetRuntimeWiring({
            key: String(body?.key || ''),
            actor: String(body?.actor || 'api'),
            reason: body?.reason ? String(body.reason) : undefined,
          });
          res.writeHead(out.ok ? 200 : 400);
          return res.end(JSON.stringify(out));
        }
        if (action === 'kickstart_launchagent') {
          const out = await kickstartLaunchAgent(String(body?.label || ''));
          res.writeHead(out.ok ? 200 : 400);
          return res.end(JSON.stringify(out));
        }
        if (action === 'run_hermes_ping') {
          const out = await pingAndTestHermes({
            targetUrl: body?.targetUrl ? String(body.targetUrl) : undefined,
            tool: body?.tool ? String(body.tool) : undefined,
            args: body?.args && typeof body.args === 'object' ? body.args : undefined,
          });
          res.writeHead(out.ok ? 200 : 502);
          return res.end(JSON.stringify(out));
        }
        res.writeHead(400);
        return res.end(JSON.stringify({ ok: false, error: `Unknown action: ${action}` }));
      } catch (e: any) {
        res.writeHead(400);
        return res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
      }
    });
  });

  // ── /api/cortex/formal-math — Lean 4, lean4lean kernel replay & Z3 SMT solver ──
  server.middlewares.use('/api/cortex/formal-math', async (req: any, res: any) => {
    deps.agentCors(req, res);
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET') {
      try {
        return res.end(JSON.stringify(await getFormalMathStatus()));
      } catch (e: any) {
        res.writeHead(500);
        return res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
      }
    }
    if (req.method !== 'POST') {
      res.writeHead(405);
      return res.end(JSON.stringify({ ok: false, error: 'Method not allowed' }));
    }
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', async () => {
      try {
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
        const { executeFormalMathAction } = await import('../lib/cortex-agent/formal-math');
        const out = await executeFormalMathAction(body || {});
        const knownActions = new Set([
          'status', 'verify_lean', 'prove_lean', 'prove_dag', 'dag_status',
          'search_lemmas', 'falsify_conjecture', 'repl_probe', 'z3_check', 'audit_repo',
        ]);
        const action = String(body?.action || 'status');
        if (!knownActions.has(action)) {
          res.writeHead(400);
        }
        return res.end(JSON.stringify(out));
      } catch (e: any) {
        res.writeHead(400);
        return res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
      }
    });
  });

  // ── /api/cortex/harness2 — Google-research/harness2 recursive PPC & Improvement Library ──
  server.middlewares.use('/api/cortex/harness2', async (req: any, res: any) => {
    deps.agentCors(req, res);
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET') {
      try {
        const { getHarness2Status } = await import('../lib/cortex-agent/harness2');
        return res.end(JSON.stringify(await getHarness2Status()));
      } catch (e: any) {
        res.writeHead(500);
        return res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
      }
    }
    if (req.method !== 'POST') {
      res.writeHead(405);
      return res.end(JSON.stringify({ ok: false, error: 'Method not allowed' }));
    }
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', async () => {
      try {
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
        const { executeHarness2Action } = await import('../lib/cortex-agent/harness2');
        const out = await executeHarness2Action(body || {});
        const knownActions = new Set([
          'status', 'inspect_harness', 'run_ppc', 'list_library',
          'search_library', 'apply_patch', 'reset_harness', 'list_runs',
        ]);
        const action = String(body?.action || 'status');
        if (!knownActions.has(action)) {
          res.writeHead(400);
        }
        return res.end(JSON.stringify(out));
      } catch (e: any) {
        res.writeHead(400);
        return res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
      }
    });
  });
}
