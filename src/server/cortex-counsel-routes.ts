/**
 * Counsel deliberation routes — extracted verbatim from vite.config.ts
 * (ELITE_AUDIT_2026-12 Phase 3): /api/cortex/counsel/* plus the
 * counselJson/counselPost helpers. agentCors deferred.
 */
import {
  COUNSEL_CONSOLES, conveneCounsel, filePosition, openRebuttal, closeRebuttal,
  recordSynthesis, decideCounsel, cancelCounsel, pollBoard,
  getCounselSession, listCounselSessions,
} from '../lib/cortex-counsel';
import path from 'path';
import * as fsSync from 'fs';
import { computeCounselScorecard } from '../lib/cortex-agents/counsel-scorecard';

interface Deps {
  agentCors: (req: any, res: any) => void;
  isAllowedOrigin: (origin: string | undefined, hostHeader: string | undefined) => boolean;
  dispatchCounselPositions: (sessionId: string) => void;
}

export function registerCortexCounselRoutes(server: any, deps: Deps): void {
  const { agentCors, isAllowedOrigin, dispatchCounselPositions } = deps;
      // ── Counsel deliberation layer (/api/cortex/counsel/*) ──
      // Go/No-Go poll primitive — advisory only; clearance flows through
      // the existing strategy-proposals gate. See CORTEX_COUNSEL_SPEC.md.
      const counselJson = (res: any, code: number, body: any) => {
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      const counselPost = (req: any, res: any, fn: (body: any) => { code?: number; body: any }) => {
        let raw = '';
        req.on('data', (c: Buffer) => { raw += c.toString(); if (raw.length > 20000) req.destroy(); });
        req.on('end', () => {
          try {
            const body = JSON.parse(raw || '{}');
            const out = fn(body);
            counselJson(res, out.code || 200, out.body);
          } catch (e: any) {
            counselJson(res, 500, { ok: false, error: e?.message || 'counsel error' });
          }
        });
      };

      server.middlewares.use('/api/cortex/counsel/sessions', (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': req.headers.origin || '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (!isAllowedOrigin(req.headers.origin, req.headers.host)) return next();
        agentCors(req, res);
        if (req.method === 'GET') {
          try {
            // Ingest file-dropped positions: .cortex-runtime/counsel/positions/<session>-<member>.json
            try {
              const posDir = path.join(process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime'), 'counsel', 'positions');
              if (fsSync.existsSync(posDir)) {
                for (const f of fsSync.readdirSync(posDir).filter((x: string) => x.endsWith('.json'))) {
                  const m = f.match(/^(csl-[a-z0-9]+)-([a-z0-9-]+)\.json$/);
                  if (!m) continue;
                  try {
                    const pos = JSON.parse(fsSync.readFileSync(path.join(posDir, f), 'utf8'));
                    pos.member = pos.member || m[2];
                    const r = filePosition(m[1], pos);
                    const fp = path.join(posDir, f);
                    if (r.ok) {
                      fsSync.unlinkSync(fp); // consumed
                    } else {
                      // Dead letter: session closed or invalid — preserve for
                      // audit but stop retrying every poll.
                      const rejDir = path.join(posDir, 'rejected');
                      fsSync.mkdirSync(rejDir, { recursive: true });
                      fsSync.renameSync(fp, path.join(rejDir, `${Date.now()}-${f}`));
                    }
                  } catch { }
                }
              }
            } catch { }
            const url = new URL(req.url || '/', 'http://localhost');
            const status = url.searchParams.get('status') || undefined;
            const sessions = listCounselSessions({ status: status as any }).map((s) => ({
              ...s,
              poll: s.status === 'poll' || s.status === 'cleared' ? pollBoard(s) : undefined,
            }));
            return counselJson(res, 200, { ok: true, sessions, consoles: COUNSEL_CONSOLES, scorecard: computeCounselScorecard() });
          } catch (e: any) {
            return counselJson(res, 500, { ok: false, error: e?.message || 'sessions read failed' });
          }
        }
        if (req.method === 'POST') {
          return counselPost(req, res, (body) => {
            const r = conveneCounsel({
              question: body.question,
              context: body.context,
              lane: body.lane,
              members: Array.isArray(body.members) ? body.members : undefined,
              sourceProposalId: typeof body.proposalId === 'string' ? body.proposalId : undefined,
              mode: body.mode === 'premortem' ? 'premortem' : undefined,
              personaCount: typeof body.personas === 'number' ? body.personas : undefined,
            });
            if (r.session) dispatchCounselPositions(r.session.id);
            return r.session
              ? { body: { ok: true, session: r.session } }
              : { code: 400, body: { ok: false, error: r.error } };
          });
        }
        return next();
      });

      server.middlewares.use('/api/cortex/counsel/session', (req: any, res: any, next: any) => {
        if (req.method !== 'GET') return next();
        agentCors(req, res);
        try {
          const url = new URL(req.url || '/', 'http://localhost');
          const s = getCounselSession(url.searchParams.get('id') || '');
          if (!s) return counselJson(res, 404, { ok: false, error: 'session not found' });
          return counselJson(res, 200, { ok: true, session: s, poll: pollBoard(s) });
        } catch (e: any) {
          return counselJson(res, 500, { ok: false, error: e?.message || 'session read failed' });
        }
      });

      // Position filing + lifecycle transitions. POST body: {action, sessionId, ...}
      server.middlewares.use('/api/cortex/counsel/action', (req: any, res: any, next: any) => {
        if (req.method !== 'POST') return next();
        if (!isAllowedOrigin(req.headers.origin, req.headers.host)) return next();
        agentCors(req, res);
        return counselPost(req, res, (body) => {
          const action = String(body.action || '');
          const sid = String(body.sessionId || '');
          switch (action) {
            case 'position': {
              const r = filePosition(sid, body.position || body);
              return r.ok
                ? { body: { ok: true, session: r.session } }
                : { code: 400, body: { ok: false, error: r.error } };
            }
            case 'rebuttal_open': {
              const r = openRebuttal(sid);
              if (r.ok) dispatchCounselPositions(sid);
              return r.ok ? { body: { ok: true, session: r.session } } : { code: 400, body: { ok: false, error: r.error } };
            }
            case 'rebuttal_close': {
              const r = closeRebuttal(sid);
              return r.ok ? { body: { ok: true, session: r.session } } : { code: 400, body: { ok: false, error: r.error } };
            }
            case 'synthesis': {
              const r = recordSynthesis(sid, {
                by: String(body.by || 'strategist'),
                stanceTable: Array.isArray(body.stanceTable) ? body.stanceTable : [],
                agreements: Array.isArray(body.agreements) ? body.agreements : [],
                conflicts: Array.isArray(body.conflicts) ? body.conflicts : [],
                unresolvedObjections: Array.isArray(body.unresolvedObjections) ? body.unresolvedObjections : [],
                recommendation: body.recommendation,
                text: String(body.text || ''),
              });
              return r.ok ? { body: { ok: true, session: r.session } } : { code: 400, body: { ok: false, error: r.error } };
            }
            case 'decide': {
              const r = decideCounsel(sid, body.decision === 'go' ? 'go' : 'no-go', String(body.by || 'user'), body.note, body.proposalId);
              return r.ok ? { body: { ok: true, session: r.session } } : { code: 400, body: { ok: false, error: r.error } };
            }
            case 'cancel': {
              const r = cancelCounsel(sid, String(body.by || 'user'));
              return r.ok ? { body: { ok: true, session: r.session } } : { code: 400, body: { ok: false, error: r.error } };
            }
            default:
              return { code: 400, body: { ok: false, error: `unknown action '${action}'` } };
          }
        });
      });
}
