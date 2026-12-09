/**
 * resource-conflicts — real-time conflict detection for parallel tasks.
 *
 * Cortex's round-2 wish: two agents proposing overlapping actions
 * simultaneously (same file, same event, same resource) with no
 * awareness of each other — race conditions and confused outcomes.
 *
 * Model: every task declares a resource footprint extracted
 * deterministically from its inputs — write targets (outputPath, path,
 * file, files, instruction-declared outputs) vs read sources (files on
 * review/research kinds). Conflict rules:
 *   write ∩ write (same resource)  → HARD: second task holds in queue
 *   write ∩ read                   → SOFT: both run, advisory injected
 *   read ∩ read                    → none
 * Detection runs at pump time against live running tasks; soft
 * conflicts are stamped on the task and injected into LLM context.
 */

import path from 'node:path';

export interface TaskResources {
  writes: Set<string>;
  reads: Set<string>;
}

const ARTIFACT_EXT = '(?:md|markdown|txt|json|ya?ml|ts|tsx|js|jsx|py|sh|csv|html)';
const DECLARE_RE = new RegExp(
  `\\b(?:write|create|save|produce|generate|output|deliver|update|modify|append|edit)\\b[^.\\n]{0,100}?((?:~?\\/)?(?:[\\w.\\-]+\\/)*[\\w.\\-]+\\.${ARTIFACT_EXT})\\b`,
  'gi',
);

/** Kinds whose `files`/`paths` inputs are sources to inspect, not targets. */
const READ_SOURCE_KINDS = new Set(['review', 'query', 'research', 'audit', 'verify']);

function norm(p: string, ws = ''): string {
  const s = String(p || '').trim();
  if (!s) return '';
  const expanded = s.startsWith('~/') ? path.join(process.env.HOME || '', s.slice(2)) : s;
  // Uniform absolute keys: relative paths resolve against the task's
  // declared workspace (falling back to cwd) so "SAME.md" and
  // "/repo/SAME.md" collide correctly when they mean the same file.
  return path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(ws || process.cwd(), expanded);
}

/** Deterministic resource footprint for a task. Cheap — string ops only,
 *  runs at pump time on the hot path, so it must never throw. */
export function extractTaskResources(task: {
  kind?: string;
  title?: string;
  input?: Record<string, unknown>;
}): TaskResources {
  const res: TaskResources = { writes: new Set(), reads: new Set() };
  try {
    const input = (task.input || {}) as Record<string, unknown>;
    const kind = String(task.kind || '');
    const instruction = String(input.instruction || input.query || task.title || '');
    const ws = typeof input.workspace === 'string' ? input.workspace : '';
    const key = (p: string) => norm(p, ws);

    // Structured write targets.
    for (const field of ['outputPath', 'output', 'file', 'path'] as const) {
      const v = input[field];
      if (typeof v === 'string' && /\.[a-z0-9]{1,8}$/i.test(v)) {
        const k = key(v);
        if (k) res.writes.add(k);
      }
    }
    // `files` is ambiguous: doc tasks treat it as deliverables, review
    // kinds treat it as sources. Kind decides.
    if (Array.isArray(input.files)) {
      const isReadKind = READ_SOURCE_KINDS.has(kind);
      for (const f of input.files.map(String).slice(0, 10)) {
        const k = key(f);
        if (k) (isReadKind ? res.reads : res.writes).add(k);
      }
    }
    // Instruction-declared outputs: write-verb near a filename = a
    // promised artifact, same contract builderWorker enforces.
    DECLARE_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    let declared = 0;
    while ((m = DECLARE_RE.exec(instruction)) !== null && declared < 8) {
      const k = key(m[1]);
      if (k) { res.writes.add(k); declared++; }
    }
    // Read sources explicitly named for inspection (non-write kinds).
    if (READ_SOURCE_KINDS.has(kind)) {
      const named = instruction.match(/(?:\/Users\/[^\s"'`,)]+|[\w.\-/]+\.(?:md|txt|markdown|pdf|docx))\b/g) || [];
      for (const f of named.slice(0, 10)) {
        const k = key(f);
        if (k) res.reads.add(k);
      }
    }
  } catch { /* extraction is advisory — empty footprint on any error */ }
  return res;
}

export interface TaskConflict {
  taskId: string;
  agentId: string;
  kind: string;
  hard: boolean;
  shared: string[];
}

/** Compare two resource footprints. Hard = write∩write overlap. */
export function resourcesConflict(a: TaskResources, b: TaskResources): { hard: boolean; shared: string[] } {
  const shared: string[] = [];
  let hard = false;
  for (const w of a.writes) {
    if (b.writes.has(w)) { hard = true; shared.push(`w:${w}`); }
    else if (b.reads.has(w)) shared.push(`w/r:${w}`);
  }
  for (const r of a.reads) {
    if (b.writes.has(r)) shared.push(`r/w:${r}`);
  }
  return { hard, shared };
}

/** Find conflicts between a candidate task and all running tasks.
 *  `running` entries: {id, agentId, kind, resources}. */
export function findTaskConflicts(
  candidate: { id?: string; agentId?: string; kind?: string; title?: string; input?: Record<string, unknown> },
  running: { id: string; agentId: string; kind: string; resources: TaskResources }[],
): TaskConflict[] {
  const cand = extractTaskResources(candidate);
  const out: TaskConflict[] = [];
  for (const r of running) {
    if (candidate.id && r.id === candidate.id) continue;
    const { hard, shared } = resourcesConflict(cand, r.resources);
    if (shared.length) {
      out.push({ taskId: r.id, agentId: r.agentId, kind: r.kind, hard, shared: shared.slice(0, 6) });
    }
  }
  return out;
}

/** Prompt block injected into a task's first LLM call when soft
 *  conflicts exist — awareness without blocking. */
export function conflictAdvisoryBlock(conflicts: TaskConflict[]): string {
  if (!conflicts.length) return '';
  const lines = conflicts.slice(0, 4).map((c) =>
    `- ${c.agentId}/${c.kind} (${c.taskId.slice(-6)}): ${c.shared.join(', ')}`);
  return `LIVE CONFLICTS — sibling tasks currently touching the same resources:\n${lines.join('\n')}\nCoordinate: read before write, prefer disjoint paths, and flag overlap in your result rather than silently colliding.`;
}
