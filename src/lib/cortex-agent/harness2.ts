/**
 * Cortex Harness2 Engine — TypeScript adaptation of google-research/harness2
 * ("Recursive Agent Harnessing for an Open World", arXiv:2610.14224).
 *
 * Exposes the 8 editable harness layers around frozen LLMs:
 *   1. systemPrompt  (context construction — core behavior & persona)
 *   2. guardrails    (context construction — safety, verification & honesty rules)
 *   3. memory        (context construction — durable concise always-on facts)
 *   4. skills        (context construction — triggered multi-step playbooks)
 *   5. toolGuidance  (tool interface — how tools & retries are orchestrated)
 *   6. scripts       (tool interface — deterministic helper commands/scripts)
 *   7. subagents     (orchestration — specialized delegated worker briefs)
 *   8. plugins       (middleware — lifecycle hooks, telemetry & guards)
 *
 * Implements dual recursion while keeping model weights and core source files untouched:
 *   - Task-level Propose–Probe–Compose (parallel breadth & sequential depth)
 *     splitting proposers into INV (procedure/tool use) and DOM (practitioner knowledge),
 *     probing candidate harnesses on real executions (Contrastive or Lean/Z3 oracle),
 *     composing via AGG, and selecting via seeded anonymized permutation or binary oracle.
 *   - Harnessing-level Improvement Library persisted per domain under
 *     .cortex-runtime/harness2/library/<domain>/ with INDEX.md + EXPERIENCE.md
 *     and anti-verdict-leakage sanitization.
 *
 * Browser-safe: uses IS_NODE + process.getBuiltinModule with ZERO static node:* imports.
 */

const IS_NODE = typeof window === 'undefined' && typeof process !== 'undefined' && !!process?.versions?.node;
const _getBuiltin = IS_NODE ? (process as { getBuiltinModule?: (m: string) => any }).getBuiltinModule?.bind(process) : undefined;
function getFs(): typeof import('node:fs/promises') | null {
  if (!IS_NODE || !_getBuiltin) return null;
  try { return _getBuiltin('node:fs/promises') ?? _getBuiltin('fs/promises') ?? null; } catch { return null; }
}
function getPath(): typeof import('node:path') | null {
  if (!IS_NODE || !_getBuiltin) return null;
  try { return _getBuiltin('node:path') ?? _getBuiltin('path') ?? null; } catch { return null; }
}
function getCrypto(): typeof import('node:crypto') | null {
  if (!IS_NODE || !_getBuiltin) return null;
  try { return _getBuiltin('node:crypto') ?? _getBuiltin('crypto') ?? null; } catch { return null; }
}

// ---------------------------------------------------------------------------
// 8-Component Surface & Schema
// ---------------------------------------------------------------------------

export const HARNESS_COMPONENT_NAMES = [
  'systemPrompt',
  'guardrails',
  'memory',
  'skills',
  'toolGuidance',
  'scripts',
  'subagents',
  'plugins',
] as const;

export type HarnessComponentName = (typeof HARNESS_COMPONENT_NAMES)[number];

export interface HarnessSurfaceComponentSpec {
  name: HarnessComponentName;
  group: 'context' | 'tool_interface' | 'orchestration' | 'middleware';
  kind: 'text' | 'map';
  maxChars: number;
  description: string;
}

export const HARNESS_SURFACE_SPEC: Record<HarnessComponentName, HarnessSurfaceComponentSpec> = {
  systemPrompt: {
    name: 'systemPrompt',
    group: 'context',
    kind: 'text',
    maxChars: 12000,
    description: 'Core operating identity, planning cadence, and objective framing.',
  },
  guardrails: {
    name: 'guardrails',
    group: 'context',
    kind: 'text',
    maxChars: 8000,
    description: 'Verification gates, stop conditions, honesty invariants, and anti-hallucination rules.',
  },
  memory: {
    name: 'memory',
    group: 'context',
    kind: 'text',
    maxChars: 6000,
    description: 'Short, universal always-on facts applicable across every task in this domain.',
  },
  skills: {
    name: 'skills',
    group: 'context',
    kind: 'map',
    maxChars: 24000,
    description: 'On-demand triggered procedures & practitioner playbooks keyed by skill name.',
  },
  toolGuidance: {
    name: 'toolGuidance',
    group: 'tool_interface',
    kind: 'text',
    maxChars: 8000,
    description: 'Tool selection rules, bounded retry policies, and error-class fallbacks.',
  },
  scripts: {
    name: 'scripts',
    group: 'tool_interface',
    kind: 'map',
    maxChars: 24000,
    description: 'Deterministic extraction, checking, or symbolic/SMT helper scripts.',
  },
  subagents: {
    name: 'subagents',
    group: 'orchestration',
    kind: 'map',
    maxChars: 16000,
    description: 'Specialized subagent roles, delegation contracts, and handoff criteria.',
  },
  plugins: {
    name: 'plugins',
    group: 'middleware',
    kind: 'map',
    maxChars: 16000,
    description: 'Loop hooks/middleware rules (pre-tool checks, post-write validation, telemetry).',
  },
};

export interface HarnessTree {
  id: string;
  version: number;
  domain: string;
  updatedAt: string;
  systemPrompt: string;
  guardrails: string;
  memory: string;
  toolGuidance: string;
  subagents: Record<string, string>;
  skills: Record<string, string>;
  scripts: Record<string, string>;
  plugins: Record<string, string>;
}

export interface HarnessPatch {
  systemPrompt?: string;
  guardrails?: string;
  memory?: string;
  toolGuidance?: string;
  subagents?: Record<string, string | null>;
  skills?: Record<string, string | null>;
  scripts?: Record<string, string | null>;
  plugins?: Record<string, string | null>;
  notes?: string;
}

export interface HarnessDiffSummary {
  changedComponents: HarnessComponentName[];
  addedKeys: string[];
  modifiedKeys: string[];
  removedKeys: string[];
  totalChanged: number;
}

export interface HarnessRollout {
  label: string;
  dim: 'BASE' | 'INV' | 'DOM' | 'AGG';
  ok: boolean;
  delivered: boolean;
  output: string;
  trajectory: string;
  durationMs: number;
  oracleScore?: number; // [0..1] when binary/numeric oracle evaluates the rollout
  oraclePassed?: boolean;
  oracleDetail?: Record<string, any>;
  error?: string;
}

export interface HarnessStage {
  label: string;
  dim: 'INV' | 'DOM' | 'AGG';
  patch: HarnessPatch;
  tree: HarnessTree;
  keptBase: boolean;
  fellBack: boolean;
  notes: string;
  attempts: number;
  error?: string;
}

export interface HarnessExperience {
  cue: string;
  lesson: string;
  evidence: string;
  confidence: 'high' | 'medium' | 'low';
  editsSummary: string;
}

export interface LibraryEntry {
  id: string;
  taskId: string;
  domain: string;
  runId: string;
  adoptedLabel: string;
  adoptedAt: string;
  why: string;
  changedComponents: HarnessComponentName[];
  experience: HarnessExperience;
  harness: HarnessTree;
}

export interface PpcRunRecord {
  runId: string;
  taskId: string;
  domain: string;
  mode: 'parallel' | 'sequential';
  k: number;
  oracle: 'contrastive' | 'lean4' | 'z3' | 'custom';
  ok: boolean;
  chosenLabel: string;
  chosenId: string;
  chosenIsBase: boolean;
  adopted: boolean;
  adoptionReason: string;
  basePassRate: number;
  chosenOracleScore?: number;
  similarity: { meanJaccard: number; minJaccard: number; pairCount: number };
  stages: Array<{
    label: string;
    dim: string;
    keptBase: boolean;
    fellBack: boolean;
    changedComponents: HarnessComponentName[];
    notes: string;
    error?: string;
  }>;
  rollouts: Array<{
    label: string;
    dim: string;
    ok: boolean;
    delivered: boolean;
    oraclePassed?: boolean;
    oracleScore?: number;
    durationMs: number;
    error?: string;
  }>;
  experience?: HarnessExperience;
  appliedToActive: boolean;
  durationMs: number;
  createdAt: string;
}

export interface Harness2Status {
  available: boolean;
  stateDir: string;
  activeHarnessVersion: number;
  activeDomains: string[];
  libraryCount: number;
  libraryByDomain: Record<string, number>;
  recentRunsCount: number;
  lastRun?: PpcRunRecord;
  components: readonly HarnessComponentName[];
}

export type Harness2LlmCompleteFn = (
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
  maxTokens?: number,
) => Promise<string>;

export type Harness2ProbeExecutor = (args: {
  task: string;
  domain: string;
  label: string;
  dim: 'BASE' | 'INV' | 'DOM' | 'AGG';
  harness: HarnessTree;
  complete: Harness2LlmCompleteFn;
}) => Promise<Omit<HarnessRollout, 'label' | 'dim' | 'durationMs'> & { durationMs?: number }>;

export interface RunHarness2PPCOptions {
  task: string;
  taskId?: string;
  domain?: string;
  mode?: 'parallel' | 'sequential';
  k?: number;
  oracle?: 'contrastive' | 'lean4' | 'z3' | 'custom';
  tier?: 'fast' | 'reason' | 'deep';
  baseHarness?: HarnessTree;
  adoptIntoLibrary?: boolean;
  applyWinnerToActive?: boolean;
  syncSkillsToCortex?: boolean;
  leanStatement?: string;
  leanImports?: string[];
  z3Smtlib?: string;
  overrideStateDir?: string;
  complete?: Harness2LlmCompleteFn;
  executor?: Harness2ProbeExecutor;
}

// ---------------------------------------------------------------------------
// Paths & Browser-Safe FS Helpers
// ---------------------------------------------------------------------------

export function getHarness2StateDir(overrideStateDir?: string): string {
  const path = getPath();
  if (!IS_NODE || !path) return '.cortex-runtime/harness2';
  if (overrideStateDir && overrideStateDir.trim()) return overrideStateDir.trim();
  return path.join(process.cwd(), '.cortex-runtime', 'harness2');
}

function sanitizeDomainSlug(domain: string): string {
  return String(domain || 'general')
    .trim()
    .toLowerCase()
    .replace(/\s*[/\\]\s*/g, '__')
    .replace(/[^a-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'general';
}

function sanitizeTaskSlug(id: string): string {
  return String(id || 'task')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64) || 'task';
}

function hashText(text: string): string {
  const crypto = getCrypto();
  if (crypto) return crypto.createHash('sha1').update(text).digest('hex');
  // Deterministic non-node fallback FNV-1a
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

// ---------------------------------------------------------------------------
// Default Seed Harness & Anti-Leakage Guard
// ---------------------------------------------------------------------------

const LEAKY_VERDICT_PATTERNS: RegExp[] = [
  /\b(ALL[_\s-]?PASS|GRADER[_\s-]?VERDICT|HIDDEN[_\s-]?RUBRIC|ANSWER[_\s-]?KEY)\b/gi,
  /\bn_passed\s*[:=]\s*\d+\s*\/\s*\d+/gi,
];

/**
 * Strips any leaked grader/benchmark rubric verdicts before persisting into the
 * Improvement Library (mirrors harness2/core/context.py assert_tree_has_no_grader_verdicts).
 */
export function sanitizeNoGraderVerdicts(text: string): { clean: string; redacted: boolean } {
  let out = String(text || '');
  let redacted = false;
  for (const rx of LEAKY_VERDICT_PATTERNS) {
    if (rx.test(out)) {
      redacted = true;
      out = out.replace(rx, '[REDACTED_VERDICT_MARKER]');
    }
  }
  return { clean: out, redacted };
}

export function createDefaultHarnessTree(domain = 'general'): HarnessTree {
  const d = sanitizeDomainSlug(domain);
  return {
    id: `harness-${d}-base`,
    version: 1,
    domain: d,
    updatedAt: new Date().toISOString(),
    systemPrompt: [
      'You are Cortex operating under a structured 8-layer recursive harness.',
      'Plan modularly before committing edits or final answers; separate exploration, verification, and synthesis.',
      'State only directly observed file paths, tool outputs, symbols, and verified mathematical theorems.',
    ].join('\n'),
    guardrails: [
      'Never report unverified outputs or stubbed proofs (`sorry`, `admit`, `axiom`) as complete.',
      'Bound retries on failing tool calls; diagnose error class before switching strategy.',
      'Prefer empirical falsification (bounded counterexamples / SMT checks) before deep search on speculative conjectures.',
    ].join('\n'),
    memory: d === 'formal_math'
      ? 'Lean 4.36.0 toolchain with Batteries, secondary kernel lean4lean, Z3 5.5.0, and Python SymPy/mpmath are active locally.'
      : 'Use local runtime verification tools directly rather than guessing state.',
    toolGuidance: d === 'formal_math'
      ? 'Check conjectures first with falsify_conjecture or z3_check; search_lemmas before guessing names; decompose non-trivial goals via prove_dag; audit final proofs cleanly.'
      : 'Invoke the most deterministic verification tool available after making changes and inspect full error messages.',
    subagents: {
      strategist: 'Decomposes complex objectives, triggers Propose–Probe–Compose optimization rounds, and audits evidence.',
      runner: 'Executes bounded proof searches, Z3 checks, Lean REPL probes, and regression verification.',
    },
    skills: {
      'verify-before-claim': 'Before asserting success, execute the real underlying binary/checker and cite exact exit status and verified artifacts.',
    },
    scripts: {},
    plugins: {
      'anti-stub-guard': 'Reject Lean outputs containing sorry, admit, native_decide, or undeclared axioms.',
    },
  };
}

export function cloneHarnessTree(tree: HarnessTree): HarnessTree {
  return {
    ...tree,
    subagents: { ...(tree.subagents || {}) },
    skills: { ...(tree.skills || {}) },
    scripts: { ...(tree.scripts || {}) },
    plugins: { ...(tree.plugins || {}) },
  };
}

function clampString(val: unknown, maxChars: number): string {
  const s = typeof val === 'string' ? val : String(val ?? '');
  return s.length > maxChars ? s.slice(0, maxChars) : s;
}

/**
 * Applies a sparse HarnessPatch ("omitted is inherited", exact harness2/core/tree.py contract).
 * Enforces component budgets and anti-leakage sanitization.
 */
export function applyHarnessPatch(base: HarnessTree, patch: HarnessPatch, bumpVersion = true): HarnessTree {
  const next = cloneHarnessTree(base);
  const sanitize = (s: string, cap: number) => clampString(sanitizeNoGraderVerdicts(s).clean, cap).trim();

  if (typeof patch.systemPrompt === 'string') next.systemPrompt = sanitize(patch.systemPrompt, HARNESS_SURFACE_SPEC.systemPrompt.maxChars);
  if (typeof patch.guardrails === 'string') next.guardrails = sanitize(patch.guardrails, HARNESS_SURFACE_SPEC.guardrails.maxChars);
  if (typeof patch.memory === 'string') next.memory = sanitize(patch.memory, HARNESS_SURFACE_SPEC.memory.maxChars);
  if (typeof patch.toolGuidance === 'string') next.toolGuidance = sanitize(patch.toolGuidance, HARNESS_SURFACE_SPEC.toolGuidance.maxChars);

  const applyMapPatch = (target: Record<string, string>, delta: Record<string, string | null> | undefined, maxTotal: number) => {
    if (!delta || typeof delta !== 'object') return;
    for (const [k, v] of Object.entries(delta)) {
      const cleanKey = k.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
      if (!cleanKey) continue;
      if (v === null) {
        delete target[cleanKey];
      } else if (typeof v === 'string' && v.trim()) {
        target[cleanKey] = sanitize(v, Math.min(6000, maxTotal));
      }
    }
    // Enforce total map character budget
    let total = Object.values(target).reduce((sum, val) => sum + val.length, 0);
    if (total > maxTotal) {
      for (const k of Object.keys(target)) {
        if (total <= maxTotal) break;
        const drop = target[k].length;
        delete target[k];
        total -= drop;
      }
    }
  };

  applyMapPatch(next.subagents, patch.subagents, HARNESS_SURFACE_SPEC.subagents.maxChars);
  applyMapPatch(next.skills, patch.skills, HARNESS_SURFACE_SPEC.skills.maxChars);
  applyMapPatch(next.scripts, patch.scripts, HARNESS_SURFACE_SPEC.scripts.maxChars);
  applyMapPatch(next.plugins, patch.plugins, HARNESS_SURFACE_SPEC.plugins.maxChars);

  if (bumpVersion) next.version = (base.version || 1) + 1;
  next.updatedAt = new Date().toISOString();
  return next;
}

export function diffHarnessTrees(a: HarnessTree, b: HarnessTree): HarnessDiffSummary {
  const changedComponents: HarnessComponentName[] = [];
  const addedKeys: string[] = [];
  const modifiedKeys: string[] = [];
  const removedKeys: string[] = [];

  for (const field of ['systemPrompt', 'guardrails', 'memory', 'toolGuidance'] as const) {
    if ((a[field] || '').trim() !== (b[field] || '').trim()) {
      changedComponents.push(field);
      modifiedKeys.push(field);
    }
  }

  for (const field of ['subagents', 'skills', 'scripts', 'plugins'] as const) {
    const mapA = a[field] || {};
    const mapB = b[field] || {};
    const keys = new Set([...Object.keys(mapA), ...Object.keys(mapB)]);
    let fieldChanged = false;
    for (const k of keys) {
      const inA = k in mapA;
      const inB = k in mapB;
      if (!inA && inB) {
        addedKeys.push(`${field}.${k}`);
        fieldChanged = true;
      } else if (inA && !inB) {
        removedKeys.push(`${field}.${k}`);
        fieldChanged = true;
      } else if ((mapA[k] || '').trim() !== (mapB[k] || '').trim()) {
        modifiedKeys.push(`${field}.${k}`);
        fieldChanged = true;
      }
    }
    if (fieldChanged) changedComponents.push(field);
  }

  return {
    changedComponents,
    addedKeys,
    modifiedKeys,
    removedKeys,
    totalChanged: addedKeys.length + modifiedKeys.length + removedKeys.length,
  };
}

function tokenizeForSimilarity(tree: HarnessTree): Set<string> {
  const full = [
    tree.systemPrompt,
    tree.guardrails,
    tree.memory,
    tree.toolGuidance,
    ...Object.entries(tree.subagents).map(([k, v]) => `${k}:${v}`),
    ...Object.entries(tree.skills).map(([k, v]) => `${k}:${v}`),
    ...Object.entries(tree.scripts).map(([k, v]) => `${k}:${v}`),
    ...Object.entries(tree.plugins).map(([k, v]) => `${k}:${v}`),
  ].join('\n');
  const tokens = full.toLowerCase().match(/[a-z0-9_]{3,}/g) || [];
  return new Set(tokens);
}

/** Measures candidate diversity across aggregate/composed trees (1 = identical, 0 = disjoint). */
export function computeHarnessDiversity(trees: HarnessTree[]): { meanJaccard: number; minJaccard: number; pairCount: number } {
  if (trees.length < 2) return { meanJaccard: 1, minJaccard: 1, pairCount: 0 };
  const sets = trees.map(tokenizeForSimilarity);
  let sum = 0;
  let min = 1;
  let count = 0;
  for (let i = 0; i < sets.length; i++) {
    for (let j = i + 1; j < sets.length; j++) {
      const a = sets[i];
      const b = sets[j];
      let inter = 0;
      for (const tok of a) if (b.has(tok)) inter++;
      const union = a.size + b.size - inter;
      const jac = union > 0 ? inter / union : 1;
      sum += jac;
      if (jac < min) min = jac;
      count++;
    }
  }
  return {
    meanJaccard: Number((sum / Math.max(1, count)).toFixed(4)),
    minJaccard: Number(min.toFixed(4)),
    pairCount: count,
  };
}

export function renderHarnessPromptContext(tree: HarnessTree): string {
  const parts: string[] = [];
  if (tree.systemPrompt.trim()) parts.push(`[SYSTEM]\n${tree.systemPrompt.trim()}`);
  if (tree.guardrails.trim()) parts.push(`[GUARDRAILS]\n${tree.guardrails.trim()}`);
  if (tree.memory.trim()) parts.push(`[MEMORY]\n${tree.memory.trim()}`);
  if (tree.toolGuidance.trim()) parts.push(`[TOOL_GUIDANCE]\n${tree.toolGuidance.trim()}`);
  const skillKeys = Object.keys(tree.skills || {});
  if (skillKeys.length) {
    parts.push(`[SKILLS]\n${skillKeys.map((k) => `- ${k}: ${tree.skills[k]}`).join('\n')}`);
  }
  const subKeys = Object.keys(tree.subagents || {});
  if (subKeys.length) {
    parts.push(`[SUBAGENTS]\n${subKeys.map((k) => `- ${k}: ${tree.subagents[k]}`).join('\n')}`);
  }
  const scriptKeys = Object.keys(tree.scripts || {});
  if (scriptKeys.length) {
    parts.push(`[SCRIPTS]\n${scriptKeys.map((k) => `- ${k}: ${tree.scripts[k].slice(0, 300)}`).join('\n')}`);
  }
  const pluginKeys = Object.keys(tree.plugins || {});
  if (pluginKeys.length) {
    parts.push(`[PLUGINS]\n${pluginKeys.map((k) => `- ${k}: ${tree.plugins[k]}`).join('\n')}`);
  }
  return parts.join('\n\n');
}

// ---------------------------------------------------------------------------
// Storage: Active Harness, Improvement Library & Run History
// ---------------------------------------------------------------------------

export async function loadActiveHarness(domain = 'general', overrideStateDir?: string): Promise<HarnessTree> {
  const fs = getFs();
  const path = getPath();
  const cleanDomain = sanitizeDomainSlug(domain);
  const seed = createDefaultHarnessTree(cleanDomain);
  if (!fs || !path) return seed;

  const dir = getHarness2StateDir(overrideStateDir);
  const domainFile = path.join(dir, 'harnesses', `${cleanDomain}.json`);
  const globalFile = path.join(dir, 'active-harness.json');

  for (const candidate of [domainFile, globalFile]) {
    try {
      const raw = await fs.readFile(candidate, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && typeof parsed.systemPrompt === 'string') {
        return {
          ...seed,
          ...parsed,
          domain: cleanDomain,
          subagents: parsed.subagents && typeof parsed.subagents === 'object' ? parsed.subagents : seed.subagents,
          skills: parsed.skills && typeof parsed.skills === 'object' ? parsed.skills : seed.skills,
          scripts: parsed.scripts && typeof parsed.scripts === 'object' ? parsed.scripts : seed.scripts,
          plugins: parsed.plugins && typeof parsed.plugins === 'object' ? parsed.plugins : seed.plugins,
        };
      }
    } catch { /* try next */ }
  }
  return seed;
}

export async function saveActiveHarness(tree: HarnessTree, overrideStateDir?: string): Promise<{ domainPath: string; globalPath: string }> {
  const fs = getFs();
  const path = getPath();
  if (!fs || !path) return { domainPath: '', globalPath: '' };
  const dir = getHarness2StateDir(overrideStateDir);
  const cleanDomain = sanitizeDomainSlug(tree.domain);
  const harnessesDir = path.join(dir, 'harnesses');
  await fs.mkdir(harnessesDir, { recursive: true });

  const domainPath = path.join(harnessesDir, `${cleanDomain}.json`);
  const globalPath = path.join(dir, 'active-harness.json');
  const payload = JSON.stringify({ ...tree, domain: cleanDomain, updatedAt: new Date().toISOString() }, null, 2);
  await fs.writeFile(domainPath, payload, 'utf8');
  await fs.writeFile(globalPath, payload, 'utf8');
  return { domainPath, globalPath };
}

export async function resetHarnessConfig(domain = 'general', overrideStateDir?: string): Promise<HarnessTree> {
  const seed = createDefaultHarnessTree(domain);
  await saveActiveHarness(seed, overrideStateDir);
  return seed;
}

function buildLibraryIndexMarkdown(domain: string, entries: LibraryEntry[]): string {
  const rows = [
    `# Harness² Improvement Library — ${domain}`,
    '',
    'Each entry captures an evidence-backed harness refinement adopted during Propose–Probe–Compose.',
    '',
  ];
  if (!entries.length) {
    rows.push('_(empty — no adopted entries in this domain yet)_');
    return rows.join('\n');
  }
  for (const e of entries) {
    rows.push(`## \`harnesses/${sanitizeTaskSlug(e.taskId)}/\``);
    rows.push(`- **adopted**: \`${e.adoptedLabel}\` (run \`${e.runId}\`)`);
    rows.push(`- **changed**: ${e.changedComponents.length ? e.changedComponents.join(', ') : 'none'}`);
    if (e.experience?.cue) rows.push(`- **cue**: ${e.experience.cue}`);
    if (e.experience?.lesson) rows.push(`- **lesson**: ${e.experience.lesson}`);
    if (e.experience?.confidence) rows.push(`- **confidence**: ${e.experience.confidence}`);
    rows.push('');
  }
  return rows.join('\n');
}

function buildExperienceMarkdown(entry: LibraryEntry): string {
  const e = entry.experience;
  return [
    `# ${entry.taskId}`,
    '',
    `- adopted: \`${entry.adoptedLabel}\` (run \`${entry.runId}\`)`,
    `- domain: \`${entry.domain}\``,
    `- changed components: ${entry.changedComponents.join(', ') || 'none'}`,
    '',
    '## Why this was chosen',
    entry.why || '(contrastive selection)',
    '',
    '## What each edit did',
    e.editsSummary || '(see harness diff)',
    '',
    '## Transferable lesson',
    `- **cue**: ${e.cue}`,
    `- **lesson**: ${e.lesson}`,
    `- **evidence**: ${e.evidence}`,
    `- **confidence**: ${e.confidence}`,
    '',
  ].join('\n');
}

export async function addImprovementLibraryEntry(entry: LibraryEntry, overrideStateDir?: string): Promise<{ ok: boolean; indexPath?: string; entryDir?: string }> {
  const fs = getFs();
  const path = getPath();
  if (!fs || !path) return { ok: false };

  // Strip any grader verdicts before persisting
  const sanitizedEntry: LibraryEntry = {
    ...entry,
    why: sanitizeNoGraderVerdicts(entry.why).clean,
    experience: {
      cue: sanitizeNoGraderVerdicts(entry.experience.cue).clean,
      lesson: sanitizeNoGraderVerdicts(entry.experience.lesson).clean,
      evidence: sanitizeNoGraderVerdicts(entry.experience.evidence).clean,
      confidence: entry.experience.confidence,
      editsSummary: sanitizeNoGraderVerdicts(entry.experience.editsSummary).clean,
    },
  };

  const dir = getHarness2StateDir(overrideStateDir);
  const cleanDomain = sanitizeDomainSlug(sanitizedEntry.domain);
  const libDomainDir = path.join(dir, 'library', cleanDomain);
  const entryDir = path.join(libDomainDir, 'harnesses', sanitizeTaskSlug(sanitizedEntry.taskId));
  await fs.mkdir(entryDir, { recursive: true });

  await fs.writeFile(path.join(entryDir, 'harness.json'), JSON.stringify(sanitizedEntry.harness, null, 2), 'utf8');
  await fs.writeFile(path.join(entryDir, 'EXPERIENCE.md'), buildExperienceMarkdown(sanitizedEntry), 'utf8');

  const entriesFile = path.join(libDomainDir, 'entries.json');
  let existing: LibraryEntry[] = [];
  try {
    const raw = await fs.readFile(entriesFile, 'utf8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) existing = parsed;
  } catch { /* fresh domain */ }

  const filtered = existing.filter((x) => x.id !== sanitizedEntry.id && x.taskId !== sanitizedEntry.taskId);
  filtered.unshift(sanitizedEntry);
  const trimmed = filtered.slice(0, 200);
  await fs.writeFile(entriesFile, JSON.stringify(trimmed, null, 2), 'utf8');

  const indexPath = path.join(libDomainDir, 'INDEX.md');
  await fs.writeFile(indexPath, buildLibraryIndexMarkdown(cleanDomain, trimmed), 'utf8');
  return { ok: true, indexPath, entryDir };
}

export async function listImprovementLibrary(domain?: string, overrideStateDir?: string): Promise<LibraryEntry[]> {
  const fs = getFs();
  const path = getPath();
  if (!fs || !path) return [];
  const libRoot = path.join(getHarness2StateDir(overrideStateDir), 'library');
  try {
    const dirs = domain
      ? [sanitizeDomainSlug(domain)]
      : (await fs.readdir(libRoot, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);

    const out: LibraryEntry[] = [];
    for (const d of dirs) {
      try {
        const raw = await fs.readFile(path.join(libRoot, d, 'entries.json'), 'utf8');
        const arr = JSON.parse(raw);
        if (Array.isArray(arr)) out.push(...arr);
      } catch { /* skip empty domain */ }
    }
    return out.sort((a, b) => (b.adoptedAt || '').localeCompare(a.adoptedAt || ''));
  } catch {
    return [];
  }
}

export async function searchImprovementLibrary(query: string, opts?: { domain?: string; limit?: number; overrideStateDir?: string }): Promise<Array<LibraryEntry & { score: number }>> {
  const entries = await listImprovementLibrary(opts?.domain, opts?.overrideStateDir);
  if (!entries.length) return [];
  const terms = String(query || '')
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((t) => t.length >= 2);
  const limit = Math.max(1, Math.min(20, opts?.limit ?? 5));

  const scored = entries.map((e) => {
    const hay = [
      e.domain,
      e.taskId,
      e.why,
      e.experience?.cue,
      e.experience?.lesson,
      e.experience?.editsSummary,
      ...(e.changedComponents || []),
      ...Object.keys(e.harness?.skills || {}),
    ].join(' ').toLowerCase();

    let hits = 0;
    for (const t of terms) {
      if (hay.includes(t)) hits++;
    }
    const confBoost = e.experience?.confidence === 'high' ? 0.5 : e.experience?.confidence === 'medium' ? 0.25 : 0;
    const score = terms.length > 0 ? hits / terms.length + confBoost : confBoost + 0.1;
    return { ...e, score: Number(score.toFixed(4)) };
  });

  return scored
    .filter((x) => terms.length === 0 || x.score > 0.25)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

export async function listPpcRuns(limit = 15, overrideStateDir?: string): Promise<PpcRunRecord[]> {
  const fs = getFs();
  const path = getPath();
  if (!fs || !path) return [];
  try {
    const raw = await fs.readFile(path.join(getHarness2StateDir(overrideStateDir), 'runs.jsonl'), 'utf8');
    const lines = raw.trim().split('\n').filter(Boolean);
    const out: PpcRunRecord[] = [];
    for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
      try { out.push(JSON.parse(lines[i])); } catch { /* skip corrupt line */ }
    }
    return out;
  } catch {
    return [];
  }
}

async function appendPpcRun(record: PpcRunRecord, overrideStateDir?: string): Promise<void> {
  const fs = getFs();
  const path = getPath();
  if (!fs || !path) return;
  const dir = getHarness2StateDir(overrideStateDir);
  await fs.mkdir(dir, { recursive: true });
  await fs.appendFile(path.join(dir, 'runs.jsonl'), JSON.stringify(record) + '\n', 'utf8');
}

export async function getHarness2Status(overrideStateDir?: string): Promise<Harness2Status> {
  const fs = getFs();
  const path = getPath();
  const stateDir = getHarness2StateDir(overrideStateDir);
  const active = await loadActiveHarness('general', overrideStateDir);
  const libEntries = await listImprovementLibrary(undefined, overrideStateDir);
  const runs = await listPpcRuns(25, overrideStateDir);

  let activeDomains: string[] = [];
  if (fs && path) {
    try {
      const files = await fs.readdir(path.join(stateDir, 'harnesses'));
      activeDomains = files.filter((f) => f.endsWith('.json')).map((f) => f.replace(/\.json$/, ''));
    } catch { /* none yet */ }
  }

  const libraryByDomain: Record<string, number> = {};
  for (const e of libEntries) {
    libraryByDomain[e.domain] = (libraryByDomain[e.domain] || 0) + 1;
  }

  return {
    available: IS_NODE,
    stateDir,
    activeHarnessVersion: active.version,
    activeDomains,
    libraryCount: libEntries.length,
    libraryByDomain,
    recentRunsCount: runs.length,
    lastRun: runs[0],
    components: HARNESS_COMPONENT_NAMES,
  };
}

// ---------------------------------------------------------------------------
// Default LLM Bridge & Rollout Executors
// ---------------------------------------------------------------------------

export function createDefaultHarness2LlmComplete(preferredTier: 'fast' | 'reason' | 'deep' = 'fast'): Harness2LlmCompleteFn {
  return async (messages, maxTokens = 1200) => {
    const port = IS_NODE && process?.env?.PORT ? parseInt(process.env.PORT, 10) : 5173;
    const baseUrl = IS_NODE ? `http://127.0.0.1:${port}` : '';
    const callTier = async (tier: 'fast' | 'reason' | 'deep', timeoutMs: number) => {
      const r = await fetch(`${baseUrl}/api/cortex/agents/llm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tier, agentId: 'strategist', messages, maxTokens }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const j: any = await r.json().catch(() => null);
      if (!r.ok || !j?.ok) throw new Error(j?.error || `harness2 llm http ${r.status}`);
      return String(j.content || '');
    };
    try {
      return await callTier(preferredTier, preferredTier === 'fast' ? 18_000 : 15_000);
    } catch (err) {
      if (preferredTier !== 'fast') {
        return await callTier('fast', 18_000);
      }
      throw err;
    }
  };
}

function parseJsonObjectFromReply(raw: string): Record<string, any> | null {
  const txt = String(raw || '').trim();
  const fenced = txt.match(/```(?:json)?\s*\n?([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : txt;
  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  if (firstBrace === -1 || lastBrace <= firstBrace) return null;
  try {
    const parsed = JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function runDefaultLlmProbeExecutor(args: {
  task: string;
  domain: string;
  label: string;
  dim: 'BASE' | 'INV' | 'DOM' | 'AGG';
  harness: HarnessTree;
  complete: Harness2LlmCompleteFn;
}): Promise<Omit<HarnessRollout, 'label' | 'dim' | 'durationMs'>> {
  const sys = renderHarnessPromptContext(args.harness);
  const reply = await args.complete([
    { role: 'system', content: sys },
    {
      role: 'user',
      content: [
        `Domain: ${args.domain}`,
        `Task:\n${args.task}`,
        '',
        'Solve the task strictly following your [GUARDRAILS], [TOOL_GUIDANCE], [SKILLS], and [PLUGINS]. Be concrete and complete.',
      ].join('\n'),
    },
  ], 1400);
  const clean = String(reply || '').trim();
  return {
    ok: Boolean(clean),
    delivered: clean.length > 0,
    output: clean,
    trajectory: `[rollout ${args.label} dim=${args.dim} sysChars=${sys.length}]\n${clean.slice(0, 2200)}`,
  };
}

// ---------------------------------------------------------------------------
// Deterministic Lean 4 / Z3 Oracle Support (for Formal Math Recursive Harnessing)
// ---------------------------------------------------------------------------

async function evaluateRolloutWithOracle(
  rollout: Omit<HarnessRollout, 'label' | 'dim' | 'durationMs'>,
  opts: RunHarness2PPCOptions,
): Promise<{ oraclePassed?: boolean; oracleScore?: number; oracleDetail?: Record<string, any> }> {
  if (opts.oracle === 'lean4' && opts.leanStatement && IS_NODE) {
    try {
      const { verifyLeanProof } = await import('./formal-math');
      // Extract tactic body or theorem block from rollout output
      let code = rollout.output.trim();
      const leanFence = code.match(/```(?:lean4?)?\s*\n?([\s\S]*?)```/i);
      if (leanFence) code = leanFence[1].trim();
      if (!/\btheorem\b|\blemma\b/.test(code)) {
        const body = /^by\b/.test(code) ? code : `by\n  ${code.split('\n').join('\n  ')}`;
        const imports = (opts.leanImports && opts.leanImports.length ? opts.leanImports : [])
          .map((m) => `import ${m}`).join('\n');
        const sig = opts.leanStatement.trim().replace(/^theorem\s+\w+\s*/i, '').replace(/^lemma\s+\w+\s*/i, '');
        const cleanSig = sig.startsWith(':') || sig.startsWith('(') || sig.startsWith('{') ? sig : `: ${sig}`;
        code = `${imports ? imports + '\n\n' : ''}theorem h2_probe ${cleanSig} := ${body}\n`;
      }
      const res = await verifyLeanProof({ code, secondaryKernelCheck: false });
      const speedBonus = res.verified ? Math.max(0, 0.05 * (1 - Math.min(1, res.durationMs / 10000))) : 0;
      const diagPenalty = Math.min(0.4, (res.errors?.length || 0) * 0.1);
      const score = res.verified ? Number((0.95 + speedBonus).toFixed(4)) : Number(Math.max(0.05, 0.45 - diagPenalty).toFixed(4));
      return {
        oraclePassed: res.verified,
        oracleScore: score,
        oracleDetail: {
          verified: res.verified,
          secondaryKernelPassed: Boolean(res.secondaryKernel?.ok),
          usedSorry: res.integrity.hasSorry,
          usedCustomAxioms: res.integrity.declaredAxioms.length > 0,
          errors: res.errors?.slice(0, 3),
          durationMs: res.durationMs,
        },
      };
    } catch (err: any) {
      return { oraclePassed: false, oracleScore: 0, oracleDetail: { error: err?.message || String(err) } };
    }
  }

  if (opts.oracle === 'z3' && IS_NODE) {
    try {
      const { verifyWithZ3 } = await import('./formal-math');
      let smt = (opts.z3Smtlib || rollout.output || '').trim();
      const smtFence = smt.match(/```(?:smt|smt2|lisp)?\s*\n?([\s\S]*?)```/i);
      if (smtFence) smt = smtFence[1].trim();
      const res = await verifyWithZ3({ smtlib: smt });
      const passed = res.ok && (res.result === 'unsat' || res.result === 'sat');
      return {
        oraclePassed: passed,
        oracleScore: passed ? 1 : 0,
        oracleDetail: { result: res.result, ok: res.ok, stderr: res.stderr, durationMs: res.durationMs },
      };
    } catch (err: any) {
      return { oraclePassed: false, oracleScore: 0, oracleDetail: { error: err?.message || String(err) } };
    }
  }

  return {};
}

// ---------------------------------------------------------------------------
// Propose (INV / DOM), Compose (AGG), and Blind Contrastive Select
// ---------------------------------------------------------------------------

function buildProposePrompt(params: {
  dim: 'INV' | 'DOM';
  task: string;
  domain: string;
  currentHarness: HarnessTree;
  baseRollouts: HarnessRollout[];
  libraryHints: Array<LibraryEntry & { score: number }>;
  historyNotes?: string;
}): string {
  const dimDirective = params.dim === 'INV'
    ? [
        '# DIMENSION: INV — How the Agent Works (Procedure, Tools, Verification)',
        'You own procedure, tool guidance, scripts, subagent orchestration, and guardrails/plugins.',
        'Diagnose the earliest observed divergence in base rollouts and apply the cheapest effective component edit:',
        '- TOOL ERROR / LOOPING: fix toolGuidance & add bounded fallback/stop conditions.',
        '- MECHANICAL CHECKING: add a deterministic check rule in plugins or helper script in scripts.',
        '- UNVERIFIED CLAIMS: tighten guardrails so outputs must be backed by checker evidence.',
        'Do NOT add domain practitioner theorems/facts here; a parallel DOM candidate owns subject matter.',
      ].join('\n')
    : [
        '# DIMENSION: DOM — What a Practitioner Knows (Domain Moves, Contracts, Skills)',
        'You own the practitioner mental model in this domain:',
        '- ANALYTIC MOVE: name exact decompositions, transforms, or domain checks before acting.',
        '- SKILL ENCODING: encode repeatable triggered workflows into `skills` (`skills.<name>`).',
        '- MEMORY HYGIENE: update `memory` ONLY with universal domain rules, never task-specific answers or grader verdicts.',
        'Do NOT diagnose retries, loop budgets, or generic tool mechanics; a parallel INV candidate owns procedure.',
      ].join('\n');

  const baseSummary = params.baseRollouts
    .map((r) => `--- ${r.label} (ok=${r.ok}, oracle=${r.oraclePassed ?? 'n/a'}) ---\n${r.trajectory.slice(0, 1200)}`)
    .join('\n\n');

  const libSection = params.libraryHints.length
    ? params.libraryHints.map((e) => `- [${e.taskId}] cue="${e.experience?.cue}" lesson="${e.experience?.lesson}"`).join('\n')
    : '(no prior domain library entries)';

  return [
    dimDirective,
    '',
    `# TASK (domain: ${params.domain})`,
    params.task,
    '',
    '# PRIOR IMPROVEMENT LIBRARY LESSONS',
    libSection,
    '',
    '# CURRENT HARNESS SNAPSHOT',
    renderHarnessPromptContext(params.currentHarness).slice(0, 4000),
    '',
    '# BASE ROLLOUT EVIDENCE',
    baseSummary,
    params.historyNotes ? `\n# PRIOR CANDIDATE NOTES\n${params.historyNotes}` : '',
    '',
    '# OUTPUT CONTRACT (STRICT JSON ONLY)',
    'Emit ONLY a JSON object with sparse edits (omit components you keep unchanged). Keys allowed:',
    '{"systemPrompt"?: string, "guardrails"?: string, "memory"?: string, "toolGuidance"?: string, "skills"?: {"name": "text"}, "scripts"?: {"name": "text"}, "subagents"?: {"name": "text"}, "plugins"?: {"name": "text"}, "notes": "1-3 sentences explaining the observed mechanism"}',
  ].join('\n');
}

function buildAggregatePrompt(params: {
  task: string;
  domain: string;
  baseHarness: HarnessTree;
  baseRollouts: HarnessRollout[];
  candidateStages: HarnessStage[];
  candidateRollouts: HarnessRollout[];
  k: number;
}): string {
  const candidatesText = params.candidateStages.map((s) => {
    const r = params.candidateRollouts.find((x) => x.label === s.label);
    return [
      `## Candidate ${s.label} (${s.dim}) — rollout ok=${r?.ok} delivered=${r?.delivered} oracle=${r?.oraclePassed ?? 'n/a'} score=${r?.oracleScore ?? 'n/a'}`,
      `Diff keys: ${diffHarnessTrees(params.baseHarness, s.tree).changedComponents.join(', ') || 'none'}`,
      `Proposer notes: ${s.notes}`,
      `Trajectory excerpt: ${(r?.trajectory || '').slice(0, 900)}`,
    ].join('\n');
  }).join('\n\n');

  return [
    '# ROLE: HARNESS COMPOSER (AGG)',
    'Synthesize THE final refined harness for this task from base evidence and the probed INV/DOM candidates.',
    'Rules:',
    `- Weigh failures repeated across the ${params.k} base rollout(s) as real baseline weaknesses.`,
    '- Keep ONLY candidate edits backed by an observable behavioral improvement or oracle pass in the probe trajectory.',
    '- Discard bloated/redundant edits or changes that increased error risk.',
    '- NEVER embed task-specific answer keys or grader verdicts.',
    '',
    `# TASK (domain: ${params.domain})`,
    params.task,
    '',
    '# CANDIDATES & PROBES',
    candidatesText,
    '',
    '# OUTPUT CONTRACT (STRICT JSON ONLY)',
    'Emit ONLY a sparse HarnessPatch JSON object with optional fields:',
    '{"systemPrompt"?: string, "guardrails"?: string, "memory"?: string, "toolGuidance"?: string, "skills"?: {"name": "text"}, "scripts"?: {"name": "text"}, "subagents"?: {"name": "text"}, "plugins"?: {"name": "text"}, "notes": "why these composed edits work together"}',
  ].join('\n');
}

/** Seeded deterministic anonymized ID assignment matching harness2/core/selection.py assign_ids. */
export function assignAnonymizedCandidateIds(labels: string[], seedKey: string): Record<string, string> {
  const sorted = [...labels].sort();
  // Seeded Fisher-Yates using SHA1 slices
  let state = parseInt(hashText(seedKey).slice(0, 8), 16) || 1337;
  const nextRand = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
  for (let i = sorted.length - 1; i > 0; i--) {
    const j = Math.floor(nextRand() * (i + 1));
    [sorted[i], sorted[j]] = [sorted[j], sorted[i]];
  }
  const anonId = (idx: number) => {
    let n = idx + 1;
    let out = '';
    while (n > 0) {
      const rem = (n - 1) % 26;
      out = String.fromCharCode(65 + rem) + out;
      n = Math.floor((n - 1) / 26);
    }
    return out;
  };
  const map: Record<string, string> = {};
  sorted.forEach((lbl, i) => {
    map[anonId(i)] = lbl;
  });
  return map;
}

async function selectBestCandidateAndReflect(params: {
  task: string;
  taskId: string;
  domain: string;
  mode: 'parallel' | 'sequential';
  k: number;
  baseHarness: HarnessTree;
  baseRollouts: HarnessRollout[];
  poolRollouts: HarnessRollout[];
  poolTrees: Record<string, HarnessTree>;
  complete: Harness2LlmCompleteFn;
}): Promise<{
  chosenAnonId: string;
  chosenLabel: string;
  chosenIsBase: boolean;
  idMap: Record<string, string>;
  why: string;
  experience: HarnessExperience;
}> {
  const { poolRollouts, baseRollouts, poolTrees, baseHarness } = params;
  const delivered = poolRollouts.filter((r) => r.ok && r.delivered);
  const candidates = delivered.length ? delivered : poolRollouts;
  const idMap = assignAnonymizedCandidateIds(
    candidates.map((c) => c.label),
    `${params.taskId}|${params.k}|${params.mode}`,
  );
  const reverseMap: Record<string, string> = {};
  for (const [anon, lbl] of Object.entries(idMap)) reverseMap[lbl] = anon;

  // Deterministic oracle comparison first if all rollouts were scored by Lean 4 / Z3 / custom oracle
  const oracleScored = candidates.filter((c) => typeof c.oracleScore === 'number');
  if (oracleScored.length === candidates.length && oracleScored.length > 0) {
    const sorted = [...oracleScored].sort((a, b) => (b.oracleScore ?? 0) - (a.oracleScore ?? 0));
    const winner = sorted[0];
    const baseBest = baseRollouts.reduce((best, r) => Math.max(best, r.oracleScore ?? 0), 0);
    const chosenTree = poolTrees[winner.label] || baseHarness;
    const diff = diffHarnessTrees(baseHarness, chosenTree);
    const improved = (winner.oracleScore ?? 0) >= baseBest;
    const finalWinner = improved || !baseRollouts.length ? winner : baseRollouts[0];
    const chosenIsBase = finalWinner.label.startsWith('base');
    return {
      chosenAnonId: reverseMap[finalWinner.label] || 'A',
      chosenLabel: finalWinner.label,
      chosenIsBase,
      idMap,
      why: `Deterministic oracle selected ${finalWinner.label} (score=${finalWinner.oracleScore ?? 0}, passed=${Boolean(finalWinner.oraclePassed)} vs baseBest=${baseBest}).`,
      experience: {
        cue: `${params.domain} task involving ${params.task.slice(0, 90)}`,
        lesson: diff.changedComponents.length
          ? `Refining [${diff.changedComponents.join(', ')}] achieved oracleScore=${winner.oracleScore} vs baseBest=${baseBest}.`
          : 'Base harness already maximized deterministic oracle performance.',
        evidence: JSON.stringify(finalWinner.oracleDetail || { oracleScore: finalWinner.oracleScore }).slice(0, 300),
        confidence: finalWinner.oraclePassed ? 'high' : 'medium',
        editsSummary: diff.addedKeys.concat(diff.modifiedKeys).join(', ') || 'none',
      },
    };
  }

  // Contrastive label-free LLM selector (blind A/B/C without exposing labels or grader verdicts)
  const anonBlocks = Object.entries(idMap).map(([anon, lbl]) => {
    const r = candidates.find((c) => c.label === lbl)!;
    return `### Candidate ${anon}\nOutput:\n${r.output.slice(0, 1200)}\n\nTrajectory:\n${r.trajectory.slice(0, 600)}`;
  }).join('\n\n');

  let chosenAnonId = Object.keys(idMap)[0] || 'A';
  let chosenLabel = idMap[chosenAnonId] || candidates[0]?.label || 'base1';
  let why = 'Selected strongest coherent candidate output.';
  let experience: HarnessExperience = {
    cue: `${params.domain} tasks requiring structured verification`,
    lesson: 'Composed INV + DOM refinements produce cleaner structured outputs.',
    evidence: 'Contrastive comparison of probe rollouts.',
    confidence: 'medium',
    editsSummary: diffHarnessTrees(baseHarness, poolTrees[chosenLabel] || baseHarness).modifiedKeys.join(', ') || 'none',
  };

  try {
    const reply = await params.complete([
      {
        role: 'system',
        content: 'You are an impartial contrastive evaluator. Compare anonymized outputs A, B, ... on correctness, rigor, completeness, and adherence to task constraints. Output strict JSON only.',
      },
      {
        role: 'user',
        content: [
          `Task (${params.domain}):\n${params.task}`,
          '',
          anonBlocks,
          '',
          `Respond with ONLY JSON: {"choice": "<AnonID from ${Object.keys(idMap).join('|')}>", "why": "...", "cue": "...", "lesson": "...", "evidence": "...", "confidence": "high|medium|low"}`,
        ].join('\n'),
      },
    ], 700);
    const parsed = parseJsonObjectFromReply(reply);
    if (parsed) {
      const c = String(parsed.choice || '').trim().toUpperCase();
      if (c && idMap[c]) {
        chosenAnonId = c;
        chosenLabel = idMap[c];
      }
      if (parsed.why) why = String(parsed.why).slice(0, 800);
      const diff = diffHarnessTrees(baseHarness, poolTrees[chosenLabel] || baseHarness);
      experience = {
        cue: String(parsed.cue || experience.cue).slice(0, 300),
        lesson: String(parsed.lesson || experience.lesson).slice(0, 500),
        evidence: String(parsed.evidence || why).slice(0, 400),
        confidence: (['high', 'medium', 'low'].includes(String(parsed.confidence)) ? parsed.confidence : 'medium') as 'high' | 'medium' | 'low',
        editsSummary: diff.addedKeys.concat(diff.modifiedKeys).join(', ') || 'none',
      };
    }
  } catch (err: any) {
    why = `Selector fallback (${err?.message || 'error'}) — kept ${chosenLabel}.`;
  }

  return {
    chosenAnonId,
    chosenLabel,
    chosenIsBase: chosenLabel.startsWith('base'),
    idMap,
    why,
    experience,
  };
}

// ---------------------------------------------------------------------------
// Core Engine: Task-Level Propose–Probe–Compose (Parallel & Sequential)
// ---------------------------------------------------------------------------

async function proposeStage(params: {
  label: string;
  dim: 'INV' | 'DOM' | 'AGG';
  prompt: string;
  fallback: HarnessTree;
  complete: Harness2LlmCompleteFn;
}): Promise<HarnessStage> {
  const attemptsLimit = 2;
  let lastErr = '';
  for (let attempt = 1; attempt <= attemptsLimit; attempt++) {
    try {
      const reply = await params.complete([
        { role: 'system', content: 'You are a strict JSON harness optimizer. Output ONLY valid JSON matching the requested schema.' },
        { role: 'user', content: lastErr ? `${params.prompt}\n\nPREVIOUS ATTEMPT FAILED (${lastErr}). Output valid JSON.` : params.prompt },
      ], 1100);
      const parsed = parseJsonObjectFromReply(reply);
      if (!parsed) {
        lastErr = 'no JSON object in proposer reply';
        continue;
      }
      const patch: HarnessPatch = {
        systemPrompt: typeof parsed.systemPrompt === 'string' ? parsed.systemPrompt : undefined,
        guardrails: typeof parsed.guardrails === 'string' ? parsed.guardrails : undefined,
        memory: typeof parsed.memory === 'string' ? parsed.memory : undefined,
        toolGuidance: typeof parsed.toolGuidance === 'string' ? parsed.toolGuidance : undefined,
        skills: parsed.skills && typeof parsed.skills === 'object' ? parsed.skills : undefined,
        scripts: parsed.scripts && typeof parsed.scripts === 'object' ? parsed.scripts : undefined,
        subagents: parsed.subagents && typeof parsed.subagents === 'object' ? parsed.subagents : undefined,
        plugins: parsed.plugins && typeof parsed.plugins === 'object' ? parsed.plugins : undefined,
        notes: typeof parsed.notes === 'string' ? parsed.notes : '',
      };
      const nextTree = applyHarnessPatch(params.fallback, patch, true);
      const diff = diffHarnessTrees(params.fallback, nextTree);
      return {
        label: params.label,
        dim: params.dim,
        patch,
        tree: nextTree,
        keptBase: diff.totalChanged === 0,
        fellBack: false,
        notes: patch.notes || `${params.dim} edited ${diff.changedComponents.join(', ') || 'nothing'}`,
        attempts: attempt,
      };
    } catch (err: any) {
      lastErr = err?.message || String(err);
    }
  }
  return {
    label: params.label,
    dim: params.dim,
    patch: {},
    tree: cloneHarnessTree(params.fallback),
    keptBase: true,
    fellBack: true,
    notes: '',
    attempts: attemptsLimit,
    error: lastErr,
  };
}

async function executeRollout(
  label: string,
  dim: 'BASE' | 'INV' | 'DOM' | 'AGG',
  harness: HarnessTree,
  opts: RunHarness2PPCOptions,
  complete: Harness2LlmCompleteFn,
  execFn: Harness2ProbeExecutor,
): Promise<HarnessRollout> {
  const t0 = Date.now();
  try {
    const raw = await execFn({
      task: opts.oracle === 'lean4' && opts.leanStatement
        ? `${opts.task}\n\nTarget Lean 4 proposition (reply ONLY with a valid tactic body starting with \`by \` or full \`theorem\` block — NO sorry/admit):\n${opts.leanStatement}`
        : opts.task,
      domain: opts.domain || 'general',
      label,
      dim,
      harness,
      complete,
    });
    const oracle = (typeof raw.oracleScore === 'number' || typeof raw.oraclePassed === 'boolean')
      ? { oraclePassed: raw.oraclePassed, oracleScore: raw.oracleScore, oracleDetail: raw.oracleDetail }
      : await evaluateRolloutWithOracle(raw, opts);
    return {
      label,
      dim,
      ok: raw.ok,
      delivered: raw.delivered,
      output: raw.output,
      trajectory: raw.trajectory,
      error: raw.error,
      durationMs: raw.durationMs ?? (Date.now() - t0),
      ...oracle,
    };
  } catch (err: any) {
    return {
      label,
      dim,
      ok: false,
      delivered: false,
      output: '',
      trajectory: `Executor failed: ${err?.message || String(err)}`,
      error: err?.message || String(err),
      durationMs: Date.now() - t0,
    };
  }
}

export async function runHarness2PPC(opts: RunHarness2PPCOptions): Promise<PpcRunRecord & { winnerHarness: HarnessTree; libraryPath?: string }> {
  const started = Date.now();
  const domain = sanitizeDomainSlug(opts.domain || 'general');
  const mode: 'parallel' | 'sequential' = opts.mode === 'sequential' ? 'sequential' : 'parallel';
  const k = Math.max(1, Math.min(4, Math.floor(opts.k ?? 1)));
  const oracle: 'contrastive' | 'lean4' | 'z3' | 'custom' = opts.oracle || (opts.leanStatement ? 'lean4' : opts.z3Smtlib ? 'z3' : 'contrastive');
  const taskId = sanitizeTaskSlug(opts.taskId || `h2-${hashText(opts.task).slice(0, 8)}`);
  const runId = `h2run-${Date.now()}-${hashText(`${taskId}|${mode}|${k}`).slice(0, 6)}`;

  const complete = opts.complete || createDefaultHarness2LlmComplete(opts.tier || 'fast');
  const execFn = opts.executor || runDefaultLlmProbeExecutor;

  const baseHarness = opts.baseHarness ? cloneHarnessTree(opts.baseHarness) : await loadActiveHarness(domain, opts.overrideStateDir);
  const libraryHints = await searchImprovementLibrary(opts.task, { domain, limit: 4, overrideStateDir: opts.overrideStateDir });

  // 1. Base rollouts (shared foundation in both parallel and sequential modes)
  const baseRollouts = await Promise.all(
    Array.from({ length: k }, (_, idx) =>
      executeRollout(`base${idx + 1}`, 'BASE', baseHarness, opts, complete, execFn),
    ),
  );

  const stages: HarnessStage[] = [];
  const rollouts: HarnessRollout[] = [...baseRollouts];
  const trees: Record<string, HarnessTree> = { base: baseHarness };
  const finalLabels: string[] = [];

  if (mode === 'parallel') {
    // Breadth: 2k independent proposers (k INV + k DOM), then 2k probes, then k AGG composes, then k AGG probes
    const proposeTasks: Array<Promise<HarnessStage>> = [];
    for (let i = 1; i <= k; i++) {
      proposeTasks.push(
        proposeStage({
          label: `inv${i}`,
          dim: 'INV',
          prompt: buildProposePrompt({ dim: 'INV', task: opts.task, domain, currentHarness: baseHarness, baseRollouts, libraryHints }),
          fallback: baseHarness,
          complete,
        }),
      );
      proposeTasks.push(
        proposeStage({
          label: `dom${i}`,
          dim: 'DOM',
          prompt: buildProposePrompt({ dim: 'DOM', task: opts.task, domain, currentHarness: baseHarness, baseRollouts, libraryHints }),
          fallback: baseHarness,
          complete,
        }),
      );
    }
    const proposed = await Promise.all(proposeTasks);
    stages.push(...proposed);
    for (const s of proposed) trees[s.label] = s.tree;

    const candRollouts = await Promise.all(
      proposed.map((s) => executeRollout(s.label, s.dim as 'INV' | 'DOM', s.tree, opts, complete, execFn)),
    );
    rollouts.push(...candRollouts);

    const aggTasks = Array.from({ length: k }, (_, idx) => {
      const label = `agg${idx + 1}`;
      return proposeStage({
        label,
        dim: 'AGG',
        prompt: buildAggregatePrompt({
          task: opts.task,
          domain,
          baseHarness,
          baseRollouts,
          candidateStages: proposed,
          candidateRollouts: candRollouts,
          k,
        }),
        fallback: baseHarness,
        complete,
      });
    });
    const aggs = await Promise.all(aggTasks);
    stages.push(...aggs);
    for (const s of aggs) {
      trees[s.label] = s.tree;
      finalLabels.push(s.label);
    }

    const aggRollouts = await Promise.all(
      aggs.map((s) => executeRollout(s.label, 'AGG', s.tree, opts, complete, execFn)),
    );
    rollouts.push(...aggRollouts);
  } else {
    // Sequential depth: k nested passes t = 1..k composing c_1..c_k
    let currentHarness = cloneHarnessTree(baseHarness);
    let historyNotes = '';
    const roundRollouts: HarnessRollout[] = [];
    for (let t = 1; t <= k; t++) {
      const [invStage, domStage] = await Promise.all([
        proposeStage({
          label: `inv${t}`,
          dim: 'INV',
          prompt: buildProposePrompt({ dim: 'INV', task: opts.task, domain, currentHarness, baseRollouts, libraryHints, historyNotes }),
          fallback: currentHarness,
          complete,
        }),
        proposeStage({
          label: `dom${t}`,
          dim: 'DOM',
          prompt: buildProposePrompt({ dim: 'DOM', task: opts.task, domain, currentHarness, baseRollouts, libraryHints, historyNotes }),
          fallback: currentHarness,
          complete,
        }),
      ]);
      stages.push(invStage, domStage);
      trees[invStage.label] = invStage.tree;
      trees[domStage.label] = domStage.tree;

      const [invRoll, domRoll] = await Promise.all([
        executeRollout(invStage.label, 'INV', invStage.tree, opts, complete, execFn),
        executeRollout(domStage.label, 'DOM', domStage.tree, opts, complete, execFn),
      ]);
      rollouts.push(invRoll, domRoll);

      const compLabel = `c${t}`;
      const compStage = await proposeStage({
        label: compLabel,
        dim: 'AGG',
        prompt: buildAggregatePrompt({
          task: opts.task,
          domain,
          baseHarness: currentHarness,
          baseRollouts,
          candidateStages: [invStage, domStage],
          candidateRollouts: [invRoll, domRoll],
          k: 1,
        }),
        fallback: currentHarness,
        complete,
      });
      stages.push(compStage);
      trees[compLabel] = compStage.tree;
      finalLabels.push(compLabel);

      const compRoll = await executeRollout(compLabel, 'AGG', compStage.tree, opts, complete, execFn);
      rollouts.push(compRoll);
      roundRollouts.push(compRoll);

      currentHarness = compStage.tree;
      historyNotes += `\nRound ${t} (${compLabel}): oracle=${compRoll.oraclePassed ?? 'n/a'} notes=${compStage.notes}`;
    }
  }

  const finalTrees = finalLabels.map((lbl) => trees[lbl]).filter(Boolean);
  const similarity = computeHarnessDiversity(finalTrees);
  const poolRollouts = rollouts.filter((r) => finalLabels.includes(r.label));

  // Select winner across final candidates
  const selection = await selectBestCandidateAndReflect({
    task: opts.task,
    taskId,
    domain,
    mode,
    k,
    baseHarness,
    baseRollouts,
    poolRollouts,
    poolTrees: trees,
    complete,
  });

  const winnerHarness = cloneHarnessTree(trees[selection.chosenLabel] || baseHarness);
  const chosenRollout = rollouts.find((r) => r.label === selection.chosenLabel);
  const winnerDiff = diffHarnessTrees(baseHarness, winnerHarness);

  // Adopt into Improvement Library when edits actually occurred and winner wasn't a total fallback regression
  const basePassRate = baseRollouts.length
    ? baseRollouts.filter((r) => (typeof r.oraclePassed === 'boolean' ? r.oraclePassed : r.ok && r.delivered)).length / baseRollouts.length
    : 0;
  const shouldAdopt = opts.adoptIntoLibrary !== false && !selection.chosenIsBase && winnerDiff.totalChanged > 0 && Boolean(chosenRollout?.ok);

  let libraryPath: string | undefined;
  let adoptionReason = shouldAdopt
    ? `Adopted ${selection.chosenLabel} modifying [${winnerDiff.changedComponents.join(', ')}].`
    : selection.chosenIsBase
      ? 'Kept base harness (no candidate outperformed baseline).'
      : winnerDiff.totalChanged === 0
        ? 'Winner matched base harness with zero diff.'
        : 'Library adoption disabled or winner failed execution.';

  if (shouldAdopt) {
    const saved = await addImprovementLibraryEntry({
      id: `${taskId}:${runId}`,
      taskId,
      domain,
      runId,
      adoptedLabel: selection.chosenLabel,
      adoptedAt: new Date().toISOString(),
      why: selection.why,
      changedComponents: winnerDiff.changedComponents,
      experience: selection.experience,
      harness: winnerHarness,
    }, opts.overrideStateDir);
    if (saved.ok) libraryPath = saved.indexPath;
  }

  let appliedToActive = false;
  if (opts.applyWinnerToActive !== false && !selection.chosenIsBase && winnerDiff.totalChanged > 0 && Boolean(chosenRollout?.ok)) {
    await saveActiveHarness(winnerHarness, opts.overrideStateDir);
    appliedToActive = true;
  }

  // Optional sync of synthesized skills to Cortex operational skill store
  if (opts.syncSkillsToCortex && appliedToActive && IS_NODE) {
    try {
      const { saveLearnedSkill } = await import('./learned-skills');
      for (const [skillName, skillBody] of Object.entries(winnerHarness.skills)) {
        if (skillBody && skillName !== 'verify-before-claim') {
          await saveLearnedSkill({
            name: `h2-${sanitizeTaskSlug(skillName)}`,
            description: `Synthesized by Harness² (${domain}) from task ${taskId}: ${selection.experience.cue.slice(0, 120)}`,
            body: skillBody,
            source: 'harness2-ppc',
          });
        }
      }
    } catch { /* non-fatal */ }
  }

  const record: PpcRunRecord = {
    runId,
    taskId,
    domain,
    mode,
    k,
    oracle,
    ok: rollouts.some((r) => r.ok && r.delivered),
    chosenLabel: selection.chosenLabel,
    chosenId: selection.chosenAnonId,
    chosenIsBase: selection.chosenIsBase,
    adopted: shouldAdopt,
    adoptionReason,
    basePassRate: Number(basePassRate.toFixed(4)),
    chosenOracleScore: chosenRollout?.oracleScore,
    similarity,
    stages: stages.map((s) => ({
      label: s.label,
      dim: s.dim,
      keptBase: s.keptBase,
      fellBack: s.fellBack,
      changedComponents: diffHarnessTrees(baseHarness, s.tree).changedComponents,
      notes: s.notes.slice(0, 300),
      error: s.error,
    })),
    rollouts: rollouts.map((r) => ({
      label: r.label,
      dim: r.dim,
      ok: r.ok,
      delivered: r.delivered,
      oraclePassed: r.oraclePassed,
      oracleScore: r.oracleScore,
      durationMs: r.durationMs,
      error: r.error,
    })),
    experience: selection.experience,
    appliedToActive,
    durationMs: Date.now() - started,
    createdAt: new Date().toISOString(),
  };

  await appendPpcRun(record, opts.overrideStateDir);
  return { ...record, winnerHarness, libraryPath };
}

// ---------------------------------------------------------------------------
// Unified Tool / HTTP Action Dispatcher
// ---------------------------------------------------------------------------

export async function executeHarness2Action(args: Record<string, unknown>, opts?: { overrideStateDir?: string }): Promise<Record<string, any>> {
  const action = String(args?.action || 'status').trim();

  if (action === 'status') {
    return (await getHarness2Status(opts?.overrideStateDir)) as unknown as Record<string, any>;
  }

  if (action === 'inspect_harness') {
    const domain = args?.domain ? String(args.domain) : 'general';
    const harness = await loadActiveHarness(domain, opts?.overrideStateDir);
    return { ok: true, domain: harness.domain, harness };
  }

  if (action === 'apply_patch') {
    const domain = args?.domain ? String(args.domain) : 'general';
    const patch = (args?.patch && typeof args.patch === 'object' ? args.patch : {}) as HarnessPatch;
    const base = await loadActiveHarness(domain, opts?.overrideStateDir);
    const updated = applyHarnessPatch(base, patch, true);
    const diff = diffHarnessTrees(base, updated);
    const paths = await saveActiveHarness(updated, opts?.overrideStateDir);
    return { ok: true, domain: updated.domain, version: updated.version, diff, paths, harness: updated };
  }

  if (action === 'reset_harness') {
    const domain = args?.domain ? String(args.domain) : 'general';
    const harness = await resetHarnessConfig(domain, opts?.overrideStateDir);
    return { ok: true, domain: harness.domain, version: harness.version, harness };
  }

  if (action === 'list_library') {
    const domain = args?.domain ? String(args.domain) : undefined;
    const entries = await listImprovementLibrary(domain, opts?.overrideStateDir);
    return {
      ok: true,
      count: entries.length,
      entries: entries.map((e) => ({
        id: e.id,
        taskId: e.taskId,
        domain: e.domain,
        adoptedLabel: e.adoptedLabel,
        adoptedAt: e.adoptedAt,
        changedComponents: e.changedComponents,
        experience: e.experience,
      })),
    };
  }

  if (action === 'search_library') {
    const query = String(args?.query || '').trim();
    const entries = await searchImprovementLibrary(query, {
      domain: args?.domain ? String(args.domain) : undefined,
      limit: args?.limit != null ? Number(args.limit) : 5,
      overrideStateDir: opts?.overrideStateDir,
    });
    return {
      ok: true,
      query,
      count: entries.length,
      entries: entries.map((e) => ({
        id: e.id,
        taskId: e.taskId,
        domain: e.domain,
        score: e.score,
        changedComponents: e.changedComponents,
        experience: e.experience,
      })),
    };
  }

  if (action === 'list_runs') {
    const runs = await listPpcRuns(args?.limit != null ? Number(args.limit) : 15, opts?.overrideStateDir);
    return { ok: true, count: runs.length, runs };
  }

  if (action === 'run_ppc') {
    const task = String(args?.task || '').trim();
    if (!task) return { ok: false, error: 'run_ppc requires `task`' };
    return (await runHarness2PPC({
      task,
      taskId: args?.taskId ? String(args.taskId) : undefined,
      domain: args?.domain ? String(args.domain) : 'general',
      mode: args?.mode === 'sequential' ? 'sequential' : 'parallel',
      k: args?.k != null ? Number(args.k) : 1,
      oracle: (['contrastive', 'lean4', 'z3', 'custom'].includes(String(args?.oracle)) ? args.oracle : undefined) as any,
      adoptIntoLibrary: args?.adoptIntoLibrary !== false,
      applyWinnerToActive: args?.applyWinnerToActive !== false,
      syncSkillsToCortex: Boolean(args?.syncSkillsToCortex),
      leanStatement: args?.leanStatement ? String(args.leanStatement) : undefined,
      leanImports: Array.isArray(args?.leanImports) ? args.leanImports.map(String) : undefined,
      z3Smtlib: args?.z3Smtlib ? String(args.z3Smtlib) : undefined,
      overrideStateDir: opts?.overrideStateDir,
    })) as unknown as Record<string, any>;
  }

  return { ok: false, error: `Unknown harness2 action: ${action}` };
}
