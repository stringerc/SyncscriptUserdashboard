/**
 * event-routines.ts — routines triggered by events, not just intervals.
 *
 * Rakazo-style triggers: a rule matches incoming events (radar sweep
 * findings, generic webhook posts) and dispatches a real agent task.
 * Every fire goes through submitTask() — budgets, dedupe, telemetry and
 * the audit archive apply unchanged. Per-rule cooldown + per-event dedupe
 * keep noisy sources from hammering the fleet.
 *
 * Sources:
 *   radar     — LifeEvent[] harvested by the radar sweep (life events,
 *               commitments-adjacent signals with source/title/evidence)
 *   webhook   — POST /api/cortex/events {source?, type?, text, from?}
 *
 * State: .cortex-runtime/event-routines.json
 */

import fs from 'node:fs';
import path from 'node:path';
import type { AgentRuntime } from './runtime';
import {
  detectTemporalDrift,
  invalidateContextCache,
  type ContextBundle,
  type ContextSource,
} from './context-aggregator';
import { attachContextPassport, createContextPassport } from './context-passport';
import { parseLegalOrActionSignal, triageSignalToGoalAndPlan } from './signal-triage';

function getStateDir(): string {
  return process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime');
}
function getRulesFile(): string {
  return path.join(getStateDir(), 'event-routines.json');
}
const MAX_RULES = 50;
const MAX_FIRED_KEYS = 500;
const DEFAULT_COOLDOWN_MS = 30 * 60_000;

export interface EventRoutine {
  id: string;
  name: string;
  enabled: boolean;
  agentId: string;
  kind: string;
  title: string;
  input?: Record<string, unknown>;
  /** Match spec — all present fields must match (AND). Empty match =
   *  fires on every event from allowed sources. */
  match: {
    sources?: string[];        // 'gmail' | 'gmail-sent' | 'imessage' | 'webhook' | ...
    contains?: string;         // case-insensitive substring on title+text
    from?: string;             // case-insensitive substring on sender/from
    type?: string;             // webhook event type
  };
  cooldownMinutes?: number;
  maxFires?: number;           // lifetime cap; absent = unlimited
  createdAt: number;
  lastFiredAt: number | null;
  fireCount: number;
}

interface IncomingEvent {
  source: string;
  title?: string;
  text?: string;
  from?: string;
  type?: string;
  ref?: string;
}

interface RulesFile {
  rules: EventRoutine[];
  firedKeys: string[];         // ring of `${ruleId}:${eventKey}` already fired
}

function load(): RulesFile {
  try {
    const j = JSON.parse(fs.readFileSync(getRulesFile(), 'utf8'));
    return { rules: Array.isArray(j?.rules) ? j.rules : [], firedKeys: Array.isArray(j?.firedKeys) ? j.firedKeys : [] };
  } catch { return { rules: [], firedKeys: [] }; }
}
function save(f: RulesFile) {
  try {
    fs.mkdirSync(getStateDir(), { recursive: true });
    fs.writeFileSync(getRulesFile(), JSON.stringify({ rules: f.rules.slice(-MAX_RULES), firedKeys: f.firedKeys.slice(-MAX_FIRED_KEYS) }, null, 1));
  } catch {}
}

export function listEventRoutines(): EventRoutine[] {
  return load().rules.sort((a, b) => b.createdAt - a.createdAt);
}

let ruleCounter = 0;
export function addEventRoutine(raw: {
  name: string; agentId: string; kind: string; title: string;
  input?: Record<string, unknown>; match?: EventRoutine['match'];
  cooldownMinutes?: number; maxFires?: number; enabled?: boolean;
}): { ok: boolean; rule?: EventRoutine; error?: string } {
  const name = String(raw.name || '').trim().slice(0, 80);
  if (!name) return { ok: false, error: 'name required' };
  if (!raw.agentId || !raw.kind || !raw.title) return { ok: false, error: 'agentId, kind and title required' };
  const f = load();
  if (f.rules.some((r) => r.name.toLowerCase() === name.toLowerCase()))
    return { ok: false, error: 'rule name already exists' };
  const rule: EventRoutine = {
    id: `er-${Date.now().toString(36)}-${++ruleCounter}`,
    name,
    enabled: raw.enabled !== false,
    agentId: String(raw.agentId),
    kind: String(raw.kind),
    title: String(raw.title).slice(0, 140),
    input: raw.input && typeof raw.input === 'object' ? raw.input : undefined,
    match: {
      sources: Array.isArray(raw.match?.sources) ? raw.match!.sources.map(String).slice(0, 10) : undefined,
      contains: raw.match?.contains ? String(raw.match.contains).slice(0, 120) : undefined,
      from: raw.match?.from ? String(raw.match.from).slice(0, 120) : undefined,
      type: raw.match?.type ? String(raw.match.type).slice(0, 60) : undefined,
    },
    cooldownMinutes: raw.cooldownMinutes != null ? Math.max(1, Math.floor(Number(raw.cooldownMinutes))) : undefined,
    maxFires: raw.maxFires != null ? Math.max(1, Math.floor(Number(raw.maxFires))) : undefined,
    createdAt: Date.now(),
    lastFiredAt: null,
    fireCount: 0,
  };
  f.rules.push(rule);
  save(f);
  return { ok: true, rule };
}

export function removeEventRoutine(id: string): boolean {
  const f = load();
  const n = f.rules.length;
  f.rules = f.rules.filter((r) => r.id !== id);
  if (f.rules.length === n) return false;
  save(f);
  return true;
}

function matches(rule: EventRoutine, ev: IncomingEvent): boolean {
  const m = rule.match || {};
  if (m.sources?.length && !m.sources.includes(ev.source)) return false;
  if (m.type && String(ev.type || '').toLowerCase() !== m.type.toLowerCase()) return false;
  const hay = `${ev.title || ''} ${ev.text || ''}`.toLowerCase();
  if (m.contains && !hay.includes(m.contains.toLowerCase())) return false;
  if (m.from && !String(ev.from || '').toLowerCase().includes(m.from.toLowerCase())) return false;
  return true;
}

const TEMPORAL_DRIFT_RE = /(calendar|gcal|meeting|schedule|commitment|deadline|temporal)/i;

/** Fire matching rules for a batch of events. Returns dispatch results —
 *  submitTask dedupes/budgets, so a flood can't hurt the fleet. */
export function fireEventRoutines(runtime: AgentRuntime, events: IncomingEvent[]): { fired: number; driftInvalidated: number; triaged: number; tasks: { rule: string; agentId: string; taskId?: string; error?: string }[] } {
  if (!events.length) return { fired: 0, driftInvalidated: 0, triaged: 0, tasks: [] };

  // Automatic Temporal Drift Detection & Autonomous Signal-to-Goal Triage:
  // purge stale temporal cache on calendar shifts AND auto-spawn goals+DAGs
  // when high-signal legal motions or urgent action items arrive via email/SMS.
  let driftInvalidated = 0;
  let triaged = 0;
  for (const ev of events) {
    const sig = `${ev.source || ''} ${ev.type || ''} ${ev.title || ''}`;
    if (TEMPORAL_DRIFT_RE.test(sig)) {
      const marker = ev.ref || `${ev.source}:${ev.type || 'evt'}:${(ev.title || '').slice(0, 60)}`;
      const drift = detectTemporalDrift({
        currentMarker: marker,
        reason: `event-routine:${ev.source || 'webhook'}`,
      });
      if (drift.drifted) {
        driftInvalidated += drift.invalidated;
      } else if (ev.type && TEMPORAL_DRIFT_RE.test(ev.type)) {
        driftInvalidated += invalidateContextCache({
          kind: 'temporal',
          reason: `webhook:${ev.source}:${ev.type}`,
        }).invalidated;
      }
    }

    const parsed = parseLegalOrActionSignal({
      source: ev.source,
      ref: ev.ref,
      from: ev.from,
      title: ev.title,
      text: ev.text,
    });
    if (parsed.isLegalMotion || (parsed.isActionable && (parsed.urgency === 'critical' || parsed.urgency === 'high'))) {
      triaged++;
      triageSignalToGoalAndPlan({
        source: ev.source,
        ref: ev.ref,
        from: ev.from,
        subject: ev.title,
        text: ev.text,
      }, { runtime }).catch(() => {});
    }
  }

  const f = load();
  const now = Date.now();
  const tasks: { rule: string; agentId: string; taskId?: string; error?: string }[] = [];
  let dirty = false;

  for (const rule of f.rules) {
    if (!rule.enabled) continue;
    if (rule.maxFires != null && rule.fireCount >= rule.maxFires) continue;
    const cooldown = (rule.cooldownMinutes ?? DEFAULT_COOLDOWN_MS / 60000) * 60_000;
    if (rule.lastFiredAt && now - rule.lastFiredAt < cooldown) continue;

    for (const ev of events) {
      if (!matches(rule, ev)) continue;
      const eventKey = ev.ref || `${ev.source}:${(ev.title || ev.text || '').slice(0, 80)}`;
      const fireKey = `${rule.id}:${eventKey}`;
      if (f.firedKeys.includes(fireKey)) continue;

      // Convenience mapping: common worker input keys auto-fill from the
      // event when the rule didn't set them — "research the thing that
      // just arrived" shouldn't require the rule author to know which
      // input key the worker reads.
      const input: Record<string, unknown> = { ...(rule.input || {}) };
      const eventBody = [ev.title, ev.text].filter(Boolean).join(' — ').slice(0, 500);
      if (input.query == null && ev.title) input.query = String(ev.title).slice(0, 300);
      if (input.instruction == null && eventBody) input.instruction = eventBody;
      if (input.prompt == null && eventBody) input.prompt = eventBody;

      const src: ContextSource = {
        kind: 'event',
        ref: eventKey,
        label: `event:${ev.source}${ev.type ? `:${ev.type}` : ''}`,
        text: eventBody || String(ev.title || ev.source),
      };
      const evBundle: ContextBundle = {
        sources: [src],
        known: new Map([[`${src.kind}:${src.ref}`, src]]),
        byKind: { event: [src] },
        errors: [],
        digest: `[event:${src.ref}] ${src.label}: ${src.text}`,
        elapsedMs: 0,
      };
      const passport = createContextPassport({
        fromAgent: 'event-routine',
        toAgent: rule.agentId,
        contextBundle: evBundle,
        needs: [{ kind: 'event', query: eventKey }],
      });

      const taskInput = attachContextPassport({
        ...input,
        eventSource: ev.source,
        eventTitle: ev.title,
        eventText: String(ev.text || '').slice(0, 1500),
        eventFrom: ev.from,
        eventType: ev.type,
      }, passport);

      const t = runtime.submitTask(rule.agentId as any, rule.kind, rule.title, taskInput);
      f.firedKeys.push(fireKey);
      rule.lastFiredAt = now;
      rule.fireCount++;
      dirty = true;
      tasks.push({ rule: rule.name, agentId: rule.agentId, taskId: t.task?.id, error: t.ok ? undefined : t.error });
      break; // one fire per rule per batch — the cooldown owns pacing
    }
  }
  if (dirty) save(f);
  return { fired: tasks.filter((t) => t.taskId).length, driftInvalidated, triaged, tasks };
}

/** Map radar LifeEvents into the generic event shape. LifeEvent fields:
 *  source, title, evidence[].quote, dateText, confidence. */
export function radarEventsToIncoming(events: any[]): IncomingEvent[] {
  return (events || []).map((e: any) => ({
    source: String(e?.source || 'radar'),
    title: String(e?.title || e?.text || '').slice(0, 200),
    text: (e?.evidence || []).map((x: any) => x?.quote || '').join(' | ').slice(0, 1200) || String(e?.snippet || '').slice(0, 1200),
    from: e?.counterparty || e?.promiser || undefined,
    type: 'life_event',
    ref: e?.id ? `life:${e.id}` : undefined,
  })).filter((e) => e.title || e.text);
}
