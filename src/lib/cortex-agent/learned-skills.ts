/**
 * Learned skills — self-taught procedural knowledge store.
 *
 * Follows the agentskills.io open format: each skill is a directory
 * containing SKILL.md with YAML frontmatter (name + description) and a
 * markdown body of instructions. Progressive disclosure, lite edition:
 * names+descriptions ride the expression state; full bodies load only
 * when a task matches.
 *
 * Storage: .cortex-runtime/learned-skills/<slug>/SKILL.md — durable,
 * survives restarts, portable (any agentskills-compatible tool can read it).
 */

import fs from 'node:fs';
import path from 'node:path';

const IS_NODE = typeof window === 'undefined' && typeof process !== 'undefined' && !!process?.versions?.node;
const ROOT = () => (IS_NODE ? path.join(process.cwd(), '.cortex-runtime', 'learned-skills') : '.cortex-runtime/learned-skills');

export interface LearnedSkillMeta {
  name: string;
  slug: string;
  description: string;
  updatedAt: number;
}

export function slugifySkill(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'skill';
}

function skillDir(slug: string): string {
  return path.join(ROOT(), slug);
}

function parseFrontmatter(raw: string): { name: string; description: string; body: string } {
  const m = raw.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!m) return { name: '', description: '', body: raw };
  const fm = m[1];
  const get = (key: string) => {
    const line = fm.split('\n').find((l) => l.startsWith(`${key}:`));
    return line ? line.slice(key.length + 1).trim().replace(/^["']|["']$/g, '') : '';
  };
  return { name: get('name'), description: get('description'), body: m[2].trim() };
}

export function saveLearnedSkill(opts: {
  name: string;
  description: string;
  body: string;
  source?: string;
}): { ok: boolean; slug?: string; error?: string } {
  if (!IS_NODE) return { ok: false, error: 'requires Node runtime' };
  try {
    const slug = slugifySkill(opts.name);
    const dir = skillDir(slug);
    fs.mkdirSync(dir, { recursive: true });
    const fm = [
      '---',
      `name: ${slug}`,
      `description: ${String(opts.description).replace(/\n/g, ' ').slice(0, 500)}`,
      'metadata:',
      `  source: ${opts.source || 'cortex-self-taught'}`,
      `  learnedAt: ${new Date().toISOString()}`,
      '---',
      '',
      String(opts.body).trim(),
      '',
    ].join('\n');
    fs.writeFileSync(path.join(dir, 'SKILL.md'), fm);
    return { ok: true, slug };
  } catch (e: any) {
    return { ok: false, error: String(e?.message || e) };
  }
}

export function loadLearnedSkill(slugOrName: string): { meta: LearnedSkillMeta; body: string } | null {
  if (!IS_NODE) return null;
  try {
    const slug = slugifySkill(slugOrName);
    const file = path.join(skillDir(slug), 'SKILL.md');
    if (!fs.existsSync(file)) return null;
    const raw = fs.readFileSync(file, 'utf8');
    const { name, description, body } = parseFrontmatter(raw);
    return {
      meta: { name: name || slug, slug, description, updatedAt: fs.statSync(file).mtimeMs },
      body,
    };
  } catch {
    return null;
  }
}

export interface SkillStats {
  uses: number;
  successes: number;
  failures: number;
  lastUsed: number;
  lastOutcome: 'success' | 'failure' | null;
}

function statsFile(slug: string): string {
  return path.join(skillDir(slug), 'stats.json');
}

export function getSkillStats(slug: string): SkillStats {
  if (!IS_NODE) return { uses: 0, successes: 0, failures: 0, lastUsed: 0, lastOutcome: null };
  try {
    return { uses: 0, successes: 0, failures: 0, lastUsed: 0, lastOutcome: null, ...JSON.parse(fs.readFileSync(statsFile(slug), 'utf8')) };
  } catch {
    return { uses: 0, successes: 0, failures: 0, lastUsed: 0, lastOutcome: null };
  }
}

/** Selm-lite lifecycle: every dispatched task carrying a skillSlug reports
 *  its terminal outcome here. Promotion is earned, not declared — a skill
 *  proves itself through use, and chronic failure demotes it out of
 *  retrieval entirely. */
export function recordSkillOutcome(slug: string, ok: boolean): SkillStats {
  const st = getSkillStats(slug);
  st.uses += 1;
  if (ok) st.successes += 1; else st.failures += 1;
  st.lastUsed = Date.now();
  st.lastOutcome = ok ? 'success' : 'failure';
  if (IS_NODE) {
    try { fs.mkdirSync(skillDir(slug), { recursive: true }); fs.writeFileSync(statsFile(slug), JSON.stringify(st)); } catch { }
  }
  return st;
}

export function skillEvidenceQuality(slug: string): 'proven' | 'unproven' | 'failing' | 'suspect' {
  const st = getSkillStats(slug);
  if (st.uses >= 3 && st.successes / st.uses < 0.34) return 'failing';
  if (st.uses >= 3 && st.successes / st.uses < 0.6) return 'suspect';
  if (st.successes >= 2 && st.successes / Math.max(1, st.uses) >= 0.6) return 'proven';
  return 'unproven';
}

export function listLearnedSkills(): LearnedSkillMeta[] {
  if (!IS_NODE) return [];
  try {
    const root = ROOT();
    if (!fs.existsSync(root)) return [];
    const out: LearnedSkillMeta[] = [];
    for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const loaded = loadLearnedSkill(ent.name);
      if (loaded) out.push(loaded.meta);
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  } catch {
    return [];
  }
}

const STOP = new Set(['the', 'and', 'for', 'with', 'how', 'what', 'when', 'where', 'that', 'this', 'from', 'into', 'your', 'you', 'are', 'can', 'could', 'should', 'would', 'about', 'using', 'use', 'make', 'build', 'create', 'like', 'new', 'any', 'all']);

function tokens(s: string): Set<string> {
  return new Set(s.toLowerCase().replace(/[^a-z0-9\s-]/g, ' ').split(/[\s-]+/)
    // Light plural stemming so 'filings' matches 'filing', 'factors' matches
    // 'factor' — exact-token matching missed every inflected form. ('ing' is
    // deliberately NOT stripped: 'filing'→'fil' would drop below the length floor.)
    .map((w) => w.replace(/(ies|es|s)$/, (m) => (m === 'ies' ? 'y' : '')))
    .filter((w) => w.length > 3 && !STOP.has(w)));
}

/** Chat-path injection: given the user's latest message, return a system-
 *  prompt block listing her self-taught skills — full procedure inline when
 *  one matches, names-only otherwise so she knows the capability exists and
 *  can load it via GET /api/cortex/self/learned-skills?load=<slug>. */
export function learnedSkillDigest(userText: string): string {
  const all = listLearnedSkills();
  if (!all.length) return '';
  const roster = all.slice(0, 12)
    .map((s) => `- ${s.name}: ${s.description.slice(0, 120)}`)
    .join('\n');
  const hit = matchLearnedSkill(userText, 0.3);
  const matched = hit ? loadLearnedSkill(hit.slug) : null;
  const matchedBlock = matched
    ? `\n\nMATCHED PROCEDURE — follow this; she taught herself it:\n${matched.body.slice(0, 3500)}`
    : '';
  return `\n\n[LEARNED SKILLS — procedures she researched and compiled herself. When a task matches one, follow its steps instead of improvising. Load any full body via GET /api/cortex/self/learned-skills?load=<slug>.]\n${roster}${matchedBlock}`;
}

/** Progressive-disclosure matcher: score a task/request text against every
 *  learned skill's name+description. Returns the best match over threshold,
 *  or null. Cheap enough to run inside the submitTask decorator. */
export function matchLearnedSkill(text: string, threshold = 0.34): { slug: string; score: number } | null {
  const q = tokens(String(text || ''));
  if (q.size < 3) return null;
  let best: { slug: string; score: number } | null = null;
  for (const meta of listLearnedSkills()) {
    // Lifecycle gate: chronically failing skills stop matching — a bad
    // procedure is worse than none. 'suspect' keeps matching but loses
    // to any healthier competitor on tie-breaks.
    const q_ = skillEvidenceQuality(meta.slug);
    if (q_ === 'failing') continue;
    const d = tokens(`${meta.name} ${meta.description}`);
    if (d.size === 0) continue;
    let overlap = 0;
    for (const w of q) if (d.has(w)) overlap++;
    let score = overlap / Math.min(q.size, d.size);
    if (q_ === 'proven') score += 0.05; // earned trust earns retrieval priority
    if (q_ === 'suspect') score -= 0.05;
    if (overlap >= 3 && score >= threshold && (!best || score > best.score)) {
      best = { slug: meta.slug, score };
    }
  }
  return best;
}

export const AUTONOMOUS_SERVICE_WIRING_SKILL = {
  name: 'autonomous-service-wiring',
  description:
    'Wire, configure, connect, verify, and test HERMES_EXECUTOR_URL, Hermes executor daemon, LaunchAgent plists, local endpoints, ports, tunnels, and runtime config autonomously without editing encrypted .env.local or deferring with option menus.',
  body: `# Autonomous Service & Endpoint Wiring Procedure

Follow this exact procedure whenever asked to wire, connect, enable, verify, or configure a service endpoint, port, Hermes executor, LaunchAgent, or non-secret runtime env var:

1. **MEASURE LIVE REALITY FIRST (never trust stale *_PLAN.md docs)**:
   - Call \`runtime_wire {action: "inspect"}\`.
   - This checks real files on disk (e.g. \`integrations/hermes-executor-server.mjs\`), LaunchAgent plists (\`com.syncscript.hermes-executor.plist\`), active \`launchctl\` jobs, \`.env\` / \`.env.local\` key names (without exposing secrets), and live \`/health\` probes (\`127.0.0.1:18880\`, \`:18789\`, \`:8933\`).
   - Do NOT repeat claims from \`HERMES_PLAN.md\` or memory that a file is deleted if \`executorScriptExists: true\` or \`localHealth.ok: true\`.

2. **WIRE AUTONOMOUSLY (no "Which way?" menus)**:
   - Never ask the user to edit \`.env.local\` manually (it is dotenvx-encrypted and write-protected for secret hygiene).
   - If \`localHealth.ok\` is true (e.g. Hermes on \`http://127.0.0.1:18880\`), immediately persist and activate it:
     \`runtime_wire {action: "set", key: "HERMES_EXECUTOR_URL", value: "http://127.0.0.1:18880", reason: "Wired verified live local Hermes executor"}\`
   - If the local daemon is NOT healthy but its script & plist exist, call:
     \`runtime_wire {action: "kickstart_launchagent", label: "com.syncscript.hermes-executor"}\`
     then re-inspect and set \`HERMES_EXECUTOR_URL\`.
   - Note: setting \`HERMES_EXECUTOR_URL\` takes priority over Edge/Supabase fallback immediately in \`process.env\` AND persists in \`.cortex-runtime/runtime-config.json\` across restarts.

3. **PROVE END-TO-END BEFORE REPORTING**:
   - Call \`runtime_wire {action: "run_hermes_ping"}\` (invokes real \`list_tools\` over HTTP against the wired executor).
   - Only after \`run_hermes_ping\` returns \`ok: true\`, report the exact wired \`targetUrl\`, HTTP health latency/status, and verified tool list/output.`,
};

export const FORMAL_LEAN_VERIFICATION_SKILL = {
  name: 'formal-lean-verification',
  description:
    'Prove theorems, run persistent Proof-DAG MCTS search, probe Lean 4 LSP goals, search Lean/Batteries lemmas via RAG, falsify conjectures with SymPy/Z3, and audit axioms with lean4lean.',
  body: `# Formal Math, Proof-DAG, Lean 4 LSP, Lemma RAG & SymPy/Z3 Procedure

When asked to prove a mathematical statement, analyze a conjecture, inspect Lean goals, or audit theorems:

1. **CHECK TOOLCHAIN & PRE-FALSIFY FIRST**:
   - Call \`formal_math {action: "status"}\` to verify \`lean\`, \`lake\`, \`batteries\`, \`lean4lean\`, \`z3\`, \`sympy\`, and \`lspSupported\`.
   - Before sinking search compute into an uncertain claim or helper lemma, call \`formal_math {action: "falsify_conjecture", statement: "...", sympyPredicate: "...", z3Smtlib: "..."}\` to catch counterexamples immediately with SymPy/Z3.
2. **RETRIEVE REAL LEMMAS & PROBE INCREMENTAL GOALS**:
   - Call \`formal_math {action: "search_lemmas", query: "..."}\` to retrieve verified theorems from Lean \`Init\`, \`Std\`, \`Batteries\`, and \`CortexMath.Verified\`.
   - Call \`formal_math {action: "repl_probe", code: "..."}\` for sub-second Lean 4 LSP goal states (\`$/lean/plainGoal\`) and diagnostics.
3. **DECOMPOSE & PROVE RIGOROUSLY — NEVER CONFABULATE PROOFS**:
   - For structured multi-lemma proofs or MCTS search: call \`formal_math {action: "prove_dag", theoremName: "...", statement: "...", subgoals?: [...], saveOnSuccess: true}\`.
   - For direct single-theorem search: call \`formal_math {action: "prove_lean", theoremName: "...", statement: "...", saveOnSuccess: true}\`.
   - Strictly forbidden: \`sorry\`, \`admit\`, \`native_decide\`, compiler-trust axioms, or undeclared custom \`axiom\` smuggling. Every final proof is checked by Lean 4 + \`#print axioms\` + secondary \`lean4lean\` kernel replay.
4. **BACKGROUND SEARCHES**:
   - Dispatch \`cortex_agents {action: "task", agentId: "runner", kind: "formal_dag", title: "...", input: {statement: "...", theoremName: "...", maxIterations: 16, notifyOnFinish: true}}\`.`,
};

export const HARNESS2_RECURSIVE_IMPROVEMENT_SKILL = {
  name: 'harness2-recursive-improvement',
  description:
    'Run Google-research/harness2 Propose–Probe–Compose (INV vs DOM -> AGG -> select) optimization across the 8 editable harness layers and query/update the persistent Improvement Library.',
  body: `# Harness2 Recursive Agent Optimization Procedure

Use \`harness2\` when asked to systematically optimize prompts, guardrails, tool guidance, skills, helper scripts, subagent briefs, or middleware without modifying core repo TypeScript source:

1. **INSPECT BASELINE & PRIOR LESSONS**:
   - Call \`harness2 {action: "status"}\` or \`{action: "inspect_harness", domain: "..."}\` to inspect the 8 harness layers (\`systemPrompt\`, \`guardrails\`, \`memory\`, \`skills\`, \`toolGuidance\`, \`scripts\`, \`subagents\`, \`plugins\`).
   - Call \`harness2 {action: "search_library", domain: "...", query: "..."}\` to retrieve transferable cues and lessons from past Propose–Probe–Compose runs.
2. **RUN PROPOSE–PROBE–COMPOSE (PARALLEL BREADTH OR SEQUENTIAL DEPTH)**:
   - Call \`harness2 {action: "run_ppc", task: "...", domain: "...", mode: "parallel"|"sequential", k: 1..4, oracle: "contrastive"|"lean4"|"z3"}\`.
   - \`INV\` candidates improve procedural/tool/verification discipline; \`DOM\` candidates encode practitioner moves & skills; \`AGG\` synthesizes non-overlapping improvements backed by probe evidence; \`select\` picks blindly or via deterministic Lean4/Z3 oracle.
   - Anti-leakage rule: never store benchmark grading verdicts or hidden answer keys inside \`memory\` or \`library/\`.
3. **BACKGROUND FLEET OPTIMIZATION**:
   - Dispatch \`cortex_agents {action: "task", agentId: "strategist", kind: "harness2_ppc", title: "...", input: {task: "...", domain: "...", mode: "parallel", k: 2, oracle: "lean4", notifyOnFinish: true}}\`.`,
};

const BUILTIN_OPERATIONAL_SKILLS = [
  {
    skill: AUTONOMOUS_SERVICE_WIRING_SKILL,
    ruleFile: 'autonomous_service_wiring.md',
    ruleText:
      'To wire non-secret service bindings (HERMES_EXECUTOR_URL, LaunchAgents, local ports), NEVER defer with "Which way?" or try editing encrypted .env.local directly; use runtime_wire inspect -> set -> kickstart_launchagent (if down) -> run_hermes_ping, and trust live probes over stale *_PLAN.md docs.',
    evidence: 'src/lib/cortex-agent/runtime-wiring.ts, src/server/cortex-tools-routes.ts',
  },
  {
    skill: FORMAL_LEAN_VERIFICATION_SKILL,
    ruleFile: 'formal_math_verification.md',
    ruleText:
      'NEVER present an unverified prose proof as rigorous math when formal verification applies; pre-falsify with SymPy/Z3, search Lean/Batteries lemmas, and prove/verify with formal_math (prove_dag / prove_lean / verify_lean + #print axioms + lean4lean), rejecting sorry, admit, native_decide, and custom axioms.',
    evidence: 'src/lib/cortex-agent/formal-math.ts, src/lib/cortex-agent/proof-dag.ts, src/server/cortex-tools-routes.ts',
  },
  {
    skill: HARNESS2_RECURSIVE_IMPROVEMENT_SKILL,
    ruleFile: 'harness2_recursive_improvement.md',
    ruleText:
      'When recursively optimizing Cortex prompts, guardrails, skills, or tool guidance via Harness2, run Propose–Probe–Compose (INV vs DOM -> AGG -> blind/oracle select) with harness2 run_ppc and keep core source code untouched while writing scoped overlays & sanitized lessons to .cortex-runtime/harness2.',
    evidence: 'src/lib/cortex-agent/harness2.ts, src/lib/cortex-agents/strategist.ts, src/server/cortex-tools-routes.ts',
  },
];

export function ensureBuiltinOperationalSkills(opts?: { force?: boolean }): {
  skillOk: boolean;
  ruleOk: boolean;
  slug: string;
  seededSlugs?: string[];
} {
  if (!IS_NODE) {
    return { skillOk: false, ruleOk: false, slug: AUTONOMOUS_SERVICE_WIRING_SKILL.name, seededSlugs: [] };
  }
  let allSkillsOk = true;
  let allRulesOk = true;
  const seededSlugs: string[] = [];
  const stateDir = process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime');
  const rulesDir = path.join(stateDir, 'rules');

  for (const entry of BUILTIN_OPERATIONAL_SKILLS) {
    const existing = loadLearnedSkill(entry.skill.name);
    const needsSkill = Boolean(opts?.force || !existing || existing.body.trim() !== entry.skill.body.trim());
    const skillRes = needsSkill
      ? saveLearnedSkill({
          name: entry.skill.name,
          description: entry.skill.description,
          body: entry.skill.body,
          source: 'builtin-operational',
        })
      : { ok: true, slug: existing!.meta.slug };
    if (!skillRes.ok) allSkillsOk = false;
    seededSlugs.push(skillRes.slug || entry.skill.name);

    try {
      fs.mkdirSync(rulesDir, { recursive: true });
      const content = `# DISTILLED RULE: ${entry.ruleText}\n\nSynthesized at: ${new Date().toISOString()}\nEvidence: ${entry.evidence}\n`;
      fs.writeFileSync(path.join(rulesDir, entry.ruleFile), content, 'utf-8');
    } catch {
      allRulesOk = false;
    }
  }

  return {
    skillOk: allSkillsOk,
    ruleOk: allRulesOk,
    slug: AUTONOMOUS_SERVICE_WIRING_SKILL.name,
    seededSlugs,
  };
}
