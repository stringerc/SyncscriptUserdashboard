/**
 * workers-shared — helpers shared by the worker modules split out of
 * workers.ts (ELITE_AUDIT_2026-12 Phase 3 god-file split): per-agent JSONL
 * memory journal + ISO-week key. Extracted verbatim.
 */
import fs from 'node:fs';
import path from 'node:path';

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
      try {
        JSON.parse(fs.readFileSync(absPath, 'utf8').slice(0, 262_144));
        return { verdict: 'verified', bytes };
      } catch { return { verdict: 'invalid-json', bytes }; }
    }
    if (/\.(md|markdown|txt)$/i.test(absPath) && bytes < 40) return { verdict: 'stub', bytes };
    if (via.startsWith('step:edit_file') && st.mtimeMs < taskStartMs - 5_000) {
      return { verdict: 'not-modified', bytes };
    }
    return { verdict: 'verified', bytes };
  } catch {
    return { verdict: 'missing', bytes: 0 };
  }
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
