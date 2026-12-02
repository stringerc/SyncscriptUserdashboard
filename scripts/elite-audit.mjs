#!/usr/bin/env node
/**
 * elite-audit.mjs — continuous re-audit loop for ELITE_AUDIT_2026-12.
 *
 * What it does each run:
 *  1. Collects the quantitative metrics (delegates to elite-audit-metrics.mjs).
 *  2. Captures external benchmark signals (GitHub stars/commit activity for the
 *     comparison repos — cheap unauthenticated API calls, failures are non-fatal).
 *  3. Appends a snapshot + delta vs the previous ledger entry to
 *     integrations/research/ELITE_AUDIT_2026-12/08-AUDIT-LEDGER.jsonl
 *  4. Prints a human-readable delta summary; exits 0 always (telemetry, not gate).
 *
 * Install (weekly, Monday 09:00 local):
 *   cp scripts/com.syncscript.elite-audit.plist ~/Library/LaunchAgents/
 *   launchctl load ~/Library/LaunchAgents/com.syncscript.elite-audit.plist
 */
import { execSync, execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const AUDIT_DIR = join(ROOT, 'integrations/research/ELITE_AUDIT_2026-12');
const METRICS_OUT = join(AUDIT_DIR, '02-METRICS.json');
const LEDGER = join(AUDIT_DIR, '08-AUDIT-LEDGER.jsonl');

const git = (args) => { try { return execSync(`git ${args}`, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }); } catch { return ''; } };

// 1. Metrics (reuse the collector so definitions never drift)
execFileSync(process.execPath, [join(ROOT, 'scripts/elite-audit-metrics.mjs')], { cwd: ROOT, stdio: 'inherit' });
const metrics = JSON.parse(readFileSync(METRICS_OUT, 'utf8'));

// 2. External signals — GitHub repo vitals for the benchmark set.
const BENCH_REPOS = [
  'anthropics/claude-code',
  'OpenHands/OpenHands',
  'Aider-AI/aider',
  'SWE-agent/SWE-agent',
  'cline/cline',
  'continuedev/continue',
  'block/goose',
  'mem0ai/mem0',
  'letta-ai/letta',
];
const external = {};
for (const repo of BENCH_REPOS) {
  try {
    const j = JSON.parse(execSync(
      `curl -sfL --max-time 10 "https://api.github.com/repos/${repo}"`,
      { encoding: 'utf8' }
    ));
    external[repo] = {
      stars: j.stargazers_count,
      forks: j.forks_count,
      pushedAt: j.pushed_at,
      openIssues: j.open_issues_count,
      license: j.license?.spdx_id || null,
    };
  } catch {
    external[repo] = { error: 'fetch-failed' };
  }
}

// 3. Snapshot + delta
const snapshot = {
  ts: new Date().toISOString(),
  srcLoc: metrics.totals.srcLoc,
  trackedFiles: metrics.totals.trackedFiles,
  testFiles: metrics.totals.testFiles,
  apiRoutes: metrics.api.routeCount,
  viteConfigLines: metrics.api.viteConfigLines,
  deps: metrics.packageJson.deps,
  scripts: metrics.packageJson.scripts,
  anyCount: metrics.debtMarkers.anyCount,
  consoleCount: metrics.debtMarkers.consoleCount,
  todoCount: metrics.debtMarkers.todoCount,
  mockCount: metrics.debtMarkers.mockCount,
  commits30d: metrics.git.commits30d,
  cortexLoc: Object.fromEntries(Object.entries(metrics.cortexSubsystem).map(([k, v]) => [k, v.loc])),
  external,
};

let prev = null;
if (existsSync(LEDGER)) {
  const lines = readFileSync(LEDGER, 'utf8').trim().split('\n').filter(Boolean);
  if (lines.length) prev = JSON.parse(lines[lines.length - 1]);
}
const delta = prev ? {
  srcLoc: snapshot.srcLoc - prev.srcLoc,
  testFiles: snapshot.testFiles - prev.testFiles,
  apiRoutes: snapshot.apiRoutes - prev.apiRoutes,
  anyCount: snapshot.anyCount - prev.anyCount,
  consoleCount: snapshot.consoleCount - prev.consoleCount,
  commits30d: snapshot.commits30d - prev.commits30d,
  daysSincePrev: prev.ts ? (Date.now() - new Date(prev.ts).getTime()) / 86400000 : null,
} : null;

mkdirSync(AUDIT_DIR, { recursive: true });
appendFileSync(LEDGER, JSON.stringify({ ...snapshot, delta }) + '\n');

// 4. Summary
console.log(`\n=== ELITE AUDIT ${snapshot.ts} ===`);
console.log(`src LOC ${snapshot.srcLoc} | tests ${snapshot.testFiles} | api routes ${snapshot.apiRoutes} | deps ${snapshot.deps}`);
if (delta) {
  console.log(`delta vs ${prev.ts}: LOC ${delta.srcLoc >= 0 ? '+' : ''}${delta.srcLoc} | tests ${delta.testFiles >= 0 ? '+' : ''}${delta.testFiles} | routes ${delta.apiRoutes >= 0 ? '+' : ''}${delta.apiRoutes} | any ${delta.anyCount >= 0 ? '+' : ''}${delta.anyCount} | commits30d ${delta.commits30d}`);
} else {
  console.log('first ledger entry — no delta');
}
console.log('external:', Object.entries(external).map(([k, v]) => `${k.split('/')[1] || k}:${v.stars ?? 'ERR'}`).join(' '));
console.log(`ledger: ${LEDGER}`);
