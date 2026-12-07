/**
 * cortex-agent/topic-ledger — the "we already handled this" memory.
 *
 * Cortex asked for it directly: the system should remember that a topic
 * was already discussed and resolved, so neither she nor the user keeps
 * circling back to the same questions (voice glitches, uncensored MLX,
 * disk cleanup…).
 *
 * Design: append-only JSONL event log (.cortex-runtime/topic-ledger.jsonl).
 * Latest event per normalized topic wins. Three consumers:
 *   1. Inner-voice context — resolvedTopics digest injected every turn
 *      (Sensorium pattern, same as somatic:) so she knows what's done.
 *   2. Semantic corpus — ledger chunks are searchable via the
 *      'semantic' context provider, so "did we fix X?" recalls the
 *      resolution with provenance.
 *   3. /api/cortex/topics — agents record resolutions via POST.
 */

import fs from 'node:fs';
import path from 'node:path';

const RUNTIME_DIR = process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime');
const LEDGER_FILE = path.join(RUNTIME_DIR, 'topic-ledger.jsonl');
const MAX_LINE = 2048;

export type TopicStatus = 'raised' | 'in_progress' | 'resolved' | 'dismissed';

export interface TopicEvent {
  ts: number;
  topic: string;
  status: TopicStatus;
  note?: string;
  by?: string;
}

export interface TopicState {
  topic: string;
  key: string;
  status: TopicStatus;
  ts: number;
  note?: string;
  by?: string;
}

/** Same normalization family as capabilityGapKey — stable dedupe keys. */
export function topicKey(topic: string): string {
  return String(topic || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

function ensureDir(): void {
  try { fs.mkdirSync(RUNTIME_DIR, { recursive: true }); } catch { }
}

/** Append one event. Returns the recorded event or null on bad input. */
export function recordTopicEvent(
  topic: string,
  status: TopicStatus,
  opts: { note?: string; by?: string } = {},
): TopicEvent | null {
  const t = String(topic || '').trim();
  if (t.length < 3 || t.length > MAX_LINE) return null;
  if (!['raised', 'in_progress', 'resolved', 'dismissed'].includes(status)) return null;
  const ev: TopicEvent = {
    ts: Date.now(),
    topic: t.slice(0, 200),
    status,
    ...(opts.note ? { note: String(opts.note).slice(0, 300) } : {}),
    ...(opts.by ? { by: String(opts.by).slice(0, 60) } : {}),
  };
  try {
    ensureDir();
    fs.appendFileSync(LEDGER_FILE, JSON.stringify(ev) + '\n');
  } catch { /* ledger is best-effort; never break the caller */ }
  return ev;
}

function readEvents(): TopicEvent[] {
  try {
    return fs.readFileSync(LEDGER_FILE, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => { try { return JSON.parse(l) as TopicEvent; } catch { return null; } })
      .filter((e): e is TopicEvent => !!e && typeof e.topic === 'string' && typeof e.ts === 'number');
  } catch {
    return [];
  }
}

/** Latest state per topic key, most-recently-touched first. */
export function topicStates(): TopicState[] {
  const latest = new Map<string, TopicState>();
  for (const ev of readEvents()) {
    const key = topicKey(ev.topic);
    if (!key) continue;
    const cur = latest.get(key);
    if (!cur || ev.ts >= cur.ts) {
      latest.set(key, { topic: ev.topic, key, status: ev.status, ts: ev.ts, note: ev.note, by: ev.by });
    }
  }
  return [...latest.values()].sort((a, b) => b.ts - a.ts);
}

/** True when the topic's latest state is resolved (fuzzy substring match either direction). */
export function isTopicResolved(topic: string): boolean {
  const key = topicKey(topic);
  if (!key) return false;
  for (const s of topicStates()) {
    if (s.status !== 'resolved') continue;
    if (s.key === key || s.key.includes(key) || key.includes(s.key)) return true;
  }
  return false;
}

const RESOLUTION_TTL_MS = 7 * 24 * 3600_000;

/** Compact digest for prompt injection — recently resolved topics she must not re-wish. */
export function resolvedTopicsDigest(max = 8): Array<{ topic: string; note?: string; hoursAgo: number }> {
  const cutoff = Date.now() - RESOLUTION_TTL_MS;
  return topicStates()
    .filter((s) => s.status === 'resolved' && s.ts >= cutoff)
    .slice(0, max)
    .map((s) => ({
      topic: s.topic,
      ...(s.note ? { note: s.note } : {}),
      hoursAgo: Math.max(0, Math.round((Date.now() - s.ts) / 3600_000)),
    }));
}
