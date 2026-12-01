/**
 * autonomy-ladder.ts — earned autonomy per proposal action-class.
 *
 * Frontier pattern (Regently/Nagent/AGF): trust is a ladder, not a
 * switch. Every class starts needing human review; sustained clean
 * outcomes promote it; a single rejection or execution failure demotes
 * it immediately. Some classes can NEVER climb — external comms,
 * cloud sessions, destructive ops stay human-gated at every level.
 *
 * Levels:
 *   L0 — human gate always (default for new/unproven classes)
 *   L1 — auto-approve eligible for the SAFE_CLASSES set only
 *   L2 — auto-approve eligible for SAFE_CLASSES + PROCESS_CLASSES
 *        (still never the NEVER_AUTO floor)
 *
 * State: .cortex-runtime/autonomy-ladder.json + append-only
 * .jsonl event log — every promotion/demotion is auditable.
 */

import fs from 'node:fs';
import path from 'node:path';

const RUNTIME = process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime');
const STATE_FILE = path.join(RUNTIME, 'autonomy-ladder.json');
const LOG_FILE = path.join(RUNTIME, 'autonomy-ladder.jsonl');

// The floor that never moves: these classes require a human at EVERY
// level, forever. External side-effects and irreversible ops.
const NEVER_AUTO_CLASSES = new Set([
  'message_send', 'devin_task', 'delete', 'payment', 'purchase',
  'external_post', 'send_email', 'transfer',
]);
const NEVER_AUTO_KINDS = new Set(['message_send', 'devin_task']);

// Classes the auto-triage may ever touch, by level.
const SAFE_CLASSES_L1 = new Set(['rule', 'prompt', 'eval', 'config', 'skill']);
const PROCESS_CLASSES_L2 = new Set(['process']);

const PROMOTE_STREAK = 8;    // consecutive clean outcomes to level up
const DEMOTE_STREAK = 0;     // any failure/rejection resets to 0
const MAX_LEVEL = 2;

interface ClassState {
  level: number;
  cleanStreak: number;
  approved: number;
  rejected: number;
  execOk: number;
  execFail: number;
  lastEvent?: string;
  updatedAt: number;
}
interface LadderState { classes: Record<string, ClassState>; }

function load(): LadderState {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (s && typeof s.classes === 'object') return s as LadderState;
  } catch {}
  return seed();
}
function save(s: LadderState) {
  try {
    fs.mkdirSync(RUNTIME, { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 1));
  } catch {}
}
function log(entry: Record<string, unknown>) {
  try {
    fs.mkdirSync(RUNTIME, { recursive: true });
    fs.appendFileSync(LOG_FILE, JSON.stringify({ ts: Date.now(), ...entry }) + '\n');
    const lines = fs.readFileSync(LOG_FILE, 'utf8').split('\n').filter(Boolean);
    if (lines.length > 1000) fs.writeFileSync(LOG_FILE, lines.slice(-1000).join('\n') + '\n');
  } catch {}
}

/** Grandfather the incumbent safe set: they have real run history, so
 *  they start at L1 with a modest streak rather than re-earning from 0.
 *  'process' (calendar_create etc.) starts L1 too — it already ran
 *  under the flat safe-class policy. */
function seed(): LadderState {
  const classes: Record<string, ClassState> = {};
  const mk = (level: number, streak: number): ClassState => ({
    level, cleanStreak: streak, approved: 0, rejected: 0,
    execOk: 0, execFail: 0, updatedAt: Date.now(),
  });
  for (const c of SAFE_CLASSES_L1) classes[c] = mk(1, 5);
  for (const c of PROCESS_CLASSES_L2) classes[c] = mk(1, 3);
  save({ classes });
  return { classes };
}

function cls(p: { actionClass?: string; kind?: string }): string {
  return String(p.actionClass || p.kind || 'task').toLowerCase();
}

export function isNeverAuto(p: { actionClass?: string; kind?: string; title?: string }): boolean {
  const c = cls(p);
  if (NEVER_AUTO_CLASSES.has(c) || NEVER_AUTO_KINDS.has(String(p.kind || ''))) return true;
  // Title-level guards for known-dangerous patterns.
  const t = String(p.title || '').toLowerCase();
  return /delete|drop table|payment|purchase|wire transfer|send email|post to/.test(t);
}

/** May the auto-triage approve+dispatch this class right now? */
export function ladderAllows(p: { actionClass?: string; kind?: string; title?: string }): boolean {
  if (isNeverAuto(p)) return false;
  const c = cls(p);
  const st = load().classes[c];
  const level = st?.level ?? 0;
  if (level < 1) return false;
  if (SAFE_CLASSES_L1.has(c)) return true;
  if (PROCESS_CLASSES_L2.has(c)) return level >= 2 || (level >= 1 && (st?.cleanStreak ?? 0) >= 3);
  return false;
}

export function ladderLevel(p: { actionClass?: string; kind?: string }): number {
  return load().classes[cls(p)]?.level ?? 0;
}

/** Record a proposal lifecycle outcome. Call on every decide:
 *  'executed' → clean; 'failed'/'dismissed' → rejection signal.
 *  Human 'approved' is neutral (not yet an outcome). */
export function recordProposalOutcome(p: { actionClass?: string; kind?: string; title?: string; id?: string }, outcome: 'executed' | 'failed' | 'dismissed' | 'approved'): void {
  if (isNeverAuto(p)) return; // floor classes don't build ladder credit
  const s = load();
  const c = cls(p);
  const st: ClassState = s.classes[c] ||= { level: 0, cleanStreak: 0, approved: 0, rejected: 0, execOk: 0, execFail: 0, updatedAt: Date.now() };
  st.updatedAt = Date.now();
  st.lastEvent = outcome;

  if (outcome === 'executed') {
    st.execOk++; st.approved++;
    st.cleanStreak++;
    if (st.cleanStreak >= PROMOTE_STREAK && st.level < MAX_LEVEL) {
      st.level++;
      log({ event: 'promote', class: c, to: st.level, streak: st.cleanStreak, proposalId: p.id });
    }
  } else if (outcome === 'failed' || outcome === 'dismissed') {
    if (outcome === 'failed') st.execFail++; else st.rejected++;
    if (st.level > 0 || st.cleanStreak > 0) {
      log({ event: 'demote', class: c, from: st.level, streak: st.cleanStreak, reason: outcome, proposalId: p.id });
    }
    st.level = Math.max(0, st.level - (outcome === 'failed' ? 1 : 0));
    st.cleanStreak = DEMOTE_STREAK;
  } else if (outcome === 'approved') {
    st.approved++;
  }
  save(s);
}

/** Status snapshot for brief/inner-state: classes at each level + streaks. */
export function ladderDigest(): { autoClasses: string[]; gatedClasses: string[]; events24h: number } {
  const s = load();
  const auto = Object.entries(s.classes).filter(([, v]) => v.level >= 1).map(([k]) => k);
  const day = Date.now() - DAY_MS;
  let events = 0;
  try {
    events = fs.readFileSync(LOG_FILE, 'utf8').split('\n').filter(Boolean)
      .filter((l) => { try { return JSON.parse(l).ts >= day; } catch { return false; } }).length;
  } catch {}
  return { autoClasses: auto, gatedClasses: Object.keys(s.classes).filter((k) => !auto.includes(k)), events24h: events };
}
const DAY_MS = 86_400_000;
