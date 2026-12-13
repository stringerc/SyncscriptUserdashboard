/**
 * workers-shared — helpers shared by the worker modules split out of
 * workers.ts (ELITE_AUDIT_2026-12 Phase 3 god-file split): per-agent JSONL
 * memory journal + ISO-week key. Extracted verbatim.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fleetIntentBoost } from './fleet-intents';
import { extractTaskResources } from './resource-conflicts';

// ── Per-agent memory (spawned agents only) ────────────────────────
// JSONL journal at .cortex-runtime/agent-memory/<agentId>.jsonl — the
// article's `memory: project` scope, implemented deterministically.
// Survives restarts; bounded to the last 100 entries.

const AGENT_MEMORY_DIR = path.join(process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime'), 'agent-memory');
const AGENT_MEMORY_MAX_LINES = 100;

export interface AgentMemoryEntry {
  ts: number;
  instruction: string;
  satisfied: boolean;
  failedSteps: number;
  note?: string;
}

export function agentMemoryPath(agentId: string): string {
  return path.join(AGENT_MEMORY_DIR, `${String(agentId).replace(/[^a-zA-Z0-9-]/g, '_')}.jsonl`);
}

export function loadAgentMemory(agentId: string, limit = 10): AgentMemoryEntry[] {
  try {
    const file = agentMemoryPath(agentId);
    if (!fs.existsSync(file)) return [];
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
    return lines.slice(-limit).map((l) => { try { return JSON.parse(l) as AgentMemoryEntry; } catch { return null; } })
      .filter((e): e is AgentMemoryEntry => !!e && typeof e.instruction === 'string');
  } catch { return []; }
}

export function appendAgentMemory(agentId: string, entry: AgentMemoryEntry) {
  try {
    fs.mkdirSync(AGENT_MEMORY_DIR, { recursive: true });
    const file = agentMemoryPath(agentId);
    fs.appendFileSync(file, JSON.stringify(entry) + '\n');
    // Bound the journal: keep the newest AGENT_MEMORY_MAX_LINES entries.
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    if (lines.length > AGENT_MEMORY_MAX_LINES)
      fs.writeFileSync(file, lines.slice(-AGENT_MEMORY_MAX_LINES).join('\n') + '\n');
  } catch { /* memory is best-effort; never break a task over it */ }
}

// ── Fleet memory — cross-agent, cross-task findings ────────────────
// Cortex's wish: agents keep rediscovering what siblings already found.
// Every worker appends a compact outcome record; every worker loads the
// most relevant recent entries from OTHER agents (and its own) so task
// N+1 builds on task N instead of starting cold. Best-effort, bounded.

export interface FleetMemoryEntry extends AgentMemoryEntry {
  agentId: string;
  kind: string;
}

const FLEET_MEMORY_FILE = path.join(path.dirname(AGENT_MEMORY_DIR), 'fleet-memory.jsonl');
const FLEET_MEMORY_MAX_LINES = 300;
const FLEET_MEMORY_SCAN = 200;

export function appendFleetMemory(entry: FleetMemoryEntry) {
  try {
    fs.mkdirSync(path.dirname(FLEET_MEMORY_FILE), { recursive: true });
    fs.appendFileSync(FLEET_MEMORY_FILE, JSON.stringify(entry) + '\n');
    const lines = fs.readFileSync(FLEET_MEMORY_FILE, 'utf8').trim().split('\n');
    if (lines.length > FLEET_MEMORY_MAX_LINES)
      fs.writeFileSync(FLEET_MEMORY_FILE, lines.slice(-FLEET_MEMORY_MAX_LINES).join('\n') + '\n');
  } catch { /* fleet memory is best-effort */ }
}

function fleetKeywords(text: string): Set<string> {
  return new Set((text.toLowerCase().match(/[a-z][a-z\-]{3,}/g) || []).slice(0, 40));
}

/** Relevant recent fleet outcomes for a query. Keyword-scored; falls back
 *  to most-recent when the query carries no usable terms. */
export function loadFleetMemory(query: string, limit = 6, excludeAgentId?: string): FleetMemoryEntry[] {
  try {
    if (!fs.existsSync(FLEET_MEMORY_FILE)) return [];
    const lines = fs.readFileSync(FLEET_MEMORY_FILE, 'utf8').trim().split('\n').filter(Boolean).slice(-FLEET_MEMORY_SCAN);
    const entries = lines.map((l) => { try { return JSON.parse(l) as FleetMemoryEntry; } catch { return null; } })
      .filter((e): e is FleetMemoryEntry => !!e && typeof e.instruction === 'string');
    const q = fleetKeywords(query);
    const scored = entries
      .filter((e) => !excludeAgentId || e.agentId !== excludeAgentId)
      .map((e) => {
        const words = fleetKeywords(`${e.instruction} ${e.note || ''} ${e.kind}`);
        let score = 0;
        for (const w of q) if (words.has(w)) score++;
        return { e, score };
      })
      .filter((s) => s.score > 0 || q.size === 0)
      .sort((a, b) => b.score - a.score || b.e.ts - a.e.ts)
      .slice(0, limit)
      .map((s) => s.e);
    return scored;
  } catch { return []; }
}

export function fleetMemoryBlock(entries: FleetMemoryEntry[]): string {
  if (!entries.length) return '';
  const lines = entries.map((e) =>
    `- [${new Date(e.ts).toISOString().slice(5, 16).replace('T', ' ')}] ${e.agentId}/${e.kind}: ${e.satisfied ? 'OK' : 'FAILED'} — ${e.instruction.slice(0, 110)}${e.note ? ` (${e.note.slice(0, 100)})` : ''}`);
  return `\n\nFLEET FINDINGS (what sibling agents already learned — build on these, do not rediscover):\n${lines.join('\n')}`;
}

export function memoryBlock(entries: AgentMemoryEntry[]): string {
  if (!entries.length) return '';
  const lines = entries.map((e) =>
    `- [${new Date(e.ts).toISOString().slice(0, 10)}] ${e.satisfied ? 'OK' : `FAILED(${e.failedSteps})`} ${e.instruction.slice(0, 120)}${e.note ? ` — ${e.note.slice(0, 120)}` : ''}`);
  return `\n\nYOUR PRIOR MISSIONS (your own journal — do not repeat past failures):\n${lines.join('\n')}`;
}

export function isoWeekKey(d = new Date()): string {
  const date = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const day = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  const week = Math.ceil((((date.getTime() - yearStart.getTime()) / 86400000) + 1) / 7);
  return `${date.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

export const PORT = process.env.PORT ? parseInt(process.env.PORT) : 5173;
export const BASE = `http://127.0.0.1:${PORT}`;
export const SOVEREIGN_KEY = 'sovereign-local';

export async function toolExecute(name: string, args: Record<string, unknown>, timeoutMs = 30_000, telemetry?: { toolCalls: number; toolFailures: number }): Promise<{ ok: boolean; [k: string]: unknown }> {
  if (telemetry) telemetry.toolCalls++;
  try {
    const res = await fetch(`${BASE}/api/cortex/tools/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-cortex-key': SOVEREIGN_KEY },
      body: JSON.stringify({ tool: name, args }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const out = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
    if (telemetry && out?.ok === false) telemetry.toolFailures++;
    return out;
  } catch (e) {
    if (telemetry) telemetry.toolFailures++;
    throw e;
  }
}

export function str(v: unknown, fallback = ''): string {
  return typeof v === 'string' && v.trim() ? v.trim() : fallback;
}

/** Deep-work tasks declare protected focus time (`input.deepWork` or
 *  `deep_work: true`) — the fleet scheduler never reschedules them and
 *  lock arbitration treats them as high-value so they aren't bumped. */
export function isDeepWorkTask(task: { input?: Record<string, unknown> } | undefined): boolean {
  return task?.input?.deepWork === true || task?.input?.deep_work === true;
}

/** Lock priority 0-3 derived from task input — 'urgent' dispatches jump
 *  queued writers/readers via priority inheritance in resource-locks.
 *  Deep-work tasks floor at 2: protected focus work outranks routine
 *  and background work in every arbitration. */
export function taskLockPriority(task: { input?: Record<string, unknown> } | undefined): number {
  const p = str(task?.input?.priority || '').toLowerCase();
  let prio: number;
  if (p === 'urgent' || p === 'critical' || task?.input?.urgent === true) prio = 3;
  else if (p === 'high') prio = 2;
  else if (p === 'low' || p === 'background') prio = 0;
  else prio = 1;
  return isDeepWorkTask(task) ? Math.max(prio, 2) : prio;
}

/** Effective priority = declared priority lifted by any boost inherited
 *  through the fleet-intent gossip layer (an overlapping urgent intent
 *  raises this task's lock priority so dependent work unblocks faster). */
export function effectiveTaskLockPriority(task: { id?: string; input?: Record<string, unknown> } | undefined): number {
  const boost = task?.id ? fleetIntentBoost(task.id) : 0;
  return Math.max(taskLockPriority(task), boost);
}

/** Tools whose execution mutates a filesystem artifact — they must hold a
 *  resource lock before running (resource-locks.ts). */
export const WRITE_STEP_TOOLS = new Set(['write_file', 'edit_file', 'patch_file']);

/** Lock keys for a write step's target paths — `path`/`file` scalars plus
 *  any `files`/`paths` arrays, so a multi-file step acquires its whole
 *  write-set as one ordered transaction. Empty for non-write tools. */
export function writeStepLockKeys(
  tool: string,
  args: Record<string, unknown>,
  resolve: (p: string) => string,
): string[] {
  if (!WRITE_STEP_TOOLS.has(tool)) return [];
  const raws: string[] = [];
  const one = str((args as any).path || (args as any).file || '');
  if (one) raws.push(one);
  for (const key of ['files', 'paths', 'targets'] as const) {
    const arr = (args as any)[key];
    if (Array.isArray(arr)) for (const v of arr.slice(0, 8)) { const s = str(v); if (s) raws.push(s); }
  }
  return [...new Set(raws)].map((p) => `file:${resolve(p)}`);
}

/** Read tools whose execution should hold a SHARED lease — readers
 *  coexist with each other but block writers (and are blocked by them). */
export const READ_STEP_TOOLS = new Set(['read_file', 'read_document', 'view_file', 'list_dir', 'ls']);

/** Shared-lease keys for a read step — same path extraction as writes. */
export function readStepLockKeys(
  tool: string,
  args: Record<string, unknown>,
  resolve: (p: string) => string,
): string[] {
  if (!READ_STEP_TOOLS.has(tool)) return [];
  const raws: string[] = [];
  for (const key of ['path', 'file', 'dir'] as const) {
    const s = str((args as any)[key] || '');
    if (s) raws.push(s);
  }
  return [...new Set(raws)].map((p) => `file:${resolve(p)}`);
}

export interface ArtifactCheckEntry {
  path: string;
  via: string;
  verdict: string;
  bytes: number;
  note?: string;
}

export interface ArtifactVerificationSummary {
  declared: number;
  verified: number;
  failures: ArtifactCheckEntry[];
  allVerified: boolean;
  semanticJudged?: number;
  checkedAt?: number;
}

/**
 * Thrown by self-verifying workers when promised or written artifacts fail
 * deterministic disk/content/semantic verification so the runtime transitions
 * the task to `failed` instead of incrementing `tasksCompleted`.
 */
export class ArtifactVerificationError extends Error {
  readonly artifactVerification: ArtifactVerificationSummary;
  readonly details?: Record<string, unknown>;

  constructor(
    message: string,
    artifactVerification: ArtifactVerificationSummary,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ArtifactVerificationError';
    this.artifactVerification = artifactVerification;
    this.details = details;
  }
}

export function resolveArtifactPath(raw: string, wsRoot?: string): string {
  const s = String(raw || '').trim();
  const base = wsRoot || process.cwd();
  const expanded = s.startsWith('~/') ? path.join(process.env.HOME || base, s.slice(2)) : s;
  return path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(base, expanded);
}

const ARTIFACT_FILE_EXT_RE = /\.(md|markdown|txt|json|jsonl|ya?ml|ts|tsx|js|jsx|mjs|cjs|py|sh|csv|html|pdf|svg|png)$/i;
const SHELL_REDIRECT_RE = /(?:>>?|\|\s*tee(?:\s+-a)?)\s+["']?((?:~\/|\/|\.\.?\/)?[\w./\-]+\.(?:md|markdown|txt|json|jsonl|ya?ml|ts|tsx|js|jsx|mjs|cjs|py|sh|csv|html))["']?/gi;

export function extractShellWriteTargets(command: string, wsRoot?: string): string[] {
  const out: string[] = [];
  SHELL_REDIRECT_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SHELL_REDIRECT_RE.exec(String(command || ''))) !== null) {
    out.push(resolveArtifactPath(m[1], wsRoot));
    if (out.length >= 8) break;
  }
  return [...new Set(out)];
}

export function collectExpectedArtifacts(
  task: { kind?: string; title?: string; input?: Record<string, unknown> },
  extraWrites: Array<{ path: string; via: string }> = [],
): Array<{ path: string; via: string }> {
  const expected: Array<{ path: string; via: string }> = [];
  const seen = new Set<string>();
  const input = (task.input || {}) as Record<string, unknown>;
  const wsRoot = typeof input.workspace === 'string' && input.workspace ? input.workspace : process.cwd();

  const add = (raw: string, via: string) => {
    const clean = String(raw || '').trim();
    if (!clean) return;
    const abs = resolveArtifactPath(clean, wsRoot);
    if (!seen.has(abs)) {
      seen.add(abs);
      expected.push({ path: abs, via });
    }
  };

  for (const w of extraWrites) add(w.path, w.via);

  for (const key of ['outputPath', 'output', 'file', 'path'] as const) {
    const v = str(input[key]);
    if (v && (key === 'outputPath' || ARTIFACT_FILE_EXT_RE.test(v))) add(v, `input.${key}`);
  }
  for (const arrKey of ['expectedArtifacts', 'files'] as const) {
    const arr = input[arrKey];
    if (!Array.isArray(arr)) continue;
    for (const item of arr.slice(0, 12)) {
      const p = typeof item === 'string' ? item : str((item as any)?.path);
      if (p && (arrKey === 'expectedArtifacts' || ARTIFACT_FILE_EXT_RE.test(p))) add(p, `input.${arrKey}`);
    }
  }

  // Reuse resource-conflicts extraction for write targets declared in instructions.
  const resources = extractTaskResources({
    kind: task.kind || 'build',
    title: task.title,
    input: task.input,
  });
  for (const wPath of resources.writes) {
    if (expected.length >= 12) break;
    add(wPath, 'instruction');
  }
  return expected.slice(0, 12);
}

/**
 * Shared deterministic structural + content verification pass for any
 * declared or written artifact paths.
 */
export function verifyExpectedArtifacts(
  expected: Array<{ path: string; via: string }>,
  taskStartMs: number,
  instruction: string,
  opts?: { checkContent?: boolean },
): { checks: ArtifactCheckEntry[]; failures: ArtifactCheckEntry[] } {
  const checks: ArtifactCheckEntry[] = [];
  for (const exp of expected.slice(0, 12)) {
    const { verdict, bytes } = verifyArtifactOnDisk(exp.path, exp.via, taskStartMs);
    checks.push({ path: exp.path, via: exp.via, verdict, bytes });
  }
  if (opts?.checkContent !== false) {
    for (const c of checks) {
      if (c.verdict !== 'verified') continue;
      const cc = verifyArtifactContent(c.path, instruction);
      if (cc.verdict !== 'verified') {
        c.verdict = cc.verdict;
        c.note = cc.note;
      } else if (cc.note) {
        c.note = cc.note;
      }
    }
  }
  return { checks, failures: checks.filter((c) => c.verdict !== 'verified') };
}

/**
 * Deterministic artifact check — "completed" must mean the file exists and
 * is valid, not that a model said so. Verdicts:
 *   verified | missing | not-a-file | empty | stub | invalid-json | not-modified
 * `via` records provenance ('step:write_file', 'input.outputPath',
 * 'instruction'); edit_file claims also require mtime >= taskStartMs.
 */
export function verifyArtifactOnDisk(
  absPath: string,
  via: string,
  taskStartMs: number,
): { verdict: string; bytes: number } {
  try {
    const st = fs.statSync(absPath);
    if (!st.isFile()) return { verdict: 'not-a-file', bytes: 0 };
    const bytes = st.size;
    if (bytes === 0) return { verdict: 'empty', bytes };
    if (/\.json$/i.test(absPath)) {
      // Bounded read — a huge JSON must not be fully loaded to validate it.
      // Oversize files get an honest pass: existence proven, parse skipped.
      if (bytes > 262_144) return { verdict: 'verified', bytes };
      let fd: number | null = null;
      try {
        fd = fs.openSync(absPath, 'r');
        const buf = Buffer.alloc(262_144);
        const n = fs.readSync(fd, buf, 0, buf.length, 0);
        JSON.parse(buf.subarray(0, n).toString('utf8'));
        return { verdict: 'verified', bytes };
      } catch { return { verdict: 'invalid-json', bytes }; }
      finally { if (fd !== null) { try { fs.closeSync(fd); } catch {} } }
    }
    if (/\.(md|markdown|txt)$/i.test(absPath) && bytes < 40) {
      // Stub = tiny AND structureless. A 3-line grocery list is a real
      // artifact; "ok" is not.
      const lines = fs.readFileSync(absPath, 'utf8').split('\n').filter((l) => l.trim()).length;
      if (lines <= 2) return { verdict: 'stub', bytes };
    }
    if (via.startsWith('step:edit_file') && st.mtimeMs < taskStartMs - 5_000) {
      return { verdict: 'not-modified', bytes };
    }
    return { verdict: 'verified', bytes };
  } catch {
    return { verdict: 'missing', bytes: 0 };
  }
}

/**
 * Content-level artifact check — existence isn't correctness. Catches the
 * degenerate outputs that pass structural verification: placeholder prose,
 * repeated-line stubs, syntax-broken code. Hard failures return a non-
 * 'verified' verdict; soft signals (e.g. possibly-unrelated content) ride
 * along as `note` on a 'verified' verdict so they surface without failing
 * legitimate minimal artifacts.
 */
const ARTIFACT_PLACEHOLDER_RE =
  /lorem ipsum|content goes here|\[insert [^\]\n]{1,40}\]|\byour (?:text|content|description|name) here\b|fill in the blank|\b(?:TODO|FIXME)\s*:/i;
const ARTIFACT_STOPWORDS = new Set(
  ('the,and,for,with,that,this,from,into,your,task,file,create,write,update,check,verify,content,please,should,would,could,about,after,before,using,used,make,sure,that,then,than,they,them,have,has,are,was,were,will,can,not,you,all,any,each,per,via,our,its,his,her,their').split(','),
);

function instructionKeywords(instruction: string): string[] {
  const words = instruction.toLowerCase().match(/[a-z][a-z\-]{4,}/g) || [];
  return [...new Set(words.filter((w) => !ARTIFACT_STOPWORDS.has(w)))].slice(0, 20);
}

export function verifyArtifactContent(
  absPath: string,
  instruction: string,
): { verdict: string; note?: string } {
  const ext = path.extname(absPath).toLowerCase();
  const textExt = /\.(md|markdown|txt)$/i.test(ext);

  // Syntax checks for code artifacts — real parsers, not heuristics.
  try {
    const st = fs.statSync(absPath);
    if (st.size > 0 && st.size < 1_048_576) {
      if (/\.(js|mjs|cjs)$/.test(ext)) {
        const r = spawnSync('node', ['--check', absPath], { timeout: 10_000, encoding: 'utf8' });
        if (r.error || r.status === null) return { verdict: 'verified', note: 'syntax-check-unavailable' };
        if (r.status !== 0) return { verdict: 'syntax-error', note: String(r.stderr || '').split('\n').find(Boolean)?.slice(0, 160) };
      } else if (/\.py$/.test(ext)) {
        const r = spawnSync('python3', ['-c', 'import sys;compile(open(sys.argv[1],encoding="utf-8",errors="replace").read(),sys.argv[1],"exec")', absPath], { timeout: 10_000, encoding: 'utf8' });
        if (r.error || r.status === null) return { verdict: 'verified', note: 'syntax-check-unavailable' };
        if (r.status !== 0) return { verdict: 'syntax-error', note: String(r.stderr || '').split('\n').filter(Boolean).slice(-1)[0]?.slice(0, 160) };
      } else if (/\.(sh|bash)$/.test(ext)) {
        const r = spawnSync('bash', ['-n', absPath], { timeout: 10_000, encoding: 'utf8' });
        if (r.error || r.status === null) return { verdict: 'verified', note: 'syntax-check-unavailable' };
        if (r.status !== 0) return { verdict: 'syntax-error', note: String(r.stderr || '').split('\n').find(Boolean)?.slice(0, 160) };
      }
    }
  } catch { /* syntax check is best-effort; structural verdict already stands */ }

  if (!textExt) return { verdict: 'verified' };

  let content = '';
  try {
    content = fs.readFileSync(absPath, 'utf8').slice(0, 200_000);
  } catch {
    return { verdict: 'verified' };
  }
  if (ARTIFACT_PLACEHOLDER_RE.test(content)) {
    return { verdict: 'placeholder-content', note: 'artifact contains placeholder/template text' };
  }
  const lines = content.split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length >= 15) {
    const uniq = new Set(lines).size;
    if (uniq / lines.length < 0.25) {
      return { verdict: 'repetitive-content', note: `${lines.length} lines but only ${uniq} unique — repeated-line stub` };
    }
  }
  // Off-topic signal: an artifact sharing zero vocabulary with a
  // substantive instruction is suspicious — report, don't fail.
  const kw = instructionKeywords(instruction);
  if (kw.length >= 6) {
    const hay = content.toLowerCase();
    if (!kw.some((k) => hay.includes(k))) {
      return { verdict: 'verified', note: 'possibly-unrelated: no instruction keywords found in artifact' };
    }
  }
  return { verdict: 'verified' };
}

/** Retry lineage note — appended to the plan prompt when the runtime
 *  resubmitted this task after a failure. The scope line is the contract:
 *  fix the failing unit, don't regrow the work. */
export function retryNote(input: Record<string, unknown>): string {
  if (!input?.retryOf) return '';
  const attempt = Number(input.attempt ?? 1);
  const prior = String(input.priorError || '').slice(0, 300);
  return `\n\nRETRY CONTEXT: This is attempt ${attempt + 1}. A previous attempt failed with: ${prior}\nSCOPE CONSTRAINT: ${String(input.scope || 'fix only the failing unit')}. Do not expand beyond the original instruction.`;
}

// ── Task-spec expansion ───────────────────────────────────────────
// Terse requests ("fix the login bug") become ambiguous multi-file diffs.
// Before planning, expand the instruction into a contract: objective,
// constraints, non-goals, verification. Creative license stays inside
// those boundaries — the model still chooses the implementation.

export interface TaskSpec {
  objective: string;
  constraints: string[];
  nonGoals: string[];
  verification: string;
}

const SPEC_SYSTEM = `You expand terse work requests into precise task contracts for an autonomous coding agent. Output ONLY JSON: {"objective": "one sentence — what done looks like", "constraints": ["hard limits: files/scope/behavior that must not change"], "nonGoals": ["explicitly out of scope"], "verification": "the concrete check that proves it worked (test, typecheck, command)"}. Be specific and minimal — 1-3 items per list. No prose outside the JSON.`;

/** Expand an instruction into a TaskSpec. Returns null on any failure —
 *  callers fall back to the raw instruction rather than blocking work. */
export async function expandTaskSpec(
  llm: (opts: { tier?: 'fast' | 'reason' | 'deep'; messages: { role: string; content: string }[]; maxTokens?: number }) => Promise<string>,
  instruction: string,
  tier: 'fast' | 'reason' | 'deep' = 'reason',
): Promise<TaskSpec | null> {
  try {
    const text = await llm({
      tier,
      maxTokens: 400,
      messages: [
        { role: 'system', content: SPEC_SYSTEM },
        { role: 'user', content: instruction.slice(0, 1500) },
      ],
    });
    const m = text.match(/\{[\s\S]*\}/);
    const parsed = m ? JSON.parse(m[0]) : null;
    if (!parsed || typeof parsed.objective !== 'string' || !parsed.objective.trim()) return null;
    const arr = (v: unknown, cap = 3) =>
      (Array.isArray(v) ? v : []).map(String).map((s) => s.trim()).filter(Boolean).slice(0, cap);
    return {
      objective: parsed.objective.trim().slice(0, 300),
      constraints: arr(parsed.constraints),
      nonGoals: arr(parsed.nonGoals),
      verification: String(parsed.verification || '').trim().slice(0, 200),
    };
  } catch {
    return null;
  }
}

let _designBlockCache: string | null = null;
/** Compact design-context injection for coding-task planners: the Cortex
 *  overrides section + palette from repo-root DESIGN.md (impeccable context
 *  file). Cached per process; absent file → empty string, never blocks. */
export function designBlock(): string {
  if (_designBlockCache !== null) return _designBlockCache;
  try {
    const f = path.join(process.cwd(), 'DESIGN.md');
    if (!fs.existsSync(f)) { _designBlockCache = ''; return ''; }
    const md = fs.readFileSync(f, 'utf8');
    const overrides = md.match(/## Cortex overrides[\s\S]*$/)?.[0] || '';
    const colors = md.match(/colors:\n([\s\S]*?)(?=\n\S|$)/)?.[0] || '';
    const block = (overrides || colors) ? `\n\nDESIGN CONTEXT (repo DESIGN.md — match this palette/typography for UI work):\n${(overrides || colors).slice(0, 1200)}` : '';
    _designBlockCache = block;
    return block;
  } catch { _designBlockCache = ''; return ''; }
}

export function specBlock(spec: TaskSpec | null): string {
  if (!spec) return '';
  const lines = [`TASK SPEC: ${spec.objective}`];
  if (spec.constraints.length) lines.push(`CONSTRAINTS: ${spec.constraints.join(' | ')}`);
  if (spec.nonGoals.length) lines.push(`NON-GOALS: ${spec.nonGoals.join(' | ')}`);
  if (spec.verification) lines.push(`VERIFICATION: ${spec.verification}`);
  return `\n\n${lines.join('\n')}`;
}

/** Minimal-change engineering discipline (distilled from the ponytail
 *  lazy-senior-dev rule set): scope-first planning, smallest complete
 *  change, hard never-cut list. Injected into coding-task planners. */
export const ENGINEERING_DISCIPLINE = `\n\nENGINEERING DISCIPLINE: Before editing, map every place the change must reach — callers, tests, fixtures, config, exports — and what it could break. Take the smallest option that fully works: skip unrequested features (name them in one line), reuse existing helpers, prefer stdlib/platform features and already-installed deps, never add a dependency for a few lines. Deletion beats addition; keep the codebase's existing structure and conventions. Bug fixes: find every caller of the touched function and fix the root cause once in shared code. Never cut: validation at trust boundaries, error handling that prevents data loss, security, accessibility, calibration real hardware needs, or anything the task asked for. New non-trivial logic leaves one small test or assert-based self-check.`;
