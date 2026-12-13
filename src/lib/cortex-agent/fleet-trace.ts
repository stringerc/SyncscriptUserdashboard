/**
 * fleet-trace.ts — unified, queryable causal trace & event backbone.
 *
 * Correlates five previously disconnected telemetry streams on one timeline:
 *   1. Agent task lifecycles (`task.*`, `scheduler.*` from runtime.ts)
 *   2. Resource lock waits/contention/deadlocks (`lock.*` from resource-locks.ts)
 *   3. Model routing & completion calls (`llm.*` from llm-provider-trace.ts)
 *   4. Model health transitions/retirements (`model.*` from sentinel/runtime)
 *   5. Continuous SLO sweeps & burns (`slo.*` from resilience.ts)
 *
 * Writes bounded JSONL to `.cortex-runtime/fleet-traces.jsonl` (never throws)
 * and joins causal task chains, contended lock resources, and ±120s SLO
 * burn correlation windows deterministically without an LLM.
 */
import fs from 'node:fs';
import path from 'node:path';
import { readJsonlTail } from '../jsonl-tail';

export type TraceDomain = 'task' | 'lock' | 'llm' | 'slo' | 'model' | 'scheduler' | 'tool';
export type TraceSeverity = 'info' | 'warn' | 'error';

export interface FleetTraceEvent {
  id: string;
  ts: number;
  domain: TraceDomain;
  kind: string;
  severity: TraceSeverity;
  agentId?: string;
  taskId?: string;
  sessionId?: string;
  correlationId?: string;
  resource?: string;
  provider?: string;
  model?: string;
  component?: string;
  durationMs?: number;
  summary: string;
  detail?: Record<string, unknown>;
}

export interface FleetTraceInput {
  id?: string;
  ts?: number;
  domain: TraceDomain;
  kind: string;
  severity?: TraceSeverity;
  agentId?: string;
  taskId?: string;
  sessionId?: string;
  correlationId?: string;
  resource?: string;
  provider?: string;
  model?: string;
  component?: string;
  durationMs?: number;
  summary: string;
  detail?: Record<string, unknown>;
}

export interface FleetTraceQuery {
  domain?: TraceDomain | TraceDomain[];
  severity?: TraceSeverity;
  agentId?: string;
  taskId?: string;
  correlationId?: string;
  resource?: string;
  since?: number;
  windowMinutes?: number;
  limit?: number;
}

export interface CausalChainStep {
  ts: number;
  domain: TraceDomain;
  kind: string;
  severity: TraceSeverity;
  summary: string;
  durationMs?: number;
  resource?: string;
  model?: string;
}

export interface TaskCausalChain {
  taskId: string;
  agentId?: string;
  finalStatus: string;
  startedAt: number;
  endedAt: number;
  durationMs: number;
  lockContentionCount: number;
  llmCallCount: number;
  modelsUsed: string[];
  sloBurnsNearby: number;
  steps: CausalChainStep[];
}

export interface SloBurnCorrelation {
  sloEvent: FleetTraceEvent;
  concurrentIssues: FleetTraceEvent[];
}

const MAX_RING_PER_DIR = 1500;
const MAX_LOG_BYTES = 2 * 1024 * 1024;
const TRIM_KEEP_LINES = 3000;
const DEFAULT_WINDOW_MS = 60 * 60_000;

const ringsByDir = new Map<string, FleetTraceEvent[]>();
let seqCounter = 0;

function stateDir(): string {
  return process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime');
}

export function fleetTraceFile(): string {
  return path.join(stateDir(), 'fleet-traces.jsonl');
}

function getRing(dir: string): FleetTraceEvent[] {
  let ring = ringsByDir.get(dir);
  if (!ring) {
    ring = [];
    ringsByDir.set(dir, ring);
  }
  return ring;
}

/** Record one trace event into both the in-memory ring and durable JSONL log. */
export function recordFleetTrace(input: FleetTraceInput): FleetTraceEvent {
  const ts = typeof input.ts === 'number' && Number.isFinite(input.ts) ? input.ts : Date.now();
  const dir = stateDir();
  const correlationId = input.correlationId || input.taskId || input.sessionId
    || (input.component ? `${input.domain}:${input.component}` : undefined);
  const ev: FleetTraceEvent = {
    id: input.id || `ft-${ts}-${(++seqCounter).toString(36)}`,
    ts,
    domain: input.domain,
    kind: input.kind,
    severity: input.severity || 'info',
    ...(input.agentId ? { agentId: input.agentId } : {}),
    ...(input.taskId ? { taskId: input.taskId } : {}),
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(correlationId ? { correlationId } : {}),
    ...(input.resource ? { resource: input.resource } : {}),
    ...(input.provider ? { provider: input.provider } : {}),
    ...(input.model ? { model: input.model } : {}),
    ...(input.component ? { component: input.component } : {}),
    ...(typeof input.durationMs === 'number' ? { durationMs: input.durationMs } : {}),
    summary: String(input.summary || input.kind).slice(0, 260),
    ...(input.detail ? { detail: input.detail } : {}),
  };

  try {
    const ring = getRing(dir);
    ring.push(ev);
    if (ring.length > MAX_RING_PER_DIR) ring.splice(0, ring.length - MAX_RING_PER_DIR);
  } catch { /* telemetry must never fail callers */ }

  try {
    const file = path.join(dir, 'fleet-traces.jsonl');
    fs.mkdirSync(dir, { recursive: true });
    try {
      if (fs.statSync(file).size > MAX_LOG_BYTES) {
        const tail = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-TRIM_KEEP_LINES);
        fs.writeFileSync(file, tail.join('\n') + '\n', 'utf8');
      }
    } catch { /* first write or missing */ }
    fs.appendFileSync(file, JSON.stringify(ev) + '\n', 'utf8');
  } catch { /* telemetry is strictly best-effort */ }

  return ev;
}

function loadEventsSince(sinceMs: number): FleetTraceEvent[] {
  const dir = stateDir();
  const byId = new Map<string, FleetTraceEvent>();
  for (const ev of readJsonlTail<FleetTraceEvent>(path.join(dir, 'fleet-traces.jsonl'), 1200)) {
    if (ev && typeof ev.ts === 'number' && ev.ts >= sinceMs && ev.id) byId.set(ev.id, ev);
  }
  for (const ev of getRing(dir)) {
    if (ev.ts >= sinceMs) byId.set(ev.id, ev);
  }
  return [...byId.values()].sort((a, b) => a.ts - b.ts);
}

const CONTENTION_KINDS = new Set(['lock.waitfail', 'lock.deadlock', 'lock.yield', 'lock.ordergate', 'lock.intentgate', 'lock.renewfail']);

function buildCausalChains(allEvents: FleetTraceEvent[], targetTaskId?: string, maxChains = 8): TaskCausalChain[] {
  const byTask = new Map<string, FleetTraceEvent[]>();
  const sloBurns = allEvents.filter((e) => e.domain === 'slo' && e.kind === 'slo.burn');
  for (const e of allEvents) {
    if (!e.taskId) continue;
    if (targetTaskId && e.taskId !== targetTaskId) continue;
    let bucket = byTask.get(e.taskId);
    if (!bucket) { bucket = []; byTask.set(e.taskId, bucket); }
    bucket.push(e);
  }

  const scored: { chain: TaskCausalChain; priority: number }[] = [];
  for (const [taskId, evs] of byTask.entries()) {
    evs.sort((a, b) => a.ts - b.ts);
    const startedAt = evs[0].ts;
    const endedAt = evs[evs.length - 1].ts;
    const lockContentionCount = evs.filter((e) => CONTENTION_KINDS.has(e.kind)).length;
    const llmEvents = evs.filter((e) => e.domain === 'llm');
    const modelsUsed = Array.from(new Set(llmEvents.map((e) => e.model).filter((m): m is string => !!m)));
    const lastTaskEv = [...evs].reverse().find((e) => e.domain === 'task');
    const finalStatus = lastTaskEv ? lastTaskEv.kind.replace(/^task\./, '') : 'in_progress';
    const hasError = evs.some((e) => e.severity === 'error');
    const sloBurnsNearby = sloBurns.filter((s) => s.ts >= startedAt - 120_000 && s.ts <= endedAt + 120_000).length;
    const priority = (hasError ? 1000 : 0) + lockContentionCount * 200 + sloBurnsNearby * 50 + (evs.length > 1 ? 20 : 0);

    scored.push({
      priority,
      chain: {
        taskId,
        agentId: evs.find((e) => e.agentId)?.agentId,
        finalStatus,
        startedAt,
        endedAt,
        durationMs: Math.max(0, endedAt - startedAt),
        lockContentionCount,
        llmCallCount: llmEvents.length,
        modelsUsed,
        sloBurnsNearby,
        steps: evs.slice(0, 25).map((e) => ({
          ts: e.ts,
          domain: e.domain,
          kind: e.kind,
          severity: e.severity,
          summary: e.summary,
          ...(typeof e.durationMs === 'number' ? { durationMs: e.durationMs } : {}),
          ...(e.resource ? { resource: e.resource } : {}),
          ...(e.model ? { model: e.model } : {}),
        })),
      },
    });
  }

  return scored
    .sort((a, b) => b.priority - a.priority || b.chain.endedAt - a.chain.endedAt)
    .slice(0, maxChains)
    .map((x) => x.chain);
}

function buildSloCorrelations(allEvents: FleetTraceEvent[], maxCorrelations = 5): SloBurnCorrelation[] {
  const burns = allEvents.filter((e) => e.domain === 'slo' && e.kind === 'slo.burn').slice(-maxCorrelations).reverse();
  return burns.map((sloEvent) => ({
    sloEvent,
    concurrentIssues: allEvents
      .filter((e) =>
        e.id !== sloEvent.id &&
        e.domain !== 'slo' &&
        e.severity !== 'info' &&
        Math.abs(e.ts - sloEvent.ts) <= 120_000,
      )
      .slice(-10),
  }));
}

function buildHotResources(allEvents: FleetTraceEvent[], limit = 8) {
  const map = new Map<string, { resource: string; contention: number; acquires: number; lastTs: number; taskIds: Set<string> }>();
  for (const e of allEvents) {
    if (e.domain !== 'lock' || !e.resource) continue;
    let b = map.get(e.resource);
    if (!b) { b = { resource: e.resource, contention: 0, acquires: 0, lastTs: e.ts, taskIds: new Set() }; map.set(e.resource, b); }
    b.lastTs = Math.max(b.lastTs, e.ts);
    if (e.taskId) b.taskIds.add(e.taskId);
    if (e.kind === 'lock.acquire') b.acquires++;
    if (CONTENTION_KINDS.has(e.kind)) b.contention++;
  }
  return [...map.values()]
    .sort((a, b) => b.contention - a.contention || b.acquires - a.acquires)
    .slice(0, limit)
    .map((b) => ({ resource: b.resource, contention: b.contention, acquires: b.acquires, lastTs: b.lastTs, taskIds: [...b.taskIds].slice(-8) }));
}

export function queryFleetTraces(q: FleetTraceQuery = {}) {
  const now = Date.now();
  const windowMs = typeof q.windowMinutes === 'number' && q.windowMinutes > 0
    ? q.windowMinutes * 60_000
    : DEFAULT_WINDOW_MS;
  const sinceMs = typeof q.since === 'number' && q.since > 0 ? q.since : now - windowMs;
  const limit = Math.min(300, Math.max(1, Number(q.limit) || 80));

  const allInWindow = loadEventsSince(sinceMs);
  const domains = Array.isArray(q.domain)
    ? new Set(q.domain)
    : q.domain
      ? new Set([q.domain])
      : null;
  const resNeedle = q.resource ? q.resource.toLowerCase() : null;

  const matched = allInWindow.filter((ev) => {
    if (domains && !domains.has(ev.domain)) return false;
    if (q.severity && ev.severity !== q.severity) return false;
    if (q.agentId && ev.agentId !== q.agentId) return false;
    if (q.taskId && ev.taskId !== q.taskId) return false;
    if (q.correlationId && ev.correlationId !== q.correlationId) return false;
    if (resNeedle) {
      const hay = `${ev.resource || ''} ${ev.model || ''} ${ev.component || ''} ${ev.summary}`.toLowerCase();
      if (!hay.includes(resNeedle)) return false;
    }
    return true;
  });

  const byDomain: Record<string, number> = {};
  const bySeverity: Record<string, number> = {};
  for (const ev of matched) {
    byDomain[ev.domain] = (byDomain[ev.domain] ?? 0) + 1;
    bySeverity[ev.severity] = (bySeverity[ev.severity] ?? 0) + 1;
  }

  return {
    since: sinceMs,
    totalMatched: matched.length,
    counts: { byDomain, bySeverity },
    events: matched.slice(-limit).reverse(),
    causalChains: buildCausalChains(allInWindow, q.taskId, 8),
    sloCorrelations: buildSloCorrelations(allInWindow, 5),
    hotResources: buildHotResources(allInWindow, 8),
  };
}

export function getFleetTraceSummary(windowMs = 30 * 60_000) {
  const all = loadEventsSince(Date.now() - windowMs);
  const byDomain: Record<string, number> = {};
  const bySeverity: Record<string, number> = {};
  for (const e of all) {
    byDomain[e.domain] = (byDomain[e.domain] ?? 0) + 1;
    bySeverity[e.severity] = (bySeverity[e.severity] ?? 0) + 1;
  }
  return {
    windowMinutes: Math.round(windowMs / 60_000),
    totalEvents: all.length,
    byDomain,
    bySeverity,
    lockContentions: all.filter((e) => CONTENTION_KINDS.has(e.kind)).length,
    sloBurns: all.filter((e) => e.domain === 'slo' && e.kind === 'slo.burn').length,
    llmErrors: all.filter((e) => e.domain === 'llm' && e.severity !== 'info').length,
    modelTransitions: all.filter((e) => e.domain === 'model').length,
    recentCausalChains: buildCausalChains(all, undefined, 4),
    hotResources: buildHotResources(all, 5),
  };
}
