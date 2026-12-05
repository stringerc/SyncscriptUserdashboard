/**
 * Cortex Discord surface — extracted verbatim from vite.config.ts
 * (ELITE_AUDIT_2026-12 Phase 3): /api/cortex/discord/* routes plus the
 * Discord pollers/timers and inner-voice inbox loop. Closure deps:
 * agentCors, innerVoiceLog, queueDirectReply, unheardContact,
 * loadCortexEnv (all defined in configureServer / module scope).
 */
import path from 'path';
import os from 'os';
import * as fsSync from 'fs';
import { getConsciousOrchestrator } from '../lib/consciousness/conscious-orchestrator';
import { getCortexProactiveInitiative } from '../lib/cortex-proactive-initiative';
import {
  verifyDiscordSignature, discordApi, buildCommandSpecs, handleDiscordInteraction,
  formatProposalCard, formatStrategyProposalCard, formatDigest,
  loadPushState, consumePushBudget, alreadyPosted, markPosted,
  digestAlreadySent, markDigestSent,
  loadDiscordThreads, saveDiscordThreads, threadNameFor, formatTaskResult, routeAskAgent,
  parseDevinRequest, devinKindFor, loadDevinLinks, saveDevinLinks,
} from '../lib/cortex-discord';
import { getAgentRuntime } from '../lib/cortex-agents/runtime';
import { listStrategyProposals } from '../lib/cortex-agents/strategy-proposals';
import { decideCounsel } from '../lib/cortex-counsel';
import { ensureSidecar } from '../lib/cortex-agent/sidecars';
import { imsgRpcChats, imsgRpcHistory } from '../lib/imsg-rpc';
import { decideStrategyProposalWithDispatch } from './strategy-proposal-dispatch';
import { AGENT_LABELS_SAFE } from './cortex-platform';

interface Deps {
  agentCors: (req: any, res: any) => void;
  innerVoiceLog: (dir: 'her' | 'you', text: string, via?: string, emotion?: string) => void;
  queueDirectReply: (text: string, emotion?: string) => void;
  unheardContact: () => string[];
  loadCortexEnv: (mode: string) => Record<string, string>;
}

export function registerCortexDiscordRoutes(server: any, deps: Deps): void {
  const { agentCors, innerVoiceLog, queueDirectReply, unheardContact, loadCortexEnv } = deps;
  const agentRuntime = getAgentRuntime();

      // ── Cortex Discord surface (/api/cortex/discord/*) ──
      // Discord is a transport, not a brain: Ed25519-verified interactions in,
      // agentRuntime + initiative engine calls, bot-token REST messages out.
      // Env: DISCORD_BOT_TOKEN, DISCORD_PUBLIC_KEY, DISCORD_OWNER_ID,
      //      DISCORD_CHANNEL_ID, DISCORD_GUILD_ID (optional), DISCORD_DIGEST_HOUR.
      const discordDir = path.join(process.cwd(), '.cortex-runtime');
      const dEnv = loadCortexEnv((server.config as any)?.mode || 'development');
      const dval = (k: string) => dEnv[k] || process.env[k] || '';
      let discordOutputMode: 'low' | 'medium' | 'high' = 'medium';
      // Thread-per-ask spawn — shared by /cortex ask (afterAsk) and the
      // channel pollers (Devin channel, !devin inbox prefix). Posts a working
      // message, opens a thread on it, registers task↔thread so the sync
      // poller posts results + routes follow-ups.
      const spawnDiscordTaskThread = (job: { agentId: string; kind?: string; title: string; taskId?: string; channelId: string }) => {
        const token = dval('DISCORD_BOT_TOKEN');
        const channelId = String(job?.channelId || '');
        if (!token || !channelId) return;
        (async () => {
          try {
            const label = AGENT_LABELS_SAFE[job.agentId] || String(job.agentId).toUpperCase();
            const msg = await discordApi('POST', `/channels/${channelId}/messages`, {
              token,
              body: { content: `🧵 **${label}** working on: ${String(job.title).slice(0, 200)}` },
            });
            const messageId = msg?.id;
            if (!messageId) return;
            const thread = await discordApi('POST', `/channels/${channelId}/messages/${messageId}/threads`, {
              token,
              body: { name: threadNameFor(job.title), auto_archive_duration: 1440, type: 11 },
            });
            const tid = thread?.id;
            if (!tid || !job.taskId) return;
            const threads = loadDiscordThreads(discordDir);
            threads[tid] = {
              threadId: tid, taskId: String(job.taskId), agentId: job.agentId,
              title: job.title, channelId, createdAt: Date.now(),
            };
            saveDiscordThreads(discordDir, threads);
          } catch (e: any) {
            console.warn('[cortex-discord] thread spawn failed:', String(e?.message || e).slice(0, 160));
          }
        })();
      };
      const discordDeps = {
        ownerId: dval('DISCORD_OWNER_ID'),
        getSnapshot: async () => agentRuntime.snapshot(),
        getPendingProposals: () => getCortexProactiveInitiative().getPendingProposals() as any,
        acceptProposal: (id: string) => getCortexProactiveInitiative().acceptProposal(id),
        dismissProposal: (id: string) => getCortexProactiveInitiative().dismissProposal(id),
        // Agent-fleet strategy proposals (incidents, budgets, devin_task).
        // Approval runs the same logic as the Inbox UI, server-side.
        listStrategyProposals: () => listStrategyProposals('pending') as any[],
        decideStrategyProposal: (id: string, decision: 'approved' | 'dismissed') =>
          decideStrategyProposalWithDispatch(id, decision),
        decideCounsel: (sessionId: string, decision: 'go' | 'no-go', userId: string) => {
          const r = decideCounsel(sessionId, decision, `discord:${userId}`);
          return r.ok ? { ok: true, note: `verdict ${decision} recorded` } : { ok: false, note: r.error };
        },
        submitTask: (agentId: string, kind: string, title: string, input?: any) =>
          agentRuntime.submitTask(agentId as any, kind, title, input) as any,
        listForecasts: () => {
          try {
            const ledger = path.join(discordDir, 'forecasts.jsonl');
            const lines = fsSync.readFileSync(ledger, 'utf8').split('\n').filter(Boolean).slice(-40);
            return lines.map((l: string) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
          } catch { return []; }
        },
        listCalendarEvents: () => {
          try {
            const raw = JSON.parse(fsSync.readFileSync(path.join(discordDir, 'calendar-upcoming.json'), 'utf8'));
            return Array.isArray(raw?.events) ? raw.events : [];
          } catch { return []; }
        },
        getOutputMode: () => discordOutputMode,
        setOutputMode: (m: 'low' | 'medium' | 'high') => { discordOutputMode = m; },
        stateDir: discordDir,
        afterAsk: (payload: any, job: any) => {
          spawnDiscordTaskThread({
            agentId: job.agentId, kind: job.kind, title: job.title,
            taskId: job.taskId, channelId: String(job?.channelId || payload?.channel_id || ''),
          });
        },
      };
      const discordReady = () =>
        Boolean(dval('DISCORD_BOT_TOKEN') && dval('DISCORD_PUBLIC_KEY') && dval('DISCORD_OWNER_ID'));

      server.middlewares.use('/api/cortex/discord/interactions', (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'POST') return next();
        if (!discordReady()) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'Discord surface not configured (DISCORD_* env missing)' }));
        }
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', async () => {
          try {
            const sig = String(req.headers['x-signature-ed25519'] || '');
            const ts = String(req.headers['x-signature-timestamp'] || req.headers['x-timestamp'] || '');
            const sigOk = verifyDiscordSignature(body, sig, ts, dval('DISCORD_PUBLIC_KEY'));
            let payloadType = '?';
            let payloadUser = '';
            try { const pj = JSON.parse(body || '{}'); payloadType = String(pj?.type ?? '?'); payloadUser = String(pj?.user?.id || pj?.member?.user?.id || ''); } catch { }
            console.info(`[cortex-discord] interaction type=${payloadType} user=${payloadUser} expectOwner=${discordDeps.ownerId || 'EMPTY'} sig=${sigOk ? 'ok' : 'FAIL'} bytes=${body.length}`);
            if (!sigOk) {
              res.writeHead(401, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ ok: false, error: 'invalid signature' }));
            }
            const payload = JSON.parse(body || '{}');
            // Route split: /cortex commands + cx* component ids stay local;
            // everything else (legacy feedback-bot commands) proxies to the
            // Supabase Edge interactions handler so the old surface keeps working.
            const cmdName = String(payload?.data?.name || '').toLowerCase();
            const componentId = String(payload?.data?.custom_id || '');
            const isOurs = payload?.type === 1
              || (payload?.type === 2 && cmdName === 'cortex')
              || (payload?.type === 3 && (componentId.startsWith('cx') || componentId.startsWith('sx') || componentId.startsWith('counsel')));
            if (!isOurs) {
              try {
                const upstream = await fetch('https://kwhnrlzibgfedtxpkbgb.supabase.co/functions/v1/make-server-57781ad9/discord/interactions', {
                  method: 'POST',
                  headers: {
                    'Content-Type': 'application/json',
                    'x-signature-ed25519': sig,
                    'x-signature-timestamp': ts,
                  },
                  body,
                  signal: AbortSignal.timeout(10_000),
                });
                const upBody = await upstream.text();
                res.writeHead(upstream.status, { 'Content-Type': upstream.headers.get('content-type') || 'application/json' });
                return res.end(upBody);
              } catch (e: any) {
                res.writeHead(502, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ type: 4, data: { content: `Upstream error: ${String(e?.message || e).slice(0, 120)}`, flags: 64 } }));
              }
            }

            // PING (type 1) — respond immediately.
            if (payload?.type === 1) {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ type: 1 }));
            }

            // Authorization check — non-owner is rejected immediately with ephemeral error (<2ms).
            const isOwner = payloadUser === discordDeps.ownerId;
            if (!isOwner) {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({
                type: 4,
                data: { content: 'Cortex commands and proposals are owner-only.', flags: 64 },
              }));
            }

            const token = dval('DISCORD_BOT_TOKEN');
            const appId = String(payload?.application_id || dval('DISCORD_APPLICATION_ID') || '1468755723587420300');
            const interactionToken = String(payload?.token || '');

            // Discord 3-second hard timeout avoidance:
            // When interactionToken is present from Discord, immediately return Deferred ACK (type 5/6)
            // within <100ms, then fulfill asynchronously via PATCH /webhooks/<appId>/<token>/messages/@original.
            if (interactionToken) {
              // type 3 (button click) -> type 6 (DEFERRED_UPDATE_MESSAGE)
              // type 2 (slash command) -> type 5 (DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE)
              const ackType = payload?.type === 3 ? 6 : 5;
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ type: ackType }));

              // Background fulfillment (up to 15 minutes window via Discord webhook)
              (async () => {
                try {
                  const result = await handleDiscordInteraction(payload, discordDeps);
                  console.info(`[cortex-discord] async interaction resolved → type=${result.type} reply=${JSON.stringify(result.data?.content || '').slice(0, 120)}`);
                  const patchBody: Record<string, any> = {
                    content: result.data?.content || '',
                    embeds: result.data?.embeds || [],
                    components: result.data?.components || [],
                  };
                  if (!patchBody.content && (!patchBody.embeds || patchBody.embeds.length === 0)) {
                    patchBody.content = 'Done.';
                  }
                  await discordApi(
                    'PATCH',
                    `/webhooks/${appId}/${interactionToken}/messages/@original`,
                    { token, body: patchBody },
                  );
                } catch (err: any) {
                  console.error('[cortex-discord] async fulfillment error:', err);
                  try {
                    await discordApi(
                      'PATCH',
                      `/webhooks/${appId}/${interactionToken}/messages/@original`,
                      {
                        token,
                        body: {
                          content: `⚠️ Action failed: ${String(err?.message || err).slice(0, 140)}\n\n*Fallback: Check Foundry Inbox at http://127.0.0.1:5173 or run \`node scripts/cortex-proposals.mjs list\`.*`,
                        },
                      },
                    );
                  } catch {}
                }
              })();
              return;
            }

            // Fallback for callers/tests without Discord interactionToken — synchronous execution.
            const result = await handleDiscordInteraction(payload, discordDeps);
            console.info(`[cortex-discord] → type=${result.type} reply=${JSON.stringify(result.data?.content || '').slice(0, 120)}`);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(result));
          } catch (e: any) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ type: 4, data: { content: `Cortex error: ${String(e?.message || e).slice(0, 200)}`, flags: 64 } }));
          }
        });
      });

      // GET /api/cortex/discord/health — diagnostic probe for Discord connectivity, push budget & status
      server.middlewares.use('/api/cortex/discord/health', (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'GET') return next();
        const token = dval('DISCORD_BOT_TOKEN');
        const pubKey = dval('DISCORD_PUBLIC_KEY');
        const ownerId = dval('DISCORD_OWNER_ID');
        const pushState = loadPushState(discordDir);
        const threads = loadDiscordThreads(discordDir);
        const threadsCount = Object.keys(threads).length;
        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({
          ok: true,
          discordConfigured: Boolean(token && pubKey && ownerId),
          ownerId: ownerId || null,
          hasBotToken: Boolean(token),
          hasPublicKey: Boolean(pubKey),
          pushState: {
            day: pushState.day,
            count: pushState.count,
            proposalsPosted: pushState.postedProposalIds?.length ?? 0,
            strategiesPosted: pushState.postedStrategyIds?.length ?? 0,
            lastDigestDay: pushState.lastDigestDay ?? null,
          },
          trackedThreadsCount: threadsCount,
        }));
      });

      // POST /api/cortex/discord/sync-commands — register /cortex globally or
      // guild-scoped (instant) when DISCORD_GUILD_ID is set. Manual trigger;
      // Discord global commands can take up to 1h to propagate.
      server.middlewares.use('/api/cortex/discord/sync-commands', async (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'POST') return next();
        const token = dval('DISCORD_BOT_TOKEN');
        if (!token) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'DISCORD_BOT_TOKEN missing' }));
        }
        try {
          const me = await discordApi('GET', '/oauth2/applications/@me', { token });
          const appId = me?.id || me?.application?.id;
          if (!appId) throw new Error('could not resolve application id');
          const guildId = dval('DISCORD_GUILD_ID');
          const endpoint = guildId
            ? `/applications/${appId}/guilds/${guildId}/commands`
            : `/applications/${appId}/commands`;
          const existing = await discordApi('GET', endpoint, { token }).catch(() => []);
          const specs = buildCommandSpecs();
          const results: any[] = [];
          for (const spec of specs) {
            const match = (existing as any[]).find((c: any) => c.name === spec.name);
            const r = match
              ? await discordApi('PATCH', `${endpoint}/${match.id}`, { token, body: spec })
              : await discordApi('POST', endpoint, { token, body: spec });
            results.push({ name: spec.name, id: r?.id });
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, scope: guildId ? `guild:${guildId}` : 'global', commands: results }));
        } catch (e: any) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
        }
      });

      // GET /api/cortex/discord/state — config + push-budget debug surface.
      server.middlewares.use('/api/cortex/discord/state', (req: any, res: any, next: any) => {
        if (req.method !== 'GET') return next();
        agentCors(req, res);
        res.end(JSON.stringify({
          ok: true,
          configured: discordReady(),
          hasToken: Boolean(dval('DISCORD_BOT_TOKEN')),
          hasPublicKey: Boolean(dval('DISCORD_PUBLIC_KEY')),
          hasOwner: Boolean(dval('DISCORD_OWNER_ID')),
          channelId: dval('DISCORD_CHANNEL_ID') || null,
          guildId: dval('DISCORD_GUILD_ID') || null,
          digestHour: Number(dval('DISCORD_DIGEST_HOUR')) || 7,
          pushState: loadPushState(discordDir),
          outputMode: discordOutputMode,
        }));
      });

      // ── Discord proactive poller (5-min cadence) ──
      // Posts: pending proposal cards → channel, new tier>=2 forecasts →
      // channel (shared 5/day budget), morning digest at DISCORD_DIGEST_HOUR.
      // Command replies are not budgeted. All posts are evidence-backed.
      const discordChannels = {
        default: dval('DISCORD_CHANNEL_ID'),
        inbox: dval('DISCORD_CHANNEL_INBOX') || dval('DISCORD_CHANNEL_ID'),
        alerts: dval('DISCORD_CHANNEL_ALERTS') || dval('DISCORD_CHANNEL_ID'),
        briefs: dval('DISCORD_CHANNEL_BRIEFS') || dval('DISCORD_CHANNEL_ID'),
      };
      // CORTEX_DISCORD_POLL=0 disables the REST poller suite (channel intake,
      // thread sync, digest/forecast posting) so only ONE node polls — the
      // relay drainer + interactions webhook stay live on every node.
      const discordPollEnabled = dval('CORTEX_DISCORD_POLL') !== '0';
      if (discordReady() && discordChannels.default && discordPollEnabled) {
        const token = dval('DISCORD_BOT_TOKEN');
        const post = (body: any, target: keyof typeof discordChannels = 'default') => {
          const cid = discordChannels[target] || discordChannels.default;
          if (!cid) return Promise.resolve(null);
          return discordApi('POST', `/channels/${cid}/messages`, { token, body }).catch((e) => {
            console.warn('[cortex-discord] post failed:', String(e?.message || e).slice(0, 160));
            return null;
          });
        };
        const pollDiscord = async () => {
          try {
            const now = Date.now();
            const proposals = getCortexProactiveInitiative().getPendingProposals() as any[];
            for (const p of proposals.slice(0, 5)) {
              const id = String(p.id || '');
              if (!id || alreadyPosted(discordDir, 'proposal', id)) continue;
              const card = formatProposalCard(p);
              await post({ content: `New initiative proposal — needs your call:`, ...card }, 'inbox');
              markPosted(discordDir, 'proposal', id);
            }
            // Agent-fleet strategy proposals — incident investigations,
            // budget raises, devin_task launches. Same inbox channel,
            // separate dedupe keyspace, sx-prefixed approve buttons.
            const stratProps = discordDeps.listStrategyProposals?.() || [];
            for (const p of stratProps.slice(0, 5)) {
              const id = `strat:${String(p.id || '')}`;
              if (!p.id || alreadyPosted(discordDir, 'strategy', id)) continue;
              const card = formatStrategyProposalCard(p);
              await post({ content: `Agent proposal — needs your call:`, ...card }, 'inbox');
              markPosted(discordDir, 'strategy', id);
            }
            // Forecast pushes: tier>=2 (proposal/interrupt routed) entries.
            const forecasts = discordDeps.listForecasts() as any[];
            for (const f of forecasts.slice(-10)) {
              const fid = String(f?.id || `${f?.domain}:${f?.claim}`.slice(0, 80));
              if (alreadyPosted(discordDir, 'forecast', fid)) continue;
              const tier = Number(f?.tier ?? (f?.urgency === 'high' ? 3 : 2));
              if (tier < 2 || !f?.claim) continue;
              if (!consumePushBudget(discordDir, now)) break;
              const conf = typeof f.confidence === 'number' ? ` · ${Math.round(f.confidence * 100)}%` : '';
              await post({
                embeds: [{
                  title: `Forecast · ${f.domain || 'signal'}${conf}`,
                  description: String(f.claim).slice(0, 1000),
                  color: f.urgency === 'high' ? 0xed4245 : 0xfee75c,
                  footer: { text: `evidence: ${(f.evidence || []).map((e: any) => `${e.kind}:${e.ref}`).join(', ').slice(0, 200) || 'n/a'}` },
                  timestamp: new Date().toISOString(),
                }],
              }, 'alerts');
              markPosted(discordDir, 'forecast', fid);
            }
            // Morning digest — once per day at configured local hour.
            const digestHour = Number(dval('DISCORD_DIGEST_HOUR')) || 7;
            const d = new Date(now);
            if (d.getHours() === digestHour && !digestAlreadySent(discordDir, now) && consumePushBudget(discordDir, now)) {
              const [snap, props, fc, ev] = [
                await agentRuntime.snapshot(),
                getCortexProactiveInitiative().getPendingProposals() as any[],
                discordDeps.listForecasts() as any[],
                discordDeps.listCalendarEvents() as any[],
              ];
              await post({ content: formatDigest({ events: ev, pendingProposals: props, forecasts: fc, snapshot: snap, now }) }, 'briefs');
              markDigestSent(discordDir, now);
            }
            // Debrief reply capture — non-bot messages in the briefs channel
            // within the last 20h become answers.jsonl entries that the next
            // DEBRIEF surfaces as "You said:" lines (spec §4.1). Rolling
            // window (not latest-debrief cutoff) so next-morning replies count.
            try {
              const debriefsDir = path.join(discordDir, 'debriefs');
              const cutoff = now - 20 * 3600_000;
              if (discordChannels.briefs) {
                const msgs = await discordApi('GET', `/channels/${discordChannels.briefs}/messages?limit=15`, { token });
                const arr: any[] = Array.isArray(msgs) ? msgs : [];
                const stateFile = path.join(debriefsDir, 'capture-state.json');
                const seen = new Set<string>((JSON.parse(fsSync.readFileSync(stateFile, 'utf8'))?.seen || []) as string[]);
                const fresh: any[] = [];
                for (const m of arr) {
                  const id = String(m?.id || '');
                  if (!id || seen.has(id) || m?.author?.bot) continue;
                  const ts = Number(BigInt(id) >> 22n) + 1420070400000;
                  if (ts <= cutoff) continue;
                  const text = String(m?.content || '').trim();
                  if (!text) continue;
                  fresh.push({ id, at: ts, author: String(m?.author?.username || 'operator'), text: text.slice(0, 500) });
                }
                if (fresh.length) {
                  fsSync.mkdirSync(debriefsDir, { recursive: true });
                  fsSync.appendFileSync(path.join(debriefsDir, 'answers.jsonl'), fresh.map((a) => JSON.stringify(a)).join('\n') + '\n');
                  const all = [...seen, ...fresh.map((a) => a.id)].slice(-200);
                  fsSync.writeFileSync(stateFile, JSON.stringify({ seen: all }));
                }
              }
            } catch { }
          } catch (e) {
            console.warn('[cortex-discord] poll error:', String(e).slice(0, 160));
          }
        };
        setTimeout(pollDiscord, 30_000); // let the server settle first
        setInterval(pollDiscord, 5 * 60_000);

        // ── Task-thread sync (45s) — REST-only, no gateway ──
        // For each tracked ask-thread: post the agent result when the task
        // finishes, and turn new user messages into follow-up tasks.
        const syncDiscordThreads = async () => {
          try {
            const threads = loadDiscordThreads(discordDir);
            const devinLinks = loadDevinLinks(discordDir);
            let devinLinksDirty = false;
            const ids = Object.keys(threads);
            if (!ids.length) return;
            const snap = await agentRuntime.snapshot();
            const taskById = new Map((snap.tasks || []).map((t: any) => [String(t.id), t]));
            // Auto-retries get a new task id with input.retryOf → follow the
            // chain so the thread sees the final attempt's outcome, not the
            // transient first failure.
            const retryByOriginal = new Map<string, any>();
            for (const t of (snap.tasks || []) as any[]) {
              const orig = t?.input?.retryOf ? String(t.input.retryOf) : '';
              if (!orig) continue;
              const prev = retryByOriginal.get(orig);
              if (!prev || Number(t.createdAt || 0) > Number(prev.createdAt || 0)) retryByOriginal.set(orig, t);
            }
            let dirty = false;
            for (const tid of ids) {
              const rec = threads[tid];
              if (!rec) continue;
              // 1) Task completion → post each task's result into the thread once.
              const candidateIds = [rec.taskId, ...(rec.pendingTaskIds || [])].filter(Boolean);
              const posted = new Set(rec.postedTaskIds || []);
              for (const cid of candidateIds) {
                if (posted.has(cid)) continue;
                let task = taskById.get(cid);
                if (!task) continue;
                // Walk retry chain to the latest attempt (max 5 hops).
                let hops = 0;
                while (task.status === 'failed' && retryByOriginal.has(String(task.id)) && hops++ < 5) {
                  task = retryByOriginal.get(String(task.id));
                }
                const effectiveId = String(task.id);
                if (effectiveId !== cid && posted.has(effectiveId)) { posted.add(cid); dirty = true; continue; }
                const { done, content } = formatTaskResult(task);
                if (done && content) {
                  await discordApi('POST', `/channels/${tid}/messages`, { token, body: { content } }).catch(() => null);
                  posted.add(cid);
                  posted.add(effectiveId);
                  dirty = true;
                  // Devin tasks finish at LAUNCH — the cloud session lives on.
                  // Link this thread to the session so replies become session
                  // messages and the relay poller can post Devin's output back.
                  const sid = String(task?.result?.sessionId || '');
                  if (rec.agentId === 'devin' && sid && !devinLinks[tid]) {
                    devinLinks[tid] = {
                      devinId: sid,
                      sessionUrl: String(task?.result?.url || `https://app.devin.ai/sessions/${sid}`),
                      taskId: effectiveId, channelId: String(rec.channelId || ''),
                      threadId: tid, createdAt: Date.now(),
                    };
                    devinLinksDirty = true;
                  }
                }
              }
              if (posted.size) {
                rec.postedTaskIds = [...posted];
                rec.resultPosted = candidateIds.every((c) => posted.has(c));
              }
              // 2) New user messages → follow-up tasks.
              try {
                const q = rec.lastMessageId ? `?after=${rec.lastMessageId}&limit=10` : '?limit=5';
                const msgs = await discordApi('GET', `/channels/${tid}/messages${q}`, { token }).catch(() => []);
                const fresh = (Array.isArray(msgs) ? msgs : []).reverse(); // oldest → newest
                for (const m of fresh) {
                  rec.lastMessageId = String(m.id);
                  dirty = true;
                  if (m?.author?.bot) continue;
                  const text = String(m?.content || '').trim();
                  if (!text || text.startsWith('/')) continue;
                  // Devin-linked thread → the reply continues the cloud
                  // session (auto-resumes suspended sessions), not a new task.
                  const devinLink = devinLinks[tid];
                  if (devinLink?.devinId) {
                    try {
                      const { sendDevinMessage } = await import('../lib/cortex-agents/devin-bridge');
                      await sendDevinMessage(devinLink.devinId, `[Discord reply from operator]\n${text.slice(0, 1500)}`);
                      await discordApi('POST', `/channels/${tid}/messages`, {
                        token,
                        body: { content: `↳ Sent to Devin session — reply arrives in this thread when Devin answers.` },
                      }).catch(() => null);
                    } catch (e: any) {
                      await discordApi('POST', `/channels/${tid}/messages`, {
                        token,
                        body: { content: `⚠️ Could not reach Devin session: ${String(e?.message || e).slice(0, 160)}` },
                      }).catch(() => null);
                    }
                    continue;
                  }
                  const routed = routeAskAgent(text);
                  const sub = discordDeps.submitTask(routed.agentId, routed.kind, `${rec.title} → ${text}`.slice(0, 140), {
                    ...routed.input, threadId: tid, followUpOf: rec.taskId,
                  });
                  if (sub?.ok) {
                    rec.pendingTaskIds = [...(rec.pendingTaskIds || []), String(sub.task?.id || '')].filter(Boolean);
                    await discordApi('POST', `/channels/${tid}/messages`, {
                      token,
                      body: { content: `↳ Queued follow-up → **${AGENT_LABELS_SAFE[routed.agentId] || routed.agentId}**` },
                    }).catch(() => null);
                  }
                }
              } catch { }
            }
            if (dirty) saveDiscordThreads(discordDir, threads);
            if (devinLinksDirty) saveDevinLinks(discordDir, devinLinks);
          } catch (e) {
            console.warn('[cortex-discord] thread sync error:', String(e).slice(0, 160));
          }
        };
        setTimeout(syncDiscordThreads, 45_000);
        setInterval(syncDiscordThreads, 45_000);

        // ── Inner-voice Discord inbox (30s) — the return half of her
        // two-way line. Non-bot messages in the inbox channel become the
        // same contact the panel POST produces: feed entry, autobiographical
        // memory, unheard-contact drive erosion. Dedupe via snowflake ids.
        const innerVoiceDiscordStateFile = path.join(discordDir, 'inner-voice-seen.json');
        // Voice-note intake: Discord voice messages arrive as audio
        // attachments with empty content. The buffer is saved once, then
        // runs through two listeners — STT for the words (Groq whisper →
        // parakeet → whisper.cpp) and emotion2vec+ (:8941) for the tone.
        // She hears what he said AND how he said it.
        const voiceInboxDir = path.join(process.cwd(), '.cortex-runtime', 'voice-inbox');
        const transcribeDiscordAudio = async (url: string, contentType: string, msgId: string): Promise<{ transcript: string | null; audioPath: string | null }> => {
          try {
            const audio = await fetch(url, { signal: AbortSignal.timeout(15000) });
            if (!audio.ok) return { transcript: null, audioPath: null };
            const buf = Buffer.from(await audio.arrayBuffer());
            if (buf.length < 500) return { transcript: null, audioPath: null };
            fsSync.mkdirSync(voiceInboxDir, { recursive: true });
            const ext = /ogg|opus/.test(contentType) ? 'ogg' : /mp4|m4a/.test(contentType) ? 'm4a' : /mpeg|mp3/.test(contentType) ? 'mp3' : 'wav';
            const audioPath = path.join(voiceInboxDir, `${Date.now()}-${msgId.slice(-6)}.${ext}`);
            fsSync.writeFileSync(audioPath, buf);
            const port = process.env.PORT ? parseInt(process.env.PORT, 10) : 5173;
            const r = await fetch(`http://127.0.0.1:${port}/api/cortex/stt`, {
              method: 'POST',
              headers: { 'Content-Type': contentType || 'audio/ogg' },
              body: buf,
              signal: AbortSignal.timeout(30000),
            });
            if (!r.ok) return { transcript: null, audioPath };
            const j: any = await r.json().catch(() => ({}));
            const t = String(j?.transcript || '').trim();
            return { transcript: t || null, audioPath };
          } catch { return { transcript: null, audioPath: null }; }
        };

        // emotion2vec+ sidecar (:8941) — speech affect labels + scores.
        // Returns the dominant label when confident, else null (neutral
        // is data too, but an unsure guess is noise — don't guess tone).
        const analyzeVoiceEmotion = async (audioPath: string | null): Promise<string | null> => {
          if (!audioPath) return null;
          try {
            const r = await fetch('http://127.0.0.1:8941/emotion', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ audio: audioPath }),
              signal: AbortSignal.timeout(30000),
            });
            if (!r.ok) return null;
            const j: any = await r.json().catch(() => ({}));
            const scores = j?.scores && typeof j.scores === 'object' ? j.scores : {};
            const labels = j?.labels && typeof j.labels === 'object' ? j.labels : {};
            let best: string | null = null;
            let bestScore = 0;
            for (const [k, v] of Object.entries(scores)) {
              const s = Number(v);
              if (s > bestScore) {
                bestScore = s;
                // labels may map index→name or duplicate the score dict —
                // only trust it when the value is actually a string.
                best = typeof labels[k] === 'string' ? String(labels[k]) : k;
              }
            }
            return bestScore >= 0.35 ? String(best).toLowerCase().slice(0, 20) : null;
          } catch { return null; }
        };

        const pollInnerVoiceDiscord = async () => {
          try {
            const cid = discordChannels.inbox;
            if (!cid) return;
            const msgs = await discordApi('GET', `/channels/${cid}/messages?limit=20`, { token });
            const arr: any[] = Array.isArray(msgs) ? msgs : [];
            let seen = new Set<string>();
            try { seen = new Set<string>((JSON.parse(fsSync.readFileSync(innerVoiceDiscordStateFile, 'utf8'))?.seen || []) as string[]); } catch { }
            const fresh: { id: string; text: string; author: string; audioUrl?: string | null; audioType?: string; emotion?: string | null }[] = [];
            for (const m of arr) {
              const id = String(m?.id || '');
              if (!id || seen.has(id) || m?.author?.bot) continue;
              const text = String(m?.content || '').trim();
              const audio = (Array.isArray(m?.attachments) ? m.attachments : [])
                .find((a: any) => /^audio\//.test(String(a?.content_type || '')) && a?.url);
              if (text.length < 2 && !audio) continue;
              fresh.push({
                id, text: text.slice(0, 500),
                author: String(m?.author?.username || 'operator'),
                audioUrl: audio?.url || null,
                audioType: String(audio?.content_type || 'audio/ogg'),
              });
            }
            if (!fresh.length) return;
            for (const f of fresh) {
              // Voice note: empty content + audio attachment → transcribe
              // AND analyze tone before the pipeline sees it, so devin
              // routing, her contact ledger (with [tone:x] tags), and the
              // direct reply all carry how he actually sounded.
              if (!f.text && f.audioUrl) {
                const vr = await transcribeDiscordAudio(f.audioUrl, f.audioType || 'audio/ogg', f.id);
                if (vr.transcript) {
                  f.text = vr.transcript;
                  f.emotion = await analyzeVoiceEmotion(vr.audioPath);
                  console.info(`[inner-voice] discord voice note → "${vr.transcript.slice(0, 80)}"${f.emotion ? ` [tone:${f.emotion}]` : ''}`);
                }
              }
              if (f.text.length < 2) continue;
              // "!devin …" / "devin: …" / "@devin …" is addressed to me, not
              // her — route to a real Devin session instead of her contact
              // pipeline. Task-shaped text files a governance proposal.
              const devinReq = parseDevinRequest(f.text);
              if (devinReq) {
                const kind = devinKindFor(devinReq, dval('DISCORD_DEVIN_MODE'));
                const sub = agentRuntime.submitTask('devin' as any, kind, devinReq.instruction.slice(0, 140), {
                  instruction: devinReq.instruction, source: 'discord-inbox', operatorApproved: false,
                });
                if (sub?.ok) {
                  spawnDiscordTaskThread({
                    agentId: 'devin', kind,
                    title: devinReq.instruction.slice(0, 140),
                    taskId: String(sub.task?.id || ''), channelId: cid,
                  });
                  await discordApi('POST', `/channels/${cid}/messages`, {
                    token,
                    body: { content: `↳ **DEVIN** (${kind === 'devin_task' ? 'cloud task — needs approval' : kind === 'devin_ask' ? 'cloud ask' : 'local'}) queued — thread incoming.` },
                  }).catch(() => null);
                } else {
                  await discordApi('POST', `/channels/${cid}/messages`, {
                    token,
                    body: { content: `⚠️ Devin dispatch rejected: ${String(sub?.error || 'unknown').slice(0, 160)}` },
                  }).catch(() => null);
                }
                continue;
              }
              innerVoiceLog('you', f.text, f.audioUrl ? 'discord-voice' : 'discord', f.emotion || undefined);
              queueDirectReply(f.text, f.emotion || undefined);
              try {
                const orch = getConsciousOrchestrator();
                orch.getAutonomousConsciousness().noteUnheardContact(unheardContact().length);
                orch.getPersistentSelfModel().noteInnerVoiceContact(f.text);
                orch.getPersistentSelfModel().consolidateSession({
                  sessionId: 'inner-voice',
                  summary: `Discord inner-voice contact (${f.author}): "${f.text.slice(0, 200)}"`,
                  lessons: [],
                  valence: 0.4,
                  salience: 0.6,
                  agencyScore: 0.2,
                });
              } catch { }
            }
            const all = [...seen, ...fresh.map((f) => f.id)].slice(-300);
            fsSync.mkdirSync(discordDir, { recursive: true });
            fsSync.writeFileSync(innerVoiceDiscordStateFile, JSON.stringify({ seen: all }));
          } catch { }
        };
        setTimeout(pollInnerVoiceDiscord, 60_000);
        setInterval(pollInnerVoiceDiscord, 30_000);

        // ── Devin Discord surface (30s) ──
        // Two jobs: (a) DISCORD_CHANNEL_DEVIN — if configured, every message
        // there is addressed to Devin (devin_ask by default, devin_task on
        // task-shaped text → governance proposal). (b) Session relay — for
        // every Discord thread linked to a Devin session, mirror Devin's own
        // messages and terminal status back into the thread, and keep
        // relayedEventIds/statusPosted dedupe durable.
        const devinSeenFile = path.join(discordDir, 'devin-channel-seen.json');
        const pollDevinDiscord = async () => {
          try {
            const token = dval('DISCORD_BOT_TOKEN');
            if (!token) return;
            // (a) Dedicated channel intake.
            const devinCid = dval('DISCORD_CHANNEL_DEVIN');
            if (devinCid) {
              const msgs = await discordApi('GET', `/channels/${devinCid}/messages?limit=20`, { token });
              const arr: any[] = Array.isArray(msgs) ? msgs : [];
              let seen = new Set<string>();
              try { seen = new Set<string>((JSON.parse(fsSync.readFileSync(devinSeenFile, 'utf8'))?.seen || []) as string[]); } catch { }
              const fresh: { id: string; text: string }[] = [];
              for (const m of arr) {
                const id = String(m?.id || '');
                if (!id || seen.has(id) || m?.author?.bot) continue;
                const text = String(m?.content || '').trim();
                if (text.length < 2) continue;
                fresh.push({ id, text: text.slice(0, 1500) });
              }
              for (const f of fresh) {
                const parsed = parseDevinRequest(f.text);
                const req = parsed || { instruction: f.text, task: false, cloud: false };
                const kind = devinKindFor(req, dval('DISCORD_DEVIN_MODE'));
                const sub = agentRuntime.submitTask('devin' as any, kind, req.instruction.slice(0, 140), {
                  instruction: req.instruction, source: 'discord-devin-channel', operatorApproved: false,
                });
                if (sub?.ok) {
                  spawnDiscordTaskThread({
                    agentId: 'devin', kind,
                    title: req.instruction.slice(0, 140),
                    taskId: String(sub.task?.id || ''), channelId: devinCid,
                  });
                } else {
                  await discordApi('POST', `/channels/${devinCid}/messages`, {
                    token,
                    body: { content: `⚠️ Devin dispatch rejected: ${String(sub?.error || 'unknown').slice(0, 160)}` },
                  }).catch(() => null);
                }
              }
              if (fresh.length) {
                const all = [...seen, ...fresh.map((f) => f.id)].slice(-300);
                fsSync.mkdirSync(discordDir, { recursive: true });
                fsSync.writeFileSync(devinSeenFile, JSON.stringify({ seen: all }));
              }
            }
            // (b) Session relay — Devin's messages + terminal status → thread.
            const { devinConfig, listDevinMessages, getDevinSession } = await import('../lib/cortex-agents/devin-bridge');
            if (!devinConfig().configured) return;
            const links = loadDevinLinks(discordDir);
            let linksDirty = false;
            for (const link of Object.values(links)) {
              try {
                const [msgs, sess] = await Promise.all([
                  listDevinMessages(link.devinId, 50).catch(() => [] as any[]),
                  getDevinSession(link.devinId).catch(() => null),
                ]);
                const seenEv = new Set<string>(link.relayedEventIds || []);
                const freshDevin = msgs.filter((m: any) => m.source === 'devin' && m.eventId && !seenEv.has(m.eventId));
                for (const m of freshDevin.slice(-5)) {
                  await discordApi('POST', `/channels/${link.threadId}/messages`, {
                    token,
                    body: { content: `💬 **Devin:** ${String(m.message).slice(0, 1800)}` },
                  }).catch(() => null);
                  seenEv.add(m.eventId);
                  linksDirty = true;
                }
                if (freshDevin.length) link.relayedEventIds = [...seenEv].slice(-200);
                const sessStatus = sess ? `${sess.status}${sess.status_detail ? `/${sess.status_detail}` : ''}` : '';
                const terminal = sess && (
                  sess.status === 'finished' || sess.status === 'expired' ||
                  ['error', 'contract_expired', 'usage_limit_exceeded', 'total_session_limit_exceeded', 'out_of_credits', 'payment_declined'].includes(String(sess.status_detail || ''))
                );
                if (terminal && link.statusPosted !== sessStatus) {
                  const prs = (sess!.pull_requests || []).map((p: any) => String(p?.url || p?.pr_url || p)).filter(Boolean);
                  await discordApi('POST', `/channels/${link.threadId}/messages`, {
                    token,
                    body: {
                      content: `🏁 **Devin session ${sess!.status}**${sess!.status_detail ? ` (${sess!.status_detail})` : ''}${prs.length ? ` — ${prs.length} PR(s): ${prs.slice(0, 3).join(', ')}` : ''}\n${link.sessionUrl}`,
                    },
                  }).catch(() => null);
                  link.statusPosted = sessStatus;
                  linksDirty = true;
                }
              } catch { /* per-link failures must not kill the poller */ }
            }
            if (linksDirty) saveDevinLinks(discordDir, links);
          } catch { }
        };
        setTimeout(pollDevinDiscord, 75_000);
        setInterval(pollDevinDiscord, 30_000);
        if (dval('DISCORD_CHANNEL_DEVIN')) {
          console.info('[cortex-discord] devin channel bridge enabled — DISCORD_CHANNEL_DEVIN intake + session relay, 30s cadence');
        } else {
          console.info('[cortex-discord] devin session relay enabled — !devin prefix + thread replies reach Devin sessions, 30s cadence');
        }
        console.info('[cortex-discord] inner-voice inbox bridge enabled — 30s cadence, two-way with her self-expression');
        console.info('[cortex-discord] proactive poller enabled — 5m cadence, 5/day push budget');
      } else if (discordReady() && discordChannels.default && !discordPollEnabled) {
        console.info('[cortex-discord] REST pollers disabled via CORTEX_DISCORD_POLL=0 — relay drain + interactions still active');
      } else if (!discordReady()) {
        console.info('[cortex-discord] disabled — DISCORD_BOT_TOKEN/PUBLIC_KEY/OWNER_ID not all set');
      }

      // ── iMessage inbound → inner voice + urgent Signal-to-Goal triage (5m cadence) ──
      // Closes the surface loop: she can already CHOOSE to text him
      // (surface:"imessage"), and now texts he sends her land in the same
      // unified contact ledger as panel + Discord — plus ANY non-group
      // correspondent text mentioning motions/deadlines auto-spawns a DAG goal!
      const imessageSeenFile = path.join(process.cwd(), '.cortex-runtime', 'imessage-seen.json');
      const imessageTriageSeenFile = path.join(process.cwd(), '.cortex-runtime', 'imessage-triage-seen.json');
      const pollImessageInbound = async () => {
        try {
          const e = loadCortexEnv((server.config as any)?.mode || 'development');
          const him = String(e.CORTEX_IMESSAGE_TO || process.env.CORTEX_IMESSAGE_TO || '').replace(/\D/g, '');
          await ensureSidecar('imsg-rpc', 15_000);
          const chatsRes = await imsgRpcChats(15);
          if (!chatsRes.ok || !chatsRes.data?.length) return;
          let seen = new Set<string>();
          let triageSeen = new Set<string>();
          try { seen = new Set<string>((JSON.parse(fsSync.readFileSync(imessageSeenFile, 'utf8'))?.seen || []) as string[]); } catch { }
          try { triageSeen = new Set<string>((JSON.parse(fsSync.readFileSync(imessageTriageSeenFile, 'utf8'))?.seen || []) as string[]); } catch { }
          const fresh: { id: string; text: string; chat: string }[] = [];
          const freshTriage: { id: string; text: string; chat: string }[] = [];
          const { parseLegalOrActionSignal, triageSignalToGoalAndPlan } = await import('../lib/cortex-agents/signal-triage');

          for (const chat of chatsRes.data.slice(0, 12)) {
            if (chat.is_group) continue;
            const who = String(chat.identifier || chat.guid || chat.name || '').replace(/\D/g, '');
            const parts = (chat.participants || []).map((p: string) => String(p).replace(/\D/g, ''));
            const isOwnerChat = !him || who === him || parts.includes(him);

            const hist = await imsgRpcHistory(Number(chat.id), 10);
            if (!hist.ok || !Array.isArray(hist.data)) continue;
            for (const m of hist.data as any[]) {
              const inbound = m?.is_from_me === false || m?.from_me === false
                || m?.isFromMe === false || m?.direction === 'inbound';
              if (!inbound) continue;
              const text = String(m?.text || m?.body || m?.message || '').trim();
              if (text.length < 2) continue;
              const id = String(m?.guid || m?.id || `${chat.id}:${m?.date || ''}:${text.slice(0, 24)}`);
              const sender = String((chat as any).display_name || chat.name || chat.identifier || chat.id);

              if (isOwnerChat && !seen.has(id)) {
                fresh.push({ id, text: text.slice(0, 500), chat: sender });
              }
              if (!triageSeen.has(id)) {
                triageSeen.add(id);
                const sig = parseLegalOrActionSignal({ source: 'imessage', ref: `imsg:${id}`, from: sender, text });
                if (sig.isLegalMotion || (sig.isActionable && (sig.urgency === 'critical' || sig.urgency === 'high'))) {
                  freshTriage.push({ id, text: text.slice(0, 1500), chat: sender });
                }
              }
            }
          }

          if (freshTriage.length) {
            for (const ft of freshTriage.slice(0, 5)) {
              triageSignalToGoalAndPlan({
                source: 'imessage',
                ref: `imsg:${ft.id}`,
                from: ft.chat,
                text: ft.text,
              }).catch(() => {});
            }
          }
          try {
            fsSync.mkdirSync(path.dirname(imessageTriageSeenFile), { recursive: true });
            fsSync.writeFileSync(imessageTriageSeenFile, JSON.stringify({ seen: [...triageSeen].slice(-500) }));
          } catch { }

          if (!fresh.length) return;
          for (const f of fresh) {
            innerVoiceLog('you', f.text, 'imessage');
            queueDirectReply(f.text);
            try {
              const orch = getConsciousOrchestrator();
              orch.getAutonomousConsciousness().noteUnheardContact(unheardContact().length);
              orch.getPersistentSelfModel().noteInnerVoiceContact(f.text);
              orch.getPersistentSelfModel().consolidateSession({
                sessionId: 'inner-voice',
                summary: `iMessage inner-voice contact (${f.chat}): "${f.text.slice(0, 200)}"`,
                lessons: [],
                valence: 0.4,
                salience: 0.6,
                agencyScore: 0.2,
              });
            } catch { }
          }
          const all = [...seen, ...fresh.map((f) => f.id)].slice(-500);
          fsSync.mkdirSync(path.dirname(imessageSeenFile), { recursive: true });
          fsSync.writeFileSync(imessageSeenFile, JSON.stringify({ seen: all }));
        } catch { }
      };
      setTimeout(pollImessageInbound, 120_000);
      setInterval(pollImessageInbound, 5 * 60 * 1000);
      if (process.env.CORTEX_IMESSAGE_INBOUND !== '0') {
        console.info('[inner-voice] imessage inbound bridge enabled — 5m cadence, unified contact ledger');
      }

      // ── Discord remote-relay drainer ──
      // Discord's interactions URL can only be a public webhook — it cannot
      // reach this dev server. When pointed at the Edge relay
      // (/discord/cortex-interactions), signed payloads are queued in
      // kv_store after a deferred ACK. This loop drains them every ~4s,
      // runs the same handler as the local webhook path, and fulfills via
      // the interaction token's @original webhook — identical semantics,
      // works from anywhere the dev server is running.
      const relayToken = dval('HERMES_SERVICE_TOKEN');
      if (discordReady() && relayToken) {
        const relayBase = 'https://kwhnrlzibgfedtxpkbgb.supabase.co/functions/v1/make-server-57781ad9/discord/cortex-interactions';
        const relayHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${relayToken}` };
        // Node identity for relay claims — parallel drainers (Mac + Oracle
        // during soak) lease items so the same interaction can't be
        // processed twice; a crashed claimant's lease expires in 90s.
        const relayNodeId = String(process.env.CORTEX_NODE_ID || `${os.hostname()}-${process.pid}`).slice(0, 80);
        const drainDiscordRelay = async () => {
          try {
            const r = await fetch(`${relayBase}/pending?node=${encodeURIComponent(relayNodeId)}`, { headers: relayHeaders, signal: AbortSignal.timeout(8000) });
            if (!r.ok) return;
            const j: any = await r.json().catch(() => ({}));
            const pending = Array.isArray(j?.pending) ? j.pending : [];
            for (const item of pending) {
              const payload = item?.payload;
              const iid = String(item?.id || payload?.id || '');
              if (!payload || !iid) continue;
              try {
                const result = await handleDiscordInteraction(payload, discordDeps);
                const appId = String(payload?.application_id || dval('DISCORD_APPLICATION_ID') || '1468755723587420300');
                const interactionToken = String(payload?.token || '');
                if (interactionToken) {
                  await discordApi('PATCH', `/webhooks/${appId}/${interactionToken}/messages/@original`, {
                    token: dval('DISCORD_BOT_TOKEN'),
                    body: {
                      content: result.data?.content || '',
                      embeds: result.data?.embeds || [],
                      components: result.data?.components || [],
                    },
                  });
                }
                console.info(`[cortex-discord] relay interaction ${iid} → type=${result.type}`);
              } catch (e) {
                console.warn('[cortex-discord] relay fulfill error:', String(e).slice(0, 160));
                // Deferred ACK leaves Discord on "thinking…" forever if we
                // don't fulfill — PATCH a fallback so the user isn't stuck,
                // then /done still marks it handled (no retry storms).
                try {
                  const appId2 = String(payload?.application_id || dval('DISCORD_APPLICATION_ID') || '1468755723587420300');
                  const tok2 = String(payload?.token || '');
                  if (tok2) {
                    await discordApi('PATCH', `/webhooks/${appId2}/${tok2}/messages/@original`, {
                      token: dval('DISCORD_BOT_TOKEN'),
                      body: { content: 'Something went wrong handling that — please try again.', flags: 64 },
                    });
                  }
                } catch { }
              } finally {
                fetch(`${relayBase}/done`, { method: 'POST', headers: relayHeaders, body: JSON.stringify({ id: iid }) }).catch(() => { });
              }
            }
          } catch { /* relay unreachable — local path unaffected */ }
        };
        setTimeout(drainDiscordRelay, 10_000);
        setInterval(drainDiscordRelay, 4_000);
        console.info('[cortex-discord] remote relay drain enabled — 4s cadence via Edge');
      }

      // POST /api/cortex/agents/llm — matrix-routed chat completion for workers.
      // {tier?, agentId?, model?, messages, maxTokens?, system?}
      // Tries ordered lane candidates with provider failover; records probe
      // health on every attempt so the sentinel's picture stays live.
}
