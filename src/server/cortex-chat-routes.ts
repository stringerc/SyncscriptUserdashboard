/**
 * Cortex chat + canary routes — extracted verbatim from vite.config.ts
 * (ELITE_AUDIT_2026-12 Phase 3): chat-history persistence, chat-append
 * merge, canary probe battery trigger. Chat-history file state moves
 * with the routes; readBody/jsonRes come from cortex-http.
 */
import path from 'path';
import * as fsSync from 'fs';
import { runCanary, canaryReport } from '../lib/cortex-agent/canary';
import { jsonRes, readBody } from './cortex-http';

interface Deps {
  setCortexCors: (req: any, res: any) => boolean;
}

export function registerCortexChatRoutes(server: any, deps: Deps): void {
  const { setCortexCors } = deps;
      // ── Cortex chat history persistence ──
      // GET/POST/DELETE /api/cortex/chat-history — full snapshot replace,
      // used by CortexDemo + CortexChatDrawer hydration.
      // POST /api/cortex/chat-append — incremental append, used by the
      // visualizer voice hook each turn. Both share
      // .cache/cortex_chat_history.json (also read by nightly consolidation).
      const CHAT_HISTORY_FILE = path.join(process.cwd(), '.cache', 'cortex_chat_history.json');
      const CHAT_HISTORY_MAX = 500;
      const readChatHistory = (): any[] => {
        try {
          const parsed = JSON.parse(fsSync.readFileSync(CHAT_HISTORY_FILE, 'utf8'));
          return Array.isArray(parsed?.messages) ? parsed.messages : [];
        } catch { return []; }
      };
      const writeChatHistory = (msgs: any[]) => {
        try {
          fsSync.mkdirSync(path.dirname(CHAT_HISTORY_FILE), { recursive: true });
          fsSync.writeFileSync(CHAT_HISTORY_FILE, JSON.stringify({ messages: msgs.slice(-CHAT_HISTORY_MAX) }));
        } catch (e) { console.warn('[cortex] chat-history write failed:', e); }
      };
      server.middlewares.use('/api/cortex/chat-history', async (req: any, res: any) => {
        if (!setCortexCors(req, res)) return jsonRes(res, 403, { ok: false, error: 'forbidden' });
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        try {
          if (req.method === 'GET') {
            return jsonRes(res, 200, { ok: true, messages: readChatHistory() });
          }
          if (req.method === 'DELETE') {
            writeChatHistory([]);
            return jsonRes(res, 200, { ok: true, cleared: true });
          }
          if (req.method === 'POST') {
            const body = await readBody(req);
            const parsed = JSON.parse(body || '{}');
            const msgs = Array.isArray(parsed?.messages) ? parsed.messages : null;
            if (!msgs) return jsonRes(res, 400, { ok: false, error: 'messages array required' });
            writeChatHistory(msgs);
            return jsonRes(res, 200, { ok: true, count: msgs.length });
          }
          return jsonRes(res, 405, { ok: false, error: 'method not allowed' });
        } catch (e: any) {
          return jsonRes(res, 500, { ok: false, error: String(e?.message || e) });
        }
      });

      server.middlewares.use('/api/cortex/chat-append', async (req: any, res: any) => {
        if (!setCortexCors(req, res)) return jsonRes(res, 403, { ok: false, error: 'forbidden' });
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        if (req.method !== 'POST') return jsonRes(res, 405, { ok: false, error: 'method not allowed' });
        try {
          const body = await readBody(req);
          const parsed = JSON.parse(body || '{}');
          const incoming = Array.isArray(parsed?.messages) ? parsed.messages : [];
          if (!incoming.length) return jsonRes(res, 400, { ok: false, error: 'messages array required' });
          // Merge by id: append new messages, upsert same-id (streaming finalize).
          const byId = new Map(readChatHistory().map((m: any) => [m?.id, m]));
          for (const m of incoming) {
            const key = m?.id || `srv-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
            byId.set(key, { ...m, id: m?.id || key });
          }
          writeChatHistory([...byId.values()]);
          return jsonRes(res, 200, { ok: true, appended: incoming.length });
        } catch (e: any) {
          return jsonRes(res, 500, { ok: false, error: String(e?.message || e) });
        }
      });

      // ── Canary probes — standing red team for memory-vs-reality drift.
      // GET → latest report; POST → run the battery now (async, ~9 probes).
      server.middlewares.use('/api/cortex/canary', async (req: any, res: any) => {
        if (!setCortexCors(req, res)) return jsonRes(res, 403, { ok: false, error: 'forbidden' });
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        try {
          if (req.method === 'GET') {
            return jsonRes(res, 200, { ok: true, ...canaryReport() });
          }
          if (req.method === 'POST') {
            const selfPort = process.env.PORT ? parseInt(process.env.PORT, 10) : 5173;
            // Fire and stream progress — a full battery takes ~30-60s.
            res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
            const result = await runCanary(selfPort);
            return res.end(JSON.stringify(result));
          }
          return jsonRes(res, 405, { ok: false, error: 'method not allowed' });
        } catch (e: any) {
          return jsonRes(res, 500, { ok: false, error: String(e?.message || e) });
        }
      });
}
