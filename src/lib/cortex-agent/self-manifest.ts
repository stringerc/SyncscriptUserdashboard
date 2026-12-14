/**
 * self-manifest.ts — versioned self-model with diffing.
 *
 * self-state answers "what am I right now"; this module answers "what
 * changed". Each snapshot captures the measurable identity of a Cortex
 * process generation: serving model, architecture census, learned-skill
 * count, capability coverage, fleet health, calibration, SLOs, and the
 * size of her learned-effects table (the bandit "weights" analog).
 *
 * Snapshots append to .cortex-runtime/self-manifest.jsonl when a tracked
 * field changes or 30min elapse — an event-sourced self-history. The
 * diff exposes field-level transitions (commit moved, provider swapped,
 * skills acquired, calibration bucket shifted) so "my architecture
 * changed" is a queryable fact, not a feeling.
 */
import fs from 'node:fs';
import path from 'node:path';
import childProcess from 'node:child_process';
import { getSelfModel } from './self-model';
import { getSelfToolCount } from './self-state';

const IS_NODE = typeof window === 'undefined' && typeof process !== 'undefined' && !!process?.versions?.node;
const MANIFEST_FILE = () => process.env.CORTEX_SELF_MANIFEST_FILE || path.join(process.cwd(), '.cortex-runtime', 'self-manifest.jsonl');
const MAX_SNAPSHOTS = 400;
const MIN_INTERVAL_MS = 60_000;      // at most one append-check per minute
const FORCE_INTERVAL_MS = 30 * 60_000; // heartbeat snapshot even if unchanged

export interface SelfManifestSnapshot {
  ts: number;
  commit: string | null;
  provider: string | null;
  model: string | null;
  protocol: string | null;
  turnsServed: number | null;
  toolCount: number | null;
  agentModules: number;
  fleetModules: number;
  learnedSkills: number;
  capabilitiesCovered: number | null;
  fleetHealthy: number | null;
  fleetTotal: number | null;
  calibrationRate: number | null;
  sloPassing: number | null;
  sloTotal: number | null;
  learnedActions: number | null; // bandit effect-table size — the "weights" analog
}

function readJson<T>(file: string): T | null {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; } catch { return null; }
}
function countDirEntries(dir: string): number {
  try { return fs.readdirSync(dir).filter((f) => !f.startsWith('.')).length; } catch { return 0; }
}
function countTsFiles(dir: string): number {
  try { return fs.readdirSync(dir).filter((f) => f.endsWith('.ts')).length; } catch { return 0; }
}



const shaCache: { at: number; value: string | null } = { at: 0, value: null };
function gitSha(): string | null {
  if (!IS_NODE) return null;
  if (Date.now() - shaCache.at < 60_000) return shaCache.value;
  try {
    shaCache.value = childProcess.execSync('git rev-parse --short HEAD', { cwd: process.cwd(), timeout: 3000 }).toString().trim() || null;
  } catch { shaCache.value = null; }
  shaCache.at = Date.now();
  return shaCache.value;
}

function latestCapabilityCoverage(): number | null {
  try {
    const file = path.join(process.cwd(), '.cortex-runtime', 'capability-map.jsonl');
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    const last = JSON.parse(lines[lines.length - 1]);
    return typeof last?.summary?.covered === 'number' ? last.summary.covered : null;
  } catch { return null; }
}

function learnedActionCount(): number | null {
  const j = readJson<{ effects?: Record<string, unknown> }>(path.join(process.cwd(), '.cortex-runtime', 'dynamics-learned.json'));
  return j?.effects ? Object.keys(j.effects).length : null;
}

/** Build a snapshot from live state. Null fields mean "not measured". */
export function buildSelfManifest(): SelfManifestSnapshot | null {
  if (!IS_NODE) return null;
  const m = getSelfModel();
  const reg = readJson<{ models?: { status?: string }[] }>(path.join(process.cwd(), '.cortex-runtime', 'model-registry.json'));
  const rep = readJson<{ slos?: { pass?: boolean }[] }>(path.join(process.cwd(), '.cortex-runtime', 'resilience-report.json'));
  const calFile = process.env.CORTEX_EPISTEMIC_AUDIT_FILE || path.join(process.cwd(), '.cortex-runtime', 'epistemic-audit.jsonl');
  let calRate: number | null = null;
  try {
    const lines = fs.readFileSync(calFile, 'utf8').trim().split('\n').filter(Boolean).slice(-400);
    const scored = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter((r): r is any => r && (r.clean === true || r.clean === false || r.verdict === 'clean' || r.verdict === 'flagged'));
    if (scored.length) {
      const clean = scored.filter((r) => r.clean === true || r.verdict === 'clean').length;
      calRate = Math.round((clean / scored.length) * 1000) / 1000;
    }
  } catch {}
  return {
    ts: Date.now(),
    commit: gitSha(),
    provider: m?.provider ?? null,
    model: m?.model ?? null,
    protocol: m?.protocol ?? null,
    turnsServed: m?.turns ?? null,
    toolCount: getSelfToolCount(),
    agentModules: countTsFiles(path.join(process.cwd(), 'src', 'lib', 'cortex-agent')),
    fleetModules: countTsFiles(path.join(process.cwd(), 'src', 'lib', 'cortex-agents')),
    learnedSkills: countDirEntries(path.join(process.cwd(), '.cortex-runtime', 'learned-skills')),
    capabilitiesCovered: latestCapabilityCoverage(),
    fleetHealthy: reg?.models ? reg.models.filter((x) => x.status === 'healthy').length : null,
    fleetTotal: reg?.models?.length ?? null,
    calibrationRate: calRate,
    sloPassing: rep?.slos ? rep.slos.filter((s) => s.pass === true).length : null,
    sloTotal: rep?.slos?.length ?? null,
    learnedActions: learnedActionCount(),
  };
}

// Fields whose change constitutes an architecture/identity event.
const TRACKED_FIELDS = [
  'commit', 'provider', 'model', 'toolCount', 'agentModules', 'fleetModules',
  'learnedSkills', 'capabilitiesCovered', 'fleetHealthy', 'fleetTotal',
  'sloPassing', 'sloTotal', 'learnedActions',
] as const;

let lastCheckAt = 0;
let lastSnapshot: SelfManifestSnapshot | null = null;

function readSnapshots(): SelfManifestSnapshot[] {
  try {
    return fs.readFileSync(MANIFEST_FILE(), 'utf8').trim().split('\n').filter(Boolean)
      .map((l) => { try { return JSON.parse(l) as SelfManifestSnapshot; } catch { return null; } })
      .filter((s): s is SelfManifestSnapshot => !!s);
  } catch { return []; }
}

function appendSnapshot(s: SelfManifestSnapshot): void {
  try {
    fs.mkdirSync(path.dirname(MANIFEST_FILE()), { recursive: true });
    fs.appendFileSync(MANIFEST_FILE(), JSON.stringify(s) + '\n', 'utf8');
    const all = readSnapshots();
    if (all.length > MAX_SNAPSHOTS) {
      fs.writeFileSync(MANIFEST_FILE(), all.slice(-MAX_SNAPSHOTS).map((x) => JSON.stringify(x)).join('\n') + '\n', 'utf8');
    }
  } catch { /* observability never breaks a turn */ }
}

/**
 * Lazily maintain the manifest: called from getSelfState (which vitals and
 * the prompt digest already hit). Appends a snapshot when a tracked field
 * changed or the heartbeat interval elapsed — throttled to one check/min.
 */
export function maintainSelfManifest(): SelfManifestSnapshot | null {
  if (!IS_NODE) return null;
  const now = Date.now();
  if (now - lastCheckAt < MIN_INTERVAL_MS) return lastSnapshot;
  lastCheckAt = now;
  const snap = buildSelfManifest();
  if (!snap) return null;
  const prev = lastSnapshot ?? readSnapshots().at(-1) ?? null;
  const changed = !prev || TRACKED_FIELDS.some((f) => prev[f] !== snap[f]);
  const heartbeat = !prev || now - prev.ts > FORCE_INTERVAL_MS;
  if (changed || heartbeat) appendSnapshot(snap);
  lastSnapshot = snap;
  return snap;
}

export interface SelfManifestDiff {
  snapshots: number;
  lastSnapshotAt: string | null;
  changes: Array<{ field: string; from: unknown; to: unknown }>;
  ageMin: number | null;
}

/** Diff the two most recent snapshots — "what changed in me". */
export function selfManifestDiff(): SelfManifestDiff | null {
  if (!IS_NODE) return null;
  const snaps = readSnapshots();
  if (!snaps.length) return { snapshots: 0, lastSnapshotAt: null, changes: [], ageMin: null };
  const latest = snaps[snaps.length - 1];
  const prev = snaps.length > 1 ? snaps[snaps.length - 2] : null;
  const changes = prev
    ? TRACKED_FIELDS.filter((f) => prev[f] !== latest[f]).map((f) => ({ field: f, from: prev[f], to: latest[f] }))
    : [];
  return {
    snapshots: snaps.length,
    lastSnapshotAt: new Date(latest.ts).toISOString(),
    changes,
    ageMin: Math.round((Date.now() - latest.ts) / 60_000),
  };
}
