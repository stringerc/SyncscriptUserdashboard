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
import { generateExhibitPacket, EXHIBIT_DEFAULT_CUSTODY_WORKSPACE as DEFAULT_CUSTODY_WORKSPACE, EXHIBIT_DEFAULT_HEARING_DATE_ISO as DEFAULT_HEARING_DATE_ISO, exhibitHearingDateSlug as hearingDateSlug } from '../lib/cortex-agents/exhibit-packet';
import { LLM_TRACES_FILE } from './llm-provider-trace';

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

}
