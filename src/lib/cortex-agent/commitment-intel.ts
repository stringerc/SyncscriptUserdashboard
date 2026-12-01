/**
 * commitment-intel.ts — the chief-of-staff wedge: directional promises
 * extracted from real communications, tracked to resolution.
 *
 * Life Radar finds 'commitment' mentions; this module turns them into
 * ledger entries in the shared commitments store (promiser='user' for
 * things he owes, counterparty for things owed to him), ages them, and
 * answers "who are you waiting on / what do you owe" for the morning
 * brief and her inner state.
 *
 * Follow-up nudges are filed as approval-gated 'message_send' strategy
 * proposals — she drafts, he approves, runner sends via imsg.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  recordCommitment, listCommitments, resolveCommitment,
  type Commitment,
} from './commitments';
import type { LifeEvent } from '../cortex-life-radar';

const RUNTIME = process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime');
const NUDGE_FILE = path.join(RUNTIME, 'commitment-nudges.json');

const NUDGE_AFTER_MS = 3 * 86_400_000;   // they-owe ages 3d → nudge eligible
const NUDGE_EVERY_MS = 7 * 86_400_000;   // max one nudge proposal per week

// ── Nudge ledger (commitmentId → last nudge proposal ts) ────────────
function loadNudges(): Record<string, number> {
  try { return JSON.parse(fs.readFileSync(NUDGE_FILE, 'utf8')); } catch { return {}; }
}
function saveNudges(n: Record<string, number>) {
  try { fs.mkdirSync(RUNTIME, { recursive: true }); fs.writeFileSync(NUDGE_FILE, JSON.stringify(n)); } catch {}
}
export function markNudged(commitmentId: string) {
  const n = loadNudges(); n[commitmentId] = Date.now(); saveNudges(n);
}
export function nudgeDue(commitmentId: string, now = Date.now()): boolean {
  const last = loadNudges()[commitmentId];
  return !last || now - last >= NUDGE_EVERY_MS;
}

function normText(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/** Would recording this text duplicate an already-open commitment?
 *  Token-overlap ≥0.6 against open ledger entries — same bar as
 *  learned-skill dedupe. */
function isDuplicate(text: string, open: Commitment[]): boolean {
  const a = new Set(normText(text).split(' ').filter((w) => w.length > 3));
  if (a.size < 2) return false;
  for (const c of open) {
    const b = new Set(normText(c.text).split(' ').filter((w) => w.length > 3));
    if (!b.size) continue;
    let inter = 0;
    for (const w of a) if (b.has(w)) inter++;
    const overlap = inter / Math.min(a.size, b.size);
    if (overlap >= 0.6) return true;
  }
  return false;
}

const MAX_INGEST_PER_SWEEP = 6;

/** Convert radar 'commitment' events into directional ledger entries.
 *  Direction mapping: user_owes → promiser 'user'; they_owe → promiser
 *  is the counterparty; unknown → promiser 'unknown', promisee 'user'
 *  (still tracked — direction can be corrected on resolution). */
export function ingestCommitmentEvents(events: LifeEvent[], now = Date.now()): { recorded: number; skipped: number } {
  const open = listCommitments({ status: 'open' });
  let recorded = 0, skipped = 0;
  for (const ev of events) {
    if (ev.kind !== 'commitment' || recorded >= MAX_INGEST_PER_SWEEP) { if (ev.kind === 'commitment') skipped++; continue; }
    const dir = ev.commitmentDir || 'unknown';
    const who = (ev.commitmentWho || ev.people?.[0] || '').trim() || 'unknown';
    const promiser = dir === 'user_owes' ? 'user' : dir === 'they_owe' ? who : 'unknown';
    const promisee = dir === 'user_owes' ? who : dir === 'they_owe' ? 'user' : 'user';
    if (isDuplicate(ev.title, open)) { skipped++; continue; }
    const c = recordCommitment({
      promiser, promisee,
      text: ev.title.slice(0, 200),
      dueAt: ev.dateStart,
      note: `life-radar:${ev.id} src=${ev.evidence?.[0]?.source || '?'} conf=${ev.confidence} quote="${String(ev.evidence?.[0]?.quote || '').slice(0, 80)}"`,
    });
    // Track the ledger id back on the life event for traceability.
    try {
      const lf = loadLedgerPatch();
      const le = lf.events.find((e) => e.id === ev.id);
      if (le) { (le as any).commitmentId = c.id; le.updatedAt = now; saveLedgerPatch(lf); }
    } catch {}
    open.push(c);
    recorded++;
  }
  return { recorded, skipped };
}

// life-events.json lives in cortex-life-radar — lazy import to avoid a
// cycle at module load (life-radar doesn't import this module).
function loadLedgerPatch(): { events: any[] } {
  try { return JSON.parse(fs.readFileSync(path.join(RUNTIME, 'life-events.json'), 'utf8')); } catch { return { events: [] }; }
}
function saveLedgerPatch(l: { events: any[] }) {
  try { fs.writeFileSync(path.join(RUNTIME, 'life-events.json'), JSON.stringify(l, null, 1)); } catch {}
}

export interface CommitmentDigest {
  youOwe: { id: string; text: string; who: string; dueAt?: number; ageDays: number; state: 'overdue' | 'due_soon' | 'open' }[];
  waitingOn: { id: string; text: string; who: string; ageDays: number; overdue: boolean }[];
  openCount: number;
  keptRate: number | null;
}

/** "What do I owe / who owes me" — the chief-of-staff answer, capped
 *  for prompt injection. Sorted: overdue first, then soonest due. */
export function commitmentDigest(now = Date.now()): CommitmentDigest {
  const open = listCommitments({ status: 'open' });
  const age = (c: Commitment) => Math.max(0, Math.floor((now - c.madeAt) / 86_400_000));
  const stateOf = (c: Commitment): 'overdue' | 'due_soon' | 'open' =>
    c.dueAt && c.dueAt < now ? 'overdue' : c.dueAt && c.dueAt - now < 3 * 86_400_000 ? 'due_soon' : 'open';
  const rank = { overdue: 0, due_soon: 1, open: 2 } as const;
  const youOwe = open
    .filter((c) => c.promiser === 'user')
    .sort((a, b) => rank[stateOf(a)] - rank[stateOf(b)] || (a.dueAt ?? Infinity) - (b.dueAt ?? Infinity))
    .slice(0, 8)
    .map((c) => ({ id: c.id, text: c.text, who: c.promisee === 'user' ? '?' : c.promisee, dueAt: c.dueAt, ageDays: age(c), state: stateOf(c) }));
  const waitingOn = open
    .filter((c) => c.promisee === 'user' && c.promiser !== 'user' && c.promiser !== 'unknown')
    .sort((a, b) => b.madeAt - a.madeAt)
    .slice(0, 8)
    .map((c) => ({ id: c.id, text: c.text, who: c.promiser, ageDays: age(c), overdue: !!(c.dueAt && c.dueAt < now) }));
  // Trust: kept/(kept+missed) across resolved user-promiser entries is
  // thin data — report null rather than fake a rate.
  return { youOwe, waitingOn, openCount: open.length, keptRate: null };
}

/** One-line state for prompts: "commitments: 2 you-owe (1 due soon), 3 waiting-on"
 *  Names the most pressing you-owe item so compact-voice providers (the
 *  1.5B verbalizer) can speak the actual promise, not just a count. */
export function commitmentStateLine(now = Date.now()): string | null {
  const d = commitmentDigest(now);
  if (!d.openCount) return null;
  const pressing = d.youOwe.filter((c) => c.state !== 'open').length;
  const top = d.youOwe[0];
  const named = top ? ` — top: "${top.text.slice(0, 60)}" → ${top.who}` : '';
  return `commitments: ${d.youOwe.length} you-owe${pressing ? ` (${pressing} overdue/due-soon)` : ''}, ${d.waitingOn.length} waiting-on-you, ${d.openCount} open total${named}`;
}

/** they-owe commitments eligible for a follow-up nudge proposal. */
export function nudgeEligible(now = Date.now()): Commitment[] {
  return listCommitments({ status: 'open' })
    .filter((c) => c.promisee === 'user' && c.promiser !== 'user' && c.promiser !== 'unknown')
    .filter((c) => now - c.madeAt >= NUDGE_AFTER_MS)
    .filter((c) => nudgeDue(c.id, now));
}
