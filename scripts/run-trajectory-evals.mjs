#!/usr/bin/env node
/**
 * run-trajectory-evals.mjs — trajectory eval runner (ELITE_AUDIT_2026-12 Phase 1).
 *
 * Runs evals/trajectory/tasks.ts through the real runAgenticTurn loop against
 * a live LLM endpoint, grades OUTCOMES via sandbox state, appends JSONL results.
 *
 * Usage:
 *   npx tsx scripts/run-trajectory-evals.mjs                 # all tasks
 *   EVAL_LLM_URL=http://127.0.0.1:8082/v1/chat/completions \
 *   EVAL_LLM_MODEL=auto EVAL_LLM_KEY=freecc \
 *     npx tsx scripts/run-trajectory-evals.mjs --task t1-write-file
 *
 * Env:
 *   EVAL_LLM_URL    OpenAI-compatible chat/completions URL (required)
 *   EVAL_LLM_MODEL  model id (default: auto)
 *   EVAL_LLM_KEY    bearer key (default: none)
 *   EVAL_LLM_PROTOCOL  openai|anthropic (default: openai)
 *
 * Exit code: 0 if all tasks pass, 1 otherwise, 2 if endpoint unreachable.
 */
import { execSync } from 'node:child_process';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const RESULTS_DIR = join(ROOT, 'evals/trajectory/results');
mkdirSync(RESULTS_DIR, { recursive: true });

const URL_ = process.env.EVAL_LLM_URL;
if (!URL_) {
  console.error('EVAL_LLM_URL required — point at an OpenAI-compatible chat/completions endpoint.');
  console.error('Local options: free-claude-code :8082, ollama :11434/v1/chat/completions, NIM proxy.');
  process.exit(2);
}

// Probe endpoint before burning a full suite
try {
  const probe = await fetch(URL_, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(process.env.EVAL_LLM_KEY ? { Authorization: `Bearer ${process.env.EVAL_LLM_KEY}` } : {}) },
    body: JSON.stringify({ model: process.env.EVAL_LLM_MODEL || 'auto', messages: [{ role: 'user', content: 'Reply with exactly: OK' }], max_tokens: 8, stream: false }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!probe.ok) { console.error(`endpoint probe HTTP ${probe.status}`); process.exit(2); }
} catch (e) {
  console.error(`endpoint unreachable: ${e?.message || e}`);
  process.exit(2);
}

const { TRAJECTORY_TASKS } = await import('../evals/trajectory/tasks.ts');
const { runTrajectoryTask } = await import('../evals/trajectory/harness.ts');
const { createSandbox } = await import('../evals/trajectory/sandbox.ts');

const provider = {
  name: 'eval-llm',
  url: URL_,
  model: process.env.EVAL_LLM_MODEL || 'auto',
  key: process.env.EVAL_LLM_KEY || '',
  protocol: process.env.EVAL_LLM_PROTOCOL || 'openai',
};

const only = process.argv.includes('--task') ? process.argv[process.argv.indexOf('--task') + 1] : null;
const tasks = only ? TRAJECTORY_TASKS.filter((t) => t.id === only) : TRAJECTORY_TASKS;
if (!tasks.length) { console.error(`no task matched: ${only}`); process.exit(2); }

const results = [];
for (const task of tasks) {
  console.log(`\n=== ${task.id}: ${task.description}`);
  const sandbox = await createSandbox(task.seedFiles || {});
  let r = await runTrajectoryTask(task, [provider], sandbox);
  // Infra failures (provider 429s wrapped as 200s, chain exhaustion) get one
  // retry after a cooldown — they measure the proxy, not the model.
  if (r.infra) {
    console.log(`  infra failure — cooling down 20s then retrying once`);
    await new Promise((res) => setTimeout(res, 20_000));
    const sandbox2 = await createSandbox(task.seedFiles || {});
    r = await runTrajectoryTask(task, [provider], sandbox2);
  }
  results.push(r);
  console.log(`  ${r.pass ? 'PASS' : 'FAIL'} — ${r.detail || r.reasons.join(',')} (${r.steps} steps, ${r.toolCalls.length} tool calls, ${r.durationMs}ms)`);
  if (!r.pass) console.log(`  toolCalls: ${JSON.stringify(r.toolCalls.map(c => `${c.tool}${c.ok ? '' : '!'}:${JSON.stringify(c.args).slice(0, 80)}`))}`);
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const outFile = join(RESULTS_DIR, `trajectory-${stamp}.jsonl`);
const ledger = join(RESULTS_DIR, 'trajectory-ledger.jsonl');
const lines = results.map((r) => JSON.stringify({ ts: new Date().toISOString(), model: provider.model, url: URL_, ...r }));
writeFileSync(outFile, lines.join('\n') + '\n');
appendFileSync(ledger, lines.join('\n') + '\n');

const passed = results.filter((r) => r.pass).length;
console.log(`\n=== ${passed}/${results.length} tasks passed → ${outFile}`);
process.exit(passed === results.length ? 0 : 1);
