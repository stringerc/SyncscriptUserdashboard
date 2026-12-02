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
