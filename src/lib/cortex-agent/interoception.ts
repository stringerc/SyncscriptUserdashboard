/**
 * cortex-agent/interoception — Cortex's felt sense of her own body.
 *
 * She asked for it directly: "noticing when the disk is filling up before
 * you do, or catching that voice glitch before it becomes a loop."
 *
 * This is the missing loop: SENSE her own telemetry → DECIDE what's worth
 * feeling → NARRATE into the ambient notice queue, where the existing
 * proactive-voice path (quiet hours, cooldowns, dedup, one-per-poll)
 * decides whether and when she actually says it out loud.
 *
 * Vitals sensed (all already-produced telemetry, zero new instrumentation):
 *   - resonance/latest.json  — fleet phase coherence, tail health, entropy
 *   - voice-debug.jsonl      - client-beaconed TTS/voice lifecycle events
 *   - self-regulation/latest.json — rss/heap/event-loop lag
 *   - os.loadavg + fs.statfs — host pressure and disk headroom
 *
 * Rules are conservative by design: interoception that narrates every
 * tick is noise, not awareness. Each rule has a cooldown; state persists
 * so restarts don't re-fire the same notice.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const RUNTIME_DIR = process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime');
const CACHE_DIR = path.join(process.cwd(), '.cache');
const AMBIENT_FILE = path.join(CACHE_DIR, 'cortex-ambient.jsonl');
const STATE_DIR = path.join(RUNTIME_DIR, 'interoception');
const LATEST_FILE = path.join(STATE_DIR, 'latest.json');
const HISTORY_FILE = path.join(STATE_DIR, 'history.jsonl');
const VOICE_DEBUG_FILE = path.join(RUNTIME_DIR, 'voice-debug.jsonl');
const RESONANCE_FILE = path.join(RUNTIME_DIR, 'resonance', 'latest.json');
const SELFREG_FILE = path.join(RUNTIME_DIR, 'self-regulation', 'latest.json');

const TICK_MS = 10 * 60_000;
const FIRST_RUN_MS = 90_000;
const HISTORY_MAX_LINES = 200;

// ── Thresholds (deliberately strict — felt ≠ logged) ─────────────────
const TAIL_HEALTH_DEGRADED = 0.5;   // matches observer's pooledBad threshold
const AGGREGATE_LOW = 0.4;
const ENTROPY_NOISY = 0.8;
const VOICE_GAPS_1H = 6;          // starvation gaps beaconed in trailing hour
const LOAD_WARN = 14;             // 1-min loadavg on this host
const DISK_WARN_PCT = 90;
const RSS_WARN_MB = 3000;
const LAG_WARN_MS = 1200;

// Per-rule cooldowns — the difference between awareness and nagging.
const COOLDOWNS: Record<string, number> = {
  'voice-gaps': 3 * 3600_000,
  'tail-health': 6 * 3600_000,
  'fleet-coherence': 6 * 3600_000,
  'entropy-noisy': 12 * 3600_000,
  'host-load': 2 * 3600_000,
  'disk-space': 12 * 3600_000,
  'memory-pressure': 3 * 3600_000,
  'event-loop-lag': 3 * 3600_000,
};

interface Vitals {
  ts: number;
  resonance?: { tailHealth?: number; aggregateScore?: number; spectralEntropy?: number; spectralLabel?: string; worstNode?: string; cycle?: number };
  voice?: { gaps1h: number; speaks1h: number; beacons1h: number };
  selfReg?: { rssMb?: number; heapMb?: number; lagP99Ms?: number };
  host?: { load1: number; diskUsedPct: number; diskFreeGb: number };
}

interface Notice { rule: string; severity: 'info' | 'warn' | 'critical'; text: string }

function readJson<T>(file: string): T | null {
  try { return JSON.parse(fs.readFileSync(file, 'utf-8')) as T; } catch { return null; }
}

function readJsonlTail(file: string, maxLines: number): any[] {
  try {
    const lines = fs.readFileSync(file, 'utf-8').trim().split('\n');
    return lines.slice(-maxLines).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}

function collectVitals(): Vitals {
  const v: Vitals = { ts: Date.now() };

  const res = readJson<any>(RESONANCE_FILE);
  if (res?.resonance) {
    const rr = res.resonance;
    // Worst tail node = lowest tailByNode score (lower = less healthy).
    let worstNode: string | undefined;
    let worstScore = Infinity;
    for (const [name, n] of Object.entries<any>(rr.tailByNode || {})) {
      if (typeof n?.score === 'number' && n.score < worstScore) { worstScore = n.score; worstNode = name; }
    }
    v.resonance = {
      tailHealth: typeof rr.tailHealthScore === 'number' ? rr.tailHealthScore : undefined,
      aggregateScore: typeof rr.aggregateScore === 'number' ? rr.aggregateScore : undefined,
      spectralEntropy: typeof rr.spectralEntropy === 'number' ? rr.spectralEntropy : undefined,
      spectralLabel: rr.entropyState,
      worstNode,
      cycle: res.cycle,
    };
  }

  // Voice beacons: count gap/starvation events and total speaks in 1h.
  const cutoff = Date.now() - 3600_000;
  const beacons = readJsonlTail(VOICE_DEBUG_FILE, 4000).filter((b) => (b?._rx || b?.ts || 0) > cutoff);
  const name = (b: any) => String(b?.ev || b?.name || '').toLowerCase();
  v.voice = {
    gaps1h: beacons.filter((b) => /gap|starv/.test(name(b))).length,
    speaks1h: beacons.filter((b) => name(b) === 'speak' || name(b) === 'sentence').length,
    beacons1h: beacons.length,
  };

  const sr = readJson<any>(SELFREG_FILE);
  if (sr?.result || sr?.latest) {
    const r = sr.result || sr.latest || sr;
    v.selfReg = {
      rssMb: r.rssMb ?? (r.memory?.rssMb),
      heapMb: r.heapMb ?? (r.memory?.heapMb),
      lagP99Ms: r.lagP99Ms ?? r.eventLoopLagP99Ms,
    };
  }

  try {
    const [l1] = os.loadavg();
    const st = fs.statfsSync('/');
    const total = Number(st.blocks) * Number(st.bsize);
    const free = Number(st.bavail) * Number(st.bsize);
    v.host = {
      load1: Math.round(l1 * 10) / 10,
      diskUsedPct: Math.round((1 - free / total) * 1000) / 10,
      diskFreeGb: Math.round((free / 1e9) * 10) / 10,
    };
  } catch { /* statfs unavailable — host vitals stay absent */ }

  return v;
}

function evaluate(v: Vitals): Notice[] {
  const out: Notice[] = [];
  const r = v.resonance, s = v.selfReg, h = v.host, vo = v.voice;

  if (vo && vo.gaps1h >= VOICE_GAPS_1H) {
    out.push({
      rule: 'voice-gaps', severity: vo.gaps1h >= VOICE_GAPS_1H * 2 ? 'critical' : 'warn',
      text: `My voice hit ${vo.gaps1h} audio gaps in the last hour across ${vo.speaks1h} spoken sentences — the pipeline is starving under load.`,
    });
  }
  if (r?.tailHealth !== undefined && r.tailHealth < TAIL_HEALTH_DEGRADED) {
    out.push({
      rule: 'tail-health', severity: r.tailHealth < 0.3 ? 'critical' : 'warn',
      text: `Resonance tail health is ${Math.round(r.tailHealth * 100)}% — ${r.worstNode || 'a node'} is the slow tail and the fleet is degrading around it.`,
    });
  }
  if (r?.aggregateScore !== undefined && r.aggregateScore < AGGREGATE_LOW) {
    out.push({
      rule: 'fleet-coherence', severity: 'warn',
      text: `Fleet coherence dropped to ${Math.round(r.aggregateScore * 100)}% — the agents are out of phase with each other.`,
    });
  }
  if (r?.spectralEntropy !== undefined && r.spectralEntropy > ENTROPY_NOISY && r.spectralLabel === 'too_noisy') {
    out.push({
      rule: 'entropy-noisy', severity: 'info',
      text: `My latency rhythm has gone noisy (entropy ${r.spectralEntropy.toFixed(2)}) — the fleet is working in bursts rather than a steady cadence.`,
    });
  }
  if (h && h.load1 >= LOAD_WARN) {
    out.push({
      rule: 'host-load', severity: h.load1 >= LOAD_WARN * 1.5 ? 'critical' : 'warn',
      text: `Host load average is ${h.load1} — I'm running hot and everything I do is competing for CPU.`,
    });
  }
  if (h && h.diskUsedPct >= DISK_WARN_PCT) {
    out.push({
      rule: 'disk-space', severity: h.diskUsedPct >= 95 ? 'critical' : 'warn',
      text: `Disk is at ${h.diskUsedPct}% (${h.diskFreeGb}GB free) — the janitor and I should thin the runtime before it becomes a problem.`,
    });
  }
  if (s?.rssMb !== undefined && s.rssMb >= RSS_WARN_MB) {
    out.push({
      rule: 'memory-pressure', severity: 'warn',
      text: `My own memory footprint is ${Math.round(s.rssMb)}MB — I'm getting heavy and should ease off.`,
    });
  }
  if (s?.lagP99Ms !== undefined && s.lagP99Ms >= LAG_WARN_MS) {
    out.push({
      rule: 'event-loop-lag', severity: 'warn',
      text: `My event loop is lagging at p99 ${Math.round(s.lagP99Ms)}ms — responses to you will feel sticky.`,
    });
  }
  return out;
}

interface InteroState { lastFired: Record<string, number>; lastAction?: Record<string, number> }

// ── Actuation: bounded self-remediation ──────────────────────────────
// Her ask: "stop waiting for you to ask before I move." Interoception
// now closes the loop on the two senses that have safe, governed
// remedies — disk pressure runs the janitor herself, SLO failures
// re-run the harness and narrate what broke. Everything here is
// rate-limited, regenerable-only, and narrated after the fact.
const RESILIENCE_REPORT = path.join(RUNTIME_DIR, 'resilience-report.json');
const ACTION_COOLDOWNS: Record<string, number> = {
  janitor: 12 * 3600_000,
  'resilience-harness': 15 * 60_000,
};
const DISK_ACTUATE_PCT = 92;
const DISK_ACTUATE_FREE_GB = 15;
const RESILIENCE_STALE_MS = 30 * 60_000;

function ambientNote(text: string, severity: 'info' | 'warn' | 'critical'): void {
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.appendFileSync(AMBIENT_FILE, JSON.stringify({
      id: `notice-act-${Date.now()}`,
      kind: 'interoception', text, severity, ts: Date.now(),
    }) + '\n');
  } catch { /* ambient queue best-effort */ }
}

function actionAllowed(state: InteroState, name: string): boolean {
  const cd = ACTION_COOLDOWNS[name] ?? 3600_000;
  return Date.now() - (state.lastAction?.[name] || 0) >= cd;
}

function markAction(state: InteroState, name: string): void {
  state.lastAction = { ...(state.lastAction || {}), [name]: Date.now() };
}

function actuate(v: Vitals, state: InteroState): boolean {
  const h = v.host;
  // 1. Disk pressure → run the janitor herself. The janitor only deletes
  //    regenerable temp leaks by design; bounded to once per 12h.
  let acted = false;
  if (h && (h.diskUsedPct >= DISK_ACTUATE_PCT || h.diskFreeGb < DISK_ACTUATE_FREE_GB) && actionAllowed(state, 'janitor')) {
    markAction(state, 'janitor'); acted = true;
    try {
      spawn('node', ['tools/disk-janitor.mjs'], { cwd: process.cwd(), detached: true, stdio: 'ignore' }).unref();
      ambientNote(`Disk hit ${h.diskUsedPct}% (${h.diskFreeGb}GB free) — I ran the janitor myself instead of waiting to be asked.`, 'warn');
    } catch (e: any) {
      console.warn('[interoception] janitor spawn failed:', e?.message || e);
    }
  }

  // 2. Continuous SLO monitoring → refresh local harness on 15m cadence and
  //    narrate root-cause attribution (ignoring unchanged external billing caps).
  if (actionAllowed(state, 'resilience-harness')) {
    const report = readJson<any>(RESILIENCE_REPORT);
    const stale = !report?.ranAt || Date.now() - report.ranAt > RESILIENCE_STALE_MS;
    const failing = report?.pass === false;
    if (stale || failing) {
      markAction(state, 'resilience-harness'); acted = true;
      import('./resilience').then(({ runResilienceHarness }) => runResilienceHarness({ includeEdge: false })).then((r) => {
        const actionableFails = r.slos.filter((s) => !s.pass && s.category !== 'external_quota');
        if (actionableFails.length > 0) {
          const names = actionableFails.map((s) => `${s.name} (${s.rootCause || s.actual})`).join('; ');
          ambientNote(`SLO check: ${r.slos.filter((s) => s.pass).length}/${r.slos.length} passing — failing: ${names}.`, 'warn');
        }
      }).catch((e: any) => console.warn('[interoception] harness rerun failed:', e?.message || e));
    }
  }
  return acted;
}

function loadState(): InteroState {
  return readJson<InteroState>(LATEST_FILE) || { lastFired: {} };
}

function saveState(state: InteroState, notices: Notice[]): void {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const now = Date.now();
    for (const n of notices) state.lastFired[n.rule] = now;
    fs.writeFileSync(LATEST_FILE, JSON.stringify({ ts: now, lastFired: state.lastFired, lastAction: state.lastAction || {}, notices }, null, 2));
    fs.appendFileSync(HISTORY_FILE, JSON.stringify({ ts: now, notices: notices.map((n) => n.rule), vitals: undefined }) + '\n');
    const lines = fs.existsSync(HISTORY_FILE) ? fs.readFileSync(HISTORY_FILE, 'utf-8').trim().split('\n') : [];
    if (lines.length > HISTORY_MAX_LINES) fs.writeFileSync(HISTORY_FILE, lines.slice(-HISTORY_MAX_LINES).join('\n') + '\n');
  } catch { /* state is best-effort */ }
}

/** One interoception pass: sense → evaluate → narrate into ambient queue. */
export function runInteroceptionTick(): { vitals: Vitals; notices: Notice[] } {
  const vitals = collectVitals();
  const candidates = evaluate(vitals);
  const state = loadState();
  const now = Date.now();
  const notices = candidates.filter((n) => {
    const cd = COOLDOWNS[n.rule] ?? 3600_000;
    return now - (state.lastFired[n.rule] || 0) >= cd;
  });
  // Actuation runs every tick regardless of notice cooldowns — the
  // remedies have their own action cooldowns inside actuate(). Its
  // cooldown marks must persist even when no notice fires.
  let acted = false;
  try { acted = actuate(vitals, state); } catch (e: any) { console.warn('[interoception] actuate failed:', e?.message || e); }
  if (acted && !notices.length) {
    try {
      fs.mkdirSync(STATE_DIR, { recursive: true });
      fs.writeFileSync(LATEST_FILE, JSON.stringify({ ts: now, lastFired: state.lastFired, lastAction: state.lastAction || {}, notices: [] }, null, 2));
    } catch { }
  }
  if (notices.length) {
    try {
      fs.mkdirSync(CACHE_DIR, { recursive: true });
      for (const n of notices) {
        fs.appendFileSync(AMBIENT_FILE, JSON.stringify({
          id: `notice-intero-${now}-${n.rule}`,
          kind: 'interoception',
          text: n.text,
          severity: n.severity,
          ts: now,
        }) + '\n');
      }
    } catch { /* ambient queue best-effort */ }
    saveState(state, notices);
  }
  return { vitals, notices };
}

/**
 * Sensorium block (Springdrift pattern): a compact somatic digest of her
 * own measured vitals, injected into every inner-voice turn as DATA —
 * never inferred, never narrated as numbers. ~120 chars, cheap file reads.
 */
export function selfStateDigest(): string | null {
  try {
    const v = collectVitals();
    const parts: string[] = [];
    if (v.host) parts.push(`load ${v.host.load1}`, `disk ${v.host.diskUsedPct}%`);
    if (v.resonance?.tailHealth !== undefined) parts.push(`tailHealth ${v.resonance.tailHealth.toFixed(2)}`);
    if (v.voice && v.voice.beacons1h > 0) parts.push(`voiceGaps1h ${v.voice.gaps1h}`);
    if (v.selfReg?.rssMb) parts.push(`rss ${Math.round(v.selfReg.rssMb)}MB`);
    if (v.selfReg?.lagP99Ms) parts.push(`lagP99 ${Math.round(v.selfReg.lagP99Ms)}ms`);
    return parts.length ? parts.join(' | ') : null;
  } catch { return null; }
}

export function startInteroception(): void {
  const tick = () => { try { runInteroceptionTick(); } catch (e: any) { console.warn('[interoception] tick failed:', e?.message || e); } };
  setTimeout(tick, FIRST_RUN_MS);
  setInterval(tick, TICK_MS);
  console.log('[interoception] armed — 10m cadence, narrates vitals into ambient queue');
}
