/**
 * Distribution + campaigns routes — extracted verbatim from
 * vite.config.ts (ELITE_AUDIT_2026-12 Phase 3): /api/cortex/campaigns
 * (registry, metrics, kill-switch eval), /api/cortex/videos,
 * /api/cortex/distribution/enqueue + portal-action (playwright
 * automation bridge). agentCors deferred (defined later in
 * configureServer — same pattern as cortex-observability-routes).
 */
import * as fsSync from 'fs';
import os from 'os';
import path from 'path';
import { execSync, spawn } from 'child_process';
import { discordApi } from '../lib/cortex-discord';
import { getAgentRuntime } from '../lib/cortex-agents/runtime';
import { enqueueDistributionItem, DISTRIBUTION_ITEM_TYPES } from '../lib/cortex-agents/distribution';

interface Deps {
  agentCors: (req: any, res: any) => void;
}

export function registerCortexDistributionRoutes(server: any, deps: Deps): void {
  const { agentCors } = deps;
  const agentRuntime = getAgentRuntime();
      // GET /api/cortex/campaigns — campaign registry merged with live queue
      // state. Campaigns live in storefront/campaigns.json; queue items join
      // via payload.campaignId or item.campaignId. Metrics are explicit
      // agent/Crew-updated fields — never inferred.
      server.middlewares.use('/api/cortex/campaigns', (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'GET') return next();
        agentCors(req, res);
        try {
          const sf = path.join(process.cwd(), 'storefront');
          const readJson = (p: string) => { try { return JSON.parse(fsSync.readFileSync(p, 'utf8')); } catch { return null; } };
          const registry = readJson(path.join(sf, 'campaigns.json')) || { campaigns: [] };
          const queue = readJson(path.join(sf, 'distribution-queue.json')) || { items: [] };
          const campaigns = (registry.campaigns || []).map((c: any) => {
            const items = (queue.items || []).filter((i: any) =>
              i.campaignId === c.id || (i.payload && i.payload.campaignId === c.id));
            const funnel = { queued: 0, running: 0, done: 0, failed: 0, pending: 0 };
            const verifiedUrls: string[] = [];
            for (const i of items) {
              const st = i.status === 'done' ? 'done' : i.status === 'failed' ? 'failed' : i.status === 'running' ? 'running' : 'pending';
              funnel[st] = (funnel[st] || 0) + 1;
              const r = i.result;
              if (r && typeof r === 'object') {
                if (Array.isArray(r.pins)) verifiedUrls.push(...r.pins.filter((u: any) => typeof u === 'string'));
                else if (typeof r.url === 'string') verifiedUrls.push(r.url);
                else if (typeof r.permalink === 'string' && r.posted) verifiedUrls.push(`https://www.reddit.com${r.permalink}`);
              }
            }
            const m = c.metrics || {};
            const kill = c.killSwitch || null;
            const killStatus = kill && typeof m.clicks === 'number'
              ? (m.clicks >= kill.threshold && !(m.sales > 0) ? 'TRIPPED' : m.clicks >= kill.threshold ? 'AT-RISK' : 'ARMED')
              : 'UNMEASURED';
            return { ...c, funnel, verifiedUrls: [...new Set(verifiedUrls)], killStatus };
          });
          res.end(JSON.stringify({ ok: true, checkedAt: new Date().toISOString(), campaigns }));
        } catch (e: any) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
        }
      });

      // POST /api/cortex/campaigns — create a campaign registry entry.
      // {id?, name, product, productUrl, price?, niche?, counselSession?,
      //  upsellTarget?, killSwitch?, channels?} — internal registry write,
      //  NOT an external publish (that stays Hard-lane).
      server.middlewares.use('/api/cortex/campaigns', (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method === 'GET') return next();
        if (req.method !== 'POST') return next();
        // '/api/cortex/campaigns' prefix-matches '/campaigns/metrics' —
        // yield so the dedicated metrics handler below can take it.
        if (req.url && req.url.startsWith('/metrics')) return next();
        let body = '';
        req.on('data', (c: any) => { body += c; if (body.length > 64_000) req.destroy(); });
        req.on('end', () => {
          try {
            const sf = path.join(process.cwd(), 'storefront');
            const regPath = path.join(sf, 'campaigns.json');
            const registry = (() => { try { return JSON.parse(fsSync.readFileSync(regPath, 'utf8')); } catch { return { campaigns: [] }; } })();
            const b = JSON.parse(body || '{}');
            // action:'update' — patch an existing campaign (status lifecycle,
            // price/niche/channels/killSwitch). Powers the console's controls.
            if (b.action === 'update') {
              const cid = String(b.id || b.campaignId || '');
              const c = (registry.campaigns || []).find((x: any) => x.id === cid);
              if (!c) throw new Error(`campaign '${cid}' not found`);
              const STATUSES = ['draft', 'live', 'paused', 'killed'];
              if (b.status !== undefined) {
                if (!STATUSES.includes(String(b.status))) throw new Error(`status must be one of ${STATUSES.join('/')}`);
                c.status = String(b.status);
                if (c.status === 'live' && !c.launchedAt) c.launchedAt = Date.now();
                if (c.status === 'killed') c.killedAt = Date.now();
              }
              for (const k of ['price', 'niche', 'upsellTarget', 'productUrl', 'product']) {
                if (b[k] !== undefined) c[k] = b[k] === null ? null : String(b[k]).slice(0, 300);
              }
              if (Array.isArray(b.channels)) c.channels = b.channels.map(String).slice(0, 12);
              if (b.killSwitch && typeof b.killSwitch === 'object') c.killSwitch = b.killSwitch;
              c.updatedAt = Date.now();
              fsSync.writeFileSync(regPath, JSON.stringify(registry, null, 2));
              res.writeHead(200, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ ok: true, id: c.id, status: c.status }));
            }
            if (!b.name || !b.productUrl) throw new Error('name + productUrl required');
            const id = String(b.id || b.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')).slice(0, 60);
            if ((registry.campaigns || []).some((c: any) => c.id === id)) throw new Error(`campaign '${id}' already exists`);
            registry.campaigns = registry.campaigns || [];
            registry.campaigns.push({
              id, name: String(b.name).slice(0, 140), product: String(b.product || b.name).slice(0, 200),
              productUrl: String(b.productUrl), price: b.price ? String(b.price) : null,
              niche: b.niche ? String(b.niche) : null, counselSession: b.counselSession || null,
              upsellTarget: b.upsellTarget || null, status: 'draft',
              createdAt: Date.now(), channels: Array.isArray(b.channels) ? b.channels : [],
              killSwitch: b.killSwitch || null,
              metrics: { clicks: null, sales: null, upsells: null },
            });
            fsSync.writeFileSync(regPath, JSON.stringify(registry, null, 2));
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, id }));
          } catch (e: any) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
          }
        });
      });

      // POST /api/cortex/campaigns/metrics — Crew/agent metric update.
      // {campaignId, clicks?, sales?, upsells?, revenue?} — merges into
      // campaigns.json, evaluates kill-switch, Discord-alerts once on TRIP.
      server.middlewares.use('/api/cortex/campaigns/metrics', async (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'POST') return next();
        let body = '';
        req.on('data', (c: any) => { body += c; if (body.length > 64_000) req.destroy(); });
        req.on('end', async () => {
          try {
            const sf = path.join(process.cwd(), 'storefront');
            const regPath = path.join(sf, 'campaigns.json');
            const registry = (() => { try { return JSON.parse(fsSync.readFileSync(regPath, 'utf8')); } catch { return { campaigns: [] }; } })();
            const b = JSON.parse(body || '{}');
            const c = (registry.campaigns || []).find((x: any) => x.id === b.campaignId);
            if (!c) throw new Error(`campaign '${b.campaignId}' not found`);
            c.metrics = c.metrics || {};
            for (const k of ['clicks', 'sales', 'upsells', 'impressions', 'saves']) {
              if (typeof b[k] === 'number') c.metrics[k] = b[k];
            }
            if (typeof b.revenue === 'number') {
              c.metrics.gumroad = { ...(c.metrics.gumroad || {}), totalEarnings: b.revenue, manualAt: new Date().toISOString() };
            }
            c.metrics.metricsUpdatedAt = new Date().toISOString();
            c.metrics.metricsSource = 'manual-api';

            // Kill-switch eval — alert once per campaign (killAlertedAt dedupe)
            const trippedAlerts: any[] = [];
            const ks = c.killSwitch;
            let killStatus = 'UNMEASURED';
            if (ks && typeof c.metrics.clicks === 'number') {
              const noSales = !(typeof c.metrics.sales === 'number' && c.metrics.sales > 0)
                && !((c.metrics.gumroad?.totalEarnings || 0) > 0) && c.metrics.sales !== 'see-gumroad';
              killStatus = c.metrics.clicks >= (ks.threshold || Infinity)
                ? (noSales ? 'TRIPPED' : 'AT-RISK')
                : 'ARMED';
              c.killStatus = killStatus;
              if (killStatus === 'TRIPPED' && !c.killAlertedAt) {
                c.killAlertedAt = new Date().toISOString();
                trippedAlerts.push({ name: c.name, clicks: c.metrics.clicks, threshold: ks.threshold, rule: ks.rule, productUrl: c.productUrl });
              }
            }
            // Persist BEFORE alerting — a slow/hung Discord call must never
            // lose the metric update or the TRIPPED state.
            fsSync.writeFileSync(regPath, JSON.stringify(registry, null, 2));
            for (const a of trippedAlerts) {
              const token = process.env.DISCORD_BOT_TOKEN;
              const channel = process.env.DISCORD_CHANNEL_ALERTS || process.env.DISCORD_CHANNEL_BRIEFS || process.env.DISCORD_CHANNEL_ID;
              if (!token || !channel) break;
              try {
                await Promise.race([
                  discordApi('POST', `/channels/${channel}/messages`, {
                    token,
                    body: { content: `⚠️ **CAMPAIGN KILL-SWITCH TRIPPED** — ${a.name}\n${a.clicks} clicks ≥ ${a.threshold} with 0 sales.\nRule: ${a.rule || 'kill SKU'}\n${a.productUrl || ''}`.slice(0, 1900) },
                  }),
                  new Promise((_, rej) => setTimeout(() => rej(new Error('discord timeout')), 10_000)),
                ]);
              } catch (e: any) { console.warn('[campaigns] discord alert failed:', String(e?.message || e).slice(0, 160)); }
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, campaignId: c.id, metrics: c.metrics, killStatus }));
          } catch (e: any) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
          }
        });
      });

      // GET /api/cortex/videos — rendered video library. Scans storefront for
      // *.mp4 under promo/render output dirs; returns servable /@fs/ URLs.
      server.middlewares.use('/api/cortex/videos', (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'GET') return next();
        agentCors(req, res);
        try {
          const sf = path.join(process.cwd(), 'storefront');
          const videos: any[] = [];
          const walk = (dir: string, depth: number) => {
            if (depth > 4 || videos.length > 200) return;
            let ents: fsSync.Dirent[] = [];
            try { ents = fsSync.readdirSync(dir, { withFileTypes: true }); } catch { return; }
            for (const ent of ents) {
              if (ent.name === 'node_modules' || ent.name.startsWith('.')) continue;
              const full = path.join(dir, ent.name);
              if (ent.isDirectory()) walk(full, depth + 1);
              else if (ent.name.toLowerCase().endsWith('.mp4')) {
                try {
                  const st = fsSync.statSync(full);
                  const projDir = path.dirname(full);
                  // campaign.json in the render dir or project root links a
                  // render to a campaign.
                  let campaignId: string | null = null;
                  for (const d of [projDir, path.dirname(projDir)]) {
                    try {
                      const cj = JSON.parse(fsSync.readFileSync(path.join(d, 'campaign.json'), 'utf8'));
                      campaignId = cj.campaignId || null;
                      if (campaignId) break;
                    } catch { /* no marker at this level */ }
                  }
                  videos.push({
                    name: ent.name,
                    path: full,
                    url: '/@fs' + full,
                    sizeBytes: st.size,
                    modifiedAt: st.mtimeMs,
                    project: path.relative(sf, projDir),
                    campaignId,
                  });
                } catch { /* skip unreadable */ }
              }
            }
          };
          walk(sf, 0);
          videos.sort((a, b) => b.modifiedAt - a.modifiedAt);
          res.end(JSON.stringify({ ok: true, checkedAt: new Date().toISOString(), videos }));
        } catch (e: any) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
        }
      });

      // POST /api/cortex/distribution/enqueue — {type, payload, notBefore?}
      // The producer side of the pipeline: agents, the Inbox, and scripts can
      // push real work items (reddit_comment, pinterest_pin, ...) into the
      // queue the distributor drains every 30min. Deduped by payload.
      server.middlewares.use('/api/cortex/distribution/enqueue', async (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'POST') return next();
        agentCors(req, res);
        try {
          let body = '';
          for await (const chunk of req) body += chunk;
          const { type, payload, notBefore } = JSON.parse(body || '{}');
          if (!type || typeof payload !== 'object' || payload === null) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: false, error: 'type and payload required', types: DISTRIBUTION_ITEM_TYPES }));
          }
          const result = enqueueDistributionItem(String(type), payload as Record<string, unknown>, notBefore ? Number(notBefore) : undefined);
          res.writeHead(result.ok ? 200 : 400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: result.ok, item: result.item, reason: result.reason, types: DISTRIBUTION_ITEM_TYPES }));
        } catch (e: any) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
        }
      });

      // POST /api/cortex/distribution/portal-action — interact with the live automation browser
      // and trigger store operations directly from the Cortex surface panel.
      server.middlewares.use('/api/cortex/distribution/portal-action', async (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        agentCors(req, res);
        if (req.method !== 'POST') return next();
        try {
          let body = '';
          for await (const chunk of req) body += chunk;
          const { action, target, platform } = JSON.parse(body || '{}');

          if (action === 'browser_shot') {
            const sf = path.join(process.cwd(), 'storefront');
            const targetStr = typeof target === 'string' ? target : '';
            try {
              execSync(`node "${path.join(sf, 'tools', 'browser-shot.mjs')}" ${targetStr ? `'${targetStr}'` : ''}`, { timeout: 30000, encoding: 'utf8' });
              res.writeHead(200, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ ok: true, message: 'Screenshot refreshed' }));
            } catch (err: any) {
              res.writeHead(500, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ ok: false, error: err.message }));
            }
          }

          if (action === 'switch_tab') {
            const urlTarget = String(target || '');
            const sf = path.join(process.cwd(), 'storefront');
            const script = `import("playwright-core").then(async ({ chromium }) => {
              const browser = await chromium.connectOverCDP("http://localhost:9225");
              const ctx = browser.contexts()[0];
              const pages = ctx.pages();
              let page = pages.find(p => p.url().includes("${urlTarget}"));
              if (!page && "${urlTarget}".startsWith("http")) {
                page = await ctx.newPage();
                await page.goto("${urlTarget}", { waitUntil: "domcontentloaded", timeout: 30000 });
              }
              if (page) {
                await page.bringToFront().catch(() => {});
                const fs = await import("fs");
                const buf = await page.screenshot({ type: "png" });
                fs.writeFileSync("${path.join(sf, 'browser', 'latest.png')}", buf);
                fs.writeFileSync("${path.join(sf, 'browser', 'latest.txt')}", Date.now() + " " + page.url());
              }
              await browser.close();
            });`;
            try {
              execSync(`node -e '${script.replace(/'/g, `'\\''`)}'`, { timeout: 35000, encoding: 'utf8' });
              res.writeHead(200, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ ok: true, switchedTo: urlTarget }));
            } catch (err: any) {
              res.writeHead(500, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ ok: false, error: err.message }));
            }
          }

          if (action === 'publish') {
            const plat = platform || 'all';
            const sf = path.join(process.cwd(), 'storefront');
            const pubScript = path.join(sf, 'tools', 'omni-publisher.mjs');
            const child = spawn('node', [pubScript, `--platform=${plat}`], {
              cwd: process.cwd(),
              detached: true,
              stdio: 'ignore',
            });
            child.unref();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: true, message: `Omni-publisher triggered for platform: ${plat}` }));
          }

          if (action === 'drain_queue') {
            const task = agentRuntime.submitTask('distributor', 'queue_process', 'Manual Distribution Queue Drain', {});
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: true, taskId: task.task?.id, status: task.task?.status }));
          }

          if (action === 'get_env') {
            const envPath = path.join(process.cwd(), '.env.local');
            let email = '';
            try {
              const content = fsSync.readFileSync(envPath, 'utf8');
              const m = content.match(/GUMROAD_EMAIL=(.*)/);
              if (m) email = m[1].replace(/["']/g, '').trim();
            } catch {}
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: true, email }));
          }

          if (action === 'click' || action === 'type' || action === 'press' || action === 'scroll' || action === 'fill_login') {
            const sf = path.join(process.cwd(), 'storefront');
            const { x, y, text, key, deltaY, email, password, target } = JSON.parse(body || '{}');
            try {
              const { chromium } = await import('playwright-core');
              const browser = await chromium.connectOverCDP('http://localhost:9225');
              const ctx = browser.contexts()[0];
              const pages = ctx.pages();

              let activeSub = target ? String(target) : '';
              if (!activeSub) {
                try {
                  const parts = fsSync.readFileSync(path.join(sf, 'browser', 'latest.txt'), 'utf8').trim().split(' ');
                  if (parts[1]) activeSub = parts[1].replace(/https?:\/\/(www\.)?/, '').split('/')[0];
                } catch {}
              }

              const page = (activeSub ? pages.find((p: any) => p.url().includes(activeSub)) : null)
                || pages.find((p: any) => !p.url().includes('localhost:5173'))
                || pages[0];
              if (!page) throw new Error('No active page found in automation Chrome');

              if (action === 'click') {
                await page.mouse.click(Number(x), Number(y));
              } else if (action === 'type') {
                await page.keyboard.type(String(text || ''));
              } else if (action === 'press') {
                await page.keyboard.press(String(key || 'Enter'));
              } else if (action === 'scroll') {
                await page.mouse.wheel(0, Number(deltaY || 300));
              } else if (action === 'fill_login') {
                const emailInp = page.locator('input[type="email"], input[name="email"], input[placeholder*="email" i], input[id*="email" i], input[name*="user" i]').first();
                if (await emailInp.count()) {
                  await emailInp.fill(String(email || ''));
                }
                const passInp = page.locator('input[type="password"], input[name="password"], input[id*="password" i]').first();
                if (await passInp.count()) {
                  await passInp.fill(String(password || ''));
                }
                const submitBtn = page.locator('button:has-text("Login"), button:has-text("Log in"), button:has-text("Sign in"), button:has-text("Continue"), button[type="submit"]').first();
                if (await submitBtn.count()) {
                  await submitBtn.click();
                  await Promise.race([
                    page.waitForNavigation({ timeout: 5000 }).catch(() => {}),
                    page.waitForTimeout(3000)
                  ]);
                }
              }

              // Take fresh screenshot after action (with short timeout so font loading never hangs)
              const buf = await page.screenshot({ type: 'png', timeout: 6000 }).catch(() => null);
              if (buf) {
                fsSync.writeFileSync(path.join(sf, 'browser', 'latest.png'), buf);
                fsSync.writeFileSync(path.join(sf, 'browser', 'latest.txt'), `${Date.now()} ${page.url()}\n`);
              }
              await browser.close().catch(() => {});

              res.writeHead(200, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ ok: true, url: page.url(), action }));
            } catch (err: any) {
              res.writeHead(500, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ ok: false, error: err.message }));
            }
          }

          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: `unknown action '${action}'` }));
        } catch (e: any) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
        }
      });

      // GET/POST /api/cortex/calendar/upcoming — server-side mirror of the
}
