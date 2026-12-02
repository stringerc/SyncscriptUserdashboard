/**
 * standing-grants.ts — time-boxed, scoped auto-approval (OpenSuperBot's
 * "Always allow… for an hour/day" pattern), complementing the
 * streak-based autonomy ladder:
 *
 *   ladder  = earned trust per action-CLASS, forever, demotable
 *   grant   = explicit user authorization per DESTINATION/SCOPE, TTL'd,
 *             revocable, audited — the user saying "you may always text
 *             Catherine for 24h" without waiting for streaks
 *
 * A grant can unlock even NEVER_AUTO classes (message_send) — but ONLY
 * for its exact scope and ONLY until expiry. Every use is counted and
 * appended to the audit log; expiry is checked on every match.
 *
 * State: .cortex-runtime/standing-grants.json + .jsonl audit.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { StrategyProposal } from '../cortex-agents/strategy-proposals';

const RUNTIME = process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime');
const FILE = path.join(RUNTIME, 'standing-grants.json');
const LOG = path.join(RUNTIME, 'standing-grants.jsonl');

const DURATIONS = { hour: 3_600_000, day: 86_400_000, week: 604_800_000 } as const;
export type GrantDuration = keyof typeof DURATIONS;

export interface StandingGrant {
  id: string;
  /** What it covers: actionClass ('comms'), kind ('message_send'), and/or
   *  a destination substring matched against taskInput.messageSend.to /
   *  proposal title+instruction. Empty fields = wildcard within kind. */
  match: { kind?: string; actionClass?: string; destination?: string };
  grantedAt: number;
  expiresAt: number;
  note?: string;
  uses: number;
  revokedAt?: number;
}

function load(): StandingGrant[] {
  try {
    const g = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    return Array.isArray(g) ? g : [];
  } catch { return []; }
}
function save(g: StandingGrant[]) {
  try {
    fs.mkdirSync(RUNTIME, { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify(g, null, 1));
  } catch {}
}
function audit(entry: Record<string, unknown>) {
  try {
    fs.mkdirSync(RUNTIME, { recursive: true });
    fs.appendFileSync(LOG, JSON.stringify({ ts: Date.now(), ...entry }) + '\n');
    const lines = fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean);
    if (lines.length > 1000) fs.writeFileSync(LOG, lines.slice(-1000).join('\n') + '\n');
  } catch {}
}

function destinationOf(p: StrategyProposal): string {
  const ms = (p.taskInput as any)?.messageSend;
  return String(ms?.to || ms?.chat || '').toLowerCase();
}
function haystack(p: StrategyProposal): string {
  return `${p.title} ${p.instruction}`.toLowerCase();
}

function matches(g: StandingGrant, p: StrategyProposal): boolean {
  if (g.match.kind && String(p.kind || '') !== g.match.kind) return false;
  if (g.match.actionClass && String(p.actionClass || '').toLowerCase() !== g.match.actionClass.toLowerCase()) return false;
  if (g.match.destination) {
    const dest = g.match.destination.toLowerCase();
    const d = destinationOf(p);
    // Destination grants are strict: the resolved recipient must contain
    // the granted token — "catherine" matches "Catherine Stringer" but a
    // grant for "catherine" must NOT match "catherine.bloggs" vs a
    // different person is impossible to fully distinguish by substring;
    // first-name granularity is the honest scope.
    if (d && d.includes(dest)) return true;
    if (!d && haystack(p).includes(dest)) return true;
    return false;
  }
  return true;
}

/** Active (unexpired, unrevoked) grant covering this proposal, if any. */
export function activeGrantFor(p: StrategyProposal, now = Date.now()): StandingGrant | null {
  for (const g of load()) {
    if (g.revokedAt || g.expiresAt <= now) continue;
    if (matches(g, p)) return g;
  }
  return null;
}

/** Record a use — call when a grant actually auto-approves. */
export function recordGrantUse(grantId: string) {
  const all = load();
  const g = all.find((x) => x.id === grantId);
  if (g) { g.uses++; save(all); audit({ event: 'use', grantId, uses: g.uses }); }
}

/** Create a grant. Scope comes from an existing proposal (its kind +
 *  resolved destination) or explicit match fields. */
export function createGrant(opts: {
  proposal?: StrategyProposal;
  match?: { kind?: string; actionClass?: string; destination?: string };
  duration?: GrantDuration | number;   // named duration or ms
  note?: string;
}): { ok: boolean; grant?: StandingGrant; error?: string } {
  const now = Date.now();
  let match = opts.match || {};
  if (opts.proposal) {
    const dest = destinationOf(opts.proposal);
    match = {
      kind: opts.proposal.kind || undefined,
      actionClass: opts.proposal.actionClass || undefined,
      destination: dest || match.destination,
    };
  }
  if (!match.kind && !match.actionClass && !match.destination) {
    return { ok: false, error: 'grant needs at least one scope field (kind/actionClass/destination)' };
  }
  const ms = typeof opts.duration === 'number' ? opts.duration
    : DURATIONS[(opts.duration as GrantDuration) || 'day'] ?? DURATIONS.day;
  const grant: StandingGrant = {
    id: `grant-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    match, grantedAt: now, expiresAt: now + ms,
    note: String(opts.note || '').slice(0, 200) || undefined,
    uses: 0,
  };
  const all = load();
  all.push(grant);
  // Cap: keep newest 50 grants.
  save(all.slice(-50));
  audit({ event: 'create', grantId: grant.id, match, expiresAt: grant.expiresAt });
  return { ok: true, grant };
}

export function revokeGrant(id: string): boolean {
  const all = load();
  const g = all.find((x) => x.id === id && !x.revokedAt);
  if (!g) return false;
  g.revokedAt = Date.now();
  save(all);
  audit({ event: 'revoke', grantId: id });
  return true;
}

export function listGrants(): StandingGrant[] {
  return load().sort((a, b) => b.grantedAt - a.grantedAt);
}
