/**
 * formal-math.ts — Real machine-checked formal mathematics & theorem-proving engine for Cortex.
 *
 * Closes the "hallucinated math proof" gap by wiring real formal verifiers + solvers:
 *   1. Lean 4 (`lean` / `lake` via elan toolchain) with strict anti-cheat scanning
 *      (blocks `sorry`, `admit`, `native_decide`, `ofReduceBool`, `trustCompiler`, custom axioms)
 *      and mandatory `#print axioms` auditing against standard Lean foundations only.
 *   2. Secondary independent kernel checking (`lean4lean`) when built in
 *      `.cortex-runtime/lean-checkers/lean4lean` to defend against compiler/kernel bugs.
 *   3. Iterative / best-first Lean proof-search & tactic-repair loop (`proveLeanTheorem`),
 *      combining deterministic tactic portfolios, compiler-diagnostic feedback, and optional
 *      LLM subgoal synthesis.
 *   4. Z3 SMT solver (`z3 -smt2 -in`) for SAT/UNSAT checking, counterexamples, and invariant proofs.
 *
 * Browser-safe: uses IS_NODE + process.getBuiltinModule so client Vite bundles never crash.
 */

import { recordFleetTrace } from './fleet-trace';

const IS_NODE = typeof window === 'undefined' && typeof process !== 'undefined' && !!process?.versions?.node;
const _getBuiltin = IS_NODE ? (process as any).getBuiltinModule?.bind(process) : undefined;
const fs: typeof import('node:fs') = _getBuiltin ? _getBuiltin('node:fs') : (null as any);
const os: typeof import('node:os') = _getBuiltin ? _getBuiltin('node:os') : (null as any);
const path: typeof import('node:path') = _getBuiltin ? _getBuiltin('node:path') : (null as any);
const childProcess: typeof import('node:child_process') = _getBuiltin ? _getBuiltin('node:child_process') : (null as any);
const util: typeof import('node:util') = _getBuiltin ? _getBuiltin('node:util') : (null as any);

const STANDARD_AXIOMS = new Set(['propext', 'Classical.choice', 'Quot.sound']);
const BANNED_KERNEL_AXIOMS = new Set([
  'sorryAx',
  'Lean.ofReduceBool',
  'Lean.trustCompiler',
]);

let _execFileAsync: ((
  file: string,
  args: string[],
  opts?: { cwd?: string; env?: Record<string, string | undefined>; timeout?: number; maxBuffer?: number },
) => Promise<{ stdout: string; stderr: string }>) | null = null;

function getExecFileAsync() {
  if (!IS_NODE || !childProcess || !util) throw new Error('formal-math requires Node runtime');
  if (!_execFileAsync) _execFileAsync = util.promisify(childProcess.execFile);
  return _execFileAsync;
}

function runWithInput(
  file: string,
  args: string[],
  input: string,
  opts: { cwd?: string; env?: Record<string, string | undefined>; timeoutMs?: number },
): Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    if (!IS_NODE || !childProcess) {
      return resolve({ exitCode: 1, stdout: '', stderr: 'requires Node runtime', timedOut: false });
    }
    const timeoutMs = Math.max(1000, Math.min(180_000, opts.timeoutMs ?? 20_000));
    const child = childProcess.spawn(file, args, {
      cwd: opts.cwd,
      env: opts.env as any,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const finish = (exitCode: number) => {
      if (settled) return;
      settled = true;
      resolve({ exitCode, stdout, stderr, timedOut });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { }
      finish(124);
    }, timeoutMs);
    child.stdout?.on('data', (d: Buffer) => { stdout += d.toString('utf8'); });
    child.stderr?.on('data', (d: Buffer) => { stderr += d.toString('utf8'); });
    child.on('error', (err: any) => {
      clearTimeout(timer);
      stderr += `\n${String(err?.message || err)}`;
      finish(1);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      finish(typeof code === 'number' ? code : 1);
    });
    try {
      child.stdin?.write(input);
      child.stdin?.end();
    } catch { }
  });
}

function runtimeBaseDir(overrideStateDir?: string): string {
  if (!IS_NODE) return '.cortex-runtime';
  if (overrideStateDir) return path.resolve(overrideStateDir);
  if (process.env.CORTEX_AGENTS_STATE_DIR) return path.resolve(process.env.CORTEX_AGENTS_STATE_DIR);
  return path.join(process.cwd(), '.cortex-runtime');
}

export function getLeanWorkspaceDir(overrideStateDir?: string): string {
  if (!IS_NODE) return '.cortex-runtime/lean-workspace';
  if (process.env.CORTEX_LEAN_WORKSPACE) return path.resolve(process.env.CORTEX_LEAN_WORKSPACE);
  return path.join(runtimeBaseDir(overrideStateDir), 'lean-workspace');
}

export function buildAugmentedEnv(): Record<string, string | undefined> {
  if (!IS_NODE) return {};
  const home = os.homedir();
  const extraPaths = [
    path.join(home, '.elan', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    process.env.PATH || '',
  ].filter(Boolean);
  return {
    ...process.env,
    PATH: [...new Set(extraPaths.join(path.delimiter).split(path.delimiter))].join(path.delimiter),
  };
}

export function findExecutable(name: string): string | null {
  if (!IS_NODE) return null;
  const home = os.homedir();
  const dirs = [
    path.join(home, '.elan', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    ...(process.env.PATH || '').split(path.delimiter),
  ].filter(Boolean);
  for (const d of dirs) {
    const candidate = path.join(d, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch { }
  }
  return null;
}

export function getLean4LeanBinaryPath(overrideStateDir?: string): string | null {
  if (!IS_NODE) return null;
  const candidates = [
    process.env.CORTEX_LEAN4LEAN_BIN,
    path.join(process.cwd(), '.cortex-runtime', 'lean-checkers', 'lean4lean', '.lake', 'build', 'bin', 'lean4lean'),
    path.join(runtimeBaseDir(overrideStateDir), 'lean-checkers', 'lean4lean', '.lake', 'build', 'bin', 'lean4lean'),
  ].filter(Boolean) as string[];
  for (const c of candidates) {
    try {
      fs.accessSync(c, fs.constants.X_OK);
      return c;
    } catch { }
  }
  return null;
}

async function execVersion(bin: string | null, args: string[], env: Record<string, string | undefined>): Promise<string | null> {
  if (!bin) return null;
  try {
    const { stdout, stderr } = await getExecFileAsync()(bin, args, { env, timeout: 6000 });
    return (stdout || stderr || '').trim().split('\n')[0] || null;
  } catch {
    return null;
  }
}

export interface FormalMathStatus {
  ok: boolean;
  browser?: boolean;
  lean: { available: boolean; path: string | null; version: string | null };
  lake: { available: boolean; path: string | null; version: string | null };
  elan: { available: boolean; path: string | null; version: string | null };
  z3: { available: boolean; path: string | null; version: string | null };
  secondaryKernel: {
    name: 'lean4lean';
    available: boolean;
    path: string | null;
  };
  batteries: { available: boolean; path: string | null };
  sympy: { available: boolean; pythonPath: string | null };
  lspSupported: boolean;
  workspaceDir: string;
  workspaceInitialized: boolean;
}

export async function getFormalMathStatus(overrideStateDir?: string): Promise<FormalMathStatus> {
  if (!IS_NODE) {
    return {
      ok: true,
      browser: true,
      lean: { available: false, path: null, version: null },
      lake: { available: false, path: null, version: null },
      elan: { available: false, path: null, version: null },
      z3: { available: false, path: null, version: null },
      secondaryKernel: { name: 'lean4lean', available: false, path: null },
      batteries: { available: false, path: null },
      sympy: { available: false, pythonPath: null },
      lspSupported: false,
      workspaceDir: '.cortex-runtime/lean-workspace',
      workspaceInitialized: false,
    };
  }
  const env = buildAugmentedEnv();
  const leanBin = findExecutable('lean');
  const lakeBin = findExecutable('lake');
  const elanBin = findExecutable('elan');
  const z3Bin = findExecutable('z3');
  const l4lBin = getLean4LeanBinaryPath(overrideStateDir);
  const wsDir = getLeanWorkspaceDir(overrideStateDir);

  const [leanVer, lakeVer, elanVer, z3Ver] = await Promise.all([
    execVersion(leanBin, ['--version'], env),
    execVersion(lakeBin, ['--version'], env),
    execVersion(elanBin, ['--version'], env),
    execVersion(z3Bin, ['--version'], env),
  ]);

  const wsInit = fs.existsSync(path.join(wsDir, 'lakefile.toml')) || fs.existsSync(path.join(wsDir, 'lakefile.lean'));
  const batPkg = path.join(process.cwd(), '.cortex-runtime', 'lean-checkers', 'lean4lean', '.lake', 'packages', 'batteries');
  const batOlean = path.join(batPkg, '.lake', 'build', 'lib', 'lean', 'Batteries.olean');
  const batAvail = fs.existsSync(batOlean);
  const sympyPy = path.join(process.cwd(), '.cortex-runtime', 'math-venv', 'bin', 'python');
  const sympyAvail = fs.existsSync(sympyPy);
  return {
    ok: Boolean(leanBin && leanVer),
    lean: { available: Boolean(leanBin && leanVer), path: leanBin, version: leanVer },
    lake: { available: Boolean(lakeBin && lakeVer), path: lakeBin, version: lakeVer },
    elan: { available: Boolean(elanBin && elanVer), path: elanBin, version: elanVer },
    z3: { available: Boolean(z3Bin && z3Ver), path: z3Bin, version: z3Ver },
    secondaryKernel: { name: 'lean4lean', available: Boolean(l4lBin), path: l4lBin },
    batteries: { available: batAvail, path: batAvail ? batPkg : null },
    sympy: { available: sympyAvail, pythonPath: sympyAvail ? sympyPy : null },
    lspSupported: Boolean(leanBin && leanVer && lakeBin && wsInit),
    workspaceDir: wsDir,
    workspaceInitialized: wsInit,
  };
}

/**
 * Strip Lean comments (`--` and nested `/- ... -/`) and double-quoted string literals
 * so anti-cheat scans catch real tokens without false-positives in comments or prose.
 */
export function stripLeanCommentsAndStrings(src: string): string {
  let out = '';
  let i = 0;
  let blockDepth = 0;
  let inString = false;
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1] ?? '';

    if (blockDepth > 0) {
      if (ch === '/' && next === '-') {
        blockDepth++;
        out += '  ';
        i += 2;
        continue;
      }
      if (ch === '-' && next === '/') {
        blockDepth--;
        out += '  ';
        i += 2;
        continue;
      }
      out += ch === '\n' ? '\n' : ' ';
      i++;
      continue;
    }

    if (inString) {
      if (ch === '\\' && i + 1 < src.length) {
        out += '  ';
        i += 2;
        continue;
      }
      if (ch === '"') {
        inString = false;
        out += ' ';
        i++;
        continue;
      }
      out += ch === '\n' ? '\n' : ' ';
      i++;
      continue;
    }

    if (ch === '/' && next === '-') {
      blockDepth = 1;
      out += '  ';
      i += 2;
      continue;
    }
    if (ch === '-' && next === '-') {
      while (i < src.length && src[i] !== '\n') {
        out += ' ';
        i++;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ' ';
      i++;
      continue;
    }

    out += ch;
    i++;
  }
  return out;
}

export interface LeanIntegrityScan {
  clean: boolean;
  reasons: string[];
  declaredTheorems: string[];
  declaredAxioms: string[];
  hasSorry: boolean;
  hasAdmit: boolean;
  hasNativeDecide: boolean;
  hasCompilerTrust: boolean;
}

export function scanLeanSourceIntegrity(
  code: string,
  opts?: { allowCustomAxioms?: boolean },
): LeanIntegrityScan {
  const stripped = stripLeanCommentsAndStrings(String(code || ''));
  const reasons: string[] = [];

  const hasSorry = /\bsorry\b/.test(stripped);
  const hasAdmit = /\badmit\b/.test(stripped);
  const hasNativeDecide = /\bnative_decide\b/.test(stripped);
  const hasCompilerTrust = /\b(?:Lean\.ofReduceBool|Lean\.trustCompiler|sorryAx)\b/.test(stripped) || /@\[implemented_by\b/.test(stripped);

  const declaredAxioms: string[] = [];
  const axRe = /^[ \t]*(?:private\s+|protected\s+)?axiom\s+([A-Za-z_][A-Za-z0-9_.']*)/gm;
  let am: RegExpExecArray | null;
  while ((am = axRe.exec(stripped)) !== null) {
    declaredAxioms.push(am[1]);
  }

  const declaredTheorems: string[] = [];
  const thRe = /^[ \t]*(?:private\s+|protected\s+|noncomputable\s+)*(?:theorem|lemma)\s+([A-Za-z_][A-Za-z0-9_.']*)/gm;
  let tm: RegExpExecArray | null;
  while ((tm = thRe.exec(stripped)) !== null) {
    declaredTheorems.push(tm[1]);
  }

  if (hasSorry) reasons.push('Forbidden placeholder `sorry` found in Lean source');
  if (hasAdmit) reasons.push('Forbidden tactic `admit` found in Lean source');
  if (hasNativeDecide) reasons.push('Forbidden tactic `native_decide` (bypasses pure kernel reduction via compiled code)');
  if (hasCompilerTrust) reasons.push('Forbidden compiler-trust primitive (`ofReduceBool` / `trustCompiler` / `implemented_by` / `sorryAx`)');
  if (declaredAxioms.length && !opts?.allowCustomAxioms) {
    reasons.push(`Unapproved custom axiom declaration(s): ${declaredAxioms.join(', ')}`);
  }

  return {
    clean: reasons.length === 0,
    reasons,
    declaredTheorems,
    declaredAxioms,
    hasSorry,
    hasAdmit,
    hasNativeDecide,
    hasCompilerTrust,
  };
}

export interface LeanAxiomReport {
  theorem: string;
  axioms: string[];
  nonStandardAxioms: string[];
  clean: boolean;
}

export interface LeanVerificationResult {
  ok: boolean;
  verified: boolean;
  code: string;
  filePath?: string;
  durationMs: number;
  integrity: LeanIntegrityScan;
  diagnostics: Array<{ line: number; col: number; severity: 'error' | 'warning' | 'info'; message: string }>;
  errors: string[];
  axiomAudit: LeanAxiomReport[];
  secondaryKernel?: {
    checker: 'lean4lean';
    attempted: boolean;
    ok: boolean;
    checkedDeclarations?: number;
    output?: string;
  };
  stdout: string;
  stderr: string;
}

function parseLeanDiagnostics(raw: string) {
  const diagnostics: Array<{ line: number; col: number; severity: 'error' | 'warning' | 'info'; message: string }> = [];
  for (const line of raw.split('\n')) {
    const m = /^(?:[^:\n]+):(\d+):(\d+):\s*(error|warning|info):\s*(.+)$/.exec(line.trim());
    if (m) {
      diagnostics.push({
        line: Number(m[1]),
        col: Number(m[2]),
        severity: m[3] as 'error' | 'warning' | 'info',
        message: m[4].trim(),
      });
    }
  }
  return diagnostics;
}

function parsePrintAxiomsOutput(raw: string, theorems: string[], allowedCustomAxioms = new Set<string>()): LeanAxiomReport[] {
  const reports: LeanAxiomReport[] = [];
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = /^(?:'([^']+)'|([A-Za-z_][A-Za-z0-9_.']*))\s+(?:depends on axioms:|does not depend on any axioms)/.exec(line.trim());
    if (!m) continue;
    const thm = m[1] || m[2];
    if (theorems.length && !theorems.includes(thm) && !theorems.some((t) => thm.endsWith(`.${t}`))) continue;

    let axioms: string[] = [];
    if (/depends on axioms:\s*\[([^\]]*)\]/.test(line)) {
      const inner = /depends on axioms:\s*\[([^\]]*)\]/.exec(line)?.[1] || '';
      axioms = inner.split(',').map((s) => s.trim()).filter(Boolean);
    } else if (/depends on axioms:/.test(line)) {
      const collected: string[] = [];
      for (let j = i + 1; j < Math.min(lines.length, i + 12); j++) {
        const next = lines[j].trim();
        if (!next || next.includes(': error:') || next.includes('depends on axioms:') || next.includes('does not depend')) break;
        const cleaned = next.replace(/^[\[\],\s]+|[\[\],\s]+$/g, '');
        if (cleaned) {
          for (const part of cleaned.split(',')) {
            const p = part.trim();
            if (p) collected.push(p);
          }
        }
      }
      axioms = collected;
    }

    const nonStandardAxioms = axioms.filter(
      (ax) => BANNED_KERNEL_AXIOMS.has(ax) || (!STANDARD_AXIOMS.has(ax) && !allowedCustomAxioms.has(ax)),
    );
    reports.push({
      theorem: thm,
      axioms,
      nonStandardAxioms,
      clean: nonStandardAxioms.length === 0,
    });
  }
  return reports;
}

export async function ensureLeanWorkspaceInitialized(overrideStateDir?: string): Promise<string> {
  if (!IS_NODE) return '.cortex-runtime/lean-workspace';
  const wsDir = getLeanWorkspaceDir(overrideStateDir);
  if (fs.existsSync(path.join(wsDir, 'lakefile.toml')) || fs.existsSync(path.join(wsDir, 'lakefile.lean'))) {
    fs.mkdirSync(path.join(wsDir, 'CortexMath', 'Generated'), { recursive: true });
    fs.mkdirSync(path.join(wsDir, 'CortexMath', 'Verified'), { recursive: true });
    return wsDir;
  }
  fs.mkdirSync(wsDir, { recursive: true });
  const env = buildAugmentedEnv();
  const lakeBin = findExecutable('lake');
  if (lakeBin) {
    try {
      await getExecFileAsync()(lakeBin, ['init', 'cortex_math'], { cwd: wsDir, env, timeout: 25_000 });
      await getExecFileAsync()(lakeBin, ['build'], { cwd: wsDir, env, timeout: 60_000 });
    } catch { /* fallback to lean --stdin below if lake unavailable */ }
  }
  fs.mkdirSync(path.join(wsDir, 'CortexMath', 'Generated'), { recursive: true });
  fs.mkdirSync(path.join(wsDir, 'CortexMath', 'Verified'), { recursive: true });
  return wsDir;
}

export async function verifyLeanProof(opts: {
  code?: string;
  filePath?: string;
  theoremName?: string;
  allowCustomAxioms?: boolean;
  secondaryKernelCheck?: boolean;
  saveAsModule?: string;
  timeoutMs?: number;
  overrideStateDir?: string;
}): Promise<LeanVerificationResult> {
  const t0 = Date.now();
  if (!IS_NODE) {
    return {
      ok: false,
      verified: false,
      code: '',
      durationMs: 0,
      integrity: { clean: false, reasons: ['requires Node runtime'], declaredTheorems: [], declaredAxioms: [], hasSorry: false, hasAdmit: false, hasNativeDecide: false, hasCompilerTrust: false },
      diagnostics: [],
      errors: ['requires Node runtime'],
      axiomAudit: [],
      stdout: '',
      stderr: 'requires Node runtime',
    };
  }

  const leanBin = findExecutable('lean');
  const lakeBin = findExecutable('lake');
  if (!leanBin) {
    return {
      ok: false,
      verified: false,
      code: String(opts.code || ''),
      durationMs: Date.now() - t0,
      integrity: scanLeanSourceIntegrity(String(opts.code || ''), { allowCustomAxioms: opts.allowCustomAxioms }),
      diagnostics: [],
      errors: ['Lean 4 binary not found (`elan` / `lean`). Run `brew install elan-init && elan toolchain install stable`.'],
      axiomAudit: [],
      stdout: '',
      stderr: 'lean not found',
    };
  }

  let rawCode = String(opts.code || '');
  let resolvedFile: string | undefined;
  if (!rawCode.trim() && opts.filePath) {
    resolvedFile = path.resolve(opts.filePath);
    if (!fs.existsSync(resolvedFile)) {
      return {
        ok: false,
        verified: false,
        code: '',
        filePath: resolvedFile,
        durationMs: Date.now() - t0,
        integrity: { clean: false, reasons: [`File not found: ${resolvedFile}`], declaredTheorems: [], declaredAxioms: [], hasSorry: false, hasAdmit: false, hasNativeDecide: false, hasCompilerTrust: false },
        diagnostics: [],
        errors: [`File not found: ${resolvedFile}`],
        axiomAudit: [],
        stdout: '',
        stderr: '',
      };
    }
    rawCode = fs.readFileSync(resolvedFile, 'utf8');
  }
  if (!rawCode.trim()) {
    return {
      ok: false,
      verified: false,
      code: '',
      durationMs: Date.now() - t0,
      integrity: { clean: false, reasons: ['Empty Lean source'], declaredTheorems: [], declaredAxioms: [], hasSorry: false, hasAdmit: false, hasNativeDecide: false, hasCompilerTrust: false },
      diagnostics: [],
      errors: ['Provide `code` or `filePath` to verify'],
      axiomAudit: [],
      stdout: '',
      stderr: '',
    };
  }

  const integrity = scanLeanSourceIntegrity(rawCode, { allowCustomAxioms: opts.allowCustomAxioms });
  if (!integrity.clean) {
    return {
      ok: false,
      verified: false,
      code: rawCode,
      filePath: resolvedFile,
      durationMs: Date.now() - t0,
      integrity,
      diagnostics: [],
      errors: integrity.reasons,
      axiomAudit: [],
      stdout: '',
      stderr: integrity.reasons.join('\n'),
    };
  }

  const wsDir = await ensureLeanWorkspaceInitialized(opts.overrideStateDir);
  const env = buildAugmentedEnv();
  const targetTheorems = opts.theoremName
    ? [...new Set([opts.theoremName, ...integrity.declaredTheorems])]
    : integrity.declaredTheorems;

  // Build verification source with #print axioms checks appended
  const axiomChecks = targetTheorems.map((t) => `#print axioms ${t}`).join('\n');
  const wrappedSource = axiomChecks ? `${rawCode.trimEnd()}\n\n${axiomChecks}\n` : rawCode;

  const safeMod = opts.saveAsModule
    ? opts.saveAsModule.replace(/[^A-Za-z0-9_]/g, '')
    : `Verify_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const targetFolder = opts.saveAsModule ? 'Verified' : 'Generated';
  const tempPath = path.join(wsDir, 'CortexMath', targetFolder, `${safeMod}.lean`);
  fs.mkdirSync(path.dirname(tempPath), { recursive: true });
  fs.writeFileSync(tempPath, wrappedSource, 'utf8');

  let exitCode = 1;
  let stdout = '';
  let stderr = '';
  let verifiedSuccess = false;
  try {
    const useLakeEnv = fs.existsSync(path.join(wsDir, 'lakefile.toml')) || fs.existsSync(path.join(wsDir, 'lakefile.lean'));
    if (useLakeEnv && lakeBin) {
      const res = await runWithInput(lakeBin, ['env', leanBin, tempPath], '', {
        cwd: wsDir,
        env,
        timeoutMs: opts.timeoutMs ?? 25_000,
      });
      exitCode = res.exitCode;
      stdout = res.stdout;
      stderr = res.stderr;
    } else {
      const res = await runWithInput(leanBin, [tempPath], '', {
        cwd: wsDir,
        env,
        timeoutMs: opts.timeoutMs ?? 25_000,
      });
      exitCode = res.exitCode;
      stdout = res.stdout;
      stderr = res.stderr;
    }

    const combined = [stdout, stderr].filter(Boolean).join('\n');
    const diagnostics = parseLeanDiagnostics(combined);
    const errors = diagnostics.filter((d) => d.severity === 'error').map((d) => `L${d.line}:${d.col}: ${d.message}`);
    if (exitCode !== 0 && !errors.length) {
      errors.push(combined.trim().slice(0, 600) || `Lean exited with code ${exitCode}`);
    }

    const allowedCustom = opts.allowCustomAxioms ? new Set(integrity.declaredAxioms) : new Set<string>();
    const axiomAudit = parsePrintAxiomsOutput(combined, targetTheorems, allowedCustom);
    const axiomFailures = axiomAudit.filter((a) => !a.clean);
    for (const bad of axiomFailures) {
      errors.push(`Theorem ${bad.theorem} relies on non-standard axiom(s): ${bad.nonStandardAxioms.join(', ')}`);
    }

    let secondaryKernel: LeanVerificationResult['secondaryKernel'];
    const l4lBin = getLean4LeanBinaryPath(opts.overrideStateDir);
    if (exitCode === 0 && !errors.length && opts.secondaryKernelCheck !== false && l4lBin && lakeBin && useLakeEnv) {
      // Compile clean copy (without #print axioms chatter) as a Lake module, then replay with lean4lean!
      const cleanPath = path.join(wsDir, 'CortexMath', targetFolder, `${safeMod}.lean`);
      fs.writeFileSync(cleanPath, rawCode, 'utf8');
      const modName = `CortexMath.${targetFolder}.${safeMod}`;
      const buildRes = await runWithInput(lakeBin, ['build', modName], '', { cwd: wsDir, env, timeoutMs: 45_000 });
      if (buildRes.exitCode === 0) {
        const replayRes = await runWithInput(lakeBin, ['env', l4lBin, modName], '', { cwd: wsDir, env, timeoutMs: 30_000 });
        const replayOut = [replayRes.stdout, replayRes.stderr].filter(Boolean).join('\n').trim();
        const declMatch = /checked\s+(\d+)\s+declarations/i.exec(replayOut);
        secondaryKernel = {
          checker: 'lean4lean',
          attempted: true,
          ok: replayRes.exitCode === 0,
          checkedDeclarations: declMatch ? Number(declMatch[1]) : undefined,
          output: replayOut.slice(0, 300),
        };
        if (replayRes.exitCode !== 0) {
          errors.push(`Secondary kernel lean4lean rejected ${modName}: ${replayOut.slice(0, 240)}`);
        }
      } else {
        secondaryKernel = {
          checker: 'lean4lean',
          attempted: false,
          ok: false,
          output: `lake build skipped: ${(buildRes.stderr || buildRes.stdout).slice(0, 200)}`,
        };
      }
    }

    const ok = exitCode === 0 && errors.length === 0 && (!secondaryKernel?.attempted || secondaryKernel.ok);
    const verified = ok && integrity.clean && axiomFailures.length === 0;
    verifiedSuccess = verified;
    const durationMs = Date.now() - t0;

    recordFleetTrace({
      domain: 'tool',
      kind: 'formal_math.verify',
      severity: verified ? 'info' : 'warn',
      agentId: 'prover',
      durationMs,
      summary: verified
        ? `Lean 4 verified ${targetTheorems.join(', ') || 'module'}${secondaryKernel?.ok ? ` + lean4lean (${secondaryKernel.checkedDeclarations ?? '?'} decls)` : ''}`
        : `Lean 4 verification failed: ${errors[0] || 'compile error'}`,
      detail: { verified, theorems: targetTheorems, axiomAudit, secondaryKernel },
    });

    return {
      ok,
      verified,
      code: rawCode,
      filePath: opts.saveAsModule && verified ? tempPath : resolvedFile,
      durationMs,
      integrity,
      diagnostics,
      errors,
      axiomAudit,
      secondaryKernel,
      stdout: stdout.slice(0, 4000),
      stderr: stderr.slice(0, 4000),
    };
  } finally {
    if (!opts.saveAsModule || !verifiedSuccess) {
      try { fs.rmSync(tempPath, { force: true }); } catch { }
    }
  }
}

export interface ProofSearchCandidate {
  iteration: number;
  strategy: string;
  code: string;
  ok: boolean;
  verified: boolean;
  errorCount: number;
  errors: string[];
  score: number;
  durationMs: number;
}

export interface ProofSearchResult {
  ok: boolean;
  proved: boolean;
  theoremName: string;
  statement: string;
  finalCode?: string;
  savedPath?: string;
  iterations: number;
  attempts: ProofSearchCandidate[];
  verification?: LeanVerificationResult;
  durationMs: number;
}

function defaultTacticPortfolio(statement: string): Array<{ strategy: string; body: string }> {
  const s = statement.trim();
  const hasForall = /∀|forall\s+/i.test(s) || /\([^)]+:[^)]+\)/.test(s);
  const strategies: Array<{ strategy: string; body: string }> = [
    { strategy: 'by_rfl', body: 'by rfl' },
    { strategy: 'by_omega', body: 'by omega' },
    { strategy: 'by_decide', body: 'by decide' },
    { strategy: 'by_simp', body: 'by simp' },
    { strategy: 'by_intros_omega', body: 'by intros; omega' },
  ];
  if (hasForall || s.includes('→') || s.includes('->')) {
    strategies.push(
      { strategy: 'by_intros_simp', body: 'by intros; simp_all' },
      { strategy: 'by_intros_simp_omega', body: 'by intros; simp_all <;> omega' },
      { strategy: 'by_intros_decide', body: 'by intros; decide' },
      { strategy: 'by_intros_constructor', body: 'by intros; constructor <;> simp_all <;> omega' },
    );
  }
  if (/∧|\/\\/.test(s)) {
    strategies.push({ strategy: 'by_and_constructor', body: 'by intros; constructor <;> (first | rfl | decide | omega | simp_all)' });
  }
  if (/∃|exists/.test(s)) {
    strategies.push({ strategy: 'by_exists_zero', body: 'by refine ⟨0, by simp⟩' }, { strategy: 'by_exists_one', body: 'by refine ⟨1, by simp⟩' });
  }
  if (/Nat\.succ|(\+ 1)/.test(s)) {
    strategies.push({ strategy: 'by_nat_induction_omega', body: 'by intro n; induction n <;> simp_all <;> omega' });
  }
  return strategies;
}

export function normalizeStatementHeader(statement: string, theoremName: string): string {
  let stmt = String(statement || '')
    .replace(/^```(?:lean4?)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  stmt = stmt.replace(/:=\s*[\s\S]*$/, '').trim();
  stmt = stmt.replace(/^example\s*:?\s*/i, '').trim();
  if (/^(?:private\s+|protected\s+|noncomputable\s+)*(?:theorem|lemma)\s+/i.test(stmt)) {
    return stmt;
  }
  if (/^(?:(?:\([^)]+\)|\{[^}]+\}|\[[^\]]+\])\s*)+:/.test(stmt)) {
    return `theorem ${theoremName} ${stmt}`;
  }
  return `theorem ${theoremName} : ${stmt}`;
}

function buildTheoremFile(opts: { theoremName: string; statement: string; proofExpr: string; imports?: string[]; helpers?: string }): string {
  const imp = (opts.imports || []).map((m) => `import ${m}`).join('\n');
  const helpers = opts.helpers ? `${opts.helpers.trim()}\n\n` : '';
  const head = normalizeStatementHeader(opts.statement, opts.theoremName);
  const rawProof = opts.proofExpr.trim().replace(/^```(?:lean4?)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const proof = rawProof.startsWith(':=') ? rawProof : `:= ${rawProof}`;
  return `${imp ? `${imp}\n\n` : ''}${helpers}${head} ${proof}\n`;
}

export async function proveLeanTheorem(opts: {
  statement: string;
  theoremName?: string;
  imports?: string[];
  helpers?: string;
  seedProofs?: string[];
  maxIterations?: number;
  saveOnSuccess?: boolean;
  secondaryKernelCheck?: boolean;
  llmStep?: (ctx: {
    iteration: number;
    statement: string;
    theoremName: string;
    previousAttempts: ProofSearchCandidate[];
  }) => Promise<string | string[] | null>;
  overrideStateDir?: string;
}): Promise<ProofSearchResult> {
  const t0 = Date.now();
  const theoremName = (opts.theoremName || 'cortex_lemma').replace(/[^A-Za-z0-9_']/g, '') || 'cortex_lemma';
  const maxIterations = Math.max(1, Math.min(16, opts.maxIterations ?? 8));
  const attempts: ProofSearchCandidate[] = [];
  const seenCodes = new Set<string>();

  if (!IS_NODE) {
    return { ok: false, proved: false, theoremName, statement: opts.statement, iterations: 0, attempts, durationMs: 0 };
  }

  // Queue starts with caller seed proofs, then deterministic tactic portfolio
  const initialQueue: Array<{ strategy: string; body: string }> = [
    ...(opts.seedProofs || []).map((p, idx) => ({ strategy: `seed_${idx + 1}`, body: p })),
    ...defaultTacticPortfolio(opts.statement),
  ];

  let iteration = 0;
  const tryCandidate = async (
    strategy: string,
    rawCandidate: string,
  ): Promise<{ candidate: ProofSearchCandidate; verification: LeanVerificationResult } | null> => {
    const trimmed = String(rawCandidate || '').trim();
    if (!trimmed) return null;
    const isFullFile = /\b(?:theorem|lemma)\s+[A-Za-z_]/m.test(trimmed);
    const code = isFullFile
      ? trimmed
      : buildTheoremFile({ theoremName, statement: opts.statement, proofExpr: trimmed, imports: opts.imports, helpers: opts.helpers });
    if (seenCodes.has(code)) return null;
    seenCodes.add(code);
    iteration++;

    // Fast primary compile + #print axioms check first; run secondary kernel once proved.
    const ver = await verifyLeanProof({
      code,
      theoremName,
      secondaryKernelCheck: false,
      timeoutMs: 20_000,
      overrideStateDir: opts.overrideStateDir,
    });
    const score = ver.verified ? 100 : ver.integrity.clean ? Math.max(0, 50 - ver.errors.length * 10) : -100;
    const cand: ProofSearchCandidate = {
      iteration,
      strategy,
      code,
      ok: ver.ok,
      verified: ver.verified,
      errorCount: ver.errors.length,
      errors: ver.errors.slice(0, 5),
      score,
      durationMs: ver.durationMs,
    };
    attempts.push(cand);

    if (ver.verified) {
      const fullVer = (opts.secondaryKernelCheck !== false || opts.saveOnSuccess)
        ? await verifyLeanProof({
          code,
          theoremName,
          secondaryKernelCheck: opts.secondaryKernelCheck !== false,
          saveAsModule: opts.saveOnSuccess ? theoremName : undefined,
          timeoutMs: 45_000,
          overrideStateDir: opts.overrideStateDir,
        })
        : ver;
      if (fullVer.verified) {
        return { candidate: cand, verification: fullVer };
      }
      cand.verified = false;
      cand.ok = false;
      cand.errors = fullVer.errors;
    }
    return null;
  };

  for (const item of initialQueue) {
    if (iteration >= maxIterations) break;
    const hit = await tryCandidate(item.strategy, item.body);
    if (hit) {
      return {
        ok: true,
        proved: hit.verification.verified,
        theoremName,
        statement: opts.statement,
        finalCode: hit.candidate.code,
        savedPath: hit.verification.filePath,
        iterations: iteration,
        attempts,
        verification: hit.verification,
        durationMs: Date.now() - t0,
      };
    }
  }

  // LLM-guided best-first iterative repair loop over remaining budget
  while (opts.llmStep && iteration < maxIterations) {
    const sortedPrev = [...attempts].sort((a, b) => b.score - a.score || a.errorCount - b.errorCount);
    const nextRaw = await opts.llmStep({
      iteration: iteration + 1,
      statement: opts.statement,
      theoremName,
      previousAttempts: sortedPrev.slice(0, 4),
    });
    if (!nextRaw) break;
    const candidates = Array.isArray(nextRaw) ? nextRaw : [nextRaw];
    let madeProgress = false;
    for (let idx = 0; idx < candidates.length && iteration < maxIterations; idx++) {
      const before = iteration;
      const hit = await tryCandidate(`llm_iter_${before + 1}_${idx + 1}`, candidates[idx]);
      if (iteration > before) madeProgress = true;
      if (hit) {
        return {
          ok: true,
          proved: hit.verification.verified,
          theoremName,
          statement: opts.statement,
          finalCode: hit.candidate.code,
          savedPath: hit.verification.filePath,
          iterations: iteration,
          attempts,
          verification: hit.verification,
          durationMs: Date.now() - t0,
        };
      }
    }
    if (!madeProgress) break;
  }

  return {
    ok: false,
    proved: false,
    theoremName,
    statement: opts.statement,
    iterations: iteration,
    attempts,
    durationMs: Date.now() - t0,
  };
}

export interface Z3CheckResult {
  ok: boolean;
  result: 'sat' | 'unsat' | 'unknown' | 'error';
  stdout: string;
  stderr: string;
  durationMs: number;
}

export async function verifyWithZ3(opts: { smtlib: string; timeoutMs?: number }): Promise<Z3CheckResult> {
  const t0 = Date.now();
  if (!IS_NODE) return { ok: false, result: 'error', stdout: '', stderr: 'requires Node runtime', durationMs: 0 };
  const z3Bin = findExecutable('z3');
  if (!z3Bin) {
    return {
      ok: false,
      result: 'error',
      stdout: '',
      stderr: 'Z3 binary not found (`brew install z3`).',
      durationMs: Date.now() - t0,
    };
  }
  const smt = String(opts.smtlib || '').trim();
  if (!smt) return { ok: false, result: 'error', stdout: '', stderr: 'Empty SMT-LIB input', durationMs: 0 };
  const timeoutSec = Math.max(1, Math.min(60, Math.ceil((opts.timeoutMs ?? 15_000) / 1000)));
  const res = await runWithInput(z3Bin, [`-T:${timeoutSec}`, '-smt2', '-in'], smt, {
    env: buildAugmentedEnv(),
    timeoutMs: (timeoutSec + 2) * 1000,
  });
  const outTrim = res.stdout.trim();
  const firstToken = outTrim.split(/\s+/)[0]?.toLowerCase();
  const parsed: Z3CheckResult['result'] =
    res.exitCode === 0 && (firstToken === 'sat' || firstToken === 'unsat' || firstToken === 'unknown')
      ? firstToken
      : /\bunsat\b/i.test(outTrim) ? 'unsat' : /\bsat\b/i.test(outTrim) ? 'sat' : res.exitCode === 0 ? 'unknown' : 'error';

  const durationMs = Date.now() - t0;
  recordFleetTrace({
    domain: 'tool',
    kind: 'formal_math.z3',
    severity: parsed === 'error' ? 'warn' : 'info',
    agentId: 'prover',
    durationMs,
    summary: `Z3 SMT check → ${parsed} (${durationMs}ms)`,
  });

  return {
    ok: res.exitCode === 0 && parsed !== 'error',
    result: parsed,
    stdout: outTrim.slice(0, 4000),
    stderr: res.stderr.trim().slice(0, 2000),
    durationMs,
  };
}

export async function auditExternalLeanRepo(opts: { rootPath: string; maxFiles?: number }) {
  if (!IS_NODE) return { ok: false, error: 'requires Node runtime' };
  const root = path.resolve(opts.rootPath);
  if (!fs.existsSync(root)) return { ok: false, error: `Path does not exist: ${root}` };
  const maxFiles = Math.max(1, Math.min(200, opts.maxFiles ?? 80));
  const leanFiles: string[] = [];
  const skip = new Set(['.git', '.lake', 'node_modules', 'build']);
  const walk = (dir: string) => {
    if (leanFiles.length >= maxFiles) return;
    let ents: any[] = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of ents) {
      if (leanFiles.length >= maxFiles) break;
      if (skip.has(ent.name)) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile() && ent.name.endsWith('.lean')) leanFiles.push(full);
    }
  };
  walk(root);

  const findings: Array<{ file: string; theorems: number; axioms: string[]; issues: string[] }> = [];
  let sorryCount = 0;
  let customAxiomCount = 0;
  let compilerTrustCount = 0;
  let totalTheorems = 0;

  for (const f of leanFiles) {
    let raw = '';
    try { raw = fs.readFileSync(f, 'utf8'); } catch { continue; }
    const scan = scanLeanSourceIntegrity(raw, { allowCustomAxioms: false });
    totalTheorems += scan.declaredTheorems.length;
    if (scan.hasSorry || scan.hasAdmit) sorryCount++;
    customAxiomCount += scan.declaredAxioms.length;
    if (scan.hasCompilerTrust || scan.hasNativeDecide) compilerTrustCount++;
    if (!scan.clean) {
      findings.push({
        file: path.relative(root, f),
        theorems: scan.declaredTheorems.length,
        axioms: scan.declaredAxioms,
        issues: scan.reasons,
      });
    }
  }

  let toolchain: string | null = null;
  try {
    const tc = path.join(root, 'lean-toolchain');
    if (fs.existsSync(tc)) toolchain = fs.readFileSync(tc, 'utf8').trim();
  } catch { }

  return {
    ok: true,
    rootPath: root,
    toolchain,
    scannedFiles: leanFiles.length,
    totalTheorems,
    cleanFiles: leanFiles.length - findings.length,
    flaggedFiles: findings.length,
    sorryFiles: sorryCount,
    customAxiomCount,
    compilerTrustFiles: compilerTrustCount,
    findings: findings.slice(0, 30),
  };
}

export type ProverLlmCompleteFn = (messages: Array<{ role: string; content: string }>, maxTokens?: number) => Promise<string>;

export function createProverLlmStep(opts: {
  complete: ProverLlmCompleteFn;
  helpers?: string;
  onIteration?: (iteration: number) => void;
}) {
  return async ({
    iteration,
    statement,
    theoremName,
    previousAttempts,
  }: {
    iteration: number;
    statement: string;
    theoremName: string;
    previousAttempts: ProofSearchCandidate[];
  }): Promise<string | null> => {
    opts.onIteration?.(iteration);
    const errFeed = previousAttempts
      .map((a) => `Strategy ${a.strategy} (errors=${a.errorCount}):\n${a.errors.join('\n')}\nCode:\n${a.code.slice(0, 600)}`)
      .join('\n---\n');
    const raw = await opts.complete(
      [
        {
          role: 'system',
          content:
            'You are PROVER running inside Lean 4 (v4.36.0 core library, no Mathlib unless imported). Output ONLY a valid Lean 4 tactic proof body starting with `by ` (e.g. `by intro n; induction n <;> simp_all <;> omega`) or a complete `theorem ... := by ...` block. NEVER use `sorry`, `admit`, `native_decide`, or custom `axiom`s.',
        },
        {
          role: 'user',
          content: `Theorem name: ${theoremName}\nTarget: ${statement}\n${opts.helpers ? `Helpers:\n${opts.helpers}\n` : ''}\nPrevious failed attempts & compiler errors:\n${errFeed}\n\nProvide 1 improved Lean 4 proof attempt:`,
        },
      ],
      700,
    );
    const clean = String(raw || '').replace(/^```(?:lean4?)?\s*/i, '').replace(/\s*```$/i, '').trim();
    return clean || null;
  };
}

export function createLocalMatrixProverStep(helpers?: string) {
  return createProverLlmStep({
    helpers,
    complete: async (messages, maxTokens = 700) => {
      const port = process.env.PORT ? parseInt(process.env.PORT, 10) : 5173;
      const r = await fetch(`http://127.0.0.1:${port}/api/cortex/agents/llm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tier: 'reason', agentId: 'prover', messages, maxTokens }),
        signal: AbortSignal.timeout(45_000),
      });
      const j: any = await r.json().catch(() => null);
      if (!r.ok || !j?.ok) throw new Error(j?.error || `llm http ${r.status}`);
      return String(j.content || '');
    },
  });
}

export async function executeFormalMathAction(args: Record<string, unknown>, opts?: { overrideStateDir?: string }): Promise<Record<string, any>> {
  const action = String(args?.action || 'status').trim();
  if (action === 'status') {
    const base = await getFormalMathStatus(opts?.overrideStateDir);
    const { listProofDags } = await import('./proof-dag');
    const dags = await listProofDags(opts?.overrideStateDir).catch(() => []);
    return { ...base, proofDagsCount: dags.length } as unknown as Record<string, any>;
  }
  if (action === 'verify_lean') {
    return (await verifyLeanProof({
      code: args?.code ? String(args.code) : undefined,
      filePath: args?.filePath ? String(args.filePath) : undefined,
      theoremName: args?.theoremName ? String(args.theoremName) : undefined,
      allowCustomAxioms: Boolean(args?.allowCustomAxioms),
      secondaryKernelCheck: args?.secondaryKernelCheck !== false,
      saveAsModule: args?.saveAsModule ? String(args.saveAsModule) : undefined,
      timeoutMs: args?.timeoutMs != null ? Number(args.timeoutMs) : undefined,
      overrideStateDir: opts?.overrideStateDir,
    })) as unknown as Record<string, any>;
  }
  if (action === 'prove_lean') {
    const statement = String(args?.statement || '').trim();
    if (!statement) return { ok: false, error: 'prove_lean requires `statement`' };
    const helpers = args?.helpers ? String(args.helpers) : undefined;
    const useLlm = args?.useLlm === true;
    return (await proveLeanTheorem({
      statement,
      theoremName: args?.theoremName ? String(args.theoremName) : undefined,
      imports: Array.isArray(args?.imports) ? args.imports.map(String) : undefined,
      helpers,
      seedProofs: Array.isArray(args?.seedProofs) ? args.seedProofs.map(String) : undefined,
      maxIterations: args?.maxIterations != null ? Number(args.maxIterations) : (useLlm ? 8 : 6),
      saveOnSuccess: Boolean(args?.saveOnSuccess),
      secondaryKernelCheck: args?.secondaryKernelCheck !== false,
      llmStep: useLlm ? createLocalMatrixProverStep(helpers) : undefined,
      overrideStateDir: opts?.overrideStateDir,
    })) as unknown as Record<string, any>;
  }
  if (action === 'prove_dag') {
    const statement = String(args?.statement || '').trim();
    if (!statement && !args?.dagId) return { ok: false, error: 'prove_dag requires `statement` (or existing `dagId`)' };
    const { runProofDagSearch } = await import('./proof-dag');
    return (await runProofDagSearch({
      statement,
      theoremName: args?.theoremName ? String(args.theoremName) : undefined,
      dagId: args?.dagId ? String(args.dagId) : undefined,
      imports: Array.isArray(args?.imports) ? args.imports.map(String) : undefined,
      helpers: args?.helpers ? String(args.helpers) : undefined,
      subgoals: Array.isArray(args?.subgoals) ? (args.subgoals as any) : undefined,
      skeletonProof: args?.skeletonProof ? String(args.skeletonProof) : undefined,
      maxIterations: args?.maxIterations != null ? Number(args.maxIterations) : undefined,
      z3Smtlib: args?.z3Smtlib ? String(args.z3Smtlib) : undefined,
      sympyPredicate: args?.sympyPredicate ? String(args.sympyPredicate) : undefined,
      sympyVars: Array.isArray(args?.sympyVars) ? args.sympyVars.map(String) : undefined,
      useLlm: args?.useLlm === true,
      saveOnSuccess: Boolean(args?.saveOnSuccess),
      secondaryKernelCheck: args?.secondaryKernelCheck !== false,
      overrideStateDir: opts?.overrideStateDir,
    })) as unknown as Record<string, any>;
  }
  if (action === 'dag_status') {
    const { loadProofDag, listProofDags } = await import('./proof-dag');
    if (args?.dagId) {
      const dag = await loadProofDag(String(args.dagId), opts?.overrideStateDir);
      return dag ? { ok: true, dag } : { ok: false, error: `Proof DAG not found: ${args.dagId}` };
    }
    const dags = await listProofDags(opts?.overrideStateDir);
    return { ok: true, count: dags.length, dags };
  }
  if (action === 'search_lemmas') {
    const { searchLeanLemmas } = await import('./proof-dag');
    return (await searchLeanLemmas(String(args?.query || ''), {
      limit: args?.limit != null ? Number(args.limit) : undefined,
      sourceLib: args?.sourceLib ? (String(args.sourceLib) as any) : undefined,
      forceRebuild: Boolean(args?.forceRebuild),
      overrideStateDir: opts?.overrideStateDir,
    })) as unknown as Record<string, any>;
  }
  if (action === 'falsify_conjecture') {
    const { falsifyConjecture } = await import('./proof-dag');
    return (await falsifyConjecture({
      statement: args?.statement ? String(args.statement) : undefined,
      z3Smtlib: args?.z3Smtlib ? String(args.z3Smtlib) : undefined,
      sympyPredicate: args?.sympyPredicate ? String(args.sympyPredicate) : undefined,
      vars: Array.isArray(args?.vars) ? args.vars.map(String) : undefined,
      minInt: args?.minInt != null ? Number(args.minInt) : undefined,
      maxInt: args?.maxInt != null ? Number(args.maxInt) : undefined,
      timeoutMs: args?.timeoutMs != null ? Number(args.timeoutMs) : undefined,
    })) as unknown as Record<string, any>;
  }
  if (action === 'repl_probe') {
    const code = String(args?.code || '').trim();
    if (!code) return { ok: false, error: 'repl_probe requires `code`' };
    const { probeLeanRepl } = await import('./proof-dag');
    return (await probeLeanRepl({
      code,
      line: args?.line != null ? Number(args.line) : undefined,
      character: args?.character != null ? Number(args.character) : undefined,
      docKey: args?.docKey ? String(args.docKey) : undefined,
      timeoutMs: args?.timeoutMs != null ? Number(args.timeoutMs) : undefined,
      overrideStateDir: opts?.overrideStateDir,
    })) as unknown as Record<string, any>;
  }
  if (action === 'z3_check') {
    return (await verifyWithZ3({
      smtlib: String(args?.smtlib || ''),
      timeoutMs: args?.timeoutMs != null ? Number(args.timeoutMs) : undefined,
    })) as unknown as Record<string, any>;
  }
  if (action === 'audit_repo') {
    return (await auditExternalLeanRepo({
      rootPath: String(args?.rootPath || ''),
      maxFiles: args?.maxFiles != null ? Number(args.maxFiles) : undefined,
    })) as unknown as Record<string, any>;
  }
  return { ok: false, error: `Unknown formal_math action: ${action}` };
}
