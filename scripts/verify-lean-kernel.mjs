#!/usr/bin/env node
/**
 * verify-lean-kernel.mjs — L0 kernel verification.
 *
 * Elaborates lean/Charter.lean with the Lean 4 toolchain. The kernel
 * spec must compile with zero errors and zero `sorry` — a sorry would
 * mean an unproven axiom slipped into the trusted base, which fails
 * the gate exactly like a type error does.
 *
 * Result is persisted to .cortex-runtime/lean-kernel.json and surfaced
 * in self-state as math.kernel. Exit 0 = verified, 1 = failed/missing.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const CHARTER = path.join(ROOT, 'lean', 'Charter.lean');
const OUT = path.join(ROOT, '.cortex-runtime', 'lean-kernel.json');

const record = { verified: false, checkedAt: new Date().toISOString(), exitCode: null, detail: '' };

try {
  const src = fs.readFileSync(CHARTER, 'utf8');
  const codeOnly = src.replace(/\/-[\s\S]*?-\//g, '').replace(/--[^\n]*/g, '');
  const sorryCount = (codeOnly.match(/\bsorry\b/g) || []).length;
  execFileSync('lean', [CHARTER], { cwd: ROOT, stdio: 'pipe', timeout: 120_000 });
  record.exitCode = 0;
  record.declarations = (src.match(/\b(theorem|def|inductive|axiom)\b/g) || []).length;
  if (sorryCount > 0) {
    record.verified = false;
    record.detail = `elaborates but contains ${sorryCount} sorry — unproven axioms in kernel spec`;
  } else {
    record.verified = true;
    record.detail = 'Charter.lean elaborates clean — governance spec proved, no sorry';
  }
} catch (e) {
  record.exitCode = e.status ?? 1;
  record.detail = String(e.stderr || e.message || e).slice(0, 2000);
}

try {
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(record, null, 1) + '\n');
} catch {}

console.log(`lean-kernel: ${record.verified ? 'VERIFIED' : 'FAILED'} — ${record.detail}`);
process.exit(record.verified ? 0 : 1);
