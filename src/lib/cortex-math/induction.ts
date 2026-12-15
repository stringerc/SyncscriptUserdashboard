/**
 * induction.ts — L6 runtime: MDL skill induction over the task archive.
 *
 * Clusters completed-task outcomes by Normalized Compression Distance
 * (mdl.ts) and derives candidate "skills" — recurring structural
 * patterns in what she actually does. A cluster only becomes a skill
 * candidate if naming its shared token signature compresses the member
 * outcomes (positive bitsSaved) — learning is measured in bits, not
 * narrative. Results persist to .cortex-runtime/mdl-skills.json and
 * feed learnedContext + the morning surface.
 */
import fs from 'node:fs';
import path from 'node:path';
import { clusterByNCD, compressedSize } from './mdl';

const IS_NODE = typeof process !== 'undefined' && !!process?.versions?.node;
const RUNTIME = () => process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime');
const OUT = () => path.join(RUNTIME(), 'mdl-skills.json');

const MAX_ITEMS = 140;          // NCD is O(n²) compressions — cap honestly
const MIN_CLUSTER = 3;
const THRESHOLD = 0.62;

interface ArchiveRec { kind?: string; title?: string; status?: string; agentId?: string; error?: string }

function readArchiveTail(n = 600): ArchiveRec[] {
  try {
    const file = path.join(RUNTIME(), 'task-archive.jsonl');
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-n);
    return lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) as ArchiveRec[];
  } catch { return []; }
}

const STOP = new Set(['the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'is', 'for', 'on', 'with', 'task', 'cortex', 'agent', 'run', 'new']);

function outcomeText(r: ArchiveRec): string {
  return `${r.agentId || '?'}:${r.kind || '?'}:${String(r.title || '').slice(0, 100)}`;
}

/** Shared token signature of a cluster — the candidate skill's "name". */
function clusterSignature(members: string[]): string {
  const counts = new Map<string, number>();
  for (const m of members) {
    for (const t of m.toLowerCase().replace(/[^a-z0-9_]+/g, ' ').split(' ')) {
      if (t.length > 3 && !STOP.has(t)) counts.set(t, (counts.get(t) || 0) + 1);
    }
  }
  const need = Math.max(2, Math.ceil(members.length * 0.5));
  return [...counts.entries()]
    .filter(([, c]) => c >= need)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([t]) => t)
    .join(' ');
}

export interface InducedPattern {
  signature: string;
  members: number;
  bitsSaved: number;
  perOutcome: number;
  sample: string;
}

export interface InductionResult {
  computedAt: number;
  outcomes: number;
  clusters: number;
  patterns: InducedPattern[];
  skipped?: string;
}

/** Run one induction pass over the task archive. Safe to call from the
 *  dream cycle — bounded comparisons, never throws. */
export function induceSkillPatterns(): InductionResult {
  const now = Date.now();
  if (!IS_NODE) return { computedAt: now, outcomes: 0, clusters: 0, patterns: [], skipped: 'non-node' };

  const archive = readArchiveTail(600)
    .filter((r) => r.status === 'completed' && r.title)
    .slice(-MAX_ITEMS);
  if (archive.length < MIN_CLUSTER * 2) {
    return { computedAt: now, outcomes: archive.length, clusters: 0, patterns: [], skipped: 'insufficient outcomes' };
  }

  const items = archive.map(outcomeText);
  const clusters = clusterByNCD(items, THRESHOLD);
  const patterns: InducedPattern[] = [];

  for (const cl of clusters) {
    if (cl.length < MIN_CLUSTER) continue;
    const members = cl.map((i) => items[i]);
    const signature = clusterSignature(members);
    if (!signature) continue;
    // Two-part MDL: cost of the skill + compressed residuals (members
    // with the signature's explained tokens removed) vs raw members.
    // Positive bitsSaved = the pattern is real compression, not a label.
    const sigTokens = new Set(signature.split(' '));
    const residuals = members.map((m) =>
      m.toLowerCase().replace(/[^a-z0-9_]+/g, ' ').split(' ')
        .filter((t) => !sigTokens.has(t)).join(' '));
    const without = compressedSize(members.join('\n---\n'));
    const withSkill = compressedSize(signature) + compressedSize(residuals.join('\n---\n'));
    const bitsSaved = (without - withSkill) / Math.LN2;
    if (bitsSaved <= 0) continue;
    patterns.push({
      signature,
      members: cl.length,
      bitsSaved: Math.round(bitsSaved),
      perOutcome: Math.round((bitsSaved / cl.length) * 10) / 10,
      sample: members[0].slice(0, 100),
    });
  }

  patterns.sort((a, b) => b.bitsSaved - a.bitsSaved);
  const top = patterns.slice(0, 12);

  try {
    fs.mkdirSync(RUNTIME(), { recursive: true });
    fs.writeFileSync(OUT(), JSON.stringify({ computedAt: now, outcomes: items.length, clusters: clusters.length, patterns: top }, null, 1) + '\n');
  } catch {}

  return { computedAt: now, outcomes: items.length, clusters: clusters.length, patterns: top };
}

/** Compact digest for learnedContext / morning surfaces. */
export function mdlSkillsDigest(): string | null {
  try {
    const d = JSON.parse(fs.readFileSync(OUT(), 'utf8'));
    if (!d?.patterns?.length) return null;
    const lines = d.patterns.slice(0, 4).map((p: InducedPattern) =>
      `- [${p.members}×, ${p.bitsSaved} bits] ${p.signature}`);
    return `MDL-INDUCED SKILL PATTERNS (compression-verified over task archive):\n${lines.join('\n')}`;
  } catch { return null; }
}

/** Pairwise NCD sanity export for tests/diagnostics. */
export { ncd } from './mdl';
