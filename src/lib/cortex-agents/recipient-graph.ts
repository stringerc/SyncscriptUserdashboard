/**
 * recipient-graph.ts — persistent per-recipient reception model.
 *
 * The Tier-1 rail for execution coaching: a living model of how each
 * person actually receives you — response latency, reply patterns,
 * topics, and observed stance history — updated by real interactions,
 * not CRM fields.
 *
 * Store: .cortex-runtime/recipient-graph.json
 * Log:   .cortex-runtime/recipient-graph.jsonl (append-only interaction audit)
 *
 * Pure/fs-only — no LLM, fully unit-testable. The coach reads profiles;
 * routes write observations.
 */

import fs from 'node:fs';
import path from 'node:path';

const RUNTIME = process.env.CORTEX_AGENTS_STATE_DIR || path.resolve(process.cwd(), '.cortex-runtime');
const GRAPH_FILE = path.join(RUNTIME, 'recipient-graph.json');
const AUDIT_FILE = path.join(RUNTIME, 'recipient-graph.jsonl');

const MAX_RECIPIENTS = 200;
const MAX_SAMPLES = 50;
const MAX_TOPICS = 30;
const MAX_ALIASES = 8;

export interface RecipientProfile {
  /** Canonical key — lowercased email or normalized name. */
  ref: string;
  name?: string;
  /** Alternate keys seen for the same person (email variants, nicknames). */
  aliases: string[];
  /** Epoch ms of most recent observed interaction (either direction). */
  lastContactAt?: number;
  /** Epoch ms of most recent OUTBOUND action — reply-latency baseline. */
  lastOutboundAt?: number;
  /** Observed inbound-reply latencies in ms (how long THEY take to reply). */
  responseLatencySamples: number[];
  /** Topics/keywords seen in threads with this person. */
  topics: string[];
  /** Observed reception outcomes — 'positive'|'neutral'|'negative'|'hostile'. */
  stanceHistory: { at: number; stance: string; note?: string }[];
  /** Count of outbound actions coached/sent to this recipient. */
  outboundCount: number;
  /** Count of inbound replies observed from this recipient. */
  inboundCount: number;
  updatedAt: number;
}

interface GraphState {
  recipients: Record<string, RecipientProfile>;
}

function emptyState(): GraphState {
  return { recipients: {} };
}

let cached: GraphState | null = null;
let cacheMtime = 0;

function load(): GraphState {
  try {
    const mtime = fs.existsSync(GRAPH_FILE) ? fs.statSync(GRAPH_FILE).mtimeMs : 0;
    if (cached && mtime === cacheMtime) return cached;
    if (fs.existsSync(GRAPH_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(GRAPH_FILE, 'utf8'));
      cached = {
        recipients: parsed?.recipients && typeof parsed.recipients === 'object' ? parsed.recipients : {},
      };
    } else {
      cached = emptyState();
    }
    cacheMtime = mtime;
  } catch {
    cached = cached || emptyState();
  }
  return cached;
}

function save(state: GraphState): void {
  try {
    fs.mkdirSync(RUNTIME, { recursive: true });
    fs.writeFileSync(GRAPH_FILE, JSON.stringify(state, null, 2));
    cacheMtime = fs.statSync(GRAPH_FILE).mtimeMs;
  } catch {}
}

/** Normalize a recipient reference to a canonical key.
 *  Emails keep their full address; names slug to lowercase tokens. */
export function normalizeRecipientRef(ref: string): string {
  const r = String(ref || '').trim().toLowerCase();
  if (!r) return '';
  if (r.includes('@')) return r;
  return r.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/** Extract candidate recipient keys from free text — emails first,
 *  then capitalized name-ish tokens. Used to resolve "who is this about". */
export function extractRecipientRefs(text: string): string[] {
  const out: string[] = [];
  const emailRe = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
  for (const m of String(text || '').match(emailRe) || []) out.push(normalizeRecipientRef(m));
  return [...new Set(out.filter(Boolean))];
}

export function getRecipient(ref: string): RecipientProfile | null {
  const key = normalizeRecipientRef(ref);
  if (!key) return null;
  const state = load();
  const direct = state.recipients[key];
  if (direct) return direct;
  // Alias scan — bounded, only on miss.
  for (const p of Object.values(state.recipients)) {
    if (p.aliases?.includes(key)) return p;
  }
  return null;
}

function ensureProfile(ref: string): RecipientProfile {
  const key = normalizeRecipientRef(ref);
  const state = load();
  let p = state.recipients[key];
  if (!p) {
    p = {
      ref: key,
      aliases: [],
      responseLatencySamples: [],
      topics: [],
      stanceHistory: [],
      outboundCount: 0,
      inboundCount: 0,
      updatedAt: Date.now(),
    };
    state.recipients[key] = p;
    // LRU bound: evict oldest-updated beyond cap.
    const keys = Object.keys(state.recipients);
    if (keys.length > MAX_RECIPIENTS) {
      keys
        .sort((a, b) => (state.recipients[a].updatedAt || 0) - (state.recipients[b].updatedAt || 0))
        .slice(0, keys.length - MAX_RECIPIENTS)
        .forEach((k) => delete state.recipients[k]);
    }
  }
  return p;
}

function pushCapped<T>(arr: T[], item: T, cap: number): void {
  arr.push(item);
  if (arr.length > cap) arr.splice(0, arr.length - cap);
}

function appendAudit(entry: Record<string, unknown>): void {
  try {
    fs.mkdirSync(RUNTIME, { recursive: true });
    fs.appendFileSync(AUDIT_FILE, JSON.stringify({ ts: Date.now(), ...entry }) + '\n');
  } catch {}
}

/** Register/refresh a recipient seen in an interaction. */
export function touchRecipient(ref: string, patch?: { name?: string; alias?: string }): RecipientProfile | null {
  const key = normalizeRecipientRef(ref);
  if (!key) return null;
  const state = load();
  const p = ensureProfile(key);
  if (patch?.name && !p.name) p.name = patch.name;
  if (patch?.alias) {
    const a = normalizeRecipientRef(patch.alias);
    if (a && a !== p.ref && !p.aliases.includes(a)) pushCapped(p.aliases, a, MAX_ALIASES);
  }
  p.updatedAt = Date.now();
  save(state);
  return p;
}

/** Record an outbound action toward a recipient (coached or sent). */
export function recordOutbound(ref: string, meta?: { kind?: string; topic?: string }): void {
  const p = touchRecipient(ref);
  if (!p) return;
  p.outboundCount += 1;
  p.lastContactAt = Date.now();
  p.lastOutboundAt = Date.now();
  if (meta?.topic) {
    const t = String(meta.topic).toLowerCase().slice(0, 60);
    if (t && !p.topics.includes(t)) pushCapped(p.topics, t, MAX_TOPICS);
  }
  appendAudit({ event: 'outbound', ref: p.ref, kind: meta?.kind });
  save(load());
}

/** Record an observed inbound reply — the reply-latency signal that makes
 *  the model *predictive* rather than descriptive. `latencyMs` is how long
 *  after our last outbound the reply arrived. */
export function recordInbound(ref: string, meta?: { latencyMs?: number; stance?: string; note?: string; topic?: string }): void {
  const p = touchRecipient(ref);
  if (!p) return;
  p.inboundCount += 1;
  p.lastContactAt = Date.now();
  if (typeof meta?.latencyMs === 'number' && meta.latencyMs > 0 && meta.latencyMs < 30 * 86400_000) {
    pushCapped(p.responseLatencySamples, Math.round(meta.latencyMs), MAX_SAMPLES);
  }
  if (meta?.stance) {
    pushCapped(p.stanceHistory, { at: Date.now(), stance: String(meta.stance).slice(0, 40), note: meta.note?.slice(0, 160) }, MAX_SAMPLES);
  }
  if (meta?.topic) {
    const t = String(meta.topic).toLowerCase().slice(0, 60);
    if (t && !p.topics.includes(t)) pushCapped(p.topics, t, MAX_TOPICS);
  }
  appendAudit({ event: 'inbound', ref: p.ref, latencyMs: meta?.latencyMs, stance: meta?.stance });
  save(load());
}

/** Median observed reply latency in ms, or null when unobserved. */
export function medianReplyLatency(p: RecipientProfile): number | null {
  const s = p.responseLatencySamples;
  if (!s.length) return null;
  const sorted = [...s].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

/** Human-readable reception summary for prompts — compact, evidence-flavored. */
export function profileDigest(p: RecipientProfile | null): string {
  if (!p) return 'NO HISTORY — cold recipient, no observed interactions.';
  const parts: string[] = [];
  if (p.name) parts.push(`name=${p.name}`);
  parts.push(`outbound=${p.outboundCount}`, `inbound=${p.inboundCount}`);
  const lat = medianReplyLatency(p);
  if (lat != null) parts.push(`medianReplyLatency=${Math.round(lat / 3600_000)}h`);
  if (p.topics.length) parts.push(`topics=${p.topics.slice(-8).join(',')}`);
  const lastStance = p.stanceHistory[p.stanceHistory.length - 1];
  if (lastStance) parts.push(`lastStance=${lastStance.stance}${lastStance.note ? ` (${lastStance.note})` : ''}`);
  if (p.lastContactAt) parts.push(`lastContact=${new Date(p.lastContactAt).toISOString().slice(0, 10)}`);
  return parts.join(' · ');
}

/** All profiles, most-recently-updated first — for the Foundry panel. */
export function listRecipients(limit = 50): RecipientProfile[] {
  return Object.values(load().recipients)
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    .slice(0, limit);
}
