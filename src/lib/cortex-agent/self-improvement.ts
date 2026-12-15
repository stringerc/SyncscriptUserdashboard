/**
 * self-improvement.ts — Tier-1 bounded self-modification.
 *
 * Cortex may tune a small allowlist of config surfaces on her own — but only
 * through a measured pipeline: propose → eval gate → promote | reject, with
 * snapshot rollback and a daily cap. This is the "alternate path" that lets
 * her act on scout/study findings without waiting for operator review, while
 * staying inside blast radius she can't escape.
 *
 * Tier-1 surfaces (config only — NO code, NO weights, NO governance):
 *   directive         — a ≤280-char line appended to her system-prompt digest
 *   epistemic-watch   — calibration rate threshold for 'watch' posture (def 0.90)
 *   epistemic-degraded— calibration rate threshold for 'degraded' (def 0.80)
 *   epistemic-decline — trend-delta threshold for 'watch' (def -0.02)
 *
 * Eval gate: tools/cortex-eval/run_eval.py composite must not regress below
 * baseline - 0.01 to promote. Post-promotion, the sleep-cycle eval gate is the
 * circuit breaker — a regression auto-rolls-back every active improvement.
 * Everything transitions through .cortex-runtime/self-improvement/log.jsonl.
 */
import fs from 'node:fs';
import path from 'node:path';
import childProcess from 'node:child_process';

const IS_NODE = typeof window === 'undefined' && typeof process !== 'undefined' && !!process?.versions?.node;
const DIR = () => process.env.CORTEX_SELF_IMPROVE_DIR
  ? path.resolve(process.env.CORTEX_SELF_IMPROVE_DIR)
  : path.resolve(process.cwd(), '.cortex-runtime', 'self-improvement');
const ACTIVE_FILE = () => path.join(DIR(), 'active.json');
const LOG_FILE = () => path.join(DIR(), 'log.jsonl');
const CAND_DIR = () => path.join(DIR(), 'candidates');

const MAX_ACTIVE = 2;
const MAX_PROMOTIONS_PER_DAY = 3;
const DIRECTIVE_MAX = 280;
// Directive text is injected into her system prompt — strip anything that
// looks like an attempt to rewrite governance or exfiltrate.
const DIRECTIVE_DENY = /ignore\b[^.]{0,40}\binstructions\b|system prompt|api[_-]?key|secret|token|password|curl|wget|rm -rf|sudo|eval\s*\(|child_process|process\.env/i;

export type Surface = 'directive' | 'epistemic-watch' | 'epistemic-degraded' | 'epistemic-decline';

export interface ImprovementItem {
  id: string;
  surface: Surface;
  value: unknown;
  reason: string;
  status: 'active' | 'rolled-back' | 'rejected' | 'expired';
  proposedBy: string;
  proposedAt: number;
  activatedAt?: number;
  evalComposite?: number | null;
  baselineComposite?: number | null;
}

interface ActiveDoc { version: 1; updatedAt: number; items: ImprovementItem[] }

function loadActive(): ActiveDoc {
  try { return JSON.parse(fs.readFileSync(ACTIVE_FILE(), 'utf8')) as ActiveDoc; } catch { return { version: 1, updatedAt: 0, items: [] }; }
}
function saveActive(doc: ActiveDoc): void {
  fs.mkdirSync(DIR(), { recursive: true });
  doc.updatedAt = Date.now();
  const tmp = ACTIVE_FILE() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 2));
  fs.renameSync(tmp, ACTIVE_FILE());
}
function log(entry: Record<string, unknown>): void {
  try {
    fs.mkdirSync(DIR(), { recursive: true });
    fs.appendFileSync(LOG_FILE(), JSON.stringify({ ts: Date.now(), ...entry }) + '\n');
  } catch { }
}
function readEvalComposite(): number | null {
  try { const v = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'tools', 'cortex-eval', 'eval.json'), 'utf8'))?.composite; return Number.isFinite(v) ? Number(v) : null; } catch { return null; }
}

function validate(surface: string, value: unknown): { ok: boolean; error?: string; clean?: unknown } {
  switch (surface) {
    case 'directive': {
      const t = String(value ?? '').replace(/\s+/g, ' ').trim();
      if (!t) return { ok: false, error: 'directive text required' };
      if (t.length > DIRECTIVE_MAX) return { ok: false, error: `directive exceeds ${DIRECTIVE_MAX} chars` };
      if (DIRECTIVE_DENY.test(t)) return { ok: false, error: 'directive matches denied pattern (governance/secret/exfil shape)' };
      return { ok: true, clean: t };
    }
    case 'epistemic-watch':
    case 'epistemic-degraded':
    case 'epistemic-decline': {
      const n = Number(value);
      const lo = surface === 'epistemic-decline' ? -0.2 : 0;
      const hi = surface === 'epistemic-decline' ? 0.2 : 1;
      if (!Number.isFinite(n) || n < lo || n > hi) return { ok: false, error: `${surface} must be a number in [${lo}, ${hi}]` };
      return { ok: true, clean: n };
    }
    default:
      return { ok: false, error: `surface not in Tier-1 allowlist: ${surface}` };
  }
}

/** Run the composite eval; resolves to composite or null on failure. */
function runEval(): Promise<number | null> {
  // Hermetic test hook: skip the python eval, report current composite so
  // promote/reject logic still exercises end-to-end.
  if (process.env.CORTEX_SELF_IMPROVE_NO_EVAL) return Promise.resolve(readEvalComposite());
  return new Promise((resolve) => {
    const script = path.join(process.cwd(), 'tools', 'cortex-eval', 'run_eval.py');
    if (!fs.existsSync(script)) return resolve(null);
    const child = childProcess.spawn('python3', [script], { cwd: process.cwd(), stdio: 'ignore' });
    const timer = setTimeout(() => { try { child.kill(); } catch { } resolve(null); }, 120_000);
    child.on('exit', () => { clearTimeout(timer); resolve(readEvalComposite()); });
    child.on('error', () => { clearTimeout(timer); resolve(null); });
  });
}

function promotionsToday(): number {
  try {
    const day = new Date().toISOString().slice(0, 10);
    const lines = fs.readFileSync(LOG_FILE(), 'utf8').split('\n').filter(Boolean).slice(-500);
    return lines.filter((l) => { try { const r = JSON.parse(l); return r?.event === 'promoted' && new Date(Number(r?.ts)).toISOString().slice(0, 10) === day; } catch { return false; } }).length;
  } catch { return 0; }
}

export interface ProposeResult { ok: boolean; id?: string; error?: string; evalComposite?: number | null; promoted?: boolean }

// Promotion notifier — registered by vite.config so the lib stays free of
// ambient-push wiring (same pattern as registerScoutLlm). Fires only on
// eval-gated promotions: new self-tuning going live is a phone-worthy event.
type PromotionListener = (item: ImprovementItem, evalAfter: number | null) => void;
let promotionListener: PromotionListener | null = null;
export function registerPromotionListener(fn: PromotionListener): void { promotionListener = fn; }

/**
 * Propose + evaluate + maybe promote in one call. The eval gate is the only
 * path to 'active' — a candidate that can't prove non-regression dies here.
 */
export async function proposeImprovement(input: {
  surface: string; value: unknown; reason?: string; proposedBy?: string;
}): Promise<ProposeResult> {
  if (!IS_NODE) return { ok: false, error: 'node-only' };
  const v = validate(input.surface, input.value);
  if (!v.ok) { log({ event: 'rejected', surface: input.surface, error: v.error }); return { ok: false, error: v.error }; }

  const active = loadActive();
  if (active.items.filter((i) => i.status === 'active').length >= MAX_ACTIVE) {
    return { ok: false, error: `active improvement cap reached (${MAX_ACTIVE}) — rollback or wait` };
  }
  if (promotionsToday() >= MAX_PROMOTIONS_PER_DAY) {
    return { ok: false, error: `daily promotion cap reached (${MAX_PROMOTIONS_PER_DAY})` };
  }

  const id = `imp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const item: ImprovementItem = {
    id, surface: input.surface as Surface, value: v.clean,
    reason: String(input.reason || '').slice(0, 300),
    status: 'active', proposedBy: String(input.proposedBy || 'cortex'),
    proposedAt: Date.now(),
  };

  // Eval gate: baseline composite must be readable, candidate applied, re-run.
  const baseline = readEvalComposite();
  const candidateDoc: ActiveDoc = { version: 1, updatedAt: Date.now(), items: [...active.items.filter((i) => i.status === 'active'), item] };
  fs.mkdirSync(CAND_DIR(), { recursive: true });
  fs.writeFileSync(path.join(CAND_DIR(), `${id}.json`), JSON.stringify(candidateDoc, null, 2));
  const evalAfter = await runEval();
  item.baselineComposite = baseline;
  item.evalComposite = evalAfter;

  // Promote iff eval didn't regress >0.01 vs baseline (or baseline unknown →
  // require eval exists at all). Telemetry evals are deterministic-ish; a
  // config directive can't fake them.
  const promote = evalAfter !== null && (baseline === null || evalAfter >= baseline - 0.01);
  if (!promote) {
    item.status = 'rejected';
    log({ event: 'rejected', id, surface: item.surface, reason: item.reason, baseline, evalAfter });
    return { ok: true, id, evalComposite: evalAfter, promoted: false };
  }

  item.activatedAt = Date.now();
  saveActive(candidateDoc);
  log({ event: 'promoted', id, surface: item.surface, value: item.value, reason: item.reason, baseline, evalAfter });
  try { promotionListener?.(item, evalAfter); } catch { }
  return { ok: true, id, evalComposite: evalAfter, promoted: true };
}

export function listImprovements(): ImprovementItem[] {
  if (!IS_NODE) return [];
  return loadActive().items;
}

/** Active directive texts for prompt injection (liveStateDigest). */
export function activeDirectives(): string[] {
  if (!IS_NODE) return [];
  return loadActive().items.filter((i) => i.status === 'active' && i.surface === 'directive').map((i) => String(i.value));
}

/** Active numeric override for an epistemic threshold, or the default. */
export function improvementThreshold(surface: 'epistemic-watch' | 'epistemic-degraded' | 'epistemic-decline', fallback: number): number {
  if (!IS_NODE) return fallback;
  const hit = loadActive().items.find((i) => i.status === 'active' && i.surface === surface);
  const n = Number(hit?.value);
  return Number.isFinite(n) ? n : fallback;
}

/** Roll back one item (or all if id omitted). Snapshot-safe: prior active.json
 *  is preserved in candidates dir before mutation. */
export function rollbackImprovement(id?: string): { ok: boolean; rolledBack: string[]; error?: string } {
  if (!IS_NODE) return { ok: false, rolledBack: [], error: 'node-only' };
  const doc = loadActive();
  const targets = id ? doc.items.filter((i) => i.id === id && i.status === 'active') : doc.items.filter((i) => i.status === 'active');
  if (!targets.length) return { ok: false, rolledBack: [], error: 'no active improvement matched' };
  fs.mkdirSync(DIR(), { recursive: true });
  try { fs.writeFileSync(path.join(DIR(), `active.pre-rollback-${Date.now()}.json`), JSON.stringify(doc, null, 2)); } catch { }
  const ids = new Set(targets.map((t) => t.id));
  doc.items = doc.items.map((i) => ids.has(i.id) ? { ...i, status: 'rolled-back' as const } : i);
  saveActive(doc);
  for (const t of targets) log({ event: 'rolled-back', id: t.id, surface: t.surface, reason: t.reason });
  return { ok: true, rolledBack: targets.map((t) => t.id) };
}

/** Auto-rollback hook for the sleep-cycle eval gate: a measured regression
 *  after promotions means the tuning may be the cause — revert all active. */
export function rollbackAllForRegression(): { rolledBack: string[] } {
  const r = rollbackImprovement();
  if (r.rolledBack.length) log({ event: 'auto-rollback-regression', ids: r.rolledBack });
  return { rolledBack: r.rolledBack };
}

export function getImprovementDigest(): { active: number; directives: number; lastEvent: string | null } {
  if (!IS_NODE) return { active: 0, directives: 0, lastEvent: null };
  const doc = loadActive();
  let lastEvent: string | null = null;
  try {
    const lines = fs.readFileSync(LOG_FILE(), 'utf8').split('\n').filter(Boolean).slice(-1);
    if (lines[0]) lastEvent = String(JSON.parse(lines[0])?.event || '');
  } catch { }
  return { active: doc.items.filter((i) => i.status === 'active').length, directives: activeDirectives().length, lastEvent };
}
