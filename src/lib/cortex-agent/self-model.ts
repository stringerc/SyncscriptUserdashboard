/**
 * self-model.ts — Cortex's own runtime identity, measured not remembered.
 *
 * The agent loop records which provider/model actually served each turn;
 * system_vitals exposes it so "what am I running on" is a tool call, not a
 * guess. Persisted to .cortex-runtime/self-model.json so the last known
 * identity survives restarts (with its timestamp — staleness is visible).
 */
import fs from 'node:fs';
import path from 'node:path';

const IS_NODE = typeof window === 'undefined' && typeof process !== 'undefined' && !!process?.versions?.node;
const STATE_FILE = () => path.resolve(process.cwd(), '.cortex-runtime', 'self-model.json');

export interface SelfModelInfo {
  provider: string;
  model: string;
  protocol?: string;
  at: number;
  turns: number;
}

let mem: SelfModelInfo | null = null;
let lastWrite = 0;

function load(): SelfModelInfo | null {
  if (mem) return mem;
  if (!IS_NODE) return null;
  try {
    const j = JSON.parse(fs.readFileSync(STATE_FILE(), 'utf8'));
    if (j && typeof j.provider === 'string' && typeof j.model === 'string' && typeof j.at === 'number') {
      mem = { provider: j.provider, model: j.model, protocol: j.protocol, at: j.at, turns: Number(j.turns) || 0 };
    }
  } catch { /* first run or unreadable — honest null */ }
  return mem;
}

export function recordSelfModel(provider: string, model: string, protocol?: string): void {
  if (!provider || !model) return;
  const prev = load();
  mem = {
    provider, model, protocol,
    at: Date.now(),
    turns: (prev?.turns || 0) + 1,
  };
  if (!IS_NODE) return;
  // Throttle disk writes — provider calls can be frequent; 5s granularity
  // is plenty for an introspection readout.
  if (Date.now() - lastWrite < 5_000) return;
  lastWrite = Date.now();
  try {
    fs.mkdirSync(path.dirname(STATE_FILE()), { recursive: true });
    fs.writeFileSync(STATE_FILE(), JSON.stringify(mem));
  } catch { /* observability must never break a turn */ }
}

export function getSelfModel(): (SelfModelInfo & { ageMs: number }) | null {
  const m = load();
  return m ? { ...m, ageMs: Date.now() - m.at } : null;
}
