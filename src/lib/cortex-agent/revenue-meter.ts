/**
 * revenue-meter.ts — WISH-028: durable revenue instrumentation for
 * goal-1m-revenue.
 *
 * Snapshots Gumroad revenue metrics into .cortex-runtime/revenue.jsonl
 * (append-only, one JSON object per check) and reports cumulative
 * revenue against the mission milestone ladder. The scraper itself is
 * storefront/tools/gumroad-metrics.mjs (Playwright CDP against the
 * logged-in automation Chrome) — this module is the durable meter:
 * every check lands in the ledger even when the scrape fails, so
 * "no data" is distinguishable from "no check ran".
 */
import fs from 'node:fs';
import path from 'node:path';
import childProcess from 'node:child_process';

const IS_NODE = typeof process !== 'undefined' && !!process?.versions?.node;
const RUNTIME = () => process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime');
const LEDGER = () => path.join(RUNTIME(), 'revenue.jsonl');
const SCRAPER = () => path.join(process.cwd(), 'storefront', 'tools', 'gumroad-metrics.mjs');
const MISSION = () => path.join(RUNTIME(), 'mission.json');
const GOAL_TAG = 'goal-1m-revenue';

export interface RevenueSnapshot {
  ts: number;
  ok: boolean;
  checkedAt?: string;
  balance?: number | null;
  last7d?: number | null;
  last28d?: number | null;
  totalEarnings?: number | null;
  salesRows?: unknown[];
  note?: string;
  source?: string;
}

/** Append one snapshot to the durable ledger. Never throws. */
export function recordRevenueSnapshot(snap: RevenueSnapshot): void {
  if (!IS_NODE) return;
  try {
    fs.mkdirSync(RUNTIME(), { recursive: true });
    fs.appendFileSync(LEDGER(), JSON.stringify({ ...snap, ts: snap.ts || Date.now() }) + '\n');
    const lines = fs.readFileSync(LEDGER(), 'utf8').split('\n').filter(Boolean);
    if (lines.length > 2000) fs.writeFileSync(LEDGER(), lines.slice(-2000).join('\n') + '\n');
  } catch {}
}

/** Read the ledger tail, newest first. */
export function readRevenueLedger(limit = 100): RevenueSnapshot[] {
  try {
    return fs.readFileSync(LEDGER(), 'utf8').split('\n').filter(Boolean).slice(-limit)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) as RevenueSnapshot[];
  } catch { return []; }
}

/** Latest ok snapshot's cumulative earnings — the honest $ meter. */
export function latestRevenue(): { totalEarnings: number | null; balance: number | null; last7d: number | null; checkedAt: string | null; snapshots: number } {
  const snaps = readRevenueLedger(200);
  const ok = [...snaps].reverse().find((s) => s.ok && typeof s.totalEarnings === 'number');
  return {
    totalEarnings: ok?.totalEarnings ?? null,
    balance: ok?.balance ?? null,
    last7d: ok?.last7d ?? null,
    checkedAt: ok?.checkedAt ?? (ok ? new Date(ok.ts).toISOString() : null),
    snapshots: snaps.length,
  };
}

interface Milestone { label?: string; target?: number; amount?: number }

function goalMilestones(): number[] {
  try {
    const m = JSON.parse(fs.readFileSync(MISSION(), 'utf8'));
    const goal = (m.goals || []).find((g: any) => g.id === GOAL_TAG || g.tag === GOAL_TAG);
    const raw = goal?.milestones || goal?.milestoneLadder || [];
    return raw.map((x: any) => Number(x.target ?? x.amount ?? x)).filter((n: number) => Number.isFinite(n) && n > 0);
  } catch { return []; }
}

/** Revenue digest vs the milestone ladder — measured, honest nulls. */
export function revenueDigest() {
  const rev = latestRevenue();
  const milestones = goalMilestones();
  const total = rev.totalEarnings;
  return {
    ...rev,
    milestones,
    currentMilestone: total === null ? null : milestones.filter((m) => total >= m).length,
    nextMilestone: total === null ? (milestones[0] ?? null) : (milestones.find((m) => total < m) ?? null),
    progressTo1M: total === null ? null : Math.round((total / 1_000_000) * 10000) / 100,
  };
}

/** Full check: scrape Gumroad (best-effort, ~30-60s) → record → digest.
 *  Scrape failure still records an honest ok:false snapshot. */
export async function runRevenueCheck(): Promise<{ ok: boolean; snapshot: RevenueSnapshot; digest: ReturnType<typeof revenueDigest> }> {
  let snap: RevenueSnapshot = { ts: Date.now(), ok: false, note: 'scraper did not run', source: 'gumroad-metrics.mjs' };
  try {
    const out = childProcess.execFileSync(process.execPath, [SCRAPER()], {
      cwd: process.cwd(), timeout: 150_000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
    const parsed = JSON.parse(out.trim().split('\n').pop() || '{}');
    snap = { ts: Date.now(), ok: parsed.ok !== false, checkedAt: parsed.checkedAt, balance: parsed.balance ?? null, last7d: parsed.last7d ?? null, last28d: parsed.last28d ?? null, totalEarnings: parsed.totalEarnings ?? null, salesRows: parsed.salesRows, note: parsed.note, source: 'gumroad-metrics.mjs' };
  } catch (e: any) {
    snap.note = `scraper error: ${String(e?.message || e).slice(0, 160)}`;
  }
  recordRevenueSnapshot(snap);
  return { ok: snap.ok, snapshot: snap, digest: revenueDigest() };
}
