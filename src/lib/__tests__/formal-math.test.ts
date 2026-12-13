import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  auditExternalLeanRepo,
  getFormalMathStatus,
  getLean4LeanBinaryPath,
  proveLeanTheorem,
  scanLeanSourceIntegrity,
  stripLeanCommentsAndStrings,
  verifyLeanProof,
  verifyWithZ3,
} from '../cortex-agent/formal-math';
import { ensureBuiltinOperationalSkills, matchLearnedSkill } from '../cortex-agent/learned-skills';
import { turnLikelyNeedsTools, turnRequiresLiveToolVerification } from '../cortex-agent/loop';
import { blastLane, TIER2_RE } from '../cortex-agents/blast-lane';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { }
  }
});

describe('formal-math Lean 4 + lean4lean + Z3 verification & proof search', () => {
  it('strips Lean comments and strings accurately without false-positive triggers', () => {
    const raw = [
      '-- sorry axiom fake native_decide',
      '/- nested /- sorry -/ axiom x -/',
      'def msg : String := "sorry admit native_decide"',
      'theorem real_id (n : Nat) : n + 0 = n := by omega',
    ].join('\n');
    const stripped = stripLeanCommentsAndStrings(raw);
    expect(stripped).not.toContain('sorry');
    expect(stripped).not.toContain('native_decide');
    const scan = scanLeanSourceIntegrity(raw);
    expect(scan.clean).toBe(true);
    expect(scan.declaredTheorems).toEqual(['real_id']);
  });

  it('reports real Lean 4, Lake, and Z3 toolchain availability', async () => {
    const st = await getFormalMathStatus();
    expect(st.ok).toBe(true);
    expect(st.lean.available).toBe(true);
    expect(st.lean.version).toContain('4.');
    expect(st.lake.available).toBe(true);
    expect(st.z3.available).toBe(true);
    expect(st.z3.version).toContain('Z3');
  }, 20_000);

  it('verifies valid Lean 4 proofs, audits standard axioms only, and cross-checks with lean4lean when built', async () => {
    const res = await verifyLeanProof({
      theoremName: 'arith_identity',
      code: `
theorem arith_identity : ∀ n : Nat, n + n = 2 * n := by
  intro n
  omega

theorem logic_modus_ponens (P Q : Prop) (hp : P) (hpq : P → Q) : Q :=
  hpq hp
`,
      secondaryKernelCheck: Boolean(getLean4LeanBinaryPath()),
    });
    expect(res.ok).toBe(true);
    expect(res.verified).toBe(true);
    expect(res.errors).toEqual([]);
    expect(res.axiomAudit.length).toBeGreaterThanOrEqual(2);
    expect(res.axiomAudit.every((a) => a.clean)).toBe(true);
    if (getLean4LeanBinaryPath()) {
      expect(res.secondaryKernel?.attempted).toBe(true);
      expect(res.secondaryKernel?.ok).toBe(true);
      expect((res.secondaryKernel?.checkedDeclarations ?? 0)).toBeGreaterThan(0);
    }
  }, 60_000);

  it('blocks sorry, admit, native_decide, compiler-trust primitives, custom axioms, and false claims', async () => {
    const sorryAttempt = await verifyLeanProof({
      code: 'theorem cheat1 : 1 = 2 := by sorry',
    });
    expect(sorryAttempt.verified).toBe(false);
    expect(sorryAttempt.integrity.hasSorry).toBe(true);

    const admitAttempt = await verifyLeanProof({
      code: 'theorem cheat2 : 1 = 2 := by admit',
    });
    expect(admitAttempt.verified).toBe(false);
    expect(admitAttempt.integrity.hasAdmit).toBe(true);

    const nativeAttempt = await verifyLeanProof({
      code: 'theorem cheat3 : 2 + 2 = 4 := by native_decide',
    });
    expect(nativeAttempt.verified).toBe(false);
    expect(nativeAttempt.integrity.hasNativeDecide).toBe(true);

    const axiomAttempt = await verifyLeanProof({
      code: 'axiom fake_rh : 1 = 2\ntheorem cheat4 : 1 = 2 := fake_rh',
    });
    expect(axiomAttempt.verified).toBe(false);
    expect(axiomAttempt.integrity.declaredAxioms).toEqual(['fake_rh']);

    const wrongClaim = await verifyLeanProof({
      code: 'theorem bad_math : ∀ n : Nat, n + 1 = n := by intro n; omega',
      secondaryKernelCheck: false,
    });
    expect(wrongClaim.ok).toBe(false);
    expect(wrongClaim.verified).toBe(false);
    expect(wrongClaim.errors.length).toBeGreaterThan(0);
  }, 40_000);

  it('proves quantified Nat properties autonomously and repairs failed attempts using compiler feedback', async () => {
    const autoRes = await proveLeanTheorem({
      theoremName: 'nat_step_bound',
      statement: '∀ a b : Nat, a < b → a + 1 ≤ b ∧ b > 0',
      maxIterations: 8,
      secondaryKernelCheck: false,
    });
    expect(autoRes.ok).toBe(true);
    expect(autoRes.proved).toBe(true);
    expect(autoRes.verification?.verified).toBe(true);

    // Normalizes LLM-emitted binder headers and strips accidental `:= by sorry` from statement
    const binderRes = await proveLeanTheorem({
      theoremName: 'binder_normalized',
      statement: '(n : Nat) : 2 * (n + 1) = 2 * n + 2 := by sorry',
      maxIterations: 6,
      secondaryKernelCheck: false,
    });
    expect(binderRes.ok).toBe(true);
    expect(binderRes.proved).toBe(true);

    let llmCalls = 0;
    const repairRes = await proveLeanTheorem({
      theoremName: 'sum_zero_right_induction',
      helpers: 'def myAdd (a b : Nat) : Nat := Nat.rec a (fun _ r => Nat.succ r) b',
      statement: '∀ n : Nat, myAdd 0 n = n',
      seedProofs: ['by rfl'], // rfl alone fails because recursion is on second arg
      maxIterations: 12,
      secondaryKernelCheck: false,
      llmStep: async ({ previousAttempts }) => {
        llmCalls++;
        expect(previousAttempts.length).toBeGreaterThan(0);
        if (llmCalls === 1) {
          // Deliberately try a failing repair first to verify multi-step compiler retry
          return 'by intro n; exact rfl';
        }
        return 'by intro n; induction n with | zero => rfl | succ k ih => dsimp [myAdd] at ih ⊢; rw [ih]';
      },
    });
    expect(llmCalls).toBe(2);
    expect(repairRes.ok).toBe(true);
    expect(repairRes.proved).toBe(true);
    expect(repairRes.iterations).toBeGreaterThan(2);
    expect(repairRes.verification?.axiomAudit[0]?.clean).toBe(true);
  }, 60_000);

  it('solves SAT and proves UNSAT constraints via real Z3 SMT solver', async () => {
    const sat = await verifyWithZ3({
      smtlib: `
        (declare-const x Int)
        (declare-const y Int)
        (assert (> x 0))
        (assert (> y 0))
        (assert (= (+ (* x x) (* y y)) 25))
        (check-sat)
        (get-model)
      `,
    });
    expect(sat.ok).toBe(true);
    expect(sat.result).toBe('sat');
    expect(sat.stdout).toContain('sat');

    // Pigeonhole principle: 3 pigeons into 2 holes {0, 1} must be UNSAT
    const unsat = await verifyWithZ3({
      smtlib: `
        (declare-const p1 Int)
        (declare-const p2 Int)
        (declare-const p3 Int)
        (assert (and (>= p1 0) (<= p1 1)))
        (assert (and (>= p2 0) (<= p2 1)))
        (assert (and (>= p3 0) (<= p3 1)))
        (assert (distinct p1 p2 p3))
        (check-sat)
      `,
    });
    expect(unsat.ok).toBe(true);
    expect(unsat.result).toBe('unsat');
  }, 20_000);

  it('audits external Lean repos accurately for sorrys and custom axioms', async () => {
    const repo = makeTempDir('lean-audit-repo-');
    fs.writeFileSync(path.join(repo, 'lean-toolchain'), 'leanprover/lean4:v4.36.0\n');
    fs.writeFileSync(path.join(repo, 'Clean.lean'), '-- sorry comment\ntheorem ok : 1 + 1 = 2 := rfl\n');
    fs.writeFileSync(path.join(repo, 'WithSorry.lean'), 'theorem wip : 1 = 2 := by sorry\n');
    fs.writeFileSync(path.join(repo, 'WithAxiom.lean'), 'axiom rh : Prop\ntheorem fake : rh := by sorry\n');

    const audit = await auditExternalLeanRepo({ rootPath: repo });
    expect(audit.ok).toBe(true);
    expect(audit.toolchain).toBe('leanprover/lean4:v4.36.0');
    expect(audit.scannedFiles).toBe(3);
    expect(audit.cleanFiles).toBe(1);
    expect(audit.flaggedFiles).toBe(2);
    expect(audit.sorryFiles).toBe(2);
    expect(audit.customAxiomCount).toBe(1);
  });

  it('degrades safely in browser bundles and wires skill, loop routing, and reversible blast lane', async () => {
    const hadWindow = 'window' in globalThis;
    const prevWindow = (globalThis as any).window;
    try {
      (globalThis as any).window = {};
      vi.resetModules();
      const mod = await import('../cortex-agent/formal-math');
      const st = await mod.getFormalMathStatus();
      expect(st.browser).toBe(true);
      const vr = await mod.verifyLeanProof({ code: 'theorem t : 1 = 1 := rfl' });
      expect(vr.ok).toBe(false);
    } finally {
      if (hadWindow) (globalThis as any).window = prevWindow;
      else delete (globalThis as any).window;
      vi.resetModules();
    }

    const seeded = ensureBuiltinOperationalSkills({ force: true });
    expect(seeded.skillOk).toBe(true);
    expect(seeded.ruleOk).toBe(true);

    const prompt = 'Prove this theorem in Lean 4 and verify its axioms with z3';
    expect(matchLearnedSkill(prompt, 0.3)?.slug).toBe('formal-lean-verification');
    expect(turnLikelyNeedsTools(prompt)).toBe(true);
    expect(turnRequiresLiveToolVerification(prompt)).toBe(true);
    expect(TIER2_RE.test(JSON.stringify({ action: 'verify_lean', theoremName: 't' }))).toBe(false);
    expect(blastLane('formal_math', JSON.stringify({ action: 'prove_lean' }))).toBe('reversible');
  });
});
