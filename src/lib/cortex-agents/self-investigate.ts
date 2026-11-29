/**
 * self-investigate.ts — the notice→investigate arc.
 *
 * Cortex can already *sense* operational anomalies (host load, memory
 * pressure, model health) through getSystemVitals(), and she can already
 * narrate them — but nothing converted a noticed problem into governed
 * work. Every loop either required a user prompt or only did file hygiene.
 * This drain is the missing reflex: anomalies become bounded, deduped,
 * daily-capped agent tasks; results resolve back into a findings ledger
 * she can speak from on her next utterance.
 *
 * Governance: per-signature cooldown, hard daily dispatch cap, all work
 * goes through submitTask() so budgets, blast-radius lanes, bandit
 * stamping, and the task archive apply unchanged. Findings are records of
 * what tasks actually returned — never generated prose.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getSystemVitals } from '../cortex-agent/system-vitals';
import type { AgentRuntime } from './runtime';
import type { AgentTask } from './types';

const RUNTIME_DIR = process.env.CORTEX_AGENTS_STATE_DIR || path.resolve(process.cwd(), '.cortex-runtime');
const STATE_FILE = path.join(RUNTIME_DIR, 'self-investigations.json');
const REGISTRY_FILE = path.join(RUNTIME_DIR, 'model-registry.json');

const SIGNATURE_COOLDOWN_MS = 20 * 3600_000;
const MAX_DISPATCHES_PER_DAY = 2;
const MAX_OPEN = 6;
const MAX_FINDINGS = 20;
const DAY_MS = 24 * 3600_000;

interface OpenInvestigation {
  signature: string;
  taskId: string;
  agentId: string;
  kind: string;
  title: string;
  dispatchedAt: number;
}

interface InvestigationFinding {
  signature: string;
  taskId: string;
  agentId: string;
  kind: string;
  ok: boolean;
  summary: string;
  at: number;
}

interface InvestigationState {
  dispatched: Record<string, number>;
  dayStart: number;
  todayCount: number;
  open: OpenInvestigation[];
  findings: InvestigationFinding[];
  /** Per-anomaly-class heal outcomes — remediation learning. */
  remediation: Record<string, { attempts: number; successes: number; lastAt: number; lastSummary?: string }>;
  /** Capability-gap → scout probe cooldowns (7d per gap key). */
  gapProbes: Record<string, number>;
  /** Vitals samples for precursor detection — {ts, load1, freePct} ring. */
  vitalsHistory: Array<{ ts: number; load1: number; freePct: number }>;
}

const VITALS_HISTORY_MAX = 500; // ~7 days at 30-min cadence
const GAP_PROBE_COOLDOWN_MS = 7 * 24 * 3600_000;

function loadState(): InvestigationState {
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    return {
      dispatched: raw?.dispatched && typeof raw.dispatched === 'object' ? raw.dispatched : {},
      dayStart: Number(raw?.dayStart) || 0,
      todayCount: Number(raw?.todayCount) || 0,
      open: Array.isArray(raw?.open) ? raw.open.slice(0, MAX_OPEN) : [],
      findings: Array.isArray(raw?.findings) ? raw.findings.slice(0, MAX_FINDINGS) : [],
      remediation: raw?.remediation && typeof raw.remediation === 'object' ? raw.remediation : {},
      gapProbes: raw?.gapProbes && typeof raw.gapProbes === 'object' ? raw.gapProbes : {},
      vitalsHistory: [],
    };
  } catch {
    return { dispatched: {}, dayStart: 0, todayCount: 0, open: [], findings: [], remediation: {}, gapProbes: {}, vitalsHistory: [] };
  }
}

function saveState(s: InvestigationState): void {
  try {
    fs.mkdirSync(RUNTIME_DIR, { recursive: true });
    const tmp = `${STATE_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(s, null, 1));
    fs.renameSync(tmp, STATE_FILE);
  } catch { /* persistence is best-effort; the tick still ran */ }
}

function rollDay(s: InvestigationState): void {
  const now = Date.now();
  if (!s.dayStart || now - s.dayStart >= DAY_MS) {
    s.dayStart = now;
    s.todayCount = 0;
  }
}

// ── Vitals history + precursor detection ───────────────────────────
// Threshold anomalies fire AFTER the host is already hurt. The precursor
// pass samples vitals every tick and looks for the approach pattern:
// load rising toward the ceiling, or free memory sliding toward the
// floor — she investigates while there's still room to act.

function recordVitalsSample(state: InvestigationState, v: any): void {
  const host = v?.host || {};
  const load1 = Number(host?.loadavg?.[0]);
  const freePct = Number(host?.freePct);
  if (!Number.isFinite(load1) || !Number.isFinite(freePct)) return;
  state.vitalsHistory.push({ ts: Date.now(), load1, freePct });
  if (state.vitalsHistory.length > VITALS_HISTORY_MAX) {
    state.vitalsHistory = state.vitalsHistory.slice(-VITALS_HISTORY_MAX);
  }
}

function precursorAnomaly(state: InvestigationState): Anomaly | null {
  const h = state.vitalsHistory;
  if (h.length < 4) return null;
  const cpus = os.cpus().length || 1;
  const last = h[h.length - 1];
  const prev = h.slice(-4, -1);
  // Rising load: each of the last 3 samples higher than the one before,
  // and the latest is inside 75% of the hard threshold.
  const risingLoad = prev.every((s, i) => s.load1 < prev[i + 1]?.load1 || i === prev.length - 1)
    && prev[0].load1 < last.load1
    && last.load1 > cpus * 0.75 && last.load1 <= cpus * 1.5;
  // Sliding memory: freePct fell across the window and is under 25%.
  const slidingMem = prev[0].freePct > last.freePct && last.freePct < 25 && last.freePct >= 15;
  if (!risingLoad && !slidingMem) return null;
  const why = risingLoad ? `load1 climbing ${prev.map((s) => s.load1).join('→')}` : `memFree sliding ${prev.map((s) => s.freePct).join('→')}%`;
  return {
    signature: 'host-pressure-precursor',
    detail: `approaching threshold — ${why} (now load1=${last.load1}, free=${last.freePct}%)`,
    dispatch: () => [{
      agentId: 'runner',
      kind: 'host_diagnostic',
      title: 'Precursor check: rising host pressure',
      input: {
        command: HOST_DIAGNOSTIC_COMMAND,
        timeout: 30,
        investigation: 'host-pressure-precursor',
        focus: why,
      },
    }],
  };
}

// ── Remediation learning ───────────────────────────────────────────
// Which anomaly classes heal successfully vs. keep failing. Three+ failed
// attempts suppress further auto-heal dispatches for that class — evidence
// beats repetition.

export function recordRemediationOutcome(
  anomalyClass: string,
  agentId: string,
  reward: number,
  summary?: string,
): void {
  try {
    const state = loadState();
    const cls = anomalyClass || 'unclassified';
    const cur = state.remediation[cls] ?? { attempts: 0, successes: 0, lastAt: 0 };
    cur.attempts += 1;
    if (reward >= 0.5) cur.successes += 1;
    cur.lastAt = Date.now();
    if (summary) cur.lastSummary = summary.slice(0, 300);
    state.remediation[cls] = cur;
    saveState(state);
  } catch { /* ledger is best-effort */ }
}

export function remediationStats(): Record<string, { attempts: number; successes: number; lastAt: number; lastSummary?: string }> {
  return loadState().remediation;
}

/** True while auto-heal is still earning its keep for this class.
 *  attempts>=3 with zero successes → suppress (route to notice instead). */
export function healClassSuppressed(anomalyClass: string): boolean {
  const cur = loadState().remediation[anomalyClass];
  return !!cur && cur.attempts >= 3 && cur.successes === 0;
}

/** Capability-gap → scout probe claim. 7-day cooldown per gap key so a
 *  persistent want doesn't spam the research budget. Returns true when
 *  the caller may dispatch. */
export function claimGapProbe(gapKey: string): boolean {
  const state = loadState();
  const last = Number(state.gapProbes[gapKey]) || 0;
  if (last && Date.now() - last < GAP_PROBE_COOLDOWN_MS) return false;
  state.gapProbes[gapKey] = Date.now();
  // Bound the map — drop entries older than the cooldown.
  for (const [k, ts] of Object.entries(state.gapProbes)) {
    if (Date.now() - Number(ts) > GAP_PROBE_COOLDOWN_MS) delete state.gapProbes[k];
  }
  saveState(state);
  return true;
}

// ── Anomaly signatures ─────────────────────────────────────────────
// Each signature maps to a task the fleet can actually execute today.
// Anything we can't honestly investigate is left to its owning loop
// (sentinel drains the catalog backlog; self-regulation does file hygiene)
// rather than dispatching a task that would return empty noise.

export interface Anomaly {
  signature: string;
  detail: string;
  dispatch: () => { agentId: string; kind: string; title: string; input: Record<string, unknown> }[];
}

const HOST_DIAGNOSTIC_COMMAND =
  "ps -Ao pcpu,pmem,rss,comm -r | head -12; " +
  "echo '---MEM---'; memory_pressure | tail -4; " +
  "echo '---VM---'; vm_stat | head -8; " +
  "echo '---SWAP---'; sysctl vm.swapusage";

function degradedRoutableModels(): string[] {
  try {
    const r = JSON.parse(fs.readFileSync(REGISTRY_FILE, 'utf8'));
    const models = Array.isArray(r?.models) ? r.models : [];
    return models
      .filter((m: any) => m?.source !== 'catalog' && (m?.status === 'degraded' || m?.status === 'down'))
      .map((m: any) => String(m?.id || ''))
      .filter(Boolean)
      .slice(0, 2);
  } catch {
    return [];
  }
}

export function collectAnomalies(vitals?: Record<string, unknown>): Anomaly[] {
  const out: Anomaly[] = [];
  const v = (vitals ?? getSystemVitals()) as any;
  const host = v?.host || {};
  const load1 = Number(host?.loadavg?.[0]) || 0;
  const freePct = Number(host?.freePct);
  const cpus = os.cpus().length || 1;

  if ((Number.isFinite(load1) && load1 > cpus * 1.5) || (Number.isFinite(freePct) && freePct < 15)) {
    out.push({
      signature: 'host-pressure',
      detail: `load1=${load1} on ${cpus} cores, memFree=${Number.isFinite(freePct) ? freePct + '%' : 'unknown'}`,
      dispatch: () => [{
        agentId: 'runner',
        kind: 'host_diagnostic',
        title: 'Investigate host memory/CPU pressure',
        input: {
          command: HOST_DIAGNOSTIC_COMMAND,
          timeout: 30,
          investigation: 'host-pressure',
          focus: `loadavg=${JSON.stringify(host?.loadavg)} freePct=${freePct}`,
        },
      }],
    });
  }

  const degraded = degradedRoutableModels();
  if (degraded.length > 0) {
    out.push({
      signature: 'model-health',
      detail: `${degraded.length} routable model(s) degraded/down: ${degraded.join(', ')}`,
      dispatch: () => degraded.map((m) => ({
        agentId: 'sentinel',
        kind: 'probe_model',
        title: `Re-probe degraded model ${m}`,
        input: { model: m, investigation: 'model-health' },
      })),
    });
  }

  return out;
}

// ── Tick ───────────────────────────────────────────────────────────

function summarizeResult(task: AgentTask): string {
  const r: any = task.result;
  if (!r || typeof r !== 'object') return '';
  const s = String(r.summary || r.note || r.headline || '').trim();
  if (s) return s.slice(0, 400);
  const tail = String(r.tail || '').trim();
  if (tail) return tail.slice(-300);
  return JSON.stringify(r).slice(0, 300);
}

/**
 * One investigation pass: resolve finished tasks into findings, then
 * dispatch new work for anomalies past cooldown within today's budget.
 * Called on an interval by vite.config; also safe to call on demand.
 */
export function selfInvestigationTick(
  runtime: AgentRuntime,
  anomalies?: Anomaly[],
): {
  resolved: number;
  dispatched: Array<{ signature: string; taskId: string; agentId: string; kind: string }>;
  anomalies: string[];
  newFindings: InvestigationFinding[];
} {
  const state = loadState();
  rollDay(state);
  const snap = runtime.snapshot();
  const byId = new Map(snap.tasks.map((t) => [t.id, t]));

  // Sample vitals once per tick — feeds both threshold anomalies and the
  // precursor detector (approach patterns fire before thresholds break).
  const vitals = anomalies === undefined ? getSystemVitals() : undefined;
  if (vitals) recordVitalsSample(state, vitals);

  // 1. Resolve open investigations against terminal task states.
  let resolved = 0;
  const newFindings: InvestigationFinding[] = [];
  const stillOpen: OpenInvestigation[] = [];
  for (const inv of state.open) {
    const t = byId.get(inv.taskId);
    if (!t || t.status === 'queued' || t.status === 'running') {
      stillOpen.push(inv);
      continue;
    }
    const finding: InvestigationFinding = {
      signature: inv.signature,
      taskId: inv.taskId,
      agentId: inv.agentId,
      kind: inv.kind,
      ok: t.status === 'completed',
      summary: t.status === 'completed' ? summarizeResult(t) : String(t.error || 'task failed').slice(0, 300),
      at: Date.now(),
    };
    state.findings.unshift(finding);
    newFindings.push(finding);
    resolved++;
  }
  state.open = stillOpen.slice(0, MAX_OPEN);
  state.findings = state.findings.slice(0, MAX_FINDINGS);

  // 2. Dispatch for fresh anomalies within budget.
  const dispatched: Array<{ signature: string; taskId: string; agentId: string; kind: string }> = [];
  const found = anomalies ?? collectAnomalies(vitals);
  // Precursor joins the queue only when the hard threshold hasn't already
  // fired — investigating the same pressure twice is noise, not diligence.
  if (anomalies === undefined) {
    const pre = precursorAnomaly(state);
    if (pre && !found.some((a) => a.signature === 'host-pressure')) found.push(pre);
  }
  for (const a of found) {
    if (state.todayCount >= MAX_DISPATCHES_PER_DAY) break;
    if (state.open.length >= MAX_OPEN) break;
    const last = Number(state.dispatched[a.signature]) || 0;
    if (last && Date.now() - last < SIGNATURE_COOLDOWN_MS) continue;
    // One dispatch per signature per tick even if it yields several tasks.
    const tasks = a.dispatch();
    let firstId: string | null = null;
    for (const spec of tasks.slice(0, 2)) {
      if (state.todayCount >= MAX_DISPATCHES_PER_DAY) break;
      const r = runtime.submitTask(spec.agentId as any, spec.kind, spec.title, spec.input);
      if (!r.ok || !r.task) continue;
      state.todayCount++;
      state.open.push({
        signature: a.signature,
        taskId: r.task.id,
        agentId: spec.agentId,
        kind: spec.kind,
        title: spec.title,
        dispatchedAt: Date.now(),
      });
      dispatched.push({ signature: a.signature, taskId: r.task.id, agentId: spec.agentId, kind: spec.kind });
      firstId = r.task.id;
    }
    if (firstId) state.dispatched[a.signature] = Date.now();
  }

  saveState(state);
  return { resolved, dispatched, anomalies: found.map((a) => `${a.signature}: ${a.detail}`), newFindings };
}

/** Recent findings for expression state / API — what her own
 *  investigations actually returned, newest first. */
export function getRecentInvestigations(limit = 5): InvestigationFinding[] {
  return loadState().findings.slice(0, limit);
}

export function getInvestigationState(): InvestigationState {
  return loadState();
}
