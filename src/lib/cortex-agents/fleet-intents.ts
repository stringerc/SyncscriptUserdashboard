/**
 * Fleet intent propagation — Cortex's twelfth wish: a lightweight
 * gossip layer where every running agent broadcasts WHAT it is doing
 * and WHY, so siblings can see related live work before duplicating
 * it or colliding with it.
 *
 * In-memory by design: the fleet runs in one process, so the registry
 * is the gossip bus. Entries heartbeat every 30s and expire after
 * INTENT_TTL_MS — crashed or finished tasks self-clean even if their
 * worker never reaches an explicit clear. Workers also clear on the
 * success path so completed work leaves the pulse immediately.
 *
 * Relatedness scoring: shared file paths weigh 3×, shared keywords 1×.
 * The pulse block is advisory — it informs planning, it never blocks.
 */

export interface FleetIntent {
  taskId: string;
  agentId: string;
  kind: string;
  summary: string;
  keywords: string[];
  paths: string[];
  /** Declared lock priority 0-3 from the task's dispatch input. */
  priority: number;
  /** True when the task declared deepWork — the whole fleet routes
   *  around this window: siblings' schedulers yield on overlapping
   *  paths and the focus posture treats it as protected time. */
  deepWork?: boolean;
  /** Inherited boost: max priority among overlapping higher-priority
   *  intents — dependent lower-priority work speeds up so urgent
   *  intents aren't stuck behind it (priority inheritance, round 13). */
  boost: number;
  startedAt: number;
  ts: number; // last heartbeat
}

const intents = new Map<string, FleetIntent>();
const INTENT_TTL_MS = 4 * 60_000;
const INTENT_MAX = 100;
const MAX_KEYWORDS = 40;
const MAX_PATHS = 12;
const HEARTBEAT_MS = 30_000;

export function intentKeywords(text: string): string[] {
  return [...new Set((text.toLowerCase().match(/[a-z][a-z\-]{3,}/g) || []))].slice(0, MAX_KEYWORDS);
}

function prune() {
  const now = Date.now();
  for (const [id, i] of intents) if (now - i.ts > INTENT_TTL_MS) intents.delete(id);
  if (intents.size > INTENT_MAX) {
    const oldest = [...intents.values()].sort((a, b) => a.ts - b.ts).slice(0, intents.size - INTENT_MAX);
    for (const i of oldest) intents.delete(i.taskId);
  }
}

/** Two intents are "dependent" when they share a file path or keyword —
 *  the overlap that makes one's stall the other's problem. */
function intentsOverlap(a: FleetIntent, b: FleetIntent): boolean {
  if (a.paths.some((p) => b.paths.includes(p))) return true;
  const bk = new Set(b.keywords.map((k) => k.toLowerCase()));
  return a.keywords.some((k) => bk.has(k.toLowerCase()));
}

/** Recompute inherited boosts across the live set: any intent
 *  overlapping a higher-priority intent inherits its priority as a
 *  boost (capped at 3). Resets first so boosts decay when overlap or
 *  the urgent intent disappears. O(n²) but n ≤ INTENT_MAX. */
function recomputeIntentBoosts() {
  const all = [...intents.values()];
  for (const i of all) i.boost = 0;
  for (const hi of all) {
    if (hi.priority <= 1) continue; // only high/urgent intents lift others
    for (const lo of all) {
      if (lo === hi || lo.priority >= hi.priority) continue;
      if (intentsOverlap(hi, lo)) lo.boost = Math.max(lo.boost, hi.priority);
    }
  }
}

/** Effective lock priority for a task: declared priority lifted by any
 *  inherited boost from overlapping urgent intents. */
export function fleetIntentBoost(taskId: string): number {
  return intents.get(taskId)?.boost || 0;
}

/** Effective priority for lock arbitration: declared priority lifted by
 *  any inherited boost — the same value effectiveTaskLockPriority
 *  computes at the worker layer, resolvable from taskId alone so the
 *  lock manager can rank wait-for cycle members without task objects. */
export function fleetIntentEffectivePriority(taskId: string): number {
  const i = intents.get(taskId);
  return i ? Math.max(i.priority, i.boost) : 1;
}

/** Broadcast (or refresh) this task's intent. Upserts by taskId. */
export function registerFleetIntent(intent: {
  taskId: string;
  agentId: string;
  kind: string;
  summary: string;
  keywords?: string[];
  paths?: string[];
  priority?: number;
  deepWork?: boolean;
}): void {
  prune();
  const now = Date.now();
  const prev = intents.get(intent.taskId);
  intents.set(intent.taskId, {
    taskId: intent.taskId,
    agentId: intent.agentId,
    kind: intent.kind,
    summary: intent.summary.slice(0, 160),
    keywords: [...new Set([...(prev?.keywords || []), ...(intent.keywords || [])])].slice(0, MAX_KEYWORDS),
    paths: [...new Set([...(prev?.paths || []), ...(intent.paths || [])])].slice(0, MAX_PATHS),
    priority: intent.priority ?? prev?.priority ?? 1,
    deepWork: intent.deepWork ?? prev?.deepWork ?? false,
    boost: prev?.boost || 0,
    startedAt: prev?.startedAt || now,
    ts: now,
  });
  recomputeIntentBoosts();
}

/** Refresh liveness; optionally merge newly-touched paths/keywords. */
export function heartbeatFleetIntent(
  taskId: string,
  patch?: { keywords?: string[]; paths?: string[]; priority?: number },
): void {
  const i = intents.get(taskId);
  if (!i) return;
  i.ts = Date.now();
  if (patch?.priority != null) i.priority = patch.priority;
  if (patch?.keywords) i.keywords = [...new Set([...i.keywords, ...patch.keywords])].slice(0, MAX_KEYWORDS);
  if (patch?.paths) i.paths = [...new Set([...i.paths, ...patch.paths])].slice(0, MAX_PATHS);
  recomputeIntentBoosts();
}

/** Record file paths a task is touching (from lock keys like `file:/x`). */
export function noteFleetIntentPaths(taskId: string, lockKeys: string[]): void {
  if (!lockKeys.length) return;
  heartbeatFleetIntent(taskId, { paths: lockKeys.map((k) => k.replace(/^file:/, '')) });
}

export function clearFleetIntent(taskId: string): void {
  intents.delete(taskId);
  recomputeIntentBoosts();
}

/** Live intents, freshest first. */
export function activeFleetIntents(excludeTaskId?: string, limit = 20): FleetIntent[] {
  prune();
  return [...intents.values()]
    .filter((i) => !excludeTaskId || i.taskId !== excludeTaskId)
    .sort((a, b) => b.ts - a.ts)
    .slice(0, limit);
}

export interface RelatedIntent extends FleetIntent {
  score: number;
  sharedPaths: string[];
  sharedKeywords: string[];
}

/** Score live intents against a query — exact path overlap weighs 3× a
 *  keyword hit. Returns only genuinely-related work (score > 0). */
export function relatedFleetIntents(
  query: { taskId?: string; keywords?: string[]; paths?: string[] },
  limit = 5,
): RelatedIntent[] {
  const qPaths = new Set(query.paths || []);
  const qKw = new Set((query.keywords || []).map((k) => k.toLowerCase()));
  if (!qPaths.size && !qKw.size) return [];
  return activeFleetIntents(query.taskId)
    .map((i) => {
      const sharedPaths = i.paths.filter((p) => qPaths.has(p));
      const sharedKeywords = i.keywords.filter((k) => qKw.has(k.toLowerCase()));
      return { ...i, score: sharedPaths.length * 3 + sharedKeywords.length, sharedPaths, sharedKeywords };
    })
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score || b.ts - a.ts)
    .slice(0, limit);
}

/** Prompt block: who's live and related, so the planner can coordinate
 *  (read their targets first, don't duplicate, expect their writes). */
export function fleetIntentPulseBlock(query: {
  taskId?: string;
  keywords?: string[];
  paths?: string[];
}, limit = 3): string {
  const related = relatedFleetIntents(query, limit);
  if (!related.length) {
    const any = activeFleetIntents(query.taskId, 3);
    if (!any.length) return '';
    const lines = any.map((i) => `- ${i.agentId}/${i.kind}: ${i.summary} (${ageLabel(i.ts)})`);
    return `\n\nFLEET PULSE (other agents live right now — none overlap your targets):\n${lines.join('\n')}`;
  }
  const lines = related.map((i) => {
    const bits: string[] = [];
    if (i.sharedPaths.length) bits.push(`touches ${i.sharedPaths.slice(0, 3).join(', ')}`);
    if (i.sharedKeywords.length) bits.push(`on ${i.sharedKeywords.slice(0, 4).join(', ')}`);
    return `- ${i.agentId}/${i.kind}: ${i.summary} — ${bits.join('; ')} (${ageLabel(i.ts)})`;
  });
  return `\n\nFLEET PULSE (live intents overlapping yours — coordinate: read shared targets first, do not duplicate their work, expect their writes):\n${lines.join('\n')}`;
}

function ageLabel(ts: number): string {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  return s < 90 ? `${s}s ago` : `${Math.round(s / 60)}m ago`;
}

/** 30s heartbeat so a long task's intent survives the 4-minute TTL.
 *  Returns a stop function — call it (with clearFleetIntent) at task end. */
export function startFleetIntentHeartbeat(taskId: string): () => void {
  const t = setInterval(() => heartbeatFleetIntent(taskId), HEARTBEAT_MS);
  if (typeof t === 'object' && t && 'unref' in t) (t as any).unref();
  return () => clearInterval(t);
}
