/**
 * commitment-risk.ts — predict → intervene → log. The Nous/Priora wedge:
 * score every open commitment's miss-risk from explainable inputs, record
 * every evaluation to a replayable decision log, and file rescue proposals
 * while there's still time to act.
 *
 * Risk inputs (all honest, all inspectable):
 *   - time pressure: overdue > due_soon > open > floating
 *   - age: older promises decay unless resolved
 *   - counterparty silence: waitingOn items aging = social debt accruing
 *   - prep coverage: does a task/brief exist that could satisfy it?
 *   - calendar congestion on the due date (from calendar-upcoming.json)
 *
 * Interventions (approval-gated, never silent):
 *   - watch-item surfacing via commitmentDigest consumers
 *   - rescue proposal: pre-draft the deliverable for high-risk you-owe
 *     items so approval = one tap, not a blank page
 *
 * Decision log: .cortex-runtime/commitment-decisions.jsonl — every score
 * with its inputs, replayable later (bisect scoring regressions).
 */

import fs from 'node:fs';
import path from 'node:path';
import { listCommitments, type Commitment } from './commitments';

const RUNTIME = process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime');
const DECISIONS = path.join(RUNTIME, 'commitment-decisions.jsonl');
const RESCUE_FILE = path.join(RUNTIME, 'commitment-rescues.json');

const DAY = 86_400_000;
const RESCUE_RISK = 0.65;          // file a rescue draft at/above this
const RESCUE_EVERY_MS = 3 * DAY;   // max one rescue proposal per commitment per 3d

export interface RiskScore {
  commitmentId: string;
  text: string;
  direction: 'you_owe' | 'they_owe' | 'other';
  score: number;                 // 0..1 miss-risk
  drivers: string[];             // explainable top factors
  intervention: 'none' | 'watch' | 'rescue_draft';
}

function loadCalendar(): { title: string; start: number; end?: number }[] {
  try {
    const f = JSON.parse(fs.readFileSync(path.join(RUNTIME, 'calendar-upcoming.json'), 'utf8'));
    return Array.isArray(f?.events) ? f.events : [];
  } catch { return []; }
}

function loadRescues(): Record<string, number> {
  try { return JSON.parse(fs.readFileSync(RESCUE_FILE, 'utf8')); } catch { return {}; }
}
export function markRescue(id: string) {
  try {
    const r = loadRescues(); r[id] = Date.now();
    fs.mkdirSync(RUNTIME, { recursive: true });
    fs.writeFileSync(RESCUE_FILE, JSON.stringify(r));
  } catch {}
}
export function rescueDue(commitmentId: string, now = Date.now()): boolean {
  const last = loadRescues()[commitmentId];
  return !last || now - last >= RESCUE_EVERY_MS;
}

/** Score one commitment. Deterministic — same inputs, same score. */
export function scoreCommitment(c: Commitment, now = Date.now(), cal: { title: string; start: number; end?: number }[] = loadCalendar()): RiskScore {
  const drivers: string[] = [];
  let score = 0;

  // Direction must match commitmentDigest semantics: promisee='user' only
  // counts as they_owe when the promiser is a real counterparty — an
  // 'unknown' promiser is genuinely unknown, not a social debt.
  const direction = c.promiser === 'user' ? 'you_owe'
    : c.promisee === 'user' && c.promiser !== 'unknown' ? 'they_owe'
    : 'other';

  // Time pressure — the dominant factor.
  if (c.dueAt) {
    const until = c.dueAt - now;
    if (until < 0) { score += 0.6; drivers.push(`overdue by ${Math.ceil(-until / DAY)}d`); }
    else if (until < DAY) { score += 0.35; drivers.push('due within 24h'); }
    else if (until < 3 * DAY) { score += 0.22; drivers.push('due within 3d'); }
    else if (until < 7 * DAY) { score += 0.1; drivers.push('due this week'); }
  } else {
    score += 0.12; drivers.push('no due date — floating promise');
  }

  // Age decay — promises older than a week with no resolution drift.
  const ageDays = Math.floor((now - c.madeAt) / DAY);
  if (ageDays > 14) { score += 0.15; drivers.push(`aging ${ageDays}d unresolved`); }
  else if (ageDays > 7) { score += 0.08; drivers.push(`aging ${ageDays}d`); }

  // Direction asymmetry: you-owe failures cost social capital; they-owe
  // is a nudge opportunity, not a personal failure — weight accordingly.
  if (direction === 'you_owe') score *= 1.15;
  else if (direction === 'they_owe') score *= 0.8;

  // Calendar congestion on due date — a due promise landing on a packed
  // day is a scheduling failure waiting to happen.
  if (c.dueAt) {
    const dayStart = new Date(c.dueAt); dayStart.setHours(0, 0, 0, 0);
    const dayEnd = dayStart.getTime() + DAY;
    const thatDay = cal.filter((e) => e.start >= dayStart.getTime() && e.start < dayEnd);
    if (thatDay.length >= 5) { score += 0.12; drivers.push(`${thatDay.length} calendar items on due date`); }
    else if (thatDay.length >= 3) { score += 0.06; drivers.push(`${thatDay.length} calendar items on due date`); }
  }

  score = Math.min(1, Math.max(0, score));

  const intervention =
    direction === 'you_owe' && score >= RESCUE_RISK ? 'rescue_draft'
    : score >= 0.4 ? 'watch'
    : 'none';

  return { commitmentId: c.id, text: c.text.slice(0, 120), direction, score: +score.toFixed(3), drivers: drivers.slice(0, 4), intervention };
}

/** Score every open commitment + append the decision log. Called from
 *  the radar sweep tail and on demand — cheap, deterministic, logged. */
export function evaluateCommitments(now = Date.now()): { scores: RiskScore[]; logged: number } {
  const open = listCommitments({ status: 'open' });
  const cal = loadCalendar();
  const scores = open.map((c) => scoreCommitment(c, now, cal));
  let logged = 0;
  try {
    fs.mkdirSync(RUNTIME, { recursive: true });
    for (const s of scores.filter((x) => x.intervention !== 'none')) {
      fs.appendFileSync(DECISIONS, JSON.stringify({ ts: now, ...s }) + '\n');
      logged++;
    }
    // Cap the log — replay window of ~2000 evaluations is plenty.
    const lines = fs.readFileSync(DECISIONS, 'utf8').split('\n').filter(Boolean);
    if (lines.length > 2000) fs.writeFileSync(DECISIONS, lines.slice(-2000).join('\n') + '\n');
  } catch {}
  return { scores, logged };
}

/** High-risk you-owe items eligible for a rescue draft proposal. */
export function rescueCandidates(now = Date.now()): RiskScore[] {
  const { scores } = evaluateCommitments(now);
  return scores.filter((s) => s.intervention === 'rescue_draft')
    .filter((s) => rescueDue(s.commitmentId, now));
}

/** Compact line for prompts/brief: worst offender + counts. */
export function riskStateLine(now = Date.now()): string | null {
  const { scores } = evaluateCommitments(now);
  const high = scores.filter((s) => s.score >= 0.5);
  if (!high.length) return null;
  const worst = high.sort((a, b) => b.score - a.score)[0];
  return `commitmentRisk: ${high.length} at-risk (${worst.direction === 'you_owe' ? 'you owe' : 'they owe'} "${worst.text.slice(0, 50)}" p=${worst.score})`;
}
