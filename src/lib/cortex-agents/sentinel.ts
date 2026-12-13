/**
 * Model Sentinel — autonomous model availability watchdog.
 *
 * Two duties:
 *  1. Catalog watch: poll provider model listings (NIM /v1/models today),
 *     diff against known models, emit model.discovered for newcomers.
 *  2. Health probes: minimal chat-completion probes against every model the
 *     matrix actually routes to, plus spot checks on catalog entries.
 *
 * Critical-path honesty: catalog fetches and probes are raw HTTPS calls.
 * The Sentinel's own optional analysis NEVER depends on the models it
 * monitors — it keeps reporting even in a total provider outage.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ModelMatrix } from './registry';
import type { AgentEvent, ModelHealth } from './types';

export interface CatalogSource {
  provider: string;
  /** Returns raw model id list, or throws. */
  fetchIds(): Promise<string[]>;
}

export interface ProbeResult {
  latencyMs: number;
  /** Index into the provider's key pool that served the probe, when known. */
  keyIndex?: number;
}

export interface ProbeTarget {
  provider: string;
  model: string;
  /** Sends a minimal completion; resolves latency/keyIndex or throws. */
  probe(): Promise<ProbeResult>;
}

const HEALTH_HISTORY_FILE = path.join(
  process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime'),
  'model-health-history.jsonl',
);
const HEALTH_HISTORY_MAX_BYTES = 2_000_000;

function healthHistoryPath(): string {
  return HEALTH_HISTORY_FILE;
}

/** Append one probe outcome. Failures and status transitions always land;
 *  callers decide what to log so healthy probes stay silent. */
function appendHealthHistory(rec: Record<string, unknown>): void {
  try {
    try {
      const st = fs.statSync(HEALTH_HISTORY_FILE);
      if (st.size > HEALTH_HISTORY_MAX_BYTES) {
        const tail = fs.readFileSync(HEALTH_HISTORY_FILE, 'utf8').split('\n').slice(-4000).join('\n');
        fs.writeFileSync(HEALTH_HISTORY_FILE, tail, 'utf8');
      }
    } catch { /* first write */ }
    fs.appendFileSync(HEALTH_HISTORY_FILE, JSON.stringify({ ts: Date.now(), ...rec }) + '\n', 'utf8');
  } catch { /* telemetry must never break probing */ }
}

/** Tail the durable health history — newest last. Used by status surfaces. */
export function tailModelHealthHistory(limit = 100): Record<string, unknown>[] {
  try {
    const lines = fs.readFileSync(HEALTH_HISTORY_FILE, 'utf8').trim().split('\n').filter(Boolean);
    return lines.slice(-limit).map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter((x): x is Record<string, unknown> => !!x);
  } catch { return []; }
}

const CATALOG_INTERVAL_MS = 5 * 60_000;
const PROBE_INTERVAL_MS = 60_000;
const PROBE_TIMEOUT_MS = 15_000;
const MAX_LANE_PROBES_PER_CYCLE = 14;
const MAX_PROBATION_PER_CYCLE = 16;
const PROBE_CONCURRENCY = 4;

export interface ProbeSweepSummary {
  probed: number;
  ok: number;
  failed: number;
  promoted: number;
  retired: number;
  quarantined: Record<string, number>;
  remainingUnprobed: number;
}

export class ModelSentinel {
  private timerCatalog: ReturnType<typeof setInterval> | null = null;
  private timerProbe: ReturnType<typeof setInterval> | null = null;
  private probing = false;
  private knownCatalogIds = new Set<string>();
  private lastLoggedStatus = new Map<string, string>();
  lastCatalogScan: { at: number; perProvider: Record<string, { ids: number; discovered: number }> } | null = null;
  lastSweep: (ProbeSweepSummary & { at: number }) | null = null;

  constructor(
    private matrix: ModelMatrix,
    private emit: (e: AgentEvent) => void,
    private catalogSources: CatalogSource[] = [],
    private probeFactory?: (provider: string, model: string) => ProbeTarget['probe'],
  ) {}

  start() {
    if (this.timerCatalog || this.timerProbe) return;
    void (async () => {
      await this.catalogScan();
      await this.drainProbation(6, 20);
    })();
    this.timerCatalog = setInterval(() => void this.catalogScan(), CATALOG_INTERVAL_MS);
    this.timerProbe = setInterval(() => void this.probeCycle(), PROBE_INTERVAL_MS);
    this.timerCatalog.unref?.();
    this.timerProbe.unref?.();
  }

  stop() {
    if (this.timerCatalog) clearInterval(this.timerCatalog);
    if (this.timerProbe) clearInterval(this.timerProbe);
    this.timerCatalog = this.timerProbe = null;
  }

  /** One catalog poll — exported for tests and manual scans. */
  async catalogScan(): Promise<number> {
    let discovered = 0;
    const perProvider: Record<string, { ids: number; discovered: number }> = {};
    for (const src of this.catalogSources) {
      const slot = (perProvider[src.provider] = { ids: 0, discovered: 0 });
      try {
        const ids = await src.fetchIds();
        slot.ids = ids.length;
        for (const id of ids) {
          const isNew = !this.knownCatalogIds.has(`${src.provider}:${id}`);
          this.knownCatalogIds.add(`${src.provider}:${id}`);
          if (isNew && this.matrix.discover(src.provider, id)) {
            const h = this.matrix.healthOf(src.provider, id);
            if (h) {
              this.emit({ type: 'model.discovered', model: h, at: Date.now() });
              discovered++;
              slot.discovered++;
            }
          }
        }
      } catch {
        // Catalog source down — recorded nowhere fatal; health probes carry
        // the actual routing signal. Sentinel must not die with its sources.
      }
    }
    this.matrix.pruneNonChat();
    this.lastCatalogScan = { at: Date.now(), perProvider };
    return discovered;
  }

  private remainingUnprobedCount(): number {
    return this.matrix.allHealth().filter(
      (h) => h.source === 'catalog' && h.status === 'unknown' && h.lastCheckAt == null,
    ).length;
  }

  private async runProbeBatch(targets: { provider: string; model: string }[]): Promise<ProbeSweepSummary> {
    const summary: ProbeSweepSummary = {
      probed: 0,
      ok: 0,
      failed: 0,
      promoted: 0,
      retired: 0,
      quarantined: {},
      remainingUnprobed: 0,
    };
    if (!this.probeFactory || targets.length === 0) {
      summary.remainingUnprobed = this.remainingUnprobedCount();
      return summary;
    }

    const retiredBefore = new Set(
      this.matrix.allHealth().filter((h) => h.status === 'retired').map((h) => `${h.provider}:${h.id}`),
    );
    const healthyCatalogBefore = new Set(
      this.matrix.allHealth().filter((h) => h.source === 'catalog' && h.status === 'healthy').map((h) => `${h.provider}:${h.id}`),
    );
    const billing402Hits = new Map<string, number>();
    const quarantinedProviders = new Set<string>();
    let cursor = 0;

    const worker = async () => {
      while (cursor < targets.length) {
        const t = targets[cursor++];
        if (!t) break;
        const before = this.matrix.healthOf(t.provider, t.model);
        if (
          before?.source === 'catalog' &&
          !t.model.endsWith(':free') &&
          quarantinedProviders.has(t.provider)
        ) {
          continue;
        }
        const isCatalog = before?.source === 'catalog';
        const probe = this.probeFactory!(t.provider, t.model);
        const started = Date.now();
        const key = `${t.provider}:${t.model}`;
        summary.probed++;
        try {
          const res = await Promise.race([
            probe(),
            new Promise<never>((_, rej) =>
              setTimeout(() => rej(new Error('probe timeout')), PROBE_TIMEOUT_MS)),
          ]);
          const latencyMs = res?.latencyMs ?? Date.now() - started;
          const h = this.matrix.recordProbe(t.provider, t.model, true, latencyMs);
          summary.ok++;
          this.emit({ type: 'model.health', model: h, at: Date.now() });
          const prev = this.lastLoggedStatus.get(key);
          if (prev !== h.status) {
            this.lastLoggedStatus.set(key, h.status);
            appendHealthHistory({
              provider: t.provider, model: t.model, ok: true, latencyMs,
              keyIndex: res?.keyIndex, health: h.status,
              consecutiveFailures: h.consecutiveFailures, cooldownUntil: h.cooldownUntil,
            });
          }
        } catch (e: any) {
          const httpStatus = typeof e?.status === 'number' ? e.status : undefined;
          const reason = httpStatus ? `http ${httpStatus}` : String(e?.message || e).slice(0, 80);
          const permanent = httpStatus != null && (
            isCatalog
              ? [401, 402, 403, 404, 410].includes(httpStatus)
              : [401, 402, 403, 410].includes(httpStatus)
          );
          const h = this.matrix.recordProbe(t.provider, t.model, false, undefined, permanent, reason);
          summary.failed++;
          this.emit({ type: 'model.health', model: h, at: Date.now() });
          this.lastLoggedStatus.set(key, h.status);
          appendHealthHistory({
            provider: t.provider, model: t.model, ok: false,
            httpStatus, permanent, error: String(e?.message || e).slice(0, 160),
            health: h.status, consecutiveFailures: h.consecutiveFailures,
            cooldownUntil: h.cooldownUntil,
          });

          if (isCatalog && httpStatus === 402 && !t.model.endsWith(':free') && !quarantinedProviders.has(t.provider)) {
            const hits = (billing402Hits.get(t.provider) ?? 0) + 1;
            billing402Hits.set(t.provider, hits);
            if (hits >= 3) {
              quarantinedProviders.add(t.provider);
              const qCount = this.matrix.quarantineProviderCatalog(
                t.provider,
                (entry) => entry.status !== 'healthy' && !entry.id.endsWith(':free'),
                'provider billing exhausted (http 402)',
              );
              if (qCount > 0) {
                summary.quarantined[t.provider] = (summary.quarantined[t.provider] ?? 0) + qCount;
                appendHealthHistory({
                  provider: t.provider,
                  model: '*catalog-paid*',
                  ok: false,
                  httpStatus: 402,
                  permanent: true,
                  error: `Auto-quarantined ${qCount} unprobed paid catalog model(s) on 402 billing exhaustion`,
                  health: 'retired',
                });
              }
            }
          }
        }
      }
    };

    const workers = Array.from({ length: Math.min(PROBE_CONCURRENCY, targets.length) }, () => worker());
    await Promise.all(workers);
    for (const h of this.matrix.allHealth()) {
      const k = `${h.provider}:${h.id}`;
      if (h.status === 'retired' && !retiredBefore.has(k)) summary.retired++;
      if (h.source === 'catalog' && h.status === 'healthy' && !healthyCatalogBefore.has(k)) summary.promoted++;
    }
    summary.remainingUnprobed = this.remainingUnprobedCount();
    this.lastSweep = { ...summary, at: Date.now() };
    return summary;
  }

  /** Autonomous periodic cycle: rehabilitates due lane members (skipping
   *  models still in cooldown) AND drains a dedicated catalog probation slice
   *  so probation never starves behind matrix routes. */
  async probeCycle(): Promise<ProbeSweepSummary | null> {
    if (this.probing || !this.probeFactory) return null;
    this.probing = true;
    try {
      const now = Date.now();
      const targets: { provider: string; model: string }[] = [];
      const seen = new Set<string>();
      for (const c of this.matrix.rehabilitationTargets(now).slice(0, MAX_LANE_PROBES_PER_CYCLE)) {
        const k = `${c.provider}:${c.model}`;
        if (seen.has(k)) continue;
        seen.add(k);
        targets.push(c);
      }
      for (const c of this.matrix.allProbationTargets(now).slice(0, MAX_PROBATION_PER_CYCLE)) {
        const k = `${c.provider}:${c.model}`;
        if (seen.has(k)) continue;
        seen.add(k);
        targets.push(c);
      }
      return await this.runProbeBatch(targets);
    } finally {
      this.probing = false;
    }
  }

  private mergeSweepSummary(totals: ProbeSweepSummary, part: ProbeSweepSummary): void {
    totals.probed += part.probed;
    totals.ok += part.ok;
    totals.failed += part.failed;
    totals.promoted += part.promoted;
    totals.retired += part.retired;
    totals.remainingUnprobed = part.remainingUnprobed;
    for (const [p, n] of Object.entries(part.quarantined)) {
      totals.quarantined[p] = (totals.quarantined[p] ?? 0) + n;
    }
  }

  /** Rapid backlog drain used on boot and manual /api/cortex/models/refresh. */
  async drainProbation(maxBatches = 6, batchSize = 20): Promise<ProbeSweepSummary> {
    const totals: ProbeSweepSummary = {
      probed: 0,
      ok: 0,
      failed: 0,
      promoted: 0,
      retired: 0,
      quarantined: {},
      remainingUnprobed: this.remainingUnprobedCount(),
    };
    if (this.probing || !this.probeFactory) return totals;
    this.probing = true;
    try {
      const laneDue = this.matrix.rehabilitationTargets(Date.now()).slice(0, MAX_LANE_PROBES_PER_CYCLE);
      if (laneDue.length) this.mergeSweepSummary(totals, await this.runProbeBatch(laneDue));
      for (let b = 0; b < maxBatches; b++) {
        const batch = this.matrix.allProbationTargets(Date.now()).slice(0, batchSize);
        if (!batch.length) break;
        const r = await this.runProbeBatch(batch);
        this.mergeSweepSummary(totals, r);
        if (r.probed === 0) break;
      }
      totals.remainingUnprobed = this.remainingUnprobedCount();
      this.lastSweep = { ...totals, at: Date.now() };
      return totals;
    } finally {
      this.probing = false;
    }
  }
}
