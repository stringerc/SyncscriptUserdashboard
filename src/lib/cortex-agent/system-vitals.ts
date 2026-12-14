/**
 * system-vitals.ts — live host truth for Cortex's own narration.
 *
 * Failure mode this kills: the agent citing stale numbers from context
 * ("10/10 SLOs", "port 5180", "26 dirty files", "memory 98%") instead of
 * measuring. One deterministic call returns the current truth: server,
 * git, resilience gate, memory, model fleet, workspace roots.
 * Everything is a local file read or bounded exec — sub-100ms, no LLM.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { getCrossSessionChangelog, getFleetLedgerSnapshot } from './fleet-ledger';
import { getActiveWiringDigest, loadRuntimeConfig } from './runtime-wiring';
import { getSelfModel } from './self-model';
import { getSelfState, selfStateDigest } from './self-state';
import { maintainSelfManifest, selfManifestDiff } from './self-manifest';
import { kevHealth } from './kev';
import { activeDirectives } from './self-improvement';

const IS_NODE = typeof window === 'undefined' && typeof process !== 'undefined' && !!process?.versions?.node;
const runtimeDir = (): string =>
  IS_NODE ? path.resolve(process.cwd(), '.cortex-runtime') : '.cortex-runtime';

function getWorkspaceRoots() {
  const cwd = IS_NODE ? process.cwd() : '.';
  return [
    { path: cwd, role: 'SyncScript repo root (Cortex source, vite.config.ts)' },
    { path: '/Users/Apple/cortex-repos', role: 'Cortex packages + LAUNCH_PLAN.md + RELEASE_STRATEGY.md' },
    { path: '/Users/Apple/openclaw-node', role: 'OpenClaw source' },
    { path: '/Users/Apple/.openclaw', role: 'OpenClaw state, skills, config, gateway logs' },
    { path: '/Users/Apple/Legal/Custody', role: 'Custody litigation workspace — AGENTS.md/MEMORY.md rules apply (record before narrative, cite everything, flag GAPS)' },
    { path: runtimeDir(), role: 'Cortex runtime state (tenants.json, tenant1.key, health/capability/resilience JSONL)' },
  ];
}

export const WORKSPACE_ROOTS = IS_NODE ? getWorkspaceRoots() : [];

function gitVitals(): Record<string, unknown> {
  return { ...getCrossSessionChangelog({ commitLimit: 10, fileLimit: 20 }) };
}

const RESILIENCE_STALE_MS = 30 * 60_000;

function resilienceVitals(): Record<string, unknown> {
  try {
    const r = JSON.parse(fs.readFileSync(path.join(runtimeDir(), 'resilience-report.json'), 'utf8'));
    const slos = Array.isArray(r?.slos) ? r.slos : [];
    const ranAt = Number(r?.ranAt) || 0;
    const edgeCheckedAt = Number(r?.edgeCheckedAt) || ranAt;
    const passing = slos.filter((s: any) => s?.pass).length;
    const failingSlos = slos
      .filter((s: any) => !s?.pass)
      .map((s: any) => ({
        name: s?.name,
        component: s?.component || 'unknown',
        category: s?.category || 'config',
        target: s?.target,
        actual: s?.actual,
        rootCause: s?.rootCause || s?.detail || s?.actual,
        remedy: s?.remedy,
        actionable: s?.actionable ?? true,
        cached: s?.cached === true,
      }));
    const localFailingCount = failingSlos.filter((s: any) => s.category !== 'external_quota').length;
    const externalQuotaCount = failingSlos.filter((s: any) => s.category === 'external_quota').length;
    const headline = failingSlos.length === 0
      ? `${passing}/${slos.length} SLOs passing`
      : `${passing}/${slos.length} SLOs passing — failing: ${failingSlos.map((s: any) => `${s.name} [${s.category}: ${s.rootCause}]`).join('; ')}`;
    return {
      pass: r?.pass === true,
      slosTotal: slos.length,
      slosPassing: passing,
      localFailingCount,
      externalQuotaCount,
      failingSlos,
      headline,
      mode: r?.mode || 'full',
      burnSummary: r?.burnSummary ?? null,
      ranAt,
      ageMinutes: ranAt ? Math.round((Date.now() - ranAt) / 60000) : null,
      edgeAgeMinutes: edgeCheckedAt ? Math.round((Date.now() - edgeCheckedAt) / 60000) : null,
      stale: ranAt ? Date.now() - ranAt > RESILIENCE_STALE_MS : true,
      cadence: '15m continuous (local) + 6h/on-demand (Edge)',
    };
  } catch {
    return { error: 'no resilience report — run POST /api/cortex/resilience {run:true}' };
  }
}

function modelVitals(): Record<string, unknown> {
  try {
    const r = JSON.parse(fs.readFileSync(path.join(runtimeDir(), 'model-registry.json'), 'utf8'));
    const models = Array.isArray(r?.models) ? r.models : [];
    const by: Record<string, number> = {};
    // Honest split: catalog entries are probation-only (discovered, mostly
    // never probed, unroutable). Counting them as fleet health lies — the
    // digest must show the routable-probed denominator separately.
    const probedBy: Record<string, number> = {};
    let catalogTotal = 0, catalogProbed = 0, catalogRetired = 0, catalogUnprobed = 0, probedTotal = 0;
    for (const m of models) {
      const st = String(m?.status || 'unknown');
      by[st] = (by[st] || 0) + 1;
      if (m?.source === 'catalog') {
        catalogTotal++;
        if (st === 'retired') catalogRetired++;
        if (m?.lastCheckAt) catalogProbed++;
        else if (st === 'unknown') catalogUnprobed++;
      } else {
        probedTotal++;
        probedBy[st] = (probedBy[st] || 0) + 1;
      }
    }
    // Unambiguous headline — JSON consumers (chat path, agents) cite
    // this verbatim instead of doing arithmetic on total/byStatus and
    // inflating catalog probation into "fleet healthy" claims.
    const pcounts = Object.entries(probedBy).map(([k, n]) => `${n} ${k}`).join(', ') || 'none probed';
    const catSummary = catalogTotal > 0
      ? ` (+${catalogTotal} catalog: ${catalogRetired} retired, ${catalogUnprobed} unprobed, ${(by.healthy || 0) - (probedBy.healthy || 0)} promoted)`
      : '';
    const headline = `${probedTotal} routable: ${pcounts}${catSummary}`;
    return {
      total: models.length,
      byStatus: by,
      probed: { total: probedTotal, byStatus: probedBy },
      catalogProbation: { total: catalogTotal, probed: catalogProbed, retired: catalogRetired, unprobed: catalogUnprobed },
      headline,
      savedAt: r?.savedAt ?? null,
    };
  } catch {
    return { error: 'no model registry — sentinel has not run yet' };
  }
}

function memVitals(): Record<string, unknown> {
  // os.freemem() on macOS counts only truly-free pages and reads near-zero
  // under normal pressure — misleading. memory_pressure's "free percentage"
  // includes purgeable/inactive and matches what Activity Monitor shows.
  try {
    const out = childProcess.execFileSync('memory_pressure', [], { encoding: 'utf8', timeout: 3000 });
    const m = out.match(/System-wide memory free percentage:\s*(\d+)%/);
    if (m) return { freePct: Number(m[1]), source: 'memory_pressure' };
  } catch { }
  const totalMem = os.totalmem();
  return { freePct: Math.round((os.freemem() / totalMem) * 100), source: 'os.freemem (fallback — reads low on macOS)' };
}

export function getSystemVitals(): Record<string, unknown> {
  if (!IS_NODE) return { ts: Date.now(), browser: true };
  const ledger = getFleetLedgerSnapshot({ commitLimit: 10, fileLimit: 20, taskLimit: 12, initiativeLimit: 10 });
  return {
    ts: Date.now(),
    server: {
      port: process.env.PORT ? Number(process.env.PORT) : 5173,
      cwd: process.cwd(),
      uptimeSec: Math.round(process.uptime()),
    },
    host: {
      ...memVitals(),
      loadavg: os.loadavg().map((n) => Math.round(n * 100) / 100),
    },
    git: ledger.git,
    resilience: resilienceVitals(),
    models: modelVitals(),
    self: (() => {
      const m = getSelfModel();
      return m
        ? { provider: m.provider, model: m.model, protocol: m.protocol ?? null, turnsServed: m.turns, lastUsedAt: new Date(m.at).toISOString(), ageSec: Math.round(m.ageMs / 1000) }
        : { note: 'no provider turn recorded yet this process — identity unknown until first LLM call' };
    })(),
    selfState: (() => {
      maintainSelfManifest(); // event-sourced self-history — throttled internally
      void kevHealth();      // fire-and-forget probe; selfState.kev shows last measured result
      return getSelfState();
    })(),
    selfManifest: selfManifestDiff(),
    runtimeWiring: {
      hermesExecutorUrl: process.env.HERMES_BASE_URL_TARGET || process.env.HERMES_EXECUTOR_URL || null,
      hermesExecutorScriptExists: fs.existsSync(path.join(process.cwd(), 'integrations', 'hermes-executor-server.mjs')),
      persistedKeys: Object.keys(loadRuntimeConfig().bindings),
      digest: getActiveWiringDigest(),
    },
    workspaceRoots: getWorkspaceRoots(),
    workspaceArtifacts: ledger.workspaceArtifacts,
    fleetLedger: {
      recentTasks: ledger.recentTasks,
      devinSessions: ledger.devinSessions,
      initiatives: ledger.initiatives,
      wishlist: ledger.wishlist,
    },
    note: 'Live measured values — cite these instead of remembered numbers. Check workspaceArtifacts/fleetLedger/git.recentCommits before asserting what Devin/Antigravity touched or whether a deliverable exists.',
  };
}

// ── LIVE STATE digest ─────────────────────────────────────────────────
// One compact line of measured truth injected into every agentic system
// prompt. The canary probes proved she confabulates exactly these facts
// (weekday, port, SLO counts) because nothing in context told her —
// feeding truth at birth beats prosecuting lies after the fact.
// Cached 30s: git status + memory_pressure execs are too heavy per-token.

let liveDigestCache: { at: number; text: string } | null = null;

function liveWiringTag(): string {
  if (!IS_NODE) return '';
  const hermesScriptPresent = fs.existsSync(path.join(process.cwd(), 'integrations', 'hermes-executor-server.mjs'));
  const hasLean = ['/opt/homebrew/bin/lean', path.join(os.homedir(), '.elan', 'bin', 'lean')].some((p) => fs.existsSync(p));
  const hasZ3 = ['/opt/homebrew/bin/z3', '/usr/local/bin/z3'].some((p) => fs.existsSync(p));
  const hasLean4Lean = fs.existsSync(path.join(process.cwd(), '.cortex-runtime', 'lean-checkers', 'lean4lean', '.lake', 'build', 'bin', 'lean4lean'));
  const hasSympy = fs.existsSync(path.join(process.cwd(), '.cortex-runtime', 'math-venv', 'bin', 'python'));
  const hasBatteries = fs.existsSync(path.join(process.cwd(), '.cortex-runtime', 'lean-checkers', 'lean4lean', '.lake', 'packages', 'batteries', '.lake', 'build', 'lib', 'lean', 'Batteries.olean'));
  const hasHarness2 = fs.existsSync(path.join(process.cwd(), '.cortex-runtime', 'harness2', 'active-harness.json'));
  return `wiring=[${getActiveWiringDigest()},hermesScript:${hermesScriptPresent ? 'present' : 'missing'}] · math=[lean4:${hasLean ? 'ready' : 'missing'},batteries:${hasBatteries ? 'ready' : 'pending'},lean4lean:${hasLean4Lean ? 'ready' : 'pending'},z3:${hasZ3 ? 'ready' : 'missing'},sympy:${hasSympy ? 'ready' : 'missing'}] · harness2=${hasHarness2 ? 'active' : 'ready'}`;
}

export function liveStateDigest(): string {
  if (!IS_NODE) return '';
  if (liveDigestCache && Date.now() - liveDigestCache.at < 30_000) {
    return `${liveDigestCache.text} · ${liveWiringTag()}`;
  }
  try {
    const v = getSystemVitals();
    const now = new Date();
    const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const dateStr = `${weekdays[now.getDay()]} ${months[now.getMonth()]} ${now.getDate()} ${now.getFullYear()}`;

    const parts: string[] = [`date=${dateStr}`];
    const port = (v.server as any)?.port;
    if (port) parts.push(`port=${port}`);
    const up = (v.server as any)?.uptimeSec;
    if (typeof up === 'number' && up > 0) {
      parts.push(`uptime=${up >= 86400 ? `${(up / 86400).toFixed(1)}d` : up >= 3600 ? `${(up / 3600).toFixed(1)}h` : `${Math.round(up / 60)}m`}`);
    }
    const r = v.resilience as any;
    if (typeof r?.slosPassing === 'number' && typeof r?.slosTotal === 'number') {
      const failTag = Array.isArray(r?.failingSlos) && r.failingSlos.length
        ? ` [${r.failingSlos.map((s: any) => `${s.category}:${s.name}`).join(', ')}]`
        : '';
      const passSummary = r.pass
        ? 'all pass'
        : `passing (localFail=${r.localFailingCount ?? 0}, extQuotaFail=${r.externalQuotaCount ?? 0})`;
      parts.push(`SLOs=${r.slosPassing}/${r.slosTotal} ${passSummary}${failTag}${r.stale ? ' (stale)' : ''}`);
    }
    const g = v.git as any;
    if (typeof g?.dirtyFiles === 'number') parts.push(`git=${g.branch}:${g.dirtyFiles}dirty`);
    const mem = (v.host as any)?.freePct;
    if (typeof mem === 'number') parts.push(`mem=${mem}%free`);
    const mv = v.models as any;
    const by = mv?.byStatus;
    if (by && typeof by === 'object') {
      const counts = Object.entries(by).map(([k, n]) => `${n}${String(k).slice(0, 4)}`).join('/');
      const pb = mv?.probed?.byStatus;
      if (pb && typeof pb === 'object') {
        const pcounts = Object.entries(pb).map(([k, n]) => `${n}${String(k).slice(0, 4)}`).join('/');
        const catUnprobed = mv?.catalogProbation?.unprobed ?? 0;
        const catRetired = mv?.catalogProbation?.retired ?? 0;
        parts.push(`models=${pcounts} of ${mv.probed.total} routable${catUnprobed > 0 ? ` (+${catUnprobed} unprobed)` : catRetired > 0 ? ` (+${catRetired} retired)` : ''}`);
      } else {
        parts.push(`models=${counts}`);
      }
    }
    const arts = Array.isArray(v.workspaceArtifacts) ? (v.workspaceArtifacts as any[]) : [];
    if (arts.length) {
      const summary = arts
        .slice(0, 4)
        .map((a) => `${String(a?.outputPath || a?.ruleId || 'artifact').split('/').pop()}:${a?.exists ? `${a?.bytes ?? 0}B` : 'MISSING'}`)
        .join(',');
      parts.push(`artifacts=[${summary}]`);
    }
    const wl = (v.fleetLedger as any)?.wishlist;
    if (wl && typeof wl.total === 'number') {
      parts.push(`wishlist=${wl.byStatus?.fulfilled ?? 0}/${wl.total} fulfilled (open:${Array.isArray(wl.activeWishes) ? wl.activeWishes.length : 0}, WISHLIST.md:${wl.existsOnDisk ? 'present' : 'missing'})`);
    }

    const sd = selfStateDigest();
    if (sd) parts.push(sd);
    const smd = selfManifestDiff();
    if (smd?.changes?.length) {
      parts.push(`selfΔ=[${smd.changes.slice(0, 4).map((c) => `${c.field}:${String(c.from).slice(0, 24)}→${String(c.to).slice(0, 24)}`).join(',')}] (${smd.snapshots} snapshots)`);
    }
    // Tier-1 self-tuning: active improvement directives ride the same digest
    // so every turn sees the current tuning surface, not just defaults.
    const dirs = activeDirectives();
    if (dirs.length) parts.push(`tuning=[${dirs.map((d) => `"${d.slice(0, 120)}"`).join('; ')}]`);

    const base = `[LIVE STATE — measured ${new Date().toISOString().slice(11, 19)}Z; cite these instead of memory]\n${parts.join(' · ')}`;
    liveDigestCache = { at: Date.now(), text: base };
    return `${base} · ${liveWiringTag()}`;
  } catch {
    return '';
  }
}
