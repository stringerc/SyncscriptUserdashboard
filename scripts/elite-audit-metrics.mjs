#!/usr/bin/env node
/**
 * elite-audit-metrics.mjs — quantitative fact base for ELITE_AUDIT_2026-12.
 * Collects repo metrics and writes JSON to integrations/research/ELITE_AUDIT_2026-12/02-METRICS.json
 * Read-only. No source files are modified.
 */
import { execSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'integrations/research/ELITE_AUDIT_2026-12/02-METRICS.json');
const git = (args) => {
  try { return execSync(`git ${args}`, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }); }
  catch { return ''; }
};
const sh = (cmd) => { try { return execSync(cmd, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }); } catch { return ''; } };

const files = git('ls-files').split('\n').filter(Boolean);
const byExt = {};
for (const f of files) {
  const ext = f.includes('.') ? f.split('.').pop() : '(none)';
  byExt[ext] = (byExt[ext] || 0) + 1;
}

const tsFiles = files.filter(f => /\.(ts|tsx)$/.test(f) && !f.includes('node_modules'));
const loc = {};
let totalSrcLoc = 0;
for (const f of tsFiles.filter(f => f.startsWith('src/'))) {
  try {
    const n = readFileSync(join(ROOT, f), 'utf8').split('\n').length;
    loc[f] = n;
    totalSrcLoc += n;
  } catch {}
}
const largest = Object.entries(loc).sort((a, b) => b[1] - a[1]).slice(0, 30);

// LOC by top-level area
const areaLoc = {};
for (const [f, n] of Object.entries(loc)) {
  const area = f.split('/').slice(0, 2).join('/');
  areaLoc[area] = (areaLoc[area] || 0) + n;
}

// Cortex subsystem breakdown
const cortexAreas = {
  consciousness: files.filter(f => f.startsWith('src/lib/consciousness/')),
  cortex_lib: files.filter(f => /^src\/lib\/cortex-.*\.ts$/.test(f)),
  cortex_agents: files.filter(f => f.startsWith('src/lib/cortex-agents/') || f.startsWith('src/lib/cortex-agent/')),
  cortex_components: files.filter(f => f.startsWith('src/components/cortex/')),
  govtech: files.filter(f => f.includes('govtech')),
};
const cortexLoc = {};
for (const [k, fs] of Object.entries(cortexAreas)) {
  cortexLoc[k] = { files: fs.length, loc: fs.reduce((s, f) => s + (loc[f] || 0), 0) };
}

// Debt markers
const grepCount = (pattern, paths) => {
  const out = sh(`grep -rEn "${pattern}" ${paths} --include="*.ts" --include="*.tsx" 2>/dev/null | wc -l`);
  return parseInt(out.trim(), 10) || 0;
};
const anyCount = grepCount('\\bany\\b', 'src/');
const tsIgnoreCount = grepCount('ts-ignore|ts-expect-error|eslint-disable', 'src/');
const consoleCount = grepCount('console\\.(log|warn|error|debug)', 'src/');
const todoCount = grepCount('TODO|FIXME|HACK|XXX', 'src/');
const mockCount = grepCount('MOCK DATA|mock data|mockData|PLACEHOLDER', 'src/');

// Test inventory
const testFiles = files.filter(f => /(__tests__|\.test\.|\.spec\.|\/tests\/|\/evals\/)/.test(f) && /\.(ts|tsx|py|mjs|js)$/.test(f));
const testLoc = testFiles.reduce((s, f) => s + (loc[f] || 0), 0);

// Root hygiene: tmp/backup/screenshot artifacts tracked at root
const rootJunk = files.filter(f => /^(tmp-|test-.*\.(png|html|js|json)|.*\.backup|.*\.png|.*\.jpg)/.test(f) && !f.includes('/'));

// Git activity
const commits90 = git('log --since="90 days ago" --oneline').split('\n').filter(Boolean).length;
const commits30 = git('log --since="30 days ago" --oneline').split('\n').filter(Boolean).length;
const lastCommit = git('log -1 --format=%ci').trim();
const topAuthors = git('log --since="180 days ago" --format=%an | sort | uniq -c | sort -rn | head -10');

// package.json
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));

// API route inventory from vite.config.ts
const viteSrc = readFileSync(join(ROOT, 'vite.config.ts'), 'utf8');
const routeMatches = viteSrc.match(/middlewares\.use\(\s*['"`]([^'"`]+)/g) || [];
const apiRoutes = [...new Set(routeMatches.map(m => {
  const mm = m.match(/middlewares\.use\(\s*['"`]([^'"`]+)/);
  return mm ? mm[1] : m;
}))];

// cortex-repos satellites
const cortexReposDir = '/Users/Apple/cortex-repos';
const satellites = {};
if (existsSync(cortexReposDir)) {
  for (const d of execSync(`find "${cortexReposDir}" -mindepth 1 -maxdepth 1 -type d`, { encoding: 'utf8' }).split('\n').filter(Boolean).map(p => p.split('/').pop())) {
    const p = join(cortexReposDir, d);
    const fl = execSync(`git -C "${p}" ls-files 2>/dev/null || find "${p}" -type f -not -path "*/node_modules/*" -not -path "*/.git/*"`, { encoding: 'utf8' }).split('\n').filter(Boolean);
    let locSum = 0;
    for (const f of fl) { try { locSum += readFileSync(join(p, f), 'utf8').split('\n').length; } catch {} }
    satellites[d] = { files: fl.length, loc: locSum, hasTests: fl.some(f => /test|spec/i.test(f)), hasSrc: fl.some(f => f.startsWith('src/')) };
  }
}

// Env files tracked (secret leak check)
const trackedEnv = files.filter(f => /(^|\/)\.env/.test(f) || f.endsWith('.pem') || f.endsWith('.key'));

const metrics = {
  generatedAt: new Date().toISOString(),
  repo: ROOT,
  totals: {
    trackedFiles: files.length,
    tsTsxFiles: tsFiles.length,
    srcLoc: totalSrcLoc,
    testFiles: testFiles.length,
    testLoc,
    markdownFiles: byExt.md || 0,
  },
  byExtension: byExt,
  areaLoc: Object.fromEntries(Object.entries(areaLoc).sort((a, b) => b[1] - a[1]).slice(0, 25)),
  largestFiles: largest,
  cortexSubsystem: cortexLoc,
  debtMarkers: { anyCount, tsIgnoreCount, consoleCount, todoCount, mockCount },
  rootArtifacts: { junkFileCount: rootJunk.length, sample: rootJunk.slice(0, 40) },
  git: { commits90d: commits90, commits30d: commits30, lastCommit, topAuthors: topAuthors.trim() },
  packageJson: {
    deps: Object.keys(pkg.dependencies || {}).length,
    devDeps: Object.keys(pkg.devDependencies || {}).length,
    scripts: Object.keys(pkg.scripts || {}).length,
    engines: pkg.engines || null,
  },
  api: { viteConfigLines: viteSrc.split('\n').length, routeCount: apiRoutes.length, routes: apiRoutes.slice(0, 200) },
  cortexSatellites: satellites,
  trackedSecretFiles: trackedEnv,
};

writeFileSync(OUT, JSON.stringify(metrics, null, 2));
console.log(`Wrote ${OUT}`);
console.log(`src LOC: ${totalSrcLoc} | files: ${files.length} | tests: ${testFiles.length} | api routes: ${apiRoutes.length} | deps: ${metrics.packageJson.deps}`);
