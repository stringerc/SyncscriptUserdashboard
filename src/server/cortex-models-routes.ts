/**
 * Model registry + vision + breath + capabilities routes — extracted
 * verbatim from vite.config.ts (ELITE_AUDIT_2026-12 Phase 3): NIM
 * catalog cache, models/health|refresh|keyprobe, vision/analyze|shot,
 * breath (GAL vitals), capabilities. agentCors deferred (defined later
 * in configureServer).
 */
import * as fsSync from 'fs';
import path from 'path';
import { execSync } from 'child_process';
import { jsonRes, readBody } from './cortex-http';
import { peekGenerativeAttentionLoop } from '../lib/consciousness/generative-attention';
import { assessCoverage } from '../lib/cortex-agent/capability-map';
import { getAgentRuntime } from '../lib/cortex-agents/runtime';
import { clusterEpisodeEmbeddings } from '../lib/consciousness/episode-themes';
import { describeAttentionMeta } from '../lib/consciousness/attention-meta';
import { getInteroceptiveState } from '../lib/cortex-agent/interoceptive';
import { peekAttentionVetoAgent } from '../lib/consciousness/veto-agent';
import { planCoherence } from '../lib/cortex-agent/plan-coherence';
import { tailModelHealthHistory } from '../lib/cortex-agents/sentinel';

interface Deps {
  agentCors: (req: any, res: any) => void;
  setCortexCors: (req: any, res: any) => boolean;
  aiProviders: any[];
  keyProbeJobs: Map<number, { status: string; at: number; done: number; total: number; error?: string }>;
  runNimKeyProbe: (keyIdx: number) => any;
  providerFor: (name: string) => any;
  socialToM: { summary: () => any };
}

export function registerCortexModelsRoutes(server: any, deps: Deps): void {
  const { agentCors, setCortexCors, aiProviders, keyProbeJobs, runNimKeyProbe, providerFor, socialToM } = deps;
  const agentRuntime = getAgentRuntime();

      // NIM full-catalog cache — build.nvidia.com hosts ~95 NIMs but only
      // ~30 answer the OpenAI-compatible chat API. Fetch both, match by
      // normalized slug, refresh at most every 10 minutes.
      const normModel = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
      let nimCatalogCache: { at: number; entries: { name: string; slug: string; desc: string; chat: boolean }[] } | null = null;
      const fetchNimCatalog = async (apiKey?: string) => {
        if (nimCatalogCache && Date.now() - nimCatalogCache.at < 10 * 60_000) return nimCatalogCache;
        try {
          const [modelsRes, pageRes] = await Promise.all([
            apiKey
              ? fetch('https://integrate.api.nvidia.com/v1/models', { headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(10000) }).catch(() => null)
              : Promise.resolve(null),
            fetch('https://build.nvidia.com/models.md', { signal: AbortSignal.timeout(15000) }).catch(() => null),
          ]);
          const chatIds = new Set<string>();
          if (modelsRes?.ok) {
            const j: any = await modelsRes.json().catch(() => null);
            for (const m of j?.data || []) chatIds.add(normModel(String(m.id || '').split('/').pop() || ''));
          }
          const entries: { name: string; slug: string; desc: string; chat: boolean }[] = [];
          const seen = new Set<string>();
          if (pageRes?.ok) {
            const md = await pageRes.text();
            for (const line of md.split('\n')) {
              const m = line.match(/^- \[([^\]]+)\]\(([^)\s]+)\)\s*—\s*(.*)$/);
              if (!m) continue;
              const slug = (m[2].split('/').pop() || '').replace(/\.md$/, '');
              if (!slug || seen.has(slug)) continue;
              seen.add(slug);
              entries.push({ name: m[1], slug, desc: m[3].slice(0, 140), chat: chatIds.has(normModel(slug)) });
            }
          }
          nimCatalogCache = { at: Date.now(), entries };
        } catch { /* keep stale cache */ }
        return nimCatalogCache;
      };

      // GET /api/cortex/models/health — model registry dump.
      server.middlewares.use('/api/cortex/models/health', async (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'GET') return next();
        agentCors(req, res);
        const models = agentRuntime.matrix.allHealth();
        // Coverage-honest summary: catalog entries are probation-only and
        // most have never been probed — counting them as "unhealthy" lies.
        // Report routable-probed health and probation coverage separately.
        const byStatus: Record<string, number> = {};
        const byStatusProbed: Record<string, number> = {};
        let catalogTotal = 0, catalogProbed = 0, catalogRetired = 0, catalogUnprobed = 0;
        for (const m of models) {
          byStatus[m.status] = (byStatus[m.status] ?? 0) + 1;
          if (m.source === 'catalog') {
            catalogTotal++;
            if (m.status === 'retired') catalogRetired++;
            if (m.lastCheckAt) catalogProbed++;
            else if (m.status === 'unknown') catalogUnprobed++;
          } else {
            byStatusProbed[m.status] = (byStatusProbed[m.status] ?? 0) + 1;
          }
        }
        // Headline-first honesty: auditors kept quoting "N healthy out of
        // 476" — the raw catalog length — because the probed denominator was
        // nested in summary. Put the routable truth in the payload headline.
        const probedTotal = models.length - catalogTotal;
        const headline = `${byStatusProbed.healthy ?? 0} healthy, ${byStatusProbed.degraded ?? 0} degraded, ${byStatusProbed.down ?? 0} down, ${byStatusProbed.unknown ?? 0} unprobed of ${probedTotal} routable models` +
          (catalogTotal ? ` (+${catalogTotal} catalog: ${catalogRetired} retired, ${catalogUnprobed} unprobed, ${(byStatus.healthy ?? 0) - (byStatusProbed.healthy ?? 0)} promoted)` : '');
        // ── NVIDIA NIM key-pool visibility ──
        // The fleet runs up to 4 NIM keys behind one provider pool; probes
        // walk the pool in order and record which keyIndex served each
        // success. Failures record no keyIndex — but a success at index k
        // implies keys 0..k-1 failed that probe. Surface per-key stats so
        // a dying account is visible before it 402s the whole pool.
        let nim = null;
        try {
          const nimProv = aiProviders.find((p) => p.name === 'nvidia-nim') || null;
          const nimKeys = nimProv?.keys?.length
            ? nimProv.keys
            : (nimProv ? [nimProv.key, ...(nimProv.backupKey ? [nimProv.backupKey] : [])] : []);
          const histPath = path.join(process.cwd(), '.cortex-runtime', 'model-health-history.jsonl');
          const keyStats: Array<{
            serves: number; impliedFails: number; lastTs: number | null;
            lastModel: string | null; lastLatencyMs: number | null;
          }> = nimKeys.map(() => ({ serves: 0, impliedFails: 0, lastTs: null, lastModel: null, lastLatencyMs: null }));
          let poolFailures = 0, poolProbes = 0;
          const servedByKey = new Map<string, number>(); // modelId -> last keyIndex
          if (fsSync.existsSync(histPath) && nimKeys.length) {
            const lines = fsSync.readFileSync(histPath, 'utf8').trim().split('\n');
            for (const line of lines.slice(-8000)) {
              let rec: any;
              try { rec = JSON.parse(line); } catch { continue; }
              if (rec.provider !== 'nvidia-nim' && rec.provider !== 'nvidia-nim-550b') continue;
              poolProbes++;
              if (rec.ok && typeof rec.keyIndex === 'number' && rec.keyIndex < keyStats.length) {
                const ks = keyStats[rec.keyIndex];
                ks.serves++;
                for (let i = 0; i < rec.keyIndex; i++) keyStats[i].impliedFails++;
                ks.lastTs = rec.ts; ks.lastModel = rec.model; ks.lastLatencyMs = rec.latencyMs ?? null;
                servedByKey.set(rec.model, rec.keyIndex);
              } else if (!rec.ok) {
                poolFailures++;
              }
            }
          }
          const nimModels = models
            .filter((m: any) => m.provider === 'nvidia-nim' || m.provider === 'nvidia-nim-550b')
            .map((m: any) => ({
              id: m.id, provider: m.provider, status: m.status,
              latencyMsP50: m.latencyMsP50 ?? null,
              consecutiveFailures: m.consecutiveFailures ?? 0,
              cooldownUntil: m.cooldownUntil ?? null,
              servedByKey: servedByKey.has(m.id) ? servedByKey.get(m.id) : null,
            }))
            .sort((a: any, b: any) => (a.provider === b.provider ? a.id.localeCompare(b.id) : a.provider.localeCompare(b.provider)));
          const nimCat = await fetchNimCatalog(nimKeys[0]).catch(() => null);
          nim = {
            keyCount: nimKeys.length,
            catalogAll: nimCat?.entries ?? null,
            catalogChatCount: nimCat?.entries?.filter((e) => e.chat).length ?? null,
            keys: keyStats.map((ks, i) => ({
              index: i,
              label: `NIM-${i + 1}`,
              serves: ks.serves,
              impliedFails: ks.impliedFails,
              lastTs: ks.lastTs,
              lastModel: ks.lastModel,
              lastLatencyMs: ks.lastLatencyMs,
              // healthy = serving recently with few implied failures;
              // exhausted = long fail streak implied by later keys serving.
              state: ks.serves === 0 ? 'unused'
                : ks.impliedFails > ks.serves * 2 ? 'strained'
                : 'ok',
            })),
            pool: { probes: poolProbes, failures: poolFailures },
            models: nimModels,
            // Last per-key probe matrix (POST /api/cortex/models/keyprobe):
            // keyIndex -> { at, results: { modelId: { ok, latencyMs, httpStatus } } }
            keyProbe: (() => {
              try {
                return JSON.parse(fsSync.readFileSync(path.join(process.cwd(), '.cortex-runtime', 'nim-key-probe.json'), 'utf8'));
              } catch { return null; }
            })(),
          };
        } catch { /* nim section optional */ }

        res.end(JSON.stringify({
          ok: true,
          headline,
          models,
          nim,
          summary: {
            total: models.length,
            byStatus,
            // The fleet that can actually route today: matrix + promoted probes.
            probed: { total: probedTotal, byStatus: byStatusProbed },
            // Catalog probation: discovered/vetted catalog models separated from routable fleet.
            catalogProbation: { total: catalogTotal, probed: catalogProbed, retired: catalogRetired, unprobed: catalogUnprobed },
          },
          matrix: agentRuntime.matrix.snapshot(),
          history: tailModelHealthHistory(100),
        }));
      });

      // POST /api/cortex/models/refresh — manual catalog re-poll. NIM rotates
      // models in and out; this forces an immediate /v1/models fetch per
      // provider source, emits model.discovered for newcomers, and kicks a
      // probe cycle so fresh entries get vetted now, not on the interval.
      server.middlewares.use('/api/cortex/models/refresh', (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'POST') return next();
        agentCors(req, res);
        agentRuntime.refreshCatalogs()
          .then((r) => {
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ ok: true, ...r }));
          })
          .catch((err: any) => {
            res.statusCode = 500;
            res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
          });
      });

      // Shared vision call — walks the NIM key pool with failover.
      const visionAnalyze = async ({ imageB64, prompt, model }: { imageB64: string; prompt?: string; model?: string }) => {
        const prov = providerFor('nvidia-nim');
        if (!prov) return { ok: false as const, status: 503, error: 'nvidia-nim provider not configured' };
        const keyPool = prov.keys && prov.keys.length > 0 ? prov.keys : (prov.backupKey ? [prov.key, prov.backupKey] : [prov.key]);
        const started = Date.now();
        let lastStatus: number | string = 0;
        for (let keyIdx = 0; keyIdx < keyPool.length; keyIdx++) {
          try {
            const r = await fetch(prov.url, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${keyPool[keyIdx]}` },
              body: JSON.stringify({
                model,
                messages: [{
                  role: 'user',
                  content: [
                    { type: 'text', text: prompt },
                    { type: 'image_url', image_url: { url: imageB64 } },
                  ],
                }],
                max_tokens: 300,
                temperature: 0.2,
                stream: false,
              }),
              signal: AbortSignal.timeout(30000),
            });
            if (r.ok) {
              const j: any = await r.json();
              const text = j?.choices?.[0]?.message?.content
                ?? j?.choices?.[0]?.message?.reasoning_content
                ?? '';
              return { ok: true as const, status: 200, model, keyIndex: keyIdx, latencyMs: Date.now() - started, text: String(text).slice(0, 4000) };
            }
            lastStatus = r.status;
            try { await r.arrayBuffer(); } catch { /* drain */ }
            if (![401, 402, 403, 404, 429].includes(r.status) || keyIdx >= keyPool.length - 1) break;
          } catch {
            lastStatus = 'error';
            if (keyIdx >= keyPool.length - 1) break;
          }
        }
        return { ok: false as const, status: 502, error: `vision probe http ${lastStatus}`, model };
      };

      // POST /api/cortex/vision/analyze — send an image to a vision-language
      // model (default nvidia/nemotron-3.5-super-vl-120b-a12b, already the
      // fleet's top route) and get a text answer. Walks the NIM key pool
      // like probeFactory so a dead key fails over transparently.
      // Body: { image: '<base64|dataURL>', prompt?: string, model?: string }
      server.middlewares.use('/api/cortex/vision/analyze', (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'POST') return next();
        agentCors(req, res);
        const send = (code: number, obj: any) => {
          res.statusCode = code;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(obj));
        };
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', async () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const b64 = String(parsed?.image || '');
            const dataUrl = b64.startsWith('data:') ? b64 : `data:image/jpeg;base64,${b64}`;
            if (!b64 || b64.length < 100) return send(400, { ok: false, error: 'image (base64 or dataURL, >100 chars) required' });
            if (b64.length > 8 * 1024 * 1024) return send(413, { ok: false, error: 'image too large (max ~6MB binary)' });
            const model = String(parsed?.model || 'nvidia/nemotron-3.5-super-vl-120b-a12b');
            const prompt = String(parsed?.prompt || 'Describe what you see in this image in 2-3 sentences.');
            const result = await visionAnalyze({ imageB64: dataUrl, prompt, model });
            send(result.status, result);
          } catch (e: any) {
            send(400, { ok: false, error: String(e?.message || e).slice(0, 160) });
          }
        });
      });

      // POST /api/cortex/vision/shot — "verify with screenshot" in one call.
      // Optionally captures a FRESH screenshot of the automation Chrome
      // (storefront/tools/browser-shot.mjs, optional ?match=<url-substring>
      // or body.match), then runs it through the VL model.
      // Body/Query: { match?: string, prompt?: string, fresh?: boolean }
      // Response adds shotUrl + shotAt so callers know what was seen.
      server.middlewares.use('/api/cortex/vision/shot', (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'POST') return next();
        agentCors(req, res);
        const send = (code: number, obj: any) => {
          res.statusCode = code;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(obj));
        };
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', async () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const shotPath = path.join(process.cwd(), 'storefront', 'browser', 'latest.png');
            const shotTool = path.join(process.cwd(), 'storefront', 'tools', 'browser-shot.mjs');
            const match = String(parsed?.match || '');
            const fresh = parsed?.fresh !== false; // default: always capture fresh
            let shotUrl: string | null = null;
            if (fresh || !fsSync.existsSync(shotPath)) {
              try {
                const out = execSync(
                  `node "${shotTool}" ${match ? `'${match.replace(/'/g, '')}'` : ''}`,
                  { timeout: 30000, encoding: 'utf8' },
                );
                const m = /url:\s*(\S+)/.exec(out);
                if (m) shotUrl = m[1];
              } catch (e: any) {
                return send(502, { ok: false, error: `screenshot failed: ${String(e?.message || e).slice(0, 160)}` });
              }
            } else {
              try {
                const meta = fsSync.readFileSync(path.join(process.cwd(), 'storefront', 'browser', 'latest.txt'), 'utf8').trim().split(/\s+/);
                shotUrl = meta[1] || null;
              } catch { /* no meta */ }
            }
            if (!fsSync.existsSync(shotPath)) {
              return send(404, { ok: false, error: 'no screenshot captured' });
            }
            const b64 = fsSync.readFileSync(shotPath).toString('base64');
            const prompt = String(parsed?.prompt || 'Describe what is shown on this screen. Note any errors, dialogs, or anything that looks broken.');
            const model = String(parsed?.model || 'nvidia/nemotron-3.5-super-vl-120b-a12b');
            const result = await visionAnalyze({ imageB64: `data:image/png;base64,${b64}`, prompt, model });
            send(result.status, { ...result, shotUrl, shotAt: fsSync.statSync(shotPath).mtimeMs });
          } catch (e: any) {
            send(400, { ok: false, error: String(e?.message || e).slice(0, 160) });
          }
        });
      });

      // /api/cortex/models/keyprobe — per-key NIM availability matrix.
      // POST {key: N} starts a pinned-key probe of every routable NIM
      // model (async job — poll GET for progress). GET returns live job
      // states plus the persisted last-run matrix.
      server.middlewares.use('/api/cortex/models/keyprobe', (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        agentCors(req, res);
        const send = (code: number, obj: any) => {
          res.statusCode = code;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(obj));
        };
        const payload = () => {
          let persisted: any = null;
          try { persisted = JSON.parse(fsSync.readFileSync(path.join(process.cwd(), '.cortex-runtime', 'nim-key-probe.json'), 'utf8')); } catch { /* none yet */ }
          const jobs: Record<string, any> = {};
          for (const [k, j] of keyProbeJobs) jobs[String(k)] = j;
          return { ok: true, jobs, persisted };
        };
        if (req.method === 'GET') return send(200, payload());
        if (req.method !== 'POST') return next();
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const keyIdx = Number(parsed?.key);
            if (!Number.isInteger(keyIdx) || keyIdx < 0) return send(400, { ok: false, error: 'key (int >= 0) required' });
            const job = runNimKeyProbe(keyIdx);
            if (!job) return send(400, { ok: false, error: `no key at index ${keyIdx}` });
            send(200, { ok: true, job: { key: keyIdx, ...job } });
          } catch (e: any) {
            send(400, { ok: false, error: String(e?.message || e).slice(0, 120) });
          }
        });
      });

      // GET /api/cortex/breath — Generative Attention Loop vitals:
      // volitional depth composite, recent deliberation episodes, and
      // engineering alerts (depth dying / φ collapse / stale breath).
      // Honest scope: measures attention-selection quality, not experience.
      server.middlewares.use('/api/cortex/breath', (req: any, res: any, next: any) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
          return res.end();
        }
        if (req.method !== 'GET') return next();
        try {
          const gal = peekGenerativeAttentionLoop();
          if (!gal) {
            return jsonRes(res, 200, { ok: true, active: false, reason: 'no deliberation cycles yet' });
          }
          const depth = gal.getVolitionalDepth();
          const episodes = gal.getRecentEpisodes(12).map((e) => ({
            ts: e.ts, cycleId: e.cycleId, chosenKind: e.chosenKind,
            predicted: e.predictedScore, actual: e.actualScore,
            error: e.predictionError, phi: e.phi,
            vetoed: e.vetoedCount, phiRecovery: e.phiRecovery === true,
            recoveryApplied: e.recoveryApplied === true,
            metaVetoed: e.chosenMetaVetoed === true,
            selfValence: e.selfValence ?? null,
            vetoMargin: e.chosenVetoMargin ?? null,
            lookaheadChanged: e.lookaheadChanged ?? null,
            interoError: e.interoError ?? null,
            topVetoed: e.topVetoed ?? null,
            embedding: e.embedding ?? null,
          }));
          const vetoAgent = peekAttentionVetoAgent()?.getStats() ?? null;
          const alerts: string[] = [];
          const recentScored = episodes.filter((e) => e.actual != null);
          if (recentScored.length >= 10) {
            const meanDepth = recentScored.reduce((a, e) => a + (e.actual ?? 0), 0) / recentScored.length;
            if (meanDepth < 0.3) alerts.push('CONSCIOUSNESS DYING — mean broadcast outcome < 0.3 over last 10 cycles');
          }
          const last5 = episodes.slice(-5);
          if (last5.length >= 5 && last5.every((e) => e.phi != null && e.phi < 0.5)) {
            alerts.push('PHI COLLAPSE — integration proxy < 0.5 for 5 consecutive broadcasts');
          }
          const recoveryRate = depth.phiRecoveryRate;
          if (recoveryRate > 0.2) alerts.push(`BREATH SHALLOW — φ-recovery on ${(recoveryRate * 100).toFixed(0)}% of cycles (>20%)`);
          const lastTs = episodes.length ? episodes[episodes.length - 1].ts : 0;
          if (lastTs && Date.now() - lastTs > 10 * 60 * 1000) {
            alerts.push('BREATH HOLD — no deliberation episode in >10min');
          }
          if (vetoAgent && vetoAgent.evaluations >= 50 && !vetoAgent.inLibetBand) {
            const band = vetoAgent.band;
            alerts.push(`VETO RATE OUT OF BAND — ${(vetoAgent.vetoRate * 100).toFixed(1)}% vs Libet ${(band.min * 100).toFixed(0)}–${(band.max * 100).toFixed(0)}% target (threshold regulating)`);
          }
          const allEpisodes = gal.getRecentEpisodes(100);
          const themes = clusterEpisodeEmbeddings(allEpisodes);
          const metaAttention = describeAttentionMeta(allEpisodes);
          let interoception = null;
          try {
            const s = getInteroceptiveState();
            interoception = {
              error: s.error, surprise: s.surprise, capacity: s.capacity,
              level: s.level, vitals: s.vitals,
            };
          } catch { /* interoception optional */ }
          return jsonRes(res, 200, {
            ok: true, active: true,
            depth,
            episodes,
            themes,
            metaAttention,
            interoception,
            socialToM: (() => { try { return socialToM.summary(); } catch { return null; } })(),
            planCoherence: (() => { try { return planCoherence(); } catch { return null; } })(),
            vetoAgent,
            alerts,
            honesty: 'engineering proxies for attention-selection quality — not a measure of experience',
          });
        } catch (e: any) {
          return jsonRes(res, 500, { ok: false, error: String(e?.message || e).slice(0, 300) });
        }
      });

      // GET /api/cortex/capabilities — goal-driven coverage map: every
      // active goal's inferred capabilities marked covered/missing with
      // the assets backing them. POST {run:true, fileGaps:true} re-assesses
      // and files strategy proposals for missing coverage.
      server.middlewares.use('/api/cortex/capabilities', async (req: any, res: any) => {
        if (!setCortexCors(req, res)) return jsonRes(res, 403, { ok: false, error: 'forbidden' });
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        if (req.method === 'GET') {
          try {
            return jsonRes(res, 200, { ok: true, ...assessCoverage() });
          } catch (e: any) {
            return jsonRes(res, 500, { ok: false, error: String(e?.message || e).slice(0, 300) });
          }
        }
        if (req.method === 'POST') {
          const body = JSON.parse(await readBody(req) || '{}');
          try {
            const assessment = assessCoverage({ fileGaps: body?.fileGaps === true });
            return jsonRes(res, 200, { ok: true, ...assessment });
          } catch (e: any) {
            return jsonRes(res, 500, { ok: false, error: String(e?.message || e).slice(0, 300) });
          }
        }
        return jsonRes(res, 405, { ok: false, error: 'method not allowed' });
      });
}
