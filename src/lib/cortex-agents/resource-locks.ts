/**
 * resource-locks — atomic per-write mutual exclusion.
 *
 * The third turn of Cortex's conflict wish: task-level detection (pump
 * time, resource-conflicts.ts) prevents *starting* overlapping tasks,
 * but once two tasks run, their steps interleave — step 5 of task A can
 * still write the file step 2 of task B is writing. This is the lock
 * manager: before any write_file/edit_file executes, the worker must
 * hold the resource key; a held key makes the caller wait briefly, then
 * fail honestly rather than silently collide.
 *
 * In-process only — the runtime is single-process, so a Map is the
 * correct primitive (no distributed lock needed). Locks carry a TTL so
 * a crashed worker can't wedge a resource forever.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fleetIntentEffectivePriority, activeFleetIntents } from './fleet-intents';
import { recordFleetTrace } from '../cortex-agent/fleet-trace';

export interface ResourceLock {
  taskId: string;
  agentId: string;
  ts: number;
  /** Lease length captured at acquire time — adaptive per resource. */
  ttlMs: number;
  /** Waiter/holder priority 0-3 (low/normal/high/urgent) — drives
   *  priority inheritance: queued high-priority waiters make lower-
   *  priority newcomers yield instead of cutting in line. */
  priority: number;
}

const locks = new Map<string, ResourceLock>();
const LOCK_TTL_MS = 5 * 60_000;

// ── Read/write locks (ninth turn) ──
// Readers take SHARED leases — any number coexist, so read-heavy fleet
// work never serializes behind itself. Writers take EXCLUSIVE leases and
// wait for readers to drain; writer preference (waitingWriters) stops new
// readers barging in front of a queued writer. No lock upgrades: a task
// holding a read lease cannot take the write lease on the same key —
// it must release and re-acquire, which makes upgrade deadlock impossible.
export interface SharedLockEntry {
  taskId: string;
  agentId: string;
  ts: number;
  ttlMs: number;
  priority: number;
}
const sharedLocks = new Map<string, Map<string, SharedLockEntry>>(); // key → taskId → entry
const waitingWriters = new Map<string, Map<string, number>>(); // key → taskId → priority

// ── Adaptive leases ──
// Eighth turn of the wish: telemetry feeds back into TTLs. Hot resources
// (contention waits, deadlocks, long p99 waits) get SHORT leases so a
// crashed holder frees fast; quiet resources get LONG leases to avoid
// churn. Bounds keep every lease above the 30s heartbeat interval.
const ADAPT_MIN_MS = 60_000;
const ADAPT_MAX_MS = 15 * 60_000;
const ADAPT_COLD_MS = 10 * 60_000;
const adaptiveTTLs = new Map<string, number>();
let lastAdaptMs = 0;

function ttlFor(key: string): number {
  return adaptiveTTLs.get(key) ?? LOCK_TTL_MS;
}

function isLiveLock(l: ResourceLock | undefined): l is ResourceLock {
  return !!l && Date.now() - l.ts < (l.ttlMs || LOCK_TTL_MS);
}

function isLiveShared(e: SharedLockEntry | undefined): e is SharedLockEntry {
  return !!e && Date.now() - e.ts < (e.ttlMs || LOCK_TTL_MS);
}

/** Live shared readers on a key, optionally excluding one task. */
function liveSharedReaders(key: string, exceptTaskId?: string): SharedLockEntry[] {
  const m = sharedLocks.get(key);
  if (!m) return [];
  const out: SharedLockEntry[] = [];
  for (const e of m.values()) if (isLiveShared(e) && e.taskId !== exceptTaskId) out.push(e);
  return out;
}

function registerWriterWaiter(key: string, taskId: string, priority: number) {
  let s = waitingWriters.get(key);
  if (!s) { s = new Map(); waitingWriters.set(key, s); }
  s.set(taskId, priority);
}

function unregisterWriterWaiter(key: string, taskId: string) {
  const s = waitingWriters.get(key);
  if (s) { s.delete(taskId); if (!s.size) waitingWriters.delete(key); }
}

/** Highest priority among OTHER tasks queued for exclusive on this key. */
function maxQueuedWriterPriority(key: string, exceptTaskId: string): number {
  const s = waitingWriters.get(key);
  if (!s) return -1;
  let max = -1;
  for (const [tid, p] of s) if (tid !== exceptTaskId && p > max) max = p;
  return max;
}

/** Recompute per-resource TTLs from recent events — throttled to 60s so
 *  telemetry never becomes the bottleneck it measures. */
function adaptLockTTLs() {
  const now = Date.now();
  // Throttle to 60s — but a backwards clock (test time-travel, NTP step)
  // counts as stale, not "just ran".
  if (now >= lastAdaptMs && now - lastAdaptMs < 60_000) return;
  lastAdaptMs = now;
  const cutoff = now - 15 * 60_000;
  const stats = new Map<string, { waits: number; deadlocks: number; p99wait: number; events: number }>();
  const waitsByRes = new Map<string, number[]>();
  for (const e of lockEvents) {
    if (e.ts < cutoff || e.resource === '*') continue;
    let s = stats.get(e.resource);
    if (!s) { s = { waits: 0, deadlocks: 0, p99wait: 0, events: 0 }; stats.set(e.resource, s); }
    s.events++;
    if (e.type === 'waitfail') s.waits++;
    if (e.type === 'deadlock') s.deadlocks++;
    if (e.durationMs != null && (e.type === 'waitfail' || e.type === 'acquire')) {
      let arr = waitsByRes.get(e.resource);
      if (!arr) { arr = []; waitsByRes.set(e.resource, arr); }
      arr.push(e.durationMs);
    }
  }
  for (const [res, arr] of waitsByRes) {
    arr.sort((a, b) => a - b);
    const s = stats.get(res)!;
    s.p99wait = percentile(arr, 99);
  }
  for (const [res, s] of stats) {
    const hot = s.deadlocks > 0 || s.waits >= 3 || s.p99wait >= 10_000;
    adaptiveTTLs.set(res, Math.min(ADAPT_MAX_MS, Math.max(ADAPT_MIN_MS, hot ? ADAPT_MIN_MS : LOCK_TTL_MS)));
  }
  // Resources silent for the whole window decay to the cold lease.
  for (const res of [...adaptiveTTLs.keys()]) {
    if (!stats.has(res)) adaptiveTTLs.set(res, ADAPT_COLD_MS);
  }
}

// ── Telemetry ──
// Rolling window of lock transitions for dashboards/alerting: contention
// hotspots, wait-time percentiles, renewal success, deadlock frequency.
// Bounded ring — telemetry must never become the bottleneck it measures.
export type LockEventType = 'acquire' | 'waitfail' | 'deadlock' | 'release' | 'renew' | 'renewfail' | 'reclaim' | 'yield' | 'heal' | 'ordergate' | 'orderresolve' | 'intentgate' | 'schedule';
export interface LockEvent {
  ts: number;
  type: LockEventType;
  resource: string;
  taskId: string;
  durationMs?: number;
}
const TELEMETRY_WINDOW_MS = 30 * 60_000;
const TELEMETRY_CAP = 5_000;
const lockEvents: LockEvent[] = [];

export function recordLockEvent(e: LockEvent) {
  lockEvents.push(e);
  if (lockEvents.length > TELEMETRY_CAP) lockEvents.splice(0, lockEvents.length - TELEMETRY_CAP);
  const cutoff = Date.now() - TELEMETRY_WINDOW_MS;
  while (lockEvents.length && lockEvents[0].ts < cutoff) lockEvents.shift();
  const w = contentionWeight(e);
  if (w > 0) {
    const hourStart = Math.floor(e.ts / 3_600_000) * 3_600_000;
    HOUR_BUCKETS.set(hourStart, (HOUR_BUCKETS.get(hourStart) || 0) + w);
    if (Date.now() - lastContentionPersist > 60_000) persistContention();
  }
  adaptLockTTLs();
  if (e.type !== 'renew') {
    const severity = (e.type === 'deadlock' || e.type === 'renewfail') ? 'error'
      : ['waitfail', 'yield', 'heal', 'ordergate', 'intentgate', 'reclaim'].includes(e.type) ? 'warn'
      : 'info';
    const holder = locks.get(e.resource);
    recordFleetTrace({
      ts: e.ts,
      domain: 'lock',
      kind: `lock.${e.type}`,
      severity,
      taskId: e.taskId,
      agentId: holder?.agentId,
      resource: e.resource,
      durationMs: e.durationMs,
      summary: `lock.${e.type} on ${e.resource} by ${e.taskId}${e.durationMs != null ? ` (${e.durationMs}ms)` : ''}${holder && holder.taskId !== e.taskId ? ` [held by ${holder.agentId}:${holder.taskId}]` : ''}`,
      detail: { lockType: e.type, heldByTask: holder?.taskId, heldByAgent: holder?.agentId },
    });
  }
}

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

/** Aggregated lock telemetry over the rolling window (default 15min). */
export function lockTelemetry(windowMs = 15 * 60_000) {
  const cutoff = Date.now() - windowMs;
  const ev = lockEvents.filter((e) => e.ts >= cutoff);
  const perResource = new Map<string, { acquires: number; waits: number; deadlocks: number; waitMs: number[] }>();
  const bucket = (k: string) => {
    let b = perResource.get(k);
    if (!b) { b = { acquires: 0, waits: 0, deadlocks: 0, waitMs: [] }; perResource.set(k, b); }
    return b;
  };
  let acquired = 0, waitfails = 0, deadlocks = 0, releases = 0, renewals = 0, renewFailures = 0, reclaimed = 0, yields = 0, heals = 0, orderGateRejections = 0, orderResolutions = 0;
  for (const e of ev) {
    const b = bucket(e.resource);
    if (e.type === 'acquire') { acquired++; b.acquires++; if ((e.durationMs ?? 0) > 0) b.waitMs.push(e.durationMs!); }
    else if (e.type === 'waitfail') { waitfails++; b.waits++; if (e.durationMs != null) b.waitMs.push(e.durationMs); }
    else if (e.type === 'deadlock') { deadlocks++; b.deadlocks++; }
    else if (e.type === 'yield') yields++;
    else if (e.type === 'heal') heals++;
    else if (e.type === 'ordergate') orderGateRejections++;
    else if (e.type === 'orderresolve') orderResolutions++;
    else if (e.type === 'release') releases++;
    else if (e.type === 'renew') renewals++;
    else if (e.type === 'renewfail') renewFailures++;
    else if (e.type === 'reclaim') reclaimed += e.durationMs ?? 0;
  }
  const resources = [...perResource.entries()]
    .map(([key, b]) => {
      const sorted = [...b.waitMs].sort((x, y) => x - y);
      return {
        resource: key,
        acquires: b.acquires,
        contentionWaits: b.waits,
        deadlocks: b.deadlocks,
        p50WaitMs: percentile(sorted, 50),
        p99WaitMs: percentile(sorted, 99),
        avgWaitMs: sorted.length ? Math.round(sorted.reduce((a, c) => a + c, 0) / sorted.length) : 0,
      };
    })
    .sort((a, b) => (b.p99WaitMs + b.contentionWaits * 1000) - (a.p99WaitMs + a.contentionWaits * 1000));
  return {
    windowMs,
    events: ev.length,
    acquired,
    waitfails,
    deadlocks,
    yields,
    heals,
    releases,
    renewals,
    renewalFailures: renewFailures,
    renewalSuccessRate: renewals + renewFailures > 0 ? renewals / (renewals + renewFailures) : null,
    reclaimedLocks: reclaimed,
    adaptiveTTLs: Object.fromEntries(adaptiveTTLs),
    resources: resources.slice(0, 20),
    topContention: resources.slice(0, 5),
    orderGateRejections: orderGateRejections,
    orderResolutions: orderResolutions,
    intentConflictPairs: intentOrderingRisks().length,
    learnedOrderEdges: (() => { ensureOrderLoaded(); let n = 0; for (const m of learnedOrder.values()) n += m.size; return n; })(),
  };
}

// ── Contention ledger (Cortex's energy wish) ──────────────────────
// Per-hour-of-day (UTC) lock pressure, accumulated from every telemetry
// event and persisted to .cortex-runtime/lock-contention.json so the
// fleet learns its peak/trough hours across restarts. Raw events age
// out of lockEvents after 30min — the hourly buckets are the durable
// memory that makes "shift hard work to calm windows" possible.
const CONTENTION_FILE =
  process.env.CORTEX_LOCK_CONTENTION_FILE ||
  path.resolve(process.cwd(), '.cortex-runtime', 'lock-contention.json');
const CONTENTION_MAX_AGE_MS = 14 * 86_400_000;
const HOUR_BUCKETS = new Map<number, number>(); // hourStartMs → pressure weight
let lastContentionPersist = 0;

function contentionWeight(e: LockEvent): number {
  const wait = Math.min(e.durationMs ?? 0, 60_000) / 60_000;
  switch (e.type) {
    case 'waitfail': case 'deadlock': case 'yield': case 'heal':
    case 'ordergate': case 'orderresolve': case 'intentgate': case 'schedule':
      return 1 + wait;
    case 'acquire': return wait > 0.25 ? wait : 0; // only waited acquires pressure the hour
    default: return 0;
  }
}

function loadContention() {
  try {
    const raw = JSON.parse(fs.readFileSync(CONTENTION_FILE, 'utf8'));
    const cutoff = Date.now() - CONTENTION_MAX_AGE_MS;
    for (const [k, v] of Object.entries(raw?.hours || {})) {
      const h = Number(k);
      if (Number.isFinite(h) && h >= cutoff && typeof v === 'number') HOUR_BUCKETS.set(h, v);
    }
  } catch { /* first run or unreadable — start empty */ }
}
loadContention();

function persistContention() {
  lastContentionPersist = Date.now();
  try {
    const cutoff = Date.now() - CONTENTION_MAX_AGE_MS;
    const hours: Record<string, number> = {};
    for (const [h, s] of HOUR_BUCKETS) if (h >= cutoff) hours[String(h)] = Math.round(s * 100) / 100;
    fs.mkdirSync(path.dirname(CONTENTION_FILE), { recursive: true });
    fs.writeFileSync(CONTENTION_FILE, JSON.stringify({ hours }), 'utf8');
  } catch { /* telemetry must never break locking */ }
}

export interface ContentionProfile {
  /** Live pressure right now, 0..1 (last 15min of lock events). */
  currentScore: number;
  /** UTC hours historically contended (needs ≥2 days of data). */
  peakHours: number[];
  /** UTC hours historically calm. */
  troughHours: number[];
  /** Normalized 0..1 average pressure per UTC hour (24 entries) — the
   *  forecast input. Null until the ledger has enough history. */
  hourlyAvg: number[] | null;
  /** 'low' until the ledger spans ≥2 distinct days. */
  confidence: 'low' | 'medium' | 'high';
}

/** Hour-of-day contention profile for proactive scheduling. Falls back
 *  to live-score-only behavior (empty peak/trough lists) until enough
 *  history accumulates — honest degradation, never invented patterns. */
export function fleetContentionProfile(): ContentionProfile {
  const now = Date.now();
  let live = 0;
  for (const e of lockEvents) if (e.ts >= now - 15 * 60_000) live += contentionWeight(e);
  const currentScore = Math.min(1, live / 30);

  // Aggregate bucket scores by UTC hour-of-day, normalized per observed day.
  const byHour = new Map<number, { score: number; days: Set<number> }>();
  const allDays = new Set<number>();
  for (const [hourStart, score] of HOUR_BUCKETS) {
    const h = new Date(hourStart).getUTCHours();
    const d = Math.floor(hourStart / 86_400_000);
    allDays.add(d);
    let b = byHour.get(h);
    if (!b) { b = { score: 0, days: new Set() }; byHour.set(h, b); }
    b.score += score;
    b.days.add(d);
  }
  const confidence: ContentionProfile['confidence'] =
    allDays.size >= 7 ? 'high' : allDays.size >= 2 ? 'medium' : 'low';
  if (confidence === 'low' || byHour.size < 4) {
    return { currentScore, peakHours: [], troughHours: [], hourlyAvg: null, confidence };
  }
  const avgs = [...byHour.entries()].map(([h, b]) => ({ h, avg: b.score / Math.max(1, b.days.size), days: b.days.size }));
  const mean = avgs.reduce((s, a) => s + a.avg, 0) / avgs.length;
  const peakHours = avgs.filter((a) => a.days >= 2 && a.avg > mean * 1.3).map((a) => a.h).sort((x, y) => x - y);
  const troughHours = avgs.filter((a) => a.days >= 2 && a.avg < mean * 0.7).map((a) => a.h).sort((x, y) => x - y);
  const maxAvg = Math.max(...avgs.map((a) => a.avg), 0.0001);
  const hourlyAvg = new Array<number>(24).fill(0);
  for (const a of avgs) hourlyAvg[a.h] = Math.round((a.avg / maxAvg) * 1000) / 1000;
  return { currentScore, peakHours, troughHours, hourlyAvg, confidence };
}

// Wait-for graph: waiter taskId → set of holder taskIds it's blocked on.
// Edges exist only while acquireResourceLock is polling; removed on
// success/timeout. Cycle in this graph = deadlock — the newest waiter
// (the edge that closed the cycle) is aborted and the cycle is named.
const waitEdges = new Map<string, Set<string>>();
// Parallel key index: which resource key each wait edge is blocked on.
// Feeds deadlock-immunity learning — a healed cycle teaches the fleet
// the relative order its keys must be acquired in.
const waitEdgeKeys = new Map<string, Map<string, string>>(); // waiter → holder → key

export interface DeadlockInfo {
  /** Task ids in the cycle, waiter first. */
  cycle: string[];
  /** waitedKeys[i] = resource key cycle[i] waits on (held by cycle[i+1]).
   *  Undefined entries mean the edge predates key tracking. */
  waitedKeys?: (string | undefined)[];
}

function addWaitEdge(waiter: string, holder: string, key?: string) {
  let s = waitEdges.get(waiter);
  if (!s) { s = new Set(); waitEdges.set(waiter, s); }
  s.add(holder);
  if (key !== undefined) {
    let m = waitEdgeKeys.get(waiter);
    if (!m) { m = new Map(); waitEdgeKeys.set(waiter, m); }
    m.set(holder, key);
  }
}

function removeWaitEdge(waiter: string, holder: string) {
  const s = waitEdges.get(waiter);
  if (s) { s.delete(holder); if (!s.size) waitEdges.delete(waiter); }
  const m = waitEdgeKeys.get(waiter);
  if (m) { m.delete(holder); if (!m.size) waitEdgeKeys.delete(waiter); }
}

/** This task stopped waiting — drop only ITS outgoing edges. Incoming
 *  edges (other tasks still blocked on this task's held locks) remain
 *  accurate; deleting them would blind deadlock detection until the
 *  next poll re-registered them. */
function removeOutgoingWaitEdges(waiter: string) {
  waitEdges.delete(waiter);
  waitEdgeKeys.delete(waiter);
}

/** DFS: is there a wait-for path from `from` back to `to`? Returns the
 *  node chain if found (from → ... → to). */
function waitPath(from: string, to: string): string[] | null {
  const seen = new Set<string>();
  const stack: { node: string; path: string[] }[] = [{ node: from, path: [from] }];
  while (stack.length) {
    const { node, path: p } = stack.pop()!;
    if (node === to) return p;
    if (seen.has(node)) continue;
    seen.add(node);
    for (const next of waitEdges.get(node) || []) {
      if (!seen.has(next)) stack.push({ node: next, path: [...p, next] });
    }
  }
  return null;
}

/** After adding edge waiter→holder, check whether holder already waits
 *  (transitively) on waiter — that closes a cycle and makes `waiter` the
 *  newest waiter, which we abort. */
function detectDeadlock(waiter: string, holder: string): DeadlockInfo | null {
  const back = waitPath(holder, waiter);
  if (!back) return null;
  // back runs holder → … → waiter; the new edge waiter → holder closes it.
  const cycle = [...back, back[0]];
  const waitedKeys = cycle.slice(0, -1).map((from, i) =>
    waitEdgeKeys.get(from)?.get(cycle[i + 1]));
  return { cycle, waitedKeys };
}

// ── Automatic deadlock remediation (Cortex's next wish) ──
// Detection names the cycle; arbitration picks the victim. The
// LOWEST-priority member of the cycle yields — its in-flight acquire
// aborts, its transaction-held keys release, and everyone else proceeds.
// Ties and unknown priorities fall back to the newest waiter (the
// caller), preserving pre-arbitration semantics.
export interface YieldRequest {
  cycle: string[];
  ts: number;
  by: string;
}
const yieldRequests = new Map<string, YieldRequest>();
const YIELD_REQUEST_TTL_MS = 30_000;

// Last-seen acquire priority per task — arbitration ranks cycle peers
// by what they actually queued with, not just their fleet intent.
const priorityHints = new Map<string, { p: number; ts: number }>();
function noteTaskPriority(taskId: string, priority: number) {
  priorityHints.set(taskId, { p: priority, ts: Date.now() });
  if (priorityHints.size > 500) {
    const cutoff = Date.now() - 30 * 60_000;
    for (const [t, h] of priorityHints) if (h.ts < cutoff) priorityHints.delete(t);
  }
}
function taskPriority(taskId: string): number {
  const hint = priorityHints.get(taskId);
  if (hint && Date.now() - hint.ts < 30 * 60_000) return hint.p;
  return fleetIntentEffectivePriority(taskId);
}

function cycleMembers(cycle: string[]): string[] {
  return [...new Set(cycle)];
}

/** Choose the yield victim for a detected cycle. Returns 'caller' when
 *  the detecting task is (tied for) lowest priority — it aborts as
 *  before — or 'peer' after flagging the lowest-priority member to
 *  yield at its next poll. Idempotent: a member already flagged keeps
 *  its original request. */
function arbitrateDeadlock(dl: DeadlockInfo, waiter: string, waiterPriority: number): 'caller' | 'peer' {
  const cycle = dl.cycle;
  let victim = waiter;
  let victimPriority = waiterPriority;
  for (const m of cycleMembers(cycle)) {
    if (m === waiter) continue;
    const p = taskPriority(m);
    if (p < victimPriority) { victim = m; victimPriority = p; }
  }
  // Immunity: every confirmed cycle permanently teaches the key order
  // that would have prevented it — learned before edges are cleaned up.
  learnFromDeadlock(dl, victim);
  if (victim === waiter) return 'caller';
  const existing = yieldRequests.get(victim);
  if (!existing || Date.now() - existing.ts > YIELD_REQUEST_TTL_MS) {
    yieldRequests.set(victim, { cycle: cycleMembers(cycle), ts: Date.now(), by: waiter });
    recordLockEvent({ ts: Date.now(), type: 'yield', resource: cycle[0] || '*', taskId: victim, durationMs: victimPriority });
  } else {
    existing.ts = Date.now(); // still yielding — refresh, don't spam events
  }
  return 'peer';
}

/** Consume a pending yield request for this task. Called at the top of
 *  every acquire poll — every wait-for cycle member is inside an
 *  acquire loop, so the flag is always reachable. */
function consumeYieldRequest(taskId: string): YieldRequest | null {
  const y = yieldRequests.get(taskId);
  if (!y) return null;
  if (Date.now() - y.ts > YIELD_REQUEST_TTL_MS) { yieldRequests.delete(taskId); return null; }
  yieldRequests.delete(taskId);
  return y;
}

/** Pending yield flags — diagnostics/tests. */
export function pendingYieldRequests(): { taskId: string; cycle: string[]; by: string; ageMs: number }[] {
  const now = Date.now();
  return [...yieldRequests.entries()].map(([taskId, y]) => ({ taskId, cycle: y.cycle, by: y.by, ageMs: now - y.ts }));
}

// ── Deadlock immunity (Cortex's nineteenth wish) ──
// Every confirmed cycle teaches a permanent ordering rule: the key the
// yield victim was WAITING on must be acquired BEFORE the key it was
// already HOLDING. Had it ordered that way, it would have blocked
// holding nothing and the cycle could never close. Learned edges form
// a weighted graph persisted to .cortex-runtime/lock-order.json —
// immunity survives restarts. Conflicting observations (A→B vs B→A)
// accumulate weights; the stronger rule wins, so the fleet converges
// on one canonical order per contended pair instead of oscillating.
const learnedOrder = new Map<string, Map<string, number>>(); // before → after → weight
const ORDER_FILE = path.resolve(process.cwd(), '.cortex-runtime', 'lock-order.json');
const ORDER_MAX_EDGES = 1000;
let orderLoaded = false;
let orderSaveTimer: ReturnType<typeof setTimeout> | null = null;

function ensureOrderLoaded() {
  if (orderLoaded) return;
  orderLoaded = true;
  try {
    const raw = JSON.parse(fs.readFileSync(ORDER_FILE, 'utf8'));
    for (const [k, w] of Object.entries(raw?.edges || {})) {
      const sep = k.indexOf('\u0001');
      if (sep < 0 || typeof w !== 'number') continue;
      const a = k.slice(0, sep), b = k.slice(sep + 1);
      let m = learnedOrder.get(a);
      if (!m) { m = new Map(); learnedOrder.set(a, m); }
      m.set(b, w);
    }
  } catch { /* absent/corrupt file → start clean */ }
}

function persistLearnedOrder() {
  if (orderSaveTimer) return;
  orderSaveTimer = setTimeout(() => {
    orderSaveTimer = null;
    try {
      fs.mkdirSync(path.dirname(ORDER_FILE), { recursive: true });
      const edges: Record<string, number> = {};
      for (const [a, m] of learnedOrder) for (const [b, w] of m) edges[`${a}\u0001${b}`] = w;
      const keys = Object.keys(edges).sort();
      const trimmed: Record<string, number> = {};
      for (const k of keys.slice(-ORDER_MAX_EDGES)) trimmed[k] = edges[k];
      fs.writeFileSync(ORDER_FILE, JSON.stringify({ edges: trimmed }));
    } catch { /* persistence is best-effort; memory still enforces */ }
  }, 1_000);
  orderSaveTimer.unref?.();
}

/** Record "before must be acquired before after". Weight accumulates
 *  per observation; a strictly stronger reverse rule suppresses the
 *  new one so the fleet converges instead of flip-flopping. Exported
 *  for migration tooling and tests. */
export function recordLearnedOrder(before: string, after: string, weight = 1) {
  ensureOrderLoaded();
  const rev = learnedOrder.get(after)?.get(before);
  if (rev !== undefined && rev >= weight) return; // established opposite rule wins
  let m = learnedOrder.get(before);
  if (!m) { m = new Map(); learnedOrder.set(before, m); }
  m.set(after, (m.get(after) || 0) + weight);
  const rm = learnedOrder.get(after);
  if (rm) { rm.delete(before); if (!rm.size) learnedOrder.delete(after); }
  persistLearnedOrder();
}

/** Extract the ordering lesson from a confirmed deadlock. For the
 *  yield victim: the key it was waiting on should precede the key it
 *  held that closed the cycle — waited-before-held is the order that
 *  makes hold-and-wait impossible for this pair. */
function learnFromDeadlock(dl: DeadlockInfo, victim: string) {
  const { cycle, waitedKeys } = dl;
  if (!waitedKeys?.length) return;
  const vi = cycle.indexOf(victim);
  if (vi < 0 || vi >= cycle.length - 1) return;
  const npairs = cycle.length - 1;
  const waitedKey = waitedKeys[vi];
  const heldKey = waitedKeys[(vi - 1 + npairs) % npairs];
  if (waitedKey && heldKey && waitedKey !== heldKey) {
    recordLearnedOrder(waitedKey, heldKey, Math.max(1, taskPriority(victim)));
  }
}

/** Learned ordering snapshot — diagnostics/tests. */
export function learnedLockOrder(): { before: string; after: string; weight: number }[] {
  ensureOrderLoaded();
  const out: { before: string; after: string; weight: number }[] = [];
  for (const [a, m] of learnedOrder) for (const [b, w] of m) out.push({ before: a, after: b, weight: w });
  return out.sort((x, y) => x.before.localeCompare(y.before) || x.after.localeCompare(y.after));
}

interface LockOrderPlan { order: string[]; conflict: boolean }

/** Internal planner: learned edges are hard constraints (topological),
 *  the tiebreak comparator handles the rest. `conflict` reports that
 *  the learned rules contradict each other on this key subset — the
 *  order returned is then just the tiebreak fallback, which may
 *  violate BOTH rules. Callers that must not proceed blindly (the
 *  acquire gate) check the flag and reject instead. */
function planLockOrderInternal(keys: string[], tiebreak?: (a: string, b: string) => number): LockOrderPlan {
  ensureOrderLoaded();
  const set = new Set(keys);
  const tb = tiebreak || ((a: string, b: string) => a.localeCompare(b));
  // Induced learned subgraph on the requested keys.
  const indegree = new Map<string, number>();
  const adj = new Map<string, string[]>();
  for (const k of keys) { indegree.set(k, 0); adj.set(k, []); }
  for (const k of keys) {
    for (const [after, w] of learnedOrder.get(k) || []) {
      if (!set.has(after) || w <= 0) continue;
      adj.get(k)!.push(after);
      indegree.set(after, (indegree.get(after) || 0) + 1);
    }
  }
  const ready = keys.filter((k) => !indegree.get(k)).sort(tb);
  const out: string[] = [];
  while (ready.length) {
    const k = ready.shift()!;
    out.push(k);
    for (const next of adj.get(k) || []) {
      const d = (indegree.get(next) || 0) - 1;
      indegree.set(next, d);
      if (d === 0) {
        // insert keeping `ready` sorted by tiebreak
        let i = ready.length;
        while (i > 0 && tb(ready[i - 1], next) > 0) i--;
        ready.splice(i, 0, next);
      }
    }
  }
  return { order: out.length === keys.length ? out : [...keys].sort(tb), conflict: out.length !== keys.length };
}

/** Weaken a learned rule by one observation; the edge dies at zero.
 *  Used by the self-tuning resolver when contradictory rules gate a
 *  transaction — the least-supported rule yields. */
function weakenLearnedOrder(before: string, after: string) {
  ensureOrderLoaded();
  const m = learnedOrder.get(before);
  if (!m) return;
  const w = (m.get(after) || 0) - 1;
  if (w <= 0) m.delete(after); else m.set(after, w);
  if (!m.size) learnedOrder.delete(before);
  persistLearnedOrder();
}

/** Find the weakest learned edge that lies ON a cycle within the
 *  requested key subset — the rule least validated by real collisions. */
function weakestLearnedCycleEdge(keys: string[]): { a: string; b: string; w: number } | null {
  ensureOrderLoaded();
  const set = new Set(keys);
  const indegree = new Map<string, number>();
  for (const k of keys) indegree.set(k, 0);
  for (const k of keys) {
    for (const [after] of learnedOrder.get(k) || []) {
      if (set.has(after)) indegree.set(after, (indegree.get(after) || 0) + 1);
    }
  }
  // Kahn's: nodes still holding indegree are inside cyclic components.
  const q = keys.filter((k) => !indegree.get(k));
  const indeg = new Map(indegree);
  const adj = new Map<string, string[]>();
  for (const k of keys) {
    adj.set(k, [...(learnedOrder.get(k) || new Map()).keys()].filter((n) => set.has(n)));
  }
  while (q.length) {
    const u = q.shift()!;
    for (const v of adj.get(u) || []) {
      const d = (indeg.get(v) || 0) - 1;
      indeg.set(v, d);
      if (d === 0) q.push(v);
    }
  }
  const stuck = new Set(keys.filter((k) => (indeg.get(k) || 0) > 0));
  if (!stuck.size) return null;
  // DFS within the stuck set for one concrete cycle.
  const color = new Map<string, number>();
  let cyclePairs: [string, string][] | null = null;
  const dfs = (u: string, stack: string[]) => {
    if (cyclePairs) return;
    color.set(u, 1);
    stack.push(u);
    for (const v of adj.get(u) || []) {
      if (!stuck.has(v)) continue;
      const c = color.get(v) || 0;
      if (c === 1) {
        const i = stack.indexOf(v);
        const cyc = stack.slice(i).concat(v);
        cyclePairs = [];
        for (let j = 0; j < cyc.length - 1; j++) cyclePairs.push([cyc[j], cyc[j + 1]]);
        return;
      }
      if (c === 0) dfs(v, stack);
      if (cyclePairs) return;
    }
    stack.pop();
    color.set(u, 2);
  };
  for (const s of stuck) if (!color.get(s)) dfs(s, []);
  const pairs = cyclePairs as [string, string][] | null; // closure writes defeat narrowing
  if (!pairs?.length) return null;
  let best: { a: string; b: string; w: number } | null = null;
  for (const [a, b] of pairs) {
    const w = learnedOrder.get(a)?.get(b) || 0;
    if (!best || w < best.w) best = { a, b, w };
  }
  return best;
}

/** Self-tuning order gate (Cortex's twenty-first wish): when learned
 *  rules contradict on a requested subset, weaken the least-supported
 *  edge ON the learned cycle and re-plan — repeated until the subset
 *  orders cleanly or nothing safe remains. The fleet permanently
 *  adjusts its canonical memory instead of rejecting forever. */
function gateLockOrder(keys: string[]): LockOrderPlan & { resolved: number } {
  let plan = planLockOrderInternal(keys);
  let resolved = 0;
  while (plan.conflict && resolved < 30) {
    const e = weakestLearnedCycleEdge(keys);
    if (!e) break;
    weakenLearnedOrder(e.a, e.b);
    resolved++;
    plan = planLockOrderInternal(keys);
  }
  return { ...plan, resolved };
}

/** Order a key set for acquisition under learned lock-order rules.
 *  On contradictory learned rules the tiebreak order is returned —
 *  inspect planLockOrderInternal's conflict flag at gates that must
 *  reject rather than guess. */
export function planResourceLockOrder(keys: string[], tiebreak?: (a: string, b: string) => number): string[] {
  return planLockOrderInternal(keys, tiebreak).order;
}

// ── Sequential-acquire order enforcement (intent-graph wish) ──
// Multi-key transactions are ordered at the gate, but a task can also
// hold key H from an earlier step and later ask for key K in a
// SEPARATE single-key acquire. If the learned graph says K must come
// before H, taking K now is hold-and-wait exposure the canonical
// order exists to prevent. Enforced only for well-validated rules
// (weight >= 2 — repeated real collisions), so one-off observations
// stay advisory and never block honest work.
const ORDER_ENFORCE_WEIGHT = 2;

/** Keys this task currently holds (write + shared leases). */
function heldKeysFor(taskId: string): string[] {
  sweep();
  const out: string[] = [];
  for (const [k, l] of locks) if (l.taskId === taskId) out.push(k);
  for (const [k, m] of sharedLocks) if (m.has(taskId)) out.push(k);
  return out;
}

/** Canonical-order violation for a prospective single-key acquire:
 *  returns [wanted, held] when `wanted` must precede an already-held
 *  key per a well-validated learned rule. Null = safe to proceed. */
function orderViolation(taskId: string, wanted: string): [string, string] | null {
  ensureOrderLoaded();
  for (const h of heldKeysFor(taskId)) {
    if (h === wanted) continue;
    const w = learnedOrder.get(wanted)?.get(h);
    if (w !== undefined && w >= ORDER_ENFORCE_WEIGHT) return [wanted, h];
  }
  return null;
}

function sweep(): number {
  const now = Date.now();
  let reclaimed = 0;
  for (const [k, l] of locks) if (now - l.ts > (l.ttlMs || LOCK_TTL_MS)) { locks.delete(k); reclaimed++; }
  for (const [k, m] of sharedLocks) {
    for (const [tid, e] of m) if (now - e.ts > (e.ttlMs || LOCK_TTL_MS)) { m.delete(tid); reclaimed++; }
    if (!m.size) sharedLocks.delete(k);
  }
  return reclaimed;
}

/** Try to take an EXCLUSIVE lock. Fails while another task holds the
 *  write lease OR any live shared readers remain (writers wait for
 *  readers to drain). `blockers` names every task in the way — writer
 *  first, then readers — for wait-for edges and honest failure reasons. */
export function tryAcquireResourceLock(
  key: string,
  taskId: string,
  agentId: string,
  priority = 1,
): { ok: boolean; holder?: ResourceLock; blockers?: { taskId: string; agentId: string }[] } {
  sweep();
  const existing = locks.get(key);
  const writer = isLiveLock(existing) ? existing : undefined;
  const ownRead = sharedLocks.get(key)?.get(taskId);
  const readers = liveSharedReaders(key); // includes own — upgrade attempt
  const foreignWriter = writer && writer.taskId !== taskId ? writer : undefined;
  const blockers: { taskId: string; agentId: string }[] = [];
  if (foreignWriter) blockers.push(foreignWriter);
  for (const r of readers) if (r.taskId !== taskId) blockers.push(r);
  if (foreignWriter || readers.length) {
    // readers.length includes own read lease → write-after-read upgrade is
    // refused (no upgrades → no upgrade deadlock). holder = first blocker.
    return { ok: false, holder: (blockers[0] || ownRead) as ResourceLock | undefined, blockers };
  }
  // Priority inheritance: a lower-priority writer yields to a higher-
  // priority writer already queued for this key — urgent work never
  // queues behind normal work that arrived later.
  const queuedMax = maxQueuedWriterPriority(key, taskId);
  if (queuedMax > priority) {
    const blockers = [...(waitingWriters.get(key) || new Map())]
      .filter(([t, p]) => t !== taskId && p === queuedMax)
      .map(([t]) => ({ taskId: t, agentId: '' }));
    return { ok: false, blockers };
  }
  locks.set(key, { taskId, agentId, ts: Date.now(), ttlMs: ttlFor(key), priority });
  return { ok: true };
}

/** Try to take a SHARED (read) lease. Coexists with other readers; fails
 *  while a writer holds the key, and — writer preference — while any
 *  writer is queued, so readers can't starve a waiting writer. */
export function tryAcquireSharedResourceLock(
  key: string,
  taskId: string,
  agentId: string,
  priority = 1,
): { ok: boolean; holder?: ResourceLock; blockers?: { taskId: string; agentId: string }[] } {
  sweep();
  const m = sharedLocks.get(key);
  const own = m?.get(taskId);
  if (isLiveShared(own)) {
    own.ts = Date.now();
    own.ttlMs = ttlFor(key);
    own.priority = priority;
    return { ok: true }; // re-entrant reader refresh — bypasses writer preference
  }
  const w = locks.get(key);
  if (isLiveLock(w) && w.taskId !== taskId) return { ok: false, holder: w, blockers: [w] };
  const ww = waitingWriters.get(key);
  if (ww && ww.size) {
    // Writer preference — but an urgent reader outranks queued normal
    // writers and may barge; equal/lower priority queues behind them.
    let maxW = -1;
    for (const p of ww.values()) if (p > maxW) maxW = p;
    if (maxW >= priority) {
      const blockers = [...ww.keys()].filter((t) => t !== taskId && ww.get(t) === maxW).map((t) => ({ taskId: t, agentId: '' }));
      return { ok: false, blockers };
    }
  }
  let mm = sharedLocks.get(key);
  if (!mm) { mm = new Map(); sharedLocks.set(key, mm); }
  mm.set(taskId, { taskId, agentId, ts: Date.now(), ttlMs: ttlFor(key), priority });
  return { ok: true };
}

/** Read-only blocker peek for a prospective EXCLUSIVE acquire — same
 *  rules as tryAcquireResourceLock but mutates nothing. Used by
 *  predictLockDeadlock to foresee wait-for cycles before any key is
 *  taken (predictive vs reactive deadlock detection). */
function peekWriteBlockers(key: string, taskId: string, priority: number): { taskId: string; agentId: string }[] {
  sweep();
  const out: { taskId: string; agentId: string }[] = [];
  const w = locks.get(key);
  if (isLiveLock(w) && w.taskId !== taskId) out.push(w);
  // All live readers block an exclusive acquire — including our own
  // read lease (write-after-read upgrades are refused, no upgrade
  // deadlock). Self-edges are filtered by the predictor.
  for (const r of liveSharedReaders(key)) out.push(r);
  if (!out.length) {
    const queuedMax = maxQueuedWriterPriority(key, taskId);
    if (queuedMax > priority) {
      for (const [t] of waitingWriters.get(key) || []) if (t !== taskId) out.push({ taskId: t, agentId: '' });
    }
  }
  return out;
}

/** Read-only blocker peek for a prospective SHARED acquire. */
function peekReadBlockers(key: string, taskId: string, priority: number): { taskId: string; agentId: string }[] {
  sweep();
  const out: { taskId: string; agentId: string }[] = [];
  const w = locks.get(key);
  if (isLiveLock(w) && w.taskId !== taskId) { out.push(w); return out; }
  const ww = waitingWriters.get(key);
  if (ww && ww.size) {
    let maxW = -1;
    for (const p of ww.values()) if (p > maxW) maxW = p;
    if (maxW >= priority) {
      for (const t of ww.keys()) if (t !== taskId) out.push({ taskId: t, agentId: '' });
    }
  }
  return out;
}

/** Predictive deadlock check: before a multi-key acquire takes ANY
 *  lock, compute who would block each key and test whether waiting on
 *  all of them simultaneously closes a wait-for cycle. Catches
 *  hold-and-wait deadlocks up front instead of mid-transaction —
 *  the reactive path still guards the residual races. */
export function predictLockDeadlock(
  keys: { key: string; mode: 'write' | 'read' }[],
  taskId: string,
  agentId: string,
  priority = 1,
): DeadlockInfo | null {
  noteTaskPriority(taskId, priority);
  const edges: { taskId: string; key: string }[] = [];
  for (const { key, mode } of keys) {
    const blockers = mode === 'write'
      ? peekWriteBlockers(key, taskId, priority)
      : peekReadBlockers(key, taskId, priority);
    for (const b of blockers) if (b.taskId !== taskId) edges.push({ taskId: b.taskId, key });
  }
  if (!edges.length) return null;
  // Temporarily materialize the would-be edges, then test each for a
  // cycle back to us. Surgical cleanup removes only our own edges.
  const seenBlockers = new Map<string, string>();
  for (const e of edges) if (!seenBlockers.has(e.taskId)) seenBlockers.set(e.taskId, e.key);
  for (const [b, k] of seenBlockers) addWaitEdge(taskId, b, k);
  let dl: DeadlockInfo | null = null;
  for (const b of seenBlockers.keys()) {
    dl = detectDeadlock(taskId, b);
    if (dl) break;
  }
  // Surgical cleanup: remove ONLY the edges we added. removeWaitEdges-
  // style cleanup would also delete other waiters' edges pointing at
  // us — destroying real wait-for state and blinding the next check.
  for (const b of seenBlockers.keys()) removeWaitEdge(taskId, b);
  // Arbitration: if a lower-priority peer is the yield victim, the
  // cycle is being broken — report no deadlock so the caller proceeds
  // and its per-key acquires confirm the resolution reactively.
  if (dl && arbitrateDeadlock(dl, taskId, priority) === 'peer') return null;
  return dl;
}

/** Acquire with bounded waiting — polls every 250ms up to waitMs.
 *  Re-entrant for the same taskId (a task may write the same file in
 *  sequential steps). Deadlock-aware: while waiting, the task registers
 *  wait-for edges; if its wait would close a cycle it is aborted
 *  immediately as the newest waiter instead of stalling until TTL. */
export async function acquireResourceLock(
  key: string,
  taskId: string,
  agentId: string,
  waitMs = 15_000,
  priority = 1,
): Promise<{ ok: boolean; holder?: ResourceLock; waitedMs: number; deadlock?: DeadlockInfo; yielded?: boolean; orderConflict?: string[] }> {
  const t0 = Date.now();
  noteTaskPriority(taskId, priority);
  registerWriterWaiter(key, taskId, priority); // writer preference: queue new readers behind us
  try {
    for (;;) {
      const yieldReq = consumeYieldRequest(taskId);
      if (yieldReq) {
        removeOutgoingWaitEdges(taskId);
        recordLockEvent({ ts: Date.now(), type: 'yield', resource: key, taskId });
        return { ok: false, waitedMs: Date.now() - t0, deadlock: { cycle: yieldReq.cycle }, yielded: true };
      }
      // Sequential order gate: holding H while asking for K where the
      // learned graph says K-before-H is the hold-and-wait pattern
      // immunity exists to prevent — refuse honestly, don't wait it out.
      const violation = orderViolation(taskId, key);
      if (violation) {
        removeOutgoingWaitEdges(taskId);
        recordLockEvent({ ts: Date.now(), type: 'ordergate', resource: key, taskId });
        return { ok: false, waitedMs: Date.now() - t0, orderConflict: [...violation] };
      }
      const r = tryAcquireResourceLock(key, taskId, agentId, priority);
      if (r.ok) {
        removeOutgoingWaitEdges(taskId);
        const waitedMs = Date.now() - t0;
        recordLockEvent({ ts: Date.now(), type: 'acquire', resource: key, taskId, durationMs: waitedMs });
        return { ...r, waitedMs };
      }
      const blockers = (r.blockers?.length ? r.blockers : r.holder ? [r.holder] : []).filter((b) => b.taskId !== taskId);
      let callerDl: DeadlockInfo | null = null;
      for (const b of blockers) {
        addWaitEdge(taskId, b.taskId, key);
        const dl = detectDeadlock(taskId, b.taskId);
        if (dl) {
          // Arbitration: lowest-priority cycle member yields. If that's
          // a peer, keep waiting — its abort releases what we need.
          if (arbitrateDeadlock(dl, taskId, priority) === 'caller' && !callerDl) callerDl = dl;
        }
      }
      if (callerDl) {
        removeOutgoingWaitEdges(taskId);
        recordLockEvent({ ts: Date.now(), type: 'deadlock', resource: key, taskId });
        return { ok: false, holder: r.holder, waitedMs: Date.now() - t0, deadlock: callerDl };
      }
      if (Date.now() - t0 >= waitMs) {
        removeOutgoingWaitEdges(taskId);
        const waitedMs = Date.now() - t0;
        recordLockEvent({ ts: Date.now(), type: 'waitfail', resource: key, taskId, durationMs: waitedMs });
        return { ok: false, holder: r.holder, waitedMs };
      }
      await new Promise((res) => setTimeout(res, 250));
    }
  } finally {
    unregisterWriterWaiter(key, taskId);
  }
}

/** Shared (read) lease acquire — same bounded wait, deadlock edges, and
 *  telemetry as the exclusive path. Readers coexist; they wait only on
 *  writers (held or queued). */
export async function acquireSharedResourceLock(
  key: string,
  taskId: string,
  agentId: string,
  waitMs = 15_000,
  priority = 1,
): Promise<{ ok: boolean; holder?: ResourceLock; waitedMs: number; deadlock?: DeadlockInfo; yielded?: boolean; orderConflict?: string[] }> {
  const t0 = Date.now();
  noteTaskPriority(taskId, priority);
  for (;;) {
    const yieldReq = consumeYieldRequest(taskId);
    if (yieldReq) {
      removeOutgoingWaitEdges(taskId);
      recordLockEvent({ ts: Date.now(), type: 'yield', resource: key, taskId });
      return { ok: false, waitedMs: Date.now() - t0, deadlock: { cycle: yieldReq.cycle }, yielded: true };
    }
    // Same sequential order gate as the exclusive path.
    const violation = orderViolation(taskId, key);
    if (violation) {
      removeOutgoingWaitEdges(taskId);
      recordLockEvent({ ts: Date.now(), type: 'ordergate', resource: key, taskId });
      return { ok: false, waitedMs: Date.now() - t0, orderConflict: [...violation] };
    }
    const r = tryAcquireSharedResourceLock(key, taskId, agentId, priority);
    if (r.ok) {
      removeOutgoingWaitEdges(taskId);
      const waitedMs = Date.now() - t0;
      recordLockEvent({ ts: Date.now(), type: 'acquire', resource: key, taskId, durationMs: waitedMs });
      return { ...r, waitedMs };
    }
    const blockers = (r.blockers?.length ? r.blockers : r.holder ? [r.holder] : []).filter((b) => b.taskId !== taskId);
    let callerDl: DeadlockInfo | null = null;
    for (const b of blockers) {
      addWaitEdge(taskId, b.taskId, key);
      const dl = detectDeadlock(taskId, b.taskId);
      if (dl) {
        if (arbitrateDeadlock(dl, taskId, priority) === 'caller' && !callerDl) callerDl = dl;
      }
    }
    if (callerDl) {
      removeOutgoingWaitEdges(taskId);
      recordLockEvent({ ts: Date.now(), type: 'deadlock', resource: key, taskId });
      return { ok: false, holder: r.holder, waitedMs: Date.now() - t0, deadlock: callerDl };
    }
    if (Date.now() - t0 >= waitMs) {
      removeOutgoingWaitEdges(taskId);
      const waitedMs = Date.now() - t0;
      recordLockEvent({ ts: Date.now(), type: 'waitfail', resource: key, taskId, durationMs: waitedMs });
      return { ok: false, holder: r.holder, waitedMs };
    }
    await new Promise((res) => setTimeout(res, 250));
  }
}

/** Multi-key SHARED (read) transaction — the read-side mirror of
 *  acquireResourceLocks: reorder-prevention deferral, up-front
 *  prediction, priority arbitration, and silent heal-retry so gather
 *  batches never surface lock contention to the step. Readers coexist,
 *  so cycles here are read-vs-writer drain waits; the same wait-for
 *  graph governs them. */
export async function acquireSharedResourceLocks(
  keys: string[],
  taskId: string,
  agentId: string,
  waitMs = 15_000,
  priority = 1,
): Promise<{ ok: boolean; acquired: string[]; holder?: ResourceLock; waitedMs: number; deadlock?: DeadlockInfo; yielded?: boolean; orderConflict?: string[]; intentConflict?: string[] }> {
  const unique = [...new Set(keys.filter(Boolean))].sort();
  const t0 = Date.now();
  noteTaskPriority(taskId, priority);
  // Intent reschedule: if a higher-priority live intent overlaps this
  // acquire set on 2+ paths, wait out the predicted conflict BEFORE
  // requesting any lock — prediction becomes prevention. If the budget
  // expires with the conflict still live, DEFER rather than proceed
  // into the predicted collision; the worker retry/deferred-step path
  // is the honest outcome until the urgent intent drains.
  const intentGate = await waitOutIntentConflict(taskId, unique, waitMs);
  if (intentGate === 'blocked') {
    return { ok: false, acquired: [], waitedMs: Date.now() - t0, intentConflict: unique };
  }
  const MAX_HEAL_ATTEMPTS = 2;
  const HEAL_ATTEMPT_BUDGET_MS = 4_000;
  // Order-gate enforcement (Cortex's twentieth wish): learned rules are
  // vetted BEFORE anything is acquired. A contradictory rule set on
  // this key subset can't be ordered safely — reject honestly instead
  // of guessing an order that could rebuild the deadlock.
  const gated = gateLockOrder(unique);
  if (gated.resolved) {
    recordLockEvent({ ts: Date.now(), type: 'orderresolve', resource: unique[0] || '*', taskId, durationMs: gated.resolved });
  }
  if (gated.conflict) {
    recordLockEvent({ ts: Date.now(), type: 'ordergate', resource: unique[0] || '*', taskId });
    return { ok: false, acquired: [], waitedMs: Date.now() - t0, orderConflict: unique };
  }
  let order = gated.order;
  let lastDeadlock: DeadlockInfo | undefined;
  let lastYielded = false;
  for (let attempt = 0; ; attempt++) {
    const attemptWaitMs = attempt === 0 ? waitMs : Math.min(waitMs, HEAL_ATTEMPT_BUDGET_MS);
    const aT0 = Date.now();
    const held: string[] = [];
    let result: { ok: boolean; acquired: string[]; holder?: ResourceLock; waitedMs: number; deadlock?: DeadlockInfo; yielded?: boolean } | null = null;
    const releaseHeld = () => { for (const k of held) releaseSharedResourceLock(k, taskId); held.length = 0; };
    const fail = (extra: { holder?: ResourceLock; deadlock?: DeadlockInfo; yielded?: boolean } = {}) => {
      releaseHeld();
      recordLockEvent({ ts: Date.now(), type: extra.deadlock ? 'deadlock' : 'waitfail', resource: unique[0] || '*', taskId });
      if (extra.deadlock) lastDeadlock = extra.deadlock;
      if (extra.yielded) lastYielded = true;
      result = { ok: false, acquired: [], waitedMs: Date.now() - t0, ...extra };
    };
    const predicted = predictLockDeadlock(order.map((key) => ({ key, mode: 'read' as const })), taskId, agentId, priority);
    if (predicted) fail({ deadlock: predicted });
    const pending = [...order];
    let rotations = 0;
    while (!result && pending.length) {
      const remaining = attemptWaitMs - (Date.now() - aT0);
      if (remaining <= 0) { fail(); break; }
      const k = pending[0];
      if (tryAcquireSharedResourceLock(k, taskId, agentId, priority).ok) {
        held.push(k);
        pending.shift();
        rotations = 0;
        continue;
      }
      const unsafe = peekReadBlockers(k, taskId, priority)
        .some((b) => b.taskId !== taskId && waitPath(b.taskId, taskId) !== null);
      if (unsafe && pending.length > 1 && rotations < pending.length * 2) {
        pending.push(pending.shift()!);
        rotations++;
        continue;
      }
      if (unsafe) {
        const dl = predictLockDeadlock(pending.map((key) => ({ key, mode: 'read' as const })), taskId, agentId, priority);
        if (dl) { fail({ deadlock: dl }); break; }
      }
      const r = await acquireSharedResourceLock(k, taskId, agentId, attemptWaitMs - (Date.now() - aT0), priority);
      if (!r.ok) { fail({ holder: r.holder, deadlock: r.deadlock, yielded: r.yielded }); break; }
      held.push(k);
      pending.shift();
      rotations = 0;
    }
    if (!result) result = { ok: true, acquired: held, waitedMs: Date.now() - t0 };
    // Preserve the most recent cycle across heal attempts — a final
    // waitfail still names the deadlock that started it.
    if (!result.ok) {
      if (!result.deadlock && lastDeadlock) result.deadlock = lastDeadlock;
      if (!result.yielded && lastYielded) result.yielded = true;
    }
    if (result.ok || attempt >= MAX_HEAL_ATTEMPTS || !(result.deadlock || result.yielded)) return result;
    recordLockEvent({ ts: Date.now(), type: 'heal', resource: unique[0] || '*', taskId });
    const healPlan = planLockOrderInternal(unique, (a, b) => {
      const d = peekReadBlockers(a, taskId, priority).length - peekReadBlockers(b, taskId, priority).length;
      return d !== 0 ? d : a.localeCompare(b);
    });
    if (!healPlan.conflict) order = healPlan.order; // keep last safe order on conflict
    await new Promise((res) => setTimeout(res, 300 * (attempt + 1)));
  }
}

/** Multi-resource transaction: acquire a SET of keys atomically-ish —
 *  sorted lexicographic order means cooperative tasks can never form a
 *  hold-and-wait cycle (classic lock ordering). If any key can't be
 *  acquired within the remaining budget, all already-held keys are
 *  released and the failure names the blocker. Caller must release every
 *  key in `acquired` when done. */
export async function acquireResourceLocks(
  keys: string[],
  taskId: string,
  agentId: string,
  waitMs = 15_000,
  priority = 1,
): Promise<{ ok: boolean; acquired: string[]; holder?: ResourceLock; waitedMs: number; deadlock?: DeadlockInfo; yielded?: boolean; orderConflict?: string[]; intentConflict?: string[] }> {
  const unique = [...new Set(keys.filter(Boolean))].sort();
  const t0 = Date.now();
  noteTaskPriority(taskId, priority);
  // Intent reschedule: if a higher-priority live intent overlaps this
  // acquire set on 2+ paths, wait out the predicted conflict BEFORE
  // requesting any lock — prediction becomes prevention. If the budget
  // expires with the conflict still live, DEFER rather than proceed
  // into the predicted collision; the worker retry/deferred-step path
  // is the honest outcome until the urgent intent drains.
  const intentGate = await waitOutIntentConflict(taskId, unique, waitMs);
  if (intentGate === 'blocked') {
    return { ok: false, acquired: [], waitedMs: Date.now() - t0, intentConflict: unique };
  }
  // Automatic healing (Cortex's eighteenth wish): a deadlock-or-yield
  // failure rolls back, reorders keys by current contention, backs off,
  // and retries — the caller never feels the contention. Bounded: two
  // heal attempts with a short per-attempt budget on top of waitMs.
  const MAX_HEAL_ATTEMPTS = 2;
  const HEAL_ATTEMPT_BUDGET_MS = 4_000;
  // Order-gate enforcement (Cortex's twentieth wish): learned rules are
  // vetted BEFORE anything is acquired. A contradictory rule set on
  // this key subset can't be ordered safely — reject honestly instead
  // of guessing an order that could rebuild the deadlock.
  const gated = gateLockOrder(unique);
  if (gated.resolved) {
    recordLockEvent({ ts: Date.now(), type: 'orderresolve', resource: unique[0] || '*', taskId, durationMs: gated.resolved });
  }
  if (gated.conflict) {
    recordLockEvent({ ts: Date.now(), type: 'ordergate', resource: unique[0] || '*', taskId });
    return { ok: false, acquired: [], waitedMs: Date.now() - t0, orderConflict: unique };
  }
  let order = gated.order;
  let lastDeadlock: DeadlockInfo | undefined;
  let lastYielded = false;
  for (let attempt = 0; ; attempt++) {
    const attemptWaitMs = attempt === 0 ? waitMs : Math.min(waitMs, HEAL_ATTEMPT_BUDGET_MS);
    const aT0 = Date.now();
    const held: string[] = [];
    let result: { ok: boolean; acquired: string[]; holder?: ResourceLock; waitedMs: number; deadlock?: DeadlockInfo; yielded?: boolean } | null = null;
    const releaseHeld = () => { for (const k of held) releaseResourceLock(k, taskId); held.length = 0; };
    const fail = (extra: { holder?: ResourceLock; deadlock?: DeadlockInfo; yielded?: boolean } = {}) => {
      releaseHeld();
      recordLockEvent({ ts: Date.now(), type: extra.deadlock ? 'deadlock' : 'waitfail', resource: unique[0] || '*', taskId });
      if (extra.deadlock) lastDeadlock = extra.deadlock;
      if (extra.yielded) lastYielded = true;
      result = { ok: false, acquired: [], waitedMs: Date.now() - t0, ...extra };
    };
    // Predictive deadlock check: if waiting on every key's current
    // blockers would close a wait-for cycle, abort BEFORE taking any
    // lock — no partial acquisition, no mid-transaction deadlock victim.
    const predicted = predictLockDeadlock(order.map((key) => ({ key, mode: 'write' as const })), taskId, agentId, priority);
    if (predicted) fail({ deadlock: predicted });

    // Reorder-prevention acquire (Cortex's seventeenth wish): walk keys
    // in order, but before WAITING on a blocked key check whether its
    // blockers can already reach us through the wait-for graph. Unsafe
    // waits are deferred — the next pending key is tried first.
    const pending = [...order];
    let rotations = 0;
    while (!result && pending.length) {
      const remaining = attemptWaitMs - (Date.now() - aT0);
      if (remaining <= 0) { fail(); break; }
      const k = pending[0];
      if (tryAcquireResourceLock(k, taskId, agentId, priority).ok) {
        held.push(k);
        pending.shift();
        rotations = 0;
        continue;
      }
      const unsafe = peekWriteBlockers(k, taskId, priority)
        .some((b) => b.taskId !== taskId && waitPath(b.taskId, taskId) !== null);
      if (unsafe && pending.length > 1 && rotations < pending.length * 2) {
        pending.push(pending.shift()!); // defer — try the next key first
        rotations++;
        continue;
      }
      if (unsafe) {
        // Waiting here would close a cycle — arbitrate before any
        // mid-flight yield is needed.
        const dl = predictLockDeadlock(pending.map((key) => ({ key, mode: 'write' as const })), taskId, agentId, priority);
        if (dl) { fail({ deadlock: dl }); break; }
      }
      const r = await acquireResourceLock(k, taskId, agentId, attemptWaitMs - (Date.now() - aT0), priority);
      if (!r.ok) { fail({ holder: r.holder, deadlock: r.deadlock, yielded: r.yielded }); break; }
      held.push(k);
      pending.shift();
      rotations = 0;
    }
    if (!result) result = { ok: true, acquired: held, waitedMs: Date.now() - t0 };
    if (!result.ok) {
      if (!result.deadlock && lastDeadlock) result.deadlock = lastDeadlock;
      if (!result.yielded && lastYielded) result.yielded = true;
    }
    if (result.ok || attempt >= MAX_HEAL_ATTEMPTS || !(result.deadlock || result.yielded)) return result;
    // Heal: contention-adaptive reorder — least-blocked keys first —
    // then a short backoff before the next attempt.
    recordLockEvent({ ts: Date.now(), type: 'heal', resource: unique[0] || '*', taskId });
    const healPlan = planLockOrderInternal(unique, (a, b) => {
      const d = peekWriteBlockers(a, taskId, priority).length - peekWriteBlockers(b, taskId, priority).length;
      return d !== 0 ? d : a.localeCompare(b);
    });
    if (!healPlan.conflict) order = healPlan.order; // keep last safe order on conflict
    await new Promise((res) => setTimeout(res, 300 * (attempt + 1)));
  }
}

export function releaseResourceLock(key: string, taskId: string) {
  const l = locks.get(key);
  if (l && l.taskId === taskId) {
    locks.delete(key);
    recordLockEvent({ ts: Date.now(), type: 'release', resource: key, taskId });
  }
}

/** Release a shared (read) lease. */
export function releaseSharedResourceLock(key: string, taskId: string) {
  const m = sharedLocks.get(key);
  const e = m?.get(taskId);
  if (e) {
    m!.delete(taskId);
    if (!m!.size) sharedLocks.delete(key);
    recordLockEvent({ ts: Date.now(), type: 'release', resource: key, taskId });
  }
}

/** Lease renewal: a live holder extends its TTL so a legitimately long
 *  operation never loses its lock mid-write. No-op for non-owners. */
export function renewResourceLock(key: string, taskId: string): boolean {
  const l = locks.get(key);
  const ok = !!l && l.taskId === taskId && Date.now() - l.ts < (l.ttlMs || LOCK_TTL_MS);
  if (ok) {
    l!.ts = Date.now();
    recordLockEvent({ ts: Date.now(), type: 'renew', resource: key, taskId });
  } else {
    recordLockEvent({ ts: Date.now(), type: 'renewfail', resource: key, taskId });
  }
  return ok;
}

/** Explicit reclamation: drop every lock past its TTL. tryAcquire already
 *  sweeps lazily; this is for watchdogs/diagnostics that want it now. */
export function reclaimStaleResourceLocks(): number {
  const before = locks.size + [...sharedLocks.values()].reduce((n, m) => n + m.size, 0);
  const reclaimed = sweep();
  if (reclaimed > 0) {
    recordLockEvent({ ts: Date.now(), type: 'reclaim', resource: '*', taskId: 'sweeper', durationMs: reclaimed });
  }
  return reclaimed;
}

/** Snapshot for diagnostics/HUD — writers and shared readers, mode-tagged. */
export function heldResourceLocks(): { key: string; taskId: string; agentId: string; ageMs: number; mode: 'write' | 'read' }[] {
  sweep();
  const now = Date.now();
  const out: { key: string; taskId: string; agentId: string; ageMs: number; mode: 'write' | 'read' }[] =
    [...locks.entries()].map(([key, l]) => ({ key, taskId: l.taskId, agentId: l.agentId, ageMs: now - l.ts, mode: 'write' as const }));
  for (const [key, m] of sharedLocks) {
    for (const e of m.values()) out.push({ key, taskId: e.taskId, agentId: e.agentId, ageMs: now - e.ts, mode: 'read' });
  }
  return out;
}

// ── Intent-based rescheduling (Cortex's twenty-second wish) ──
// The intent-risk layer predicts conflicts before locks exist; this
// gate acts on the prediction. A lower-effective-priority task whose
// acquire set overlaps a higher-priority live intent on 2+ paths
// waits OUT the conflict — the urgent intent proceeds uncontended,
// and by the time we acquire, the predicted cycle never formed.
// Bounded: IntentGate budget, then proceed anyway — prediction is
// advisory, contention machinery remains the enforcement layer.
const INTENT_GATE_MAX_MS = 8_000;
const INTENT_GATE_POLL_MS = 500;

/** Outcome of the pre-acquire intent gate:
 *  'clear'   — no higher-priority overlapping intent, proceed now.
 *  'waited'  — a conflict was predicted but cleared inside the budget.
 *  'blocked' — budget exhausted with the conflict STILL live. The
 *              caller must NOT proceed into the predicted collision —
 *              it defers the acquire (worker retries/deferred step)
 *              until the higher-priority intent drains. Prediction
 *              stops being advisory at this boundary: prevention wins
 *              over a probably-losing race. */
async function waitOutIntentConflict(taskId: string, keys: string[], budgetMs: number): Promise<'clear' | 'waited' | 'blocked'> {
  if (!keys.length) return 'clear';
  const wanted = new Set(keys.map((k) => k.replace(/^file:/, '')));
  const myPriority = fleetIntentEffectivePriority(taskId);
  const t0 = Date.now();
  const deadline = t0 + Math.min(budgetMs, INTENT_GATE_MAX_MS);
  let announced = false;
  for (;;) {
    // Direct check, not pair records: the acquirer need not have a
    // declared intent — any higher-priority live intent overlapping
    // our wanted set on 2+ paths makes us wait.
    let blocked = false;
    for (const i of activeFleetIntents(taskId, 50)) {
      if (fleetIntentEffectivePriority(i.taskId) <= myPriority) continue;
      if (i.paths.filter((p) => wanted.has(p)).length >= 2) { blocked = true; break; }
    }
    if (!blocked) return announced ? 'waited' : 'clear';
    if (Date.now() >= deadline) {
      recordLockEvent({ ts: Date.now(), type: 'intentgate', resource: keys[0] || '*', taskId, durationMs: Date.now() - t0 });
      return 'blocked';
    }
    if (!announced) {
      announced = true;
      recordLockEvent({ ts: Date.now(), type: 'intentgate', resource: keys[0] || '*', taskId });
    }
    await new Promise((res) => setTimeout(res, INTENT_GATE_POLL_MS));
  }
}

/** Intent-graph conflict prediction: live intent pairs whose declared
 *  path sets overlap on 2+ files are future contention candidates —
 *  the layer ABOVE locks where ordering cycles can be foreseen before
 *  any acquire happens. Diagnostics/telemetry surface; enforcement
 *  stays in the learned-order gates. */
export function intentOrderingRisks(): { taskA: string; taskB: string; sharedPaths: string[]; priorityA: number; priorityB: number }[] {
  const intents = activeFleetIntents(undefined, 50);
  const out: { taskA: string; taskB: string; sharedPaths: string[]; priorityA: number; priorityB: number }[] = [];
  for (let i = 0; i < intents.length; i++) {
    for (let j = i + 1; j < intents.length; j++) {
      const a = intents[i], b = intents[j];
      const shared = a.paths.filter((p) => b.paths.includes(p));
      if (shared.length >= 2) {
        out.push({
          taskA: a.taskId, taskB: b.taskId,
          sharedPaths: shared.slice(0, 10),
          priorityA: fleetIntentEffectivePriority(a.taskId),
          priorityB: fleetIntentEffectivePriority(b.taskId),
        });
      }
    }
  }
  return out;
}

/** Heartbeat: renew a held set on an interval so long operations keep
 *  their lease. Returns a stop function — always call it in finally. */
export function startLockHeartbeat(keys: string[], taskId: string, intervalMs = 30_000): () => void {
  const t = setInterval(() => { for (const k of keys) renewResourceLock(k, taskId); }, intervalMs);
  (t as any).unref?.();
  return () => clearInterval(t);
}

/** Wait-for graph snapshot: waiter taskId → holder taskIds. Empty edges
 *  are pruned. Used by diagnostics and deadlock forensics. */
export function resourceWaitGraph(): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [w, hs] of waitEdges) {
    const alive = [...hs].filter((h) => {
      // prune edges to holders that no longer hold anything live
      for (const l of locks.values()) if (l.taskId === h && isLiveLock(l)) return true;
      for (const m of sharedLocks.values()) for (const e of m.values()) if (e.taskId === h && isLiveShared(e)) return true;
      return false;
    });
    if (alive.length) out[w] = alive;
  }
  return out;
}
