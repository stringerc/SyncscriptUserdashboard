/**
 * Libet veto window — the gap between "I am about to act" and "I act".
 *
 * Autonomous dispatchers (schedulers, watchdogs, reconciler relaunches)
 * call armVeto() instead of submitTask() directly. The intent is
 * persisted and a short window opens during which Cortex (or the user,
 * via /api/cortex/libet/veto) can cancel it — the engineering analogue
 * of the readiness potential being vetoed before movement.
 *
 * Vetoed intents are logged as 'vetoed'; fired intents log 'fired'.
 * Nothing here auto-approves governed work — it only delays *already
 * authorized* autonomous dispatch by a few seconds.
 */
import fs from 'node:fs';
import path from 'node:path';
import { speakInner } from './inner-speech';
import { getInteroceptiveState, interoceptiveGate } from './interoceptive';
import { inspectDispatch } from './planner';
import { constitutionCheckAction } from './constitution';

function stateDir(): string {
  return process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime');
}
function stateFile(): string { return path.join(stateDir(), 'libet-veto.json'); }
function logFile(): string { return path.join(stateDir(), 'libet-veto-log.jsonl'); }
const MAX_PENDING = 50;
const DEFAULT_WINDOW_MS = 4_000;

export interface VetoIntent {
  id: string;
  agentId: string;
  kind: string;
  title: string;
  reason: string;
  armedAt: number;
  fireAt: number;
  vetoWindowMs: number;
  /** Dispatch payload — amendable during the window, read at fire time. */
  input?: Record<string, unknown>;
  /** Body state at arm time — somatic marker for the decision gap. */
  armedCapacity?: number;
  /** Who armed this — 'self' (autonomous) vs 'external' (API/user). */
  origin?: 'self' | 'external';
  /** Owning tenant for customer dispatches — scopes control rights. */
  tenantId?: string;
  /** Cockpit card: the evidence packet behind this dispatch — free
   *  energy, saturation charge, aesthetic verdict, constitutional
   *  weight. The operator reviews THIS, not just a title. */
  inspection?: {
    actionClass?: string; freeEnergy?: number; saturation?: number;
    risk?: number; utility?: number; hostLoad?: number;
    aesthetic?: { score: number; verdict: string } | null;
    constitutionalVeto?: boolean; vetoReasons?: string[];
    trajectory?: string[];
    requiresReview?: boolean; reviewReasons?: string[];
  };
  status: 'pending' | 'fired' | 'vetoed';
  resolvedAt?: number;
  resolvedBy?: string;
}

interface VetoState { pending: VetoIntent[]; fired: VetoIntent[] }

let cachedDir = '';
let memState: VetoState | null = null;

function stateRef(): VetoState {
  const dir = stateDir();
  if (!memState || cachedDir !== dir) {
    cachedDir = dir;
    try {
      const parsed = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
      memState = {
        pending: Array.isArray(parsed?.pending) ? parsed.pending : [],
        fired: Array.isArray(parsed?.fired) ? parsed.fired : [],
      };
    } catch {
      memState = { pending: [], fired: [] };
    }
  }
  return memState;
}
// Write-behind: decision ops (veto/amend/hold/release) call save() on the
// hot path — a synchronous 59KB+ JSON.stringify+writeFileSync per call was
// the dominant veto-window latency cost under load. memState stays
// synchronous (it is the authoritative in-process record); the file is
// crash-recovery/audit state, and pending intents never survive restart
// anyway (resumeLibetTimers vetoes them), so a ≤100ms write delay is safe.
// The fired/vetoed EVENTS are still persisted immediately via log().
let saveTimer: NodeJS.Timeout | null = null;
let dirtySnapshot: VetoState | null = null;
const SAVE_DEBOUNCE_MS = 100;

function flushSave(): void {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  const s = dirtySnapshot;
  dirtySnapshot = null;
  if (!s) return;
  try {
    fs.mkdirSync(stateDir(), { recursive: true });
    fs.writeFileSync(stateFile(), JSON.stringify(s));
  } catch {}
}

function save(s: VetoState) {
  memState = s;
  dirtySnapshot = s;
  if (!saveTimer) {
    saveTimer = setTimeout(flushSave, SAVE_DEBOUNCE_MS);
    saveTimer.unref?.();
  }
}
// Flush pending state on process exit — 'exit' handlers may do sync IO.
process.once('exit', flushSave);
function notifyVetoSpeech(msg: Parameters<typeof speakInner>[0]) {
  setImmediate(() => { try { speakInner(msg); } catch {} }).unref?.();
}
function log(entry: Record<string, unknown>) {
  try {
    const dir = stateDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(logFile(), JSON.stringify({ ts: Date.now(), ...entry }) + '\n');
  } catch {}
}

const timers = new Map<string, NodeJS.Timeout>();
/** Fire callbacks live only in-process — release/veto resolve against
 *  the live record; a restarted pending intent can never fire blind
 *  (resumeLibetTimers vetoes them). */
const fireCallbacks = new Map<string, (intent: VetoIntent) => unknown>();

function scheduleIntentTimer(id: string, delayMs: number): void {
  const prev = timers.get(id);
  if (prev) clearTimeout(prev);
  const t = setTimeout(() => {
    const s = stateRef();
    const i = s.pending.find((p) => p.id === id);
    if (!i || i.status !== 'pending') {
      timers.delete(id);
      return;
    }
    const remaining = i.fireAt - Date.now();
    if (remaining > 0) {
      scheduleIntentTimer(id, remaining);
      return;
    }
    const gate = interoceptiveGate(i.kind, i.title);
    if (!gate.allow) {
      i.status = 'vetoed'; i.resolvedAt = Date.now(); i.resolvedBy = 'somatic-marker';
      s.pending = s.pending.filter((p) => p.id !== id);
      s.fired.push(i);
      if (s.fired.length > 100) s.fired = s.fired.slice(-100);
      save(s);
      log({ event: 'somatic-veto', id, agentId: i.agentId, kind: i.kind, title: i.title, reason: gate.reason });
      try { speakInner({ kind: 'veto', source: 'somatic', text: `BODY VETOED ${i.agentId}/${i.kind}: "${i.title.slice(0, 50)}" — ${gate.reason}`, surprise: 0.7, valence: -0.5 }); } catch {}
      fireCallbacks.delete(id);
      timers.delete(id);
      return;
    }
    i.status = 'fired'; i.resolvedAt = Date.now(); i.resolvedBy = 'window-expired';
    s.pending = s.pending.filter((p) => p.id !== id);
    s.fired.push(i);
    if (s.fired.length > 100) s.fired = s.fired.slice(-100);
    save(s);
    log({ event: 'fired', id, agentId: i.agentId, kind: i.kind, title: i.title });
    try { speakInner({ kind: 'veto', source: 'libet', text: `Veto window expired — dispatching ${i.agentId}/${i.kind}: "${i.title.slice(0, 60)}"`, surprise: 0.1, valence: 0 }); } catch {}
    const cb = fireCallbacks.get(id);
    fireCallbacks.delete(id);
    timers.delete(id);
    try { cb?.({ ...i }); } catch (e: any) { log({ event: 'fire-error', id, error: String(e?.message || e) }); }
  }, Math.max(25, delayMs));
  t.unref?.();
  timers.set(id, t);
}

/** Evidence thresholds that force the cockpit: saturation charge,
 *  constitutional veto, or elevated risk all earn a review window. */
const REVIEW_SATURATION = 0.1;
const REVIEW_RISK = 0.2;
const REVIEW_WINDOW_MS = 15_000;

/** Arm a dispatch intent. `fire` runs the real submitTask — only called
 *  if the window expires without a veto. Returns the intent id. */
export function armVeto(opts: {
  agentId: string; kind: string; title: string;
  reason: string; windowMs?: number;
  input?: Record<string, unknown>;
  origin?: 'self' | 'external';
  tenantId?: string;
  /** Receives the intent AT FIRE TIME — amendments made during the
   *  veto window are honored because fire reads the live record. */
  fire: (intent: VetoIntent) => unknown;
}): string {
  const now = Date.now();
  const id = `libet-${now.toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  const windowMs = Math.max(500, Math.min(30_000, opts.windowMs ?? DEFAULT_WINDOW_MS));
  let armCapacity: number | undefined;
  try { armCapacity = getInteroceptiveState().capacity; } catch {}
  const intent: VetoIntent = {
    id, agentId: opts.agentId, kind: opts.kind, title: opts.title.slice(0, 120),
    reason: opts.reason.slice(0, 160), armedAt: now, fireAt: now + windowMs,
    vetoWindowMs: windowMs, status: 'pending',
    input: opts.input ? { ...opts.input } : undefined,
    armedCapacity: armCapacity,
    origin: opts.origin || 'self',
    tenantId: opts.tenantId,
  };
  // Cockpit inspection: score the dispatch BEFORE the window opens so
  // the operator sees free energy, saturation, aesthetics, and moral
  // weight — not a bare title. Flagged intents get an extended window.
  try {
    const plan = inspectDispatch(opts.kind, opts.title);
    const gate0 = interoceptiveGate(opts.kind, opts.title);
    const con = constitutionCheckAction({
      actionClass: plan.actionClass, title: opts.title,
      freeEnergy: plan.freeEnergy,
      somaticGate: { allow: gate0.allow, level: gate0.level },
      socialUtility: 0,
    });
    const reviewReasons: string[] = [];
    if ((plan.saturation ?? 0) > REVIEW_SATURATION) reviewReasons.push(`saturation ${plan.saturation} — predicted effects exceed dim headroom`);
    if (con.vetoed) reviewReasons.push(`constitutional veto: ${con.verdicts.filter((v) => v.vetoed).map((v) => v.reason).join('; ')}`);
    if ((plan.risk ?? 0) > REVIEW_RISK) reviewReasons.push(`elevated risk ${plan.risk}`);
    const requiresReview = reviewReasons.length > 0;
    intent.inspection = {
      actionClass: plan.actionClass, freeEnergy: plan.freeEnergy,
      saturation: plan.saturation, risk: plan.risk, utility: plan.utility,
      hostLoad: plan.hostLoad, aesthetic: plan.aesthetic,
      constitutionalVeto: con.vetoed,
      vetoReasons: con.verdicts.filter((v) => v.vetoed).map((v) => `${v.ruleId}: ${v.reason}`),
      trajectory: plan.trajectory,
      requiresReview, reviewReasons,
    };
    if (requiresReview) {
      // The window IS the review — flagged dispatches pause longer so a
      // conscious operator (or Cortex's own meta-check) can intervene.
      intent.fireAt = Math.min(intent.armedAt + 120_000, now + Math.max(windowMs, REVIEW_WINDOW_MS));
      intent.vetoWindowMs = intent.fireAt - now;
    }
  } catch { /* inspection is advisory — never block arming */ }

  const state = stateRef();
  state.pending = state.pending.filter((p) => p.status === 'pending' && (timers.has(p.id) || now - p.armedAt < 120_000));
  state.pending.push(intent);
  if (state.pending.length > MAX_PENDING) state.pending.splice(0, state.pending.length - MAX_PENDING);
  save(state);
  fireCallbacks.set(id, opts.fire);
  const insp = intent.inspection;
  try {
    const card = insp
      ? ` [G=${insp.freeEnergy} sat=${insp.saturation} risk=${insp.risk} aesthetic=${insp.aesthetic?.verdict || 'n/a'}${insp.constitutionalVeto ? ' CONST-VETO' : ''}${insp.requiresReview ? ' REVIEW' : ''}]`
      : '';
    speakInner({ kind: 'veto', source: 'libet', text: `About to dispatch ${opts.agentId}/${opts.kind}: "${opts.title.slice(0, 60)}" — ${intent.vetoWindowMs}ms veto window open${card}`, surprise: insp?.requiresReview ? 0.5 : 0.2, valence: insp?.constitutionalVeto ? -0.3 : 0 });
  } catch {}
  scheduleIntentTimer(id, intent.fireAt - Date.now());
  return id;
}

/** Amend a pending intent — real override, not just a report.
 *  Changes agentId/kind/title/input on the persisted record; the fire
 *  callback reads it at fire time so amendments take effect. */
export function amendLibet(id: string, patch: { agentId?: string; kind?: string; title?: string; reason?: string; input?: Record<string, unknown> }, by = 'cortex'): boolean {
  const s = stateRef();
  const i = s.pending.find((p) => p.id === id);
  if (!i) return false;
  const changes: string[] = [];
  if (patch.agentId && patch.agentId !== i.agentId) { changes.push(`agent ${i.agentId}→${patch.agentId}`); i.agentId = patch.agentId; }
  if (patch.kind && patch.kind !== i.kind) { changes.push(`kind ${i.kind}→${patch.kind}`); i.kind = patch.kind; }
  if (patch.title && patch.title !== i.title) { changes.push('title'); i.title = patch.title.slice(0, 120); }
  if (patch.reason) { i.reason = patch.reason.slice(0, 160); changes.push('reason'); }
  if (patch.input) { i.input = { ...(i.input || {}), ...patch.input }; changes.push('input'); }
  save(s);
  log({ event: 'amended', id, by, changes, agentId: i.agentId, kind: i.kind, title: i.title });
  notifyVetoSpeech({ kind: 'veto', source: 'libet', text: `AMENDED pending dispatch ${i.agentId}/${i.kind}: "${i.title.slice(0, 60)}" (${changes.join(', ')}) by ${by}`, surprise: 0.4, valence: 0.1 });
  return true;
}

/** Extend the veto window — pause the decision gap and reschedule the active timer. */
export function holdLibet(id: string, extraMs: number, by = 'cortex'): boolean {
  const s = stateRef();
  const i = s.pending.find((p) => p.id === id);
  if (!i || i.status !== 'pending') return false;
  const now = Date.now();
  const cap = 120_000; // never hold beyond 2min total
  const maxFire = i.armedAt + cap;
  const baseFire = Math.max(now, i.fireAt);
  i.fireAt = Math.min(maxFire, baseFire + Math.max(0, Math.min(60_000, extraMs)));
  save(s);
  if (timers.has(id)) scheduleIntentTimer(id, i.fireAt - now);
  log({ event: 'held', id, by, fireAt: i.fireAt, msUntilFire: i.fireAt - now });
  notifyVetoSpeech({ kind: 'veto', source: 'libet', text: `HELD dispatch ${i.agentId}/${i.kind} — window extended to ${Math.round((i.fireAt - now) / 1000)}s by ${by}`, surprise: 0.3, valence: 0 });
  return true;
}

/** Veto a pending intent. Returns true if it was pending and is now cancelled. */
export function vetoLibet(id: string, by = 'cortex'): boolean {
  const s = stateRef();
  const i = s.pending.find((p) => p.id === id);
  if (!i) return false;
  i.status = 'vetoed'; i.resolvedAt = Date.now(); i.resolvedBy = by;
  s.pending = s.pending.filter((p) => p.id !== id);
  s.fired.push(i);
  if (s.fired.length > 100) s.fired = s.fired.slice(-100);
  save(s);
  const t = timers.get(id);
  if (t) { clearTimeout(t); timers.delete(id); }
  fireCallbacks.delete(id);
  log({ event: 'vetoed', id, by, agentId: i.agentId, kind: i.kind, title: i.title });
  notifyVetoSpeech({ kind: 'veto', source: 'libet', text: `VETOED ${i.agentId}/${i.kind}: "${i.title.slice(0, 60)}" — cancelled by ${by} before firing`, surprise: 0.5, valence: -0.2 });
  return true;
}

/** Release a pending intent — the operator's explicit approval. Fires
 *  immediately rather than waiting out the window; the decision gap
 *  ends by choice, not by timeout. */
export function releaseLibet(id: string, by = 'cortex'): boolean {
  const s = stateRef();
  const i = s.pending.find((p) => p.id === id);
  if (!i) return false;
  i.status = 'fired'; i.resolvedAt = Date.now(); i.resolvedBy = `${by}:released`;
  s.pending = s.pending.filter((p) => p.id !== id);
  s.fired.push(i);
  if (s.fired.length > 100) s.fired = s.fired.slice(-100);
  save(s);
  const t = timers.get(id);
  if (t) { clearTimeout(t); timers.delete(id); }
  const cb = fireCallbacks.get(id);
  fireCallbacks.delete(id);
  log({ event: 'released', id, by, agentId: i.agentId, kind: i.kind, title: i.title });
  notifyVetoSpeech({ kind: 'veto', source: 'libet', text: `RELEASED ${i.agentId}/${i.kind}: "${i.title.slice(0, 60)}" — approved early by ${by}`, surprise: 0.4, valence: 0.2 });
  try { cb?.({ ...i }); } catch (e: any) { log({ event: 'fire-error', id, error: String(e?.message || e) }); }
  return true;
}

export function listLibetPending() {
  const now = Date.now();
  return stateRef().pending
    .filter((p) => p.status === 'pending' && (timers.has(p.id) || now < p.fireAt + 5_000))
    .map((p) => ({ ...p, msUntilFire: Math.max(0, p.fireAt - now) }));
}

export function libetTrace(limit = 20) {
  try {
    const lines = fs.readFileSync(logFile(), 'utf8').trim().split('\n').filter(Boolean).slice(-limit);
    return lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}

/** Re-arm timers for intents persisted before a restart. */
export function resumeLibetTimers() {
  const s = stateRef();
  const now = Date.now();
  for (const p of [...s.pending]) {
    if (p.status !== 'pending') continue;
    const remaining = p.fireAt - now;
    if (remaining <= 0) { vetoLibet(p.id, 'restart-expired'); continue; }
    vetoLibet(p.id, 'restart-interrupted');
  }
}
