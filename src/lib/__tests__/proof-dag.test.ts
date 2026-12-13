import { describe, it, expect, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  LeanLspClient,
  closeAllSharedLeanLspClients,
  buildLeanLemmaIndex,
  searchLeanLemmas,
  falsifyConjecture,
  runProofDagSearch,
  loadProofDag,
  listProofDags,
} from '../cortex-agent/proof-dag';
import { getLeanWorkspaceDir, ensureLeanWorkspaceInitialized, executeFormalMathAction } from '../cortex-agent/formal-math';

const tmpDirs: string[] = [];
function makeTmpStateDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterAll(async () => {
  await closeAllSharedLeanLspClients();
  for (const d of tmpDirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('Proof-DAG MCTS, Persistent Lean 4 LSP, Lemma RAG & SymPy/Z3 Falsifier', () => {
  it('has zero static node:* imports so client bundles stay browser-safe', () => {
    const src = fs.readFileSync(path.resolve(process.cwd(), 'src/lib/cortex-agent/proof-dag.ts'), 'utf8');
    expect(src).not.toMatch(/\bfrom\s+['"]node:/);
  });

  it('probes incremental Lean 4.36.0 goals & diagnostics via persistent LSP server + Batteries', async () => {
    await ensureLeanWorkspaceInitialized();
    const client = new LeanLspClient(getLeanWorkspaceDir());
    try {
      // 1. Incomplete sorry proof -> reports active goal & sorry warning
      const incomplete = await client.probe({
        docKey: 'test_lsp_inc',
        code: 'theorem lsp_test (a b : Nat) : a + b = b + a := by\n  sorry\n',
      });
      expect(incomplete.ok).toBe(true);
      expect(incomplete.solved).toBe(false);
      expect(incomplete.hasSorryWarning).toBe(true);
      expect(incomplete.goals.join('\n')).toContain('a + b = b + a');

      // 2. Failing tactic via incremental didChange -> captures concrete Lean diagnostic
      const failing = await client.probe({
        docKey: 'test_lsp_inc',
        code: 'theorem lsp_test (a b : Nat) : a + b = b + a := by\n  rfl\n',
      });
      expect(failing.ok).toBe(true);
      expect(failing.solved).toBe(false);
      expect(failing.hasErrors).toBe(true);

      // 3. Passing tactic importing Batteries -> solved cleanly with zero goals
      const solved = await client.probe({
        docKey: 'test_bat_inc',
        code: 'import Batteries\ntheorem bat_rev (xs : List Nat) : (xs.reverse).reverse = xs := by\n  simp\n',
      });
      expect(solved.ok).toBe(true);
      expect(solved.hasErrors).toBe(false);
      expect(solved.solved).toBe(true);
      expect(solved.goals).toHaveLength(0);
    } finally {
      await client.close();
    }
  }, 35_000);

  it('falsifies false mathematical conjectures rapidly via SymPy/mpmath and Z3 SMT', async () => {
    // Classic false conjecture: Euler's n^2 + n + 41 is prime for all Nat n (fails at n = 40!)
    const euler = await falsifyConjecture({
      sympyPredicate: 'isprime(n**2 + n + 41)',
      vars: ['n'],
      minInt: 0,
      maxInt: 50,
    });
    expect(euler.ok).toBe(true);
    expect(euler.falsified).toBe(true);
    expect(euler.engine).toBe('sympy');
    expect(euler.counterexample).toContain('40');

    // Z3 SMT falsification: assert !(x * x > x) -> sat counterexample (x = 0 or 1)
    const z3False = await falsifyConjecture({
      z3Smtlib: '(declare-const x Int)\n(assert (not (> (* x x) x)))\n(check-sat)\n(get-model)\n',
    });
    expect(z3False.ok).toBe(true);
    expect(z3False.falsified).toBe(true);
    expect(z3False.engine).toBe('z3');
  }, 25_000);

  it('builds and queries the Lean Init/Std/Batteries Lemma RAG index', async () => {
    const idx = await buildLeanLemmaIndex({ force: false });
    expect(idx.ok).toBe(true);
    expect(idx.totalDecls).toBeGreaterThan(1000);

    const hits = await searchLeanLemmas('Nat add_comm zero_add', { limit: 8 });
    expect(hits.ok).toBe(true);
    expect(hits.results.length).toBeGreaterThan(0);
    expect(hits.results.some((r) => /add_comm|add_zero/i.test(r.name))).toBe(true);
  }, 25_000);

  it('aborts Proof-DAG search immediately when pre-search falsifier finds a counterexample', async () => {
    const tmpBase = makeTmpStateDir('dag-falsify-');
    const stateDir = path.join(tmpBase, 'agents-state');
    const res = await runProofDagSearch({
      theoremName: 'euler_prime_false',
      statement: '(n : Nat) : n * n + n + 41 > 40',
      sympyPredicate: 'isprime(n**2 + n + 41)',
      sympyVars: ['n'],
      overrideStateDir: stateDir,
    });
    expect(res.ok).toBe(false);
    expect(res.status).toBe('falsified');
    expect(res.iterations).toBe(0);
    expect(res.falsification?.falsified).toBe(true);
    expect(fs.existsSync(res.dagPath)).toBe(true);
  }, 25_000);

  it('proves multi-lemma Proof-DAG bottom-up and passes full Lean 4 + lean4lean kernel verification', async () => {
    const tmpBase = makeTmpStateDir('dag-prove-');
    const stateDir = path.join(tmpBase, 'agents-state');

    const res = await runProofDagSearch({
      theoremName: 'dag_even_sum_identity',
      statement: '(a b : Nat) : (a + b) + (b + a) = 2 * a + 2 * b',
      subgoals: [
        { name: 'sum_comm_helper', statement: '(x y : Nat) : x + y = y + x' },
        { name: 'double_eq_two_mul', statement: '(x : Nat) : x + x = 2 * x' },
      ],
      maxIterations: 8,
      saveOnSuccess: false,
      secondaryKernelCheck: true,
      overrideStateDir: stateDir,
    });

    expect(res.ok).toBe(true);
    expect(res.status).toBe('proved');
    expect(res.nodesCount).toBe(3); // root + 2 helper subgoals
    expect(res.provedNodes).toBe(3);
    expect(res.verification?.verified).toBe(true);
    expect(res.verification?.axiomAudit.length).toBeGreaterThan(0);
    expect(res.verification?.axiomAudit.every((a) => a.clean)).toBe(true);
    expect(res.verification?.secondaryKernel?.ok).toBe(true);
    expect(res.assembledCode).not.toMatch(/\bsorry\b|\badmit\b/);

    // Persistent DAG state on disk
    const loaded = await loadProofDag(res.dagId, stateDir);
    expect(loaded?.status).toBe('proved');
    const list = await listProofDags(stateDir);
    expect(list.some((d) => d.id === res.dagId)).toBe(true);

    // Unified formal_math action dispatcher covers all new actions
    const status = await executeFormalMathAction({ action: 'status' }, { overrideStateDir: stateDir });
    expect(status.ok).toBe(true);
    expect(status.batteries?.available).toBe(true);
    expect(status.sympy?.available).toBe(true);
    expect(status.lspSupported).toBe(true);
  }, 60_000);
});
