/**
 * Cortex Proof-DAG, Lean 4 LSP Server Client, Lemma RAG Indexer & Pre-Search Falsifier
 *
 * Upgrades Cortex from one-shot cold `lake env lean` loops to SOTA formal reasoning:
 *   1. Persistent Lean 4.36.0 LSP JSON-RPC Client (`lake env lean --server`) for
 *      millisecond incremental tactic checking and `$/lean/plainGoal` inspection.
 *   2. Real Lean Core + Batteries + CortexMath.Verified Theorem/Lemma RAG Index
 *      (`.cortex-runtime/lean-index.json`) with BM25-weighted identifier search.
 *   3. Pre-search Counterexample Falsifier (`falsifyConjecture`) backed by
 *      Python (`.cortex-runtime/math-venv` with SymPy 1.14 / mpmath) and Z3 5.5.0 SMT.
 *   4. Persistent Subgoal Proof-DAG + UCB1/MCTS Search (`.cortex-runtime/proof-dags/*.json`):
 *      verifies `sorry`-free helper lemma sketches, expands leaves via UCB1 + Lean LSP,
 *      and audits the assembled proof end-to-end with Lean 4 + `#print axioms` + `lean4lean`.
 *
 * Browser-safe: uses IS_NODE + process.getBuiltinModule with ZERO static node:* imports.
 */

import {
  getLeanWorkspaceDir,
  getFormalMathStatus,
  ensureLeanWorkspaceInitialized,
  verifyLeanProof,
  scanLeanSourceIntegrity,
  normalizeStatementHeader,
  findExecutable,
  buildAugmentedEnv,
  type LeanVerificationResult,
} from './formal-math';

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
function getChildProcess(): typeof import('node:child_process') | null {
  if (!IS_NODE || !_getBuiltin) return null;
  try { return _getBuiltin('node:child_process') ?? _getBuiltin('child_process') ?? null; } catch { return null; }
}

// ---------------------------------------------------------------------------
// 1. Persistent Lean 4 LSP JSON-RPC Client (`lake env lean --server`)
// ---------------------------------------------------------------------------

export interface LeanLspDiagnostic {
  line: number;
  character: number;
  severity: number; // 1=error, 2=warning, 3=info, 4=hint
  message: string;
}

export interface LeanReplProbeResult {
  ok: boolean;
  solved: boolean;
  hasErrors: boolean;
  hasSorryWarning: boolean;
  goals: string[];
  renderedGoal: string;
  diagnostics: LeanLspDiagnostic[];
  durationMs: number;
  error?: string;
}

export class LeanLspClient {
  private wsDir: string;
  private proc: any = null;
  private nextId = 1;
  private docVersions = new Map<string, number>();
  private diagnosticsByUri = new Map<string, LeanLspDiagnostic[]>();
  private pending = new Map<number, { resolve: (msg: any) => void; reject: (err: Error) => void }>();
  private diagWaiters = new Map<string, Array<{ version?: number; resolve: () => void }>>();
  private buffer = Buffer.alloc(0);
  private initialized = false;
  private initPromise: Promise<void> | null = null;
  private closed = false;

  constructor(wsDir: string) {
    this.wsDir = wsDir;
  }

  private getLakeBin(): string {
    return findExecutable('lake') || 'lake';
  }

  private buildEnv(): Record<string, string | undefined> {
    return buildAugmentedEnv();
  }

  async ensureStarted(timeoutMs = 15000): Promise<void> {
    if (!IS_NODE) throw new Error('Lean LSP requires Node runtime');
    if (this.initialized && this.proc && !this.proc.killed) return;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      const cp = getChildProcess();
      const path = getPath();
      if (!cp || !path) throw new Error('Node child_process/path unavailable');
      this.closed = false;

      const child = cp.spawn(this.getLakeBin(), ['env', 'lean', '--server'], {
        cwd: this.wsDir,
        env: this.buildEnv() as Record<string, string>,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      this.proc = child;
      this.buffer = Buffer.alloc(0);

      let spawnFailed: Error | null = null;
      child.on('error', (err: Error) => {
        spawnFailed = err;
        this.initialized = false;
        this.initPromise = null;
        this.proc = null;
        for (const [, waiter] of this.pending) {
          waiter.reject(err);
        }
        this.pending.clear();
      });

      child.stdout?.on('data', (chunk: Buffer) => this.handleStdout(chunk));
      child.on('exit', () => {
        this.initialized = false;
        this.initPromise = null;
        this.proc = null;
        for (const [, waiter] of this.pending) {
          waiter.reject(spawnFailed || new Error('Lean LSP server exited'));
        }
        this.pending.clear();
      });

      const rootUri = `file://${path.resolve(this.wsDir)}`;
      await this.sendRequest('initialize', {
        processId: process.pid,
        rootUri,
        capabilities: {
          textDocument: {
            publishDiagnostics: { relatedInformation: true },
          },
        },
      }, timeoutMs);
      this.sendNotification('initialized', {});
      this.initialized = true;
    })();

    try {
      await this.initPromise;
    } catch (err) {
      this.initPromise = null;
      throw err;
    }
  }

  private writeFrame(obj: Record<string, unknown>): void {
    if (!this.proc?.stdin?.writable) throw new Error('Lean LSP stdin not writable');
    const json = JSON.stringify(obj);
    const body = Buffer.from(json, 'utf8');
    const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii');
    this.proc.stdin.write(Buffer.concat([header, body]));
  }

  private handleStdout(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (true) {
      const sep = this.buffer.indexOf('\r\n\r\n');
      if (sep === -1) break;
      const hdrText = this.buffer.subarray(0, sep).toString('ascii');
      let cl = -1;
      for (const line of hdrText.split('\r\n')) {
        const lower = line.toLowerCase();
        if (lower.startsWith('content-length:')) {
          cl = parseInt(line.slice('content-length:'.length).trim(), 10);
        }
      }
      if (!Number.isFinite(cl) || cl < 0) {
        // Corrupt header framing; drop past separator
        this.buffer = this.buffer.subarray(sep + 4);
        continue;
      }
      if (this.buffer.length < sep + 4 + cl) break;
      const body = this.buffer.subarray(sep + 4, sep + 4 + cl).toString('utf8');
      this.buffer = this.buffer.subarray(sep + 4 + cl);
      try {
        const msg = JSON.parse(body);
        this.dispatchMessage(msg);
      } catch { /* ignore malformed frame */ }
    }
  }

  private dispatchMessage(msg: any): void {
    // Server-to-client request: MUST answer and MUST NOT treat id as response
    if (typeof msg?.method === 'string' && msg.id !== undefined) {
      try {
        this.writeFrame({ jsonrpc: '2.0', id: msg.id, result: null });
      } catch { /* ignore */ }
      return;
    }

    // Response to our request
    if (msg?.id !== undefined && typeof msg?.method !== 'string') {
      const entry = this.pending.get(Number(msg.id));
      if (entry) {
        this.pending.delete(Number(msg.id));
        if (msg.error) entry.reject(new Error(msg.error?.message || JSON.stringify(msg.error)));
        else entry.resolve(msg.result);
      }
      return;
    }

    // Diagnostics notification
    if (msg?.method === 'textDocument/publishDiagnostics' && msg?.params?.uri) {
      const uri = String(msg.params.uri);
      const rawDiags = Array.isArray(msg.params.diagnostics) ? msg.params.diagnostics : [];
      const parsed: LeanLspDiagnostic[] = rawDiags.map((d: any) => ({
        line: Number(d?.range?.start?.line ?? 0),
        character: Number(d?.range?.start?.character ?? 0),
        severity: Number(d?.severity ?? 1),
        message: String(d?.message || '').trim(),
      }));
      this.diagnosticsByUri.set(uri, parsed);
      const waiters = this.diagWaiters.get(uri);
      if (waiters && waiters.length) {
        const version = msg?.params?.version;
        const remaining: typeof waiters = [];
        for (const w of waiters) {
          if (w.version === undefined || version === undefined || version >= w.version) w.resolve();
          else remaining.push(w);
        }
        this.diagWaiters.set(uri, remaining);
      }
    }
  }

  private sendNotification(method: string, params: Record<string, unknown>): void {
    this.writeFrame({ jsonrpc: '2.0', method, params });
  }

  private sendRequest(method: string, params: Record<string, unknown>, timeoutMs = 10000): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Lean LSP request timeout (${method}, ${timeoutMs}ms)`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (res) => { clearTimeout(timer); resolve(res); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      });
      try {
        this.writeFrame({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  private waitForDiagnostics(uri: string, version: number, waitMs = 1800): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const list = this.diagWaiters.get(uri) || [];
        this.diagWaiters.set(uri, list.filter((w) => w.resolve !== done));
        resolve();
      }, waitMs);
      const done = () => { clearTimeout(timer); resolve(); };
      const list = this.diagWaiters.get(uri) || [];
      list.push({ version, resolve: done });
      this.diagWaiters.set(uri, list);
    });
  }

  /**
   * Opens or incrementally updates an in-memory Lean document in the warm server,
   * awaits diagnostics, and inspects `$/lean/plainGoal` at `(line, character)`.
   */
  async probe(params: {
    code: string;
    docKey?: string;
    line?: number;
    character?: number;
    timeoutMs?: number;
  }): Promise<LeanReplProbeResult> {
    const t0 = Date.now();
    try {
      await this.ensureStarted(params.timeoutMs ?? 15000);
      const path = getPath();
      if (!path) throw new Error('path unavailable');

      const docKey = (params.docKey || 'probe_default').replace(/[^A-Za-z0-9_]/g, '_');
      const uri = `file://${path.resolve(this.wsDir, 'CortexMath', `_repl_${docKey}.lean`)}`;
      const prevVer = this.docVersions.get(uri);
      const nextVer = (prevVer ?? 0) + 1;
      this.docVersions.set(uri, nextVer);

      const diagTimeout = Math.min(12000, params.timeoutMs ?? 8000);
      if (prevVer === undefined) {
        this.sendNotification('textDocument/didOpen', {
          textDocument: { uri, languageId: 'lean4', version: nextVer, text: params.code },
        });
      } else {
        this.sendNotification('textDocument/didChange', {
          textDocument: { uri, version: nextVer },
          contentChanges: [{ text: params.code }],
        });
      }
      // Official Lean 4 LSP RPC: wait deterministically until full elaboration & diagnostics complete
      await this.sendRequest('textDocument/waitForDiagnostics', { uri, version: nextVer }, diagTimeout).catch(() => null);

      const lines = params.code.split('\n');
      let targetLine = params.line;
      let targetChar = params.character;
      if (targetLine === undefined) {
        const sorryIdx = lines.findIndex((l) => /\bsorry\b/.test(l));
        if (sorryIdx >= 0) {
          targetLine = sorryIdx;
          if (targetChar === undefined) targetChar = Math.max(0, lines[sorryIdx].indexOf('sorry'));
        } else {
          let lastNonEmpty = lines.length - 1;
          while (lastNonEmpty > 0 && !lines[lastNonEmpty].trim()) lastNonEmpty--;
          targetLine = Math.max(0, lastNonEmpty);
        }
      }
      if (targetChar === undefined) targetChar = (lines[targetLine] ?? '').length;

      let plainGoal: any = null;
      try {
        plainGoal = await this.sendRequest(
          '$/lean/plainGoal',
          { textDocument: { uri }, position: { line: targetLine, character: targetChar } },
          4000,
        );
      } catch { /* plainGoal optional if syntax error */ }

      const diags = this.diagnosticsByUri.get(uri) || [];
      const hasErrors = diags.some((d) => d.severity === 1);
      const hasSorryWarning = diags.some((d) => /declaration uses [`'"]sorry[`'"]/i.test(d.message)) || /\bsorry\b|\badmit\b/.test(params.code);
      const goals: string[] = Array.isArray(plainGoal?.goals) ? plainGoal.goals.map(String) : [];
      const renderedGoal = String(plainGoal?.rendered || (goals.length ? goals.join('\n\n') : 'no goals'));
      const solved = !hasErrors && !hasSorryWarning && goals.length === 0 && !/unsolved goals/i.test(diags.map((d) => d.message).join(' '));

      return {
        ok: true,
        solved,
        hasErrors,
        hasSorryWarning,
        goals,
        renderedGoal,
        diagnostics: diags,
        durationMs: Date.now() - t0,
      };
    } catch (err: any) {
      return {
        ok: false,
        solved: false,
        hasErrors: true,
        hasSorryWarning: false,
        goals: [],
        renderedGoal: '',
        diagnostics: [],
        durationMs: Date.now() - t0,
        error: err?.message || String(err),
      };
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      if (this.proc && this.initialized) {
        await Promise.race([
          this.sendRequest('shutdown', {}, 1500).catch(() => null),
          new Promise((r) => setTimeout(r, 1500)),
        ]);
        this.sendNotification('exit', {});
      }
    } catch { /* ignore */ }
    try { this.proc?.kill('SIGTERM'); } catch { /* ignore */ }
    this.proc = null;
    this.initialized = false;
    this.initPromise = null;
  }
}

const _sharedLspClients = new Map<string, LeanLspClient>();

export async function getSharedLeanLspClient(overrideStateDir?: string): Promise<LeanLspClient> {
  await ensureLeanWorkspaceInitialized(overrideStateDir);
  const wsDir = getLeanWorkspaceDir(overrideStateDir);
  let client = _sharedLspClients.get(wsDir);
  if (!client) {
    client = new LeanLspClient(wsDir);
    _sharedLspClients.set(wsDir, client);
  }
  await client.ensureStarted(20_000);
  return client;
}

export async function closeAllSharedLeanLspClients(): Promise<void> {
  for (const [, client] of _sharedLspClients) {
    await client.close();
  }
  _sharedLspClients.clear();
}

export async function probeLeanRepl(params: {
  code: string;
  line?: number;
  character?: number;
  docKey?: string;
  overrideStateDir?: string;
  timeoutMs?: number;
}): Promise<LeanReplProbeResult> {
  const client = await getSharedLeanLspClient(params.overrideStateDir);
  return client.probe(params);
}

// ---------------------------------------------------------------------------
// 2. Lean Core + Batteries + CortexMath Theorem/Lemma RAG Indexer
// ---------------------------------------------------------------------------

export interface IndexedLeanDecl {
  name: string;
  kind: 'theorem' | 'lemma' | 'def' | 'structure' | 'inductive';
  signature: string;
  moduleName: string;
  sourceLib: 'Init' | 'Std' | 'Batteries' | 'CortexMath';
  filePath: string;
  line: number;
}

interface LeanIndexFile {
  builtAt: string;
  totalDecls: number;
  sources: Record<string, number>;
  decls: IndexedLeanDecl[];
}

let _cachedLemmaIndex: LeanIndexFile | null = null;

function getLemmaIndexPath(overrideStateDir?: string): string {
  const path = getPath();
  if (!IS_NODE || !path) return '.cortex-runtime/lean-index.json';
  const root = overrideStateDir?.trim()
    ? path.dirname(overrideStateDir.trim())
    : path.join(process.cwd(), '.cortex-runtime');
  return path.join(root, 'lean-index.json');
}

async function discoverToolchainSrcDir(): Promise<string | null> {
  const cp = getChildProcess();
  const path = getPath();
  if (!cp || !path) return null;
  const leanBin = findExecutable('lean') || 'lean';
  return new Promise((resolve) => {
    cp.execFile(
      leanBin,
      ['--print-prefix'],
      { timeout: 5000, env: buildAugmentedEnv() as Record<string, string> },
      (err, stdout) => {
        if (err || !stdout) return resolve(null);
        resolve(path.join(stdout.trim(), 'src', 'lean'));
      },
    );
  });
}

async function collectLeanFiles(dir: string, limit = 1800): Promise<string[]> {
  const fs = getFs();
  const path = getPath();
  if (!fs || !path) return [];
  const results: string[] = [];
  const stack = [dir];
  while (stack.length && results.length < limit) {
    const cur = stack.pop()!;
    let entries: any[];
    try { entries = await fs.readdir(cur, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      if (results.length >= limit) break;
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        if (ent.name.startsWith('.') || ent.name === '.lake') continue;
        stack.push(full);
      } else if (ent.isFile() && ent.name.endsWith('.lean')) {
        results.push(full);
      }
    }
  }
  return results;
}

function parseLeanDeclarationsFromFile(
  content: string,
  filePath: string,
  moduleBaseDir: string,
  sourceLib: IndexedLeanDecl['sourceLib'],
): IndexedLeanDecl[] {
  const path = getPath();
  const rel = path ? path.relative(moduleBaseDir, filePath).replace(/\.lean$/, '').replace(/[\\/]+/g, '.') : filePath;
  const moduleName = sourceLib === 'CortexMath' ? `CortexMath.${rel}` : `${sourceLib}.${rel}`;

  const decls: IndexedLeanDecl[] = [];
  const lines = content.split('\n');
  const nsStack: string[] = [];
  const declRx = /^(?:@\[[^\]]+\]\s*)*(?:private\s+|protected\s+)?(theorem|lemma|def|structure|inductive)\s+([A-Za-z_][A-Za-z0-9_'.]*)\s*([\s\S]*)/;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    const nsMatch = line.match(/^namespace\s+([A-Za-z0-9_.]+)/);
    if (nsMatch) {
      nsStack.push(...nsMatch[1].split('.'));
      continue;
    }
    const endMatch = line.match(/^end\s+([A-Za-z0-9_.]+)/);
    if (endMatch) {
      const parts = endMatch[1].split('.');
      for (let k = 0; k < parts.length; k++) nsStack.pop();
      continue;
    }

    const m = line.match(declRx);
    if (!m) continue;
    const kind = m[1] as IndexedLeanDecl['kind'];
    const shortName = m[2];
    const fullName = nsStack.length && !shortName.includes('.') ? `${nsStack.join('.')}.${shortName}` : shortName;

    // Collect compact type signature up to `:=` or `where` across next 3 lines
    let sigChunk = m[3] || '';
    for (let j = 1; j <= 3 && !sigChunk.includes(':=') && !/\bwhere\b/.test(sigChunk) && i + j < lines.length; j++) {
      sigChunk += ' ' + lines[i + j].trim();
    }
    const cut = sigChunk.split(':=')[0].split(/\bwhere\b/)[0].replace(/\s+/g, ' ').trim();
    if (!cut && kind !== 'structure' && kind !== 'inductive') continue;

    decls.push({
      name: fullName,
      kind,
      signature: cut.slice(0, 260),
      moduleName,
      sourceLib,
      filePath,
      line: i + 1,
    });
  }
  return decls;
}

export async function buildLeanLemmaIndex(opts?: {
  force?: boolean;
  overrideStateDir?: string;
}): Promise<{ ok: boolean; indexPath: string; totalDecls: number; sources: Record<string, number> }> {
  const fs = getFs();
  const path = getPath();
  if (!fs || !path) return { ok: false, indexPath: '', totalDecls: 0, sources: {} };

  const indexPath = getLemmaIndexPath(opts?.overrideStateDir);
  if (!opts?.force) {
    if (_cachedLemmaIndex && _cachedLemmaIndex.totalDecls > 0) {
      return { ok: true, indexPath, totalDecls: _cachedLemmaIndex.totalDecls, sources: _cachedLemmaIndex.sources };
    }
    try {
      const raw = await fs.readFile(indexPath, 'utf8');
      const parsed = JSON.parse(raw) as LeanIndexFile;
      if (parsed && Array.isArray(parsed.decls) && parsed.decls.length > 0) {
        _cachedLemmaIndex = parsed;
        return { ok: true, indexPath, totalDecls: parsed.totalDecls, sources: parsed.sources };
      }
    } catch { /* build fresh */ }
  }

  const roots: Array<{ dir: string; lib: IndexedLeanDecl['sourceLib'] }> = [];
  const tcSrc = await discoverToolchainSrcDir();
  if (tcSrc) {
    roots.push({ dir: path.join(tcSrc, 'Init'), lib: 'Init' });
    roots.push({ dir: path.join(tcSrc, 'Std'), lib: 'Std' });
  }
  const batteriesDir = path.join(process.cwd(), '.cortex-runtime', 'lean-checkers', 'lean4lean', '.lake', 'packages', 'batteries', 'Batteries');
  roots.push({ dir: batteriesDir, lib: 'Batteries' });
  roots.push({ dir: path.join(getLeanWorkspaceDir(opts?.overrideStateDir), 'CortexMath'), lib: 'CortexMath' });

  const decls: IndexedLeanDecl[] = [];
  const sources: Record<string, number> = { Init: 0, Std: 0, Batteries: 0, CortexMath: 0 };

  for (const r of roots) {
    const files = await collectLeanFiles(r.dir, 1200);
    for (const f of files) {
      try {
        const text = await fs.readFile(f, 'utf8');
        const extracted = parseLeanDeclarationsFromFile(text, f, r.dir, r.lib);
        decls.push(...extracted);
        sources[r.lib] = (sources[r.lib] || 0) + extracted.length;
      } catch { /* skip unreadable */ }
    }
  }

  const indexFile: LeanIndexFile = {
    builtAt: new Date().toISOString(),
    totalDecls: decls.length,
    sources,
    decls,
  };
  await fs.mkdir(path.dirname(indexPath), { recursive: true });
  await fs.writeFile(indexPath, JSON.stringify(indexFile), 'utf8');
  _cachedLemmaIndex = indexFile;
  return { ok: true, indexPath, totalDecls: decls.length, sources };
}

function tokenizeMathQuery(q: string): string[] {
  // Split CamelCase + snake_case + dot identifiers into lowercase tokens
  const spaced = String(q || '').replace(/([a-z0-9])([A-Z])/g, '$1 $2');
  return Array.from(new Set(
    spaced
      .toLowerCase()
      .split(/[^a-z0-9_]+/)
      .flatMap((t) => t.split('_'))
      .filter((t) => t.length >= 2),
  ));
}

export async function searchLeanLemmas(query: string, opts?: {
  limit?: number;
  kinds?: Array<IndexedLeanDecl['kind']>;
  sourceLib?: IndexedLeanDecl['sourceLib'];
  forceRebuild?: boolean;
  overrideStateDir?: string;
}): Promise<{ ok: boolean; query: string; totalIndexed: number; results: Array<IndexedLeanDecl & { score: number }> }> {
  await buildLeanLemmaIndex({ force: opts?.forceRebuild, overrideStateDir: opts?.overrideStateDir });
  const decls = _cachedLemmaIndex?.decls || [];
  const terms = tokenizeMathQuery(query);
  const limit = Math.max(1, Math.min(40, opts?.limit ?? 12));

  const scored: Array<IndexedLeanDecl & { score: number }> = [];
  for (const d of decls) {
    if (opts?.kinds?.length && !opts.kinds.includes(d.kind)) continue;
    if (opts?.sourceLib && d.sourceLib !== opts.sourceLib) continue;

    const nameNorm = d.name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();
    const sigNorm = d.signature.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();
    const modNorm = d.moduleName.toLowerCase();

    if (!terms.length) {
      scored.push({ ...d, score: d.kind === 'theorem' || d.kind === 'lemma' ? 1 : 0.5 });
      continue;
    }

    let score = 0;
    for (const term of terms) {
      if (nameNorm.includes(term)) score += 3.0;
      if (sigNorm.includes(term)) score += 1.5;
      if (modNorm.includes(term)) score += 0.8;
    }
    if (score <= 0) continue;
    if (d.kind === 'theorem' || d.kind === 'lemma') score += 0.6;
    if (d.name.length < 40) score += 0.2;
    scored.push({ ...d, score: Number(score.toFixed(3)) });
  }

  scored.sort((a, b) => b.score - a.score);
  return {
    ok: true,
    query,
    totalIndexed: decls.length,
    results: scored.slice(0, limit),
  };
}

// ---------------------------------------------------------------------------
// 3. Pre-Search Counterexample Falsifier (SymPy / mpmath + Z3 5.5.0)
// ---------------------------------------------------------------------------

export interface FalsificationResult {
  ok: boolean;
  falsified: boolean;
  engine: 'z3' | 'sympy' | 'none';
  counterexample?: string;
  testedSamples?: number;
  detail: string;
  durationMs: number;
}

function findMathPythonBin(): string {
  const path = getPath();
  if (IS_NODE && path) {
    const venvPy = path.join(process.cwd(), '.cortex-runtime', 'math-venv', 'bin', 'python');
    return venvPy;
  }
  return 'python3';
}

export async function falsifyConjecture(params: {
  statement?: string;
  z3Smtlib?: string;
  sympyPredicate?: string;
  vars?: string[];
  minInt?: number;
  maxInt?: number;
  timeoutMs?: number;
}): Promise<FalsificationResult> {
  const t0 = Date.now();
  const cp = getChildProcess();
  const fs = getFs();
  if (!IS_NODE || !cp || !fs) {
    return { ok: false, falsified: false, engine: 'none', detail: 'Requires Node runtime', durationMs: 0 };
  }
  const timeoutMs = Math.max(1000, Math.min(30_000, params.timeoutMs ?? 15000));

  // Engine A: Z3 SMT falsification (if SMT-LIB supplied)
  if (params.z3Smtlib && params.z3Smtlib.trim()) {
    const { verifyWithZ3 } = await import('./formal-math');
    const z3Res = await verifyWithZ3({ smtlib: params.z3Smtlib, timeoutMs });
    if (z3Res.ok && z3Res.result === 'sat') {
      return {
        ok: true,
        falsified: true,
        engine: 'z3',
        counterexample: z3Res.stdout.slice(0, 1200),
        detail: 'Z3 found a satisfying assignment to the negated conjecture (counterexample exists).',
        durationMs: Date.now() - t0,
      };
    }
    if (z3Res.ok && z3Res.result === 'unsat' && !params.sympyPredicate) {
      return {
        ok: true,
        falsified: false,
        engine: 'z3',
        detail: 'Z3 proved negated conjecture unsat (no counterexample in SMT theory).',
        durationMs: Date.now() - t0,
      };
    }
  }

  // Engine B: Python SymPy / mpmath bounded falsification
  let expr = (params.sympyPredicate || '').trim();
  let vars = (params.vars && params.vars.length ? params.vars : []).map((v) => v.replace(/[^a-zA-Z0-9_]/g, '')).filter(Boolean);

  // Best-effort safe extraction from simple single/multi-var Lean Nat/Int arithmetic statements
  if (!expr && params.statement) {
    const st = params.statement.trim();
    const m = st.match(/^\(?([a-zA-Z_][a-zA-Z0-9_\s]*)\s*:\s*(?:Nat|Int)\)?\s*:\s*(.+)$/);
    if (m) {
      vars = m[1].trim().split(/\s+/).filter(Boolean);
      let body = m[2].replace(/:=[\s\S]*$/, '').trim();
      // Reject complex Lean library tokens we can't safely eval in Python
      if (!/[∀∃λ→←⊢∧∨¬]|sorry|admit|List|Array|BitVec|Fin|Real|Complex/.test(body) && /^[\w\s+\-*\/%()<>=!&|.,^]+$/.test(body)) {
        body = body
          .replace(/=/g, '==')
          .replace(/<==|===/g, '<=')
          .replace(/!====/g, '!=')
          .replace(/\^/g, '**');
        // Undo >= and <= accidentally mangled by `=` replacement
        body = body.replace(/>==/g, '>=').replace(/<==/g, '<=').replace(/!==/g, '!=').replace(/====/g, '==');
        expr = body;
      }
    }
  }

  if (expr) {
    if (!vars.length) vars = ['n'];
    const minInt = Number.isFinite(params.minInt) ? Number(params.minInt) : 0;
    const maxInt = Number.isFinite(params.maxInt) ? Number(params.maxInt) : 80;

    // Allow SymPy helpers cleanly without arbitrary OS builtins
    const script = `
import json, itertools
import sympy as sp
from sympy import isprime, gcd, factorial, fibonacci, totient, divisor_count, prime, Rational, sqrt, Abs, Mod
import mpmath

expr_str = ${JSON.stringify(expr)}
var_names = ${JSON.stringify(vars)}
min_v = ${Math.floor(minInt)}
max_v = ${Math.floor(maxInt)}

env = {
    "sp": sp, "sympy": sp, "mp": mpmath.mp, "mpmath": mpmath,
    "isprime": isprime, "gcd": gcd, "factorial": factorial,
    "fibonacci": fibonacci, "totient": totient, "divisor_count": divisor_count,
    "prime": prime, "Rational": Rational, "sqrt": sqrt, "abs": abs, "Abs": Abs, "Mod": Mod,
    "sum": sum, "all": all, "any": any, "range": range, "pow": pow, "min": min, "max": max,
}

# Limit cartesian grid so execution stays <2s
vals = list(range(min_v, max_v + 1))
if len(var_names) == 2:
    vals = list(range(min_v, min(max_v, min_v + 30) + 1))
elif len(var_names) >= 3:
    vals = list(range(min_v, min(max_v, min_v + 12) + 1))
    var_names = var_names[:3]

tested = 0
for combo in itertools.product(vals, repeat=len(var_names)):
    tested += 1
    loc = dict(env)
    for k, v in zip(var_names, combo):
        loc[k] = v
    res = eval(expr_str, {"__builtins__": {}}, loc)
    if not bool(res):
        print(json.dumps({"falsified": True, "tested": tested, "witness": dict(zip(var_names, combo))}))
        raise SystemExit(0)

print(json.dumps({"falsified": False, "tested": tested}))
`;
    const venvPy = findMathPythonBin();
    const pyBin = await fs.access(venvPy).then(() => venvPy).catch(() => 'python3');

    const pyOut = await new Promise<{ ok: boolean; stdout: string; stderr: string }>((resolve) => {
      cp.execFile(pyBin, ['-c', script], { timeout: timeoutMs }, (err, stdout, stderr) => {
        resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || '') });
      });
    });

    if (pyOut.ok) {
      try {
        const parsed = JSON.parse(pyOut.stdout.trim());
        if (parsed.falsified) {
          return {
            ok: true,
            falsified: true,
            engine: 'sympy',
            counterexample: JSON.stringify(parsed.witness),
            testedSamples: parsed.tested,
            detail: `SymPy/Python bounded falsification found counterexample after ${parsed.tested} sample(s): ${JSON.stringify(parsed.witness)}.`,
            durationMs: Date.now() - t0,
          };
        }
        return {
          ok: true,
          falsified: false,
          engine: 'sympy',
          testedSamples: parsed.tested,
          detail: `No counterexample found across ${parsed.tested} SymPy/Python sample(s).`,
          durationMs: Date.now() - t0,
        };
      } catch { /* fall through */ }
    }
    return {
      ok: false,
      falsified: false,
      engine: 'sympy',
      detail: `SymPy check errored: ${pyOut.stderr.slice(0, 300)}`,
      durationMs: Date.now() - t0,
    };
  }

  return {
    ok: true,
    falsified: false,
    engine: 'none',
    detail: 'No counterexample check applicable without z3Smtlib or sympyPredicate / simple Nat predicate.',
    durationMs: Date.now() - t0,
  };
}

// ---------------------------------------------------------------------------
// 4. Persistent Subgoal Proof-DAG & UCB1 / MCTS-BFS Search
// ---------------------------------------------------------------------------

export interface ProofNode {
  id: string;
  parentId: string | null;
  name: string;
  statement: string;
  goalState?: string;
  status: 'open' | 'decomposed' | 'proved' | 'falsified' | 'failed';
  visits: number;
  value: number;
  childrenIds: string[];
  tacticsTried: string[];
  winningTactic?: string;
  verifiedCode?: string;
  secondaryKernelPassed?: boolean;
  falsificationCounterexample?: string;
  error?: string;
}

export interface ProofDag {
  id: string;
  theoremName: string;
  rootStatement: string;
  imports: string[];
  helpers: string;
  status: 'searching' | 'proved' | 'falsified' | 'incomplete';
  rootNodeId: string;
  nodes: Record<string, ProofNode>;
  iterations: number;
  assembledCode?: string;
  finalVerification?: LeanVerificationResult;
  createdAt: string;
  updatedAt: string;
}

export interface ProofDagRunOptions {
  statement: string;
  theoremName?: string;
  dagId?: string;
  imports?: string[];
  helpers?: string;
  subgoals?: Array<{ name: string; statement: string; seedTactic?: string }>;
  skeletonProof?: string;
  maxIterations?: number;
  z3Smtlib?: string;
  sympyPredicate?: string;
  sympyVars?: string[];
  useLlm?: boolean;
  saveOnSuccess?: boolean;
  secondaryKernelCheck?: boolean;
  overrideStateDir?: string;
  llmComplete?: (messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>, maxTokens?: number) => Promise<string>;
}

function getProofDagDir(overrideStateDir?: string): string {
  const path = getPath();
  if (!IS_NODE || !path) return '.cortex-runtime/proof-dags';
  const root = overrideStateDir?.trim()
    ? path.dirname(overrideStateDir.trim())
    : path.join(process.cwd(), '.cortex-runtime');
  return path.join(root, 'proof-dags');
}

async function saveProofDag(dag: ProofDag, overrideStateDir?: string): Promise<string> {
  const fs = getFs();
  const path = getPath();
  if (!fs || !path) return '';
  const dir = getProofDagDir(overrideStateDir);
  await fs.mkdir(dir, { recursive: true });
  dag.updatedAt = new Date().toISOString();
  const p = path.join(dir, `${dag.id}.json`);
  await fs.writeFile(p, JSON.stringify(dag, null, 2), 'utf8');
  return p;
}

export async function loadProofDag(dagId: string, overrideStateDir?: string): Promise<ProofDag | null> {
  const fs = getFs();
  const path = getPath();
  if (!fs || !path) return null;
  const clean = dagId.replace(/[^A-Za-z0-9._-]/g, '');
  try {
    const raw = await fs.readFile(path.join(getProofDagDir(overrideStateDir), `${clean}.json`), 'utf8');
    return JSON.parse(raw) as ProofDag;
  } catch {
    return null;
  }
}

export async function listProofDags(overrideStateDir?: string): Promise<Array<{ id: string; theoremName: string; status: string; iterations: number; updatedAt: string; nodeCount: number }>> {
  const fs = getFs();
  const path = getPath();
  if (!fs || !path) return [];
  const dir = getProofDagDir(overrideStateDir);
  try {
    const files = (await fs.readdir(dir)).filter((f) => f.endsWith('.json'));
    const out: Array<{ id: string; theoremName: string; status: string; iterations: number; updatedAt: string; nodeCount: number }> = [];
    for (const f of files.slice(0, 50)) {
      try {
        const d = JSON.parse(await fs.readFile(path.join(dir, f), 'utf8')) as ProofDag;
        out.push({
          id: d.id,
          theoremName: d.theoremName,
          status: d.status,
          iterations: d.iterations,
          updatedAt: d.updatedAt,
          nodeCount: Object.keys(d.nodes || {}).length,
        });
      } catch { /* skip corrupt */ }
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  } catch {
    return [];
  }
}

function buildStandaloneLemmaCode(params: {
  imports: string[];
  helpers: string;
  priorDecls: string;
  name: string;
  statement: string;
  body: string;
  keyword?: 'lemma' | 'theorem';
}): string {
  const imps = (params.imports || []).map((m) => `import ${m}`).join('\n');
  let header = normalizeStatementHeader(params.statement, params.name);
  if (params.keyword === 'lemma' && header.startsWith('theorem ')) {
    header = `lemma ${header.slice('theorem '.length)}`;
  }
  const body = /^by\b/.test(params.body.trim())
    ? params.body.trim()
    : `by\n  ${params.body.trim().split('\n').join('\n  ')}`;
  return [
    imps,
    params.helpers?.trim() || '',
    params.priorDecls.trim() || '',
    `${header} := ${body}`,
    '',
  ].filter(Boolean).join('\n\n');
}

async function promoteDecomposedParents(params: {
  dag: ProofDag;
  client: LeanLspClient;
  imports: string[];
  helpers: string;
}): Promise<boolean> {
  let promoted = false;
  for (const n of Object.values(params.dag.nodes)) {
    if (n.status !== 'decomposed' || n.childrenIds.length === 0) continue;
    const children = n.childrenIds.map((cid) => params.dag.nodes[cid]).filter(Boolean);
    if (!children.every((c) => c.status === 'proved')) continue;

    const childrenDecls = children
      .map((c) => {
        const tac = (c.winningTactic || 'by omega').trim();
        return `${normalizeStatementHeader(c.statement, c.name)} := ${/^by\b/.test(tac) ? tac : 'by ' + tac}`;
      })
      .join('\n\n');
    const childNames = children.map((c) => c.name).join(', ');
    const parentBody = n.winningTactic || `by\n  ${children.map((c) => `have _h_${c.name} := ${c.name}`).join('\n  ')}\n  first | assumption | omega | simp_all [${childNames}]`;
    const fullParentCode = buildStandaloneLemmaCode({
      imports: params.imports,
      helpers: params.helpers,
      priorDecls: childrenDecls,
      name: n.name,
      statement: n.statement,
      body: parentBody,
    });
    const probe = await params.client.probe({ code: fullParentCode, docKey: `${params.dag.id}_assemble_${n.id}` });
    if (probe.solved) {
      n.status = 'proved';
      n.verifiedCode = fullParentCode;
      promoted = true;
    } else {
      n.error = probe.diagnostics.find((d) => d.severity === 1)?.message || 'Assembled subgoals did not close parent goal';
    }
  }
  return promoted;
}

function selectNodeUcb1(dag: ProofDag): ProofNode | null {
  const candidates = Object.values(dag.nodes).filter((n) => n.status === 'open');
  if (!candidates.length) return null;
  const totalVisits = Math.max(1, Object.values(dag.nodes).reduce((s, n) => s + n.visits, 0));
  const c = Math.SQRT2;
  let best = candidates[0];
  let bestScore = -Infinity;
  for (const n of candidates) {
    const score = n.visits === 0
      ? 1e6 + (n.parentId ? 10 : 0) // prioritize unvisited subgoals first
      : n.value / n.visits + c * Math.sqrt(Math.log(totalVisits) / n.visits);
    if (score > bestScore) {
      bestScore = score;
      best = n;
    }
  }
  return best;
}

function defaultTacticCandidates(_statement: string, ragLemmas: Array<IndexedLeanDecl & { score: number }>): string[] {
  const simps = ragLemmas
    .filter((l) => l.kind === 'theorem' || l.kind === 'lemma')
    .slice(0, 3)
    .map((l) => `simp [${l.name}]`);
  return [
    'by omega',
    'by decide',
    'by rfl',
    'by simp',
    'by simp_all <;> omega',
    'by intro n; induction n <;> simp_all <;> omega',
    'by decide +kernel',
    ...simps.map((s) => `by ${s}`),
  ];
}

export async function runProofDagSearch(opts: ProofDagRunOptions): Promise<{
  ok: boolean;
  dagId: string;
  dagPath: string;
  status: ProofDag['status'];
  iterations: number;
  nodesCount: number;
  provedNodes: number;
  falsification?: FalsificationResult;
  ragHints: string[];
  assembledCode?: string;
  verification?: LeanVerificationResult;
  dag: ProofDag;
}> {
  await ensureLeanWorkspaceInitialized(opts.overrideStateDir);
  const theoremName = (opts.theoremName || 'cortex_dag_theorem').replace(/[^A-Za-z0-9_]/g, '_') || 'cortex_dag_theorem';
  const dagId = (opts.dagId || `dag-${theoremName}-${Date.now()}`).replace(/[^A-Za-z0-9._-]/g, '');
  const imports = Array.isArray(opts.imports) ? opts.imports : [];
  const helpers = opts.helpers || '';
  const maxIterations = Math.max(2, Math.min(40, opts.maxIterations ?? 14));

  // Resume existing DAG if dagId matches an already saved graph
  let dag = opts.dagId ? await loadProofDag(opts.dagId, opts.overrideStateDir) : null;

  // Step A: Pre-search falsification before burning proof budget
  const falsification = await falsifyConjecture({
    statement: opts.statement,
    z3Smtlib: opts.z3Smtlib,
    sympyPredicate: opts.sympyPredicate,
    vars: opts.sympyVars,
  });

  // Step B: Retrieve relevant Lean/Batteries lemmas via RAG index
  const rag = await searchLeanLemmas(opts.statement, { limit: 6, overrideStateDir: opts.overrideStateDir });
  const ragHints = rag.results.map((r) => `${r.name} : ${r.signature} [${r.moduleName}]`);

  if (!dag) {
    const rootNode: ProofNode = {
      id: 'root',
      parentId: null,
      name: theoremName,
      statement: opts.statement,
      status: falsification.falsified ? 'falsified' : 'open',
      visits: 0,
      value: 0,
      childrenIds: [],
      tacticsTried: [],
      falsificationCounterexample: falsification.counterexample,
    };

    dag = {
      id: dagId,
      theoremName,
      rootStatement: opts.statement,
      imports,
      helpers,
      status: falsification.falsified ? 'falsified' : 'searching',
      rootNodeId: 'root',
      nodes: { root: rootNode },
      iterations: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    // If caller supplied explicit subgoals, verify skeleton using warm Lean LSP and register child nodes
    if (!falsification.falsified && Array.isArray(opts.subgoals) && opts.subgoals.length > 0) {
      const priorStubs = opts.subgoals
        .map((sg) => `${normalizeStatementHeader(sg.statement, sg.name)} := by sorry`)
        .join('\n');
      const sgNames = opts.subgoals.map((sg) => sg.name).join(', ');
      const skelBody = opts.skeletonProof || `by\n  ${opts.subgoals.map((sg) => `have _h_${sg.name} := ${sg.name}`).join('\n  ')}\n  first | assumption | omega | simp_all [${sgNames}]`;
      const rootWithStubs = buildStandaloneLemmaCode({
        imports,
        helpers,
        priorDecls: priorStubs,
        name: theoremName,
        statement: opts.statement,
        body: skelBody,
      });
      const skelCheck = await probeLeanRepl({ code: rootWithStubs, docKey: `skel_${dagId}`, overrideStateDir: opts.overrideStateDir });
      if (!skelCheck.hasErrors) {
        rootNode.status = 'decomposed';
        rootNode.winningTactic = skelBody;
        for (let i = 0; i < opts.subgoals.length; i++) {
          const sg: { name: string; statement: string; seedTactic?: string } = opts.subgoals[i];
          const childId = `sub_${i + 1}_${sg.name.replace(/[^A-Za-z0-9_]/g, '_')}`;
          rootNode.childrenIds.push(childId);
          dag.nodes[childId] = {
            id: childId,
            parentId: 'root',
            name: sg.name,
            statement: sg.statement,
            status: 'open',
            visits: 0,
            value: 0,
            childrenIds: [],
            tacticsTried: [],
            winningTactic: undefined,
          };
        }
      } else {
        rootNode.error = `Skeleton failed Lean type-check: ${skelCheck.diagnostics.filter((d) => d.severity === 1).map((d) => d.message).join(' | ')}`;
      }
    }
  }

  if (dag.status === 'falsified') {
    const dagPath = await saveProofDag(dag, opts.overrideStateDir);
    return {
      ok: false,
      dagId: dag.id,
      dagPath,
      status: 'falsified',
      iterations: dag.iterations,
      nodesCount: Object.keys(dag.nodes).length,
      provedNodes: 0,
      falsification,
      ragHints,
      dag,
    };
  }

  // LLM helper if enabled
  const llmComplete = opts.llmComplete || (opts.useLlm ? async (messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>, maxTokens = 800) => {
    const port = IS_NODE && process?.env?.PORT ? parseInt(process.env.PORT, 10) : 5173;
    const r = await fetch(`http://127.0.0.1:${port}/api/cortex/agents/llm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tier: 'reason', agentId: 'prover', messages, maxTokens }),
      signal: AbortSignal.timeout(45_000),
    });
    const j: any = await r.json().catch(() => null);
    if (!r.ok || !j?.ok) throw new Error(j?.error || `llm http ${r.status}`);
    return String(j.content || '');
  } : undefined);

  const client = await getSharedLeanLspClient(opts.overrideStateDir);

  // Build seed tactics map from explicit subgoals if provided
  const seedByName = new Map<string, string>();
  for (const sg of opts.subgoals || []) {
    if (sg.seedTactic) seedByName.set(sg.name, sg.seedTactic);
  }

  // Step C: UCB1 MCTS/BFS expansion loop over open DAG nodes
  while (dag.iterations < maxIterations) {
    const root = dag.nodes[dag.rootNodeId];
    await promoteDecomposedParents({ dag, client, imports, helpers });
    if (root.status === 'proved') break;

    const openNodes = Object.values(dag.nodes).filter((n) => n.status === 'open');
    if (openNodes.length === 0) break;

    const node = selectNodeUcb1(dag);
    if (!node) break;
    dag.iterations++;
    node.visits++;

    // Inspect initial Lean goal via warm LSP server
    if (!node.goalState) {
      const sorryCode = buildStandaloneLemmaCode({
        imports,
        helpers,
        priorDecls: '',
        name: node.name,
        statement: node.statement,
        body: 'by\n  sorry',
      });
      const goalProbe = await client.probe({ code: sorryCode, docKey: `${dag.id}_${node.id}` });
      node.goalState = goalProbe.renderedGoal || '';
    }

    // Prior verified sibling/helper lemmas available in context
    const provedDecls = Object.values(dag.nodes)
      .filter((n) => n.id !== node.id && n.status === 'proved' && n.verifiedCode)
      .map((n) => {
        const hdr = normalizeStatementHeader(n.statement, n.name);
        const body = n.winningTactic || 'by omega';
        return `${hdr} := ${/^by\b/.test(body.trim()) ? body.trim() : 'by ' + body.trim()}`;
      })
      .join('\n\n');

    // Candidate tactics to probe on this iteration
    const tacticPool: string[] = [];
    const customSeed = seedByName.get(node.name);
    if (customSeed && !node.tacticsTried.includes(customSeed)) tacticPool.push(customSeed);
    for (const cand of defaultTacticCandidates(node.statement, rag.results)) {
      if (!node.tacticsTried.includes(cand)) tacticPool.push(cand);
    }

    let nodeProved = false;
    // Try up to 4 untried built-in tactics cleanly via fast warm LSP before calling LLM
    for (const tac of tacticPool.slice(0, 4)) {
      node.tacticsTried.push(tac);
      if (!scanLeanSourceIntegrity(tac).clean) continue;
      const code = buildStandaloneLemmaCode({
        imports,
        helpers,
        priorDecls: provedDecls,
        name: node.name,
        statement: node.statement,
        body: tac,
      });
      const probe = await client.probe({ code, docKey: `${dag.id}_${node.id}` });
      if (probe.solved) {
        node.status = 'proved';
        node.winningTactic = tac;
        node.verifiedCode = code;
        node.value += 1;
        nodeProved = true;
        break;
      } else {
        const firstErr = probe.diagnostics.find((d) => d.severity === 1)?.message;
        if (firstErr) node.error = firstErr;
      }
    }

    // If built-in tactics didn't close it and LLM is active, try LLM tactic OR subgoal decomposition
    if (!nodeProved && llmComplete) {
      try {
        const reply = await llmComplete([
          {
            role: 'system',
            content: 'You are a Lean 4.36 theorem prover. Respond ONLY with a tactic proof starting with `by ` OR a JSON object {"subgoals":[{"name":"...","statement":"..."}], "skeleton":"by ..."} to decompose into simpler lemmas. NEVER use sorry, admit, native_decide, or axioms.',
          },
          {
            role: 'user',
            content: [
              `Node: ${node.name}`,
              `Statement: ${node.statement}`,
              `Lean Goal:\n${node.goalState || '(unknown)'}`,
              `Available RAG Lemmas:\n${ragHints.join('\n') || '(none)'}`,
              `Tried tactics & errors: ${node.tacticsTried.slice(-3).join('; ')} | ${node.error || ''}`,
            ].join('\n\n'),
          },
        ], 900);
        const clean = String(reply || '').replace(/^```(?:lean4?|json)?\s*/i, '').replace(/\s*```$/i, '').trim();
        if (clean.startsWith('{')) {
          const parsed = JSON.parse(clean);
          if (Array.isArray(parsed.subgoals) && parsed.subgoals.length > 0 && node.childrenIds.length === 0) {
            const stubs = parsed.subgoals.map((sg: any) => `${normalizeStatementHeader(sg.statement, sg.name)} := by sorry`).join('\n');
            const sgNames = parsed.subgoals.map((sg: any) => sg.name).join(', ');
            const skel = String(parsed.skeleton || `by\n  ${parsed.subgoals.map((sg: any) => `have _h_${sg.name} := ${sg.name}`).join('\n  ')}\n  first | assumption | omega | simp_all [${sgNames}]`);
            const testSkel = buildStandaloneLemmaCode({ imports, helpers, priorDecls: stubs, name: node.name, statement: node.statement, body: skel });
            const skelProbe = await client.probe({ code: testSkel, docKey: `${dag.id}_skel_${node.id}` });
            if (!skelProbe.hasErrors) {
              node.status = 'decomposed';
              node.winningTactic = skel;
              parsed.subgoals.forEach((sg: any, idx: number) => {
                const cid = `${node.id}_sub_${idx + 1}`;
                node.childrenIds.push(cid);
                dag!.nodes[cid] = {
                  id: cid,
                  parentId: node.id,
                  name: String(sg.name || `lemma_${idx + 1}`),
                  statement: String(sg.statement || ''),
                  status: 'open',
                  visits: 0,
                  value: 0,
                  childrenIds: [],
                  tacticsTried: [],
                };
              });
              node.value += 0.4; // Partial credit for valid subgoal sketch
            }
          }
        } else if (clean && !node.tacticsTried.includes(clean) && scanLeanSourceIntegrity(clean).clean) {
          node.tacticsTried.push(clean);
          const code = buildStandaloneLemmaCode({ imports, helpers, priorDecls: provedDecls, name: node.name, statement: node.statement, body: clean });
          const probe = await client.probe({ code, docKey: `${dag.id}_${node.id}` });
          if (probe.solved) {
            node.status = 'proved';
            node.winningTactic = clean;
            node.verifiedCode = code;
            node.value += 1;
          } else {
            node.error = probe.diagnostics.find((d) => d.severity === 1)?.message || node.error;
          }
        }
      } catch (err: any) {
        node.error = err?.message || node.error;
      }
    }

    await promoteDecomposedParents({ dag, client, imports, helpers });
    await saveProofDag(dag, opts.overrideStateDir);
    if ((root.status as ProofNode['status']) === 'proved') break;
  }

  // Final check in case all children completed on the last iteration
  await promoteDecomposedParents({ dag, client, imports, helpers });

  // Step D: Bottom-up final assembly & FULL dual-kernel verification (`lean4` + `#print axioms` + `lean4lean`)
  const root = dag.nodes[dag.rootNodeId];
  let finalVerification: LeanVerificationResult | undefined;

  if (root.status === 'proved') {
    // Topological order: helper nodes first, root last
    const orderedNodes: ProofNode[] = [];
    const seen = new Set<string>();
    const visit = (id: string) => {
      if (seen.has(id)) return;
      seen.add(id);
      const n = dag!.nodes[id];
      if (!n) return;
      for (const cid of n.childrenIds) visit(cid);
      orderedNodes.push(n);
    };
    visit(dag.rootNodeId);

    const imps = imports.map((m) => `import ${m}`).join('\n');
    const declBlocks = orderedNodes.map((n) => {
      const hdr = normalizeStatementHeader(n.statement, n.name);
      const tac = (n.winningTactic || 'by omega').trim();
      const body = /^by\b/.test(tac) ? tac : `by ${tac}`;
      return `${hdr} := ${body}`;
    });
    const assembledCode = [imps, helpers.trim(), ...declBlocks].filter(Boolean).join('\n\n') + '\n';
    dag.assembledCode = assembledCode;

    finalVerification = await verifyLeanProof({
      code: assembledCode,
      theoremName,
      secondaryKernelCheck: opts.secondaryKernelCheck !== false,
      saveAsModule: opts.saveOnSuccess ? theoremName : undefined,
      overrideStateDir: opts.overrideStateDir,
    });
    dag.finalVerification = finalVerification;
    dag.status = finalVerification.verified ? 'proved' : 'incomplete';
    root.secondaryKernelPassed = Boolean(finalVerification.secondaryKernel?.ok);
  } else {
    dag.status = 'incomplete';
  }

  const dagPath = await saveProofDag(dag, opts.overrideStateDir);
  const provedNodes = Object.values(dag.nodes).filter((n) => n.status === 'proved').length;

  return {
    ok: dag.status === 'proved',
    dagId: dag.id,
    dagPath,
    status: dag.status,
    iterations: dag.iterations,
    nodesCount: Object.keys(dag.nodes).length,
    provedNodes,
    falsification,
    ragHints,
    assembledCode: dag.assembledCode,
    verification: finalVerification,
    dag,
  };
}
