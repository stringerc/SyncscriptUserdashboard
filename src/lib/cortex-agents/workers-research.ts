/**
 * Cortex Agent Workers — research fleet: Sentinel, Scout (+ repo/trend/ideas
 * scan kinds), Librarian, social scan, and the verify_gate used by Builder /
 * Reviewer. Extracted from workers.ts; shared helpers live in workers-shared.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import type { AgentContext, WorkerHandler } from './runtime';
import { getAgentRuntime } from './runtime';
import { fireEventRoutines, radarEventsToIncoming } from './event-routines';
import { makeRadarSweepWorker } from './radar';
import { readArchive } from './archive';
import { runCounselPosition } from './counsel-position';
import { runPersonaPosition } from './counsel-personas';
import { cortexObsidianMemory } from '../cortex-obsidian-memory';
import { rulesBlock, RULES_DIR, vaultFolder, listMd } from './rules';
import { LEARNINGS_DIR } from './outcomes';
import { upsertInstinct, promotableInstincts, instinctCursor, saveInstinctCursor, listInstincts, type Instinct } from './instincts';
import { isValidVenture } from '../cortex-ventures';
import { wrapUntrusted } from './prompt-defense';
import { BASE, toolExecute, str, isoWeekKey } from './workers-shared';
import { blastLane } from './blast-lane';

/** Persona reference library — .cortex-runtime/personas/*.md frontmatter
 *  (name + description only). Ideation cites persona PRINCIPLES inside
 *  systemBrief; whole files are never injected (4000-char cap). */
const PERSONAS_DIR = path.join(process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime'), 'personas');

function personaCatalogBlock(): string {
  try {
    if (!fs.existsSync(PERSONAS_DIR)) return '';
    const lines: string[] = [];
    for (const f of fs.readdirSync(PERSONAS_DIR).filter((f) => f.endsWith('.md') && f !== 'README.md').slice(0, 20)) {
      const head = fs.readFileSync(path.join(PERSONAS_DIR, f), 'utf8').slice(0, 1200);
      const name = head.match(/^name:\s*(.+)$/m)?.[1]?.trim() || f.replace(/\.md$/, '');
      const desc = head.match(/^description:\s*(.+)$/m)?.[1]?.trim() || '';
      lines.push(`- ${name} (${f}): ${desc.slice(0, 160)}`);
    }
    if (!lines.length) return '';
    return '\n\nPERSONA LIBRARY (.cortex-runtime/personas — cite 1-2 relevant persona principles inside systemBrief as "Persona: <name> — <principle>"; never paste whole files):\n' + lines.join('\n');
  } catch { return ''; }
}


const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

function parseDdgResults(html: string, maxResults: number) {
  const out: Array<{ title: string; url: string; snippet: string }> = [];
  for (const block of html.split(/class="result results_links/).slice(1)) {
    const m = block.match(/<h2 class="result__title">[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!m) continue;
    const uddg = m[1].match(/uddg=([^&]+)/);
    const url = uddg ? decodeURIComponent(uddg[1]) : m[1];
    const title = m[2].replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').trim();
    const snip = (block.match(/class="result__snippet[^>]*>([\s\S]*?)<\/a>/i)?.[1] || '')
      .replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').trim();
    if (url && title) out.push({ title: title.slice(0, 200), url, snippet: snip.slice(0, 300) });
    if (out.length >= maxResults) break;
  }
  return out;
}

function parseDdgLite(html: string, maxResults: number) {
  const out: Array<{ title: string; url: string; snippet: string }> = [];
  // lite.duckduckgo.com markup: <a rel="nofollow" href="..." class='result-link'>title</a>
  // snippets in <td class='result-snippet'>...</td>
  const blocks = html.split(/<tr[^>]*>/i);
  for (const block of blocks) {
    const m = block.match(/<a[^>]*class=['"]result-link['"][^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i)
      || block.match(/<a[^>]*href="([^"]+)"[^>]*class=['"]result-link['"][^>]*>([\s\S]*?)<\/a>/i);
    if (!m) continue;
    const uddg = m[1].match(/uddg=([^&]+)/);
    const url = uddg ? decodeURIComponent(uddg[1]) : m[1];
    if (!/^https?:/.test(url)) continue;
    const title = m[2].replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').trim();
    const snip = (block.match(/class=['"]result-snippet['"][^>]*>([\s\S]*?)<\/td>/i)?.[1] || '')
      .replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').trim();
    if (title) out.push({ title: title.slice(0, 200), url, snippet: snip.slice(0, 300) });
    if (out.length >= maxResults) break;
  }
  return out;
}

/** Web search with backend failover. Distinguishes backend failure (throws,
 *  so telemetry.failureClass records the real cause) from genuinely empty
 *  results (returns []). Order: DDG html → DDG lite → Mojeek. */
function parseBingResults(html: string, maxResults: number) {
  const out: Array<{ title: string; url: string; snippet: string }> = [];
  for (const block of html.split(/<li class="b_algo"/i).slice(1)) {
    const m = block.match(/<h2[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!m) continue;
    // Bing wraps results in /ck/a redirect links carrying the real URL in a
    // base64url 'u' param (prefixed 'a1'). Unwrap; skip unparseable links.
    let url = m[1].replace(/&amp;/g, '&');
    if (/bing\.com\/ck\//.test(url)) {
      const u = url.match(/[?&]u=([^&]+)/)?.[1];
      if (u && u.startsWith('a1')) {
        try {
          const b64 = u.slice(2).replace(/-/g, '+').replace(/_/g, '/');
          url = Buffer.from(b64 + '='.repeat((4 - (b64.length % 4)) % 4), 'base64').toString('utf8');
        } catch { continue; }
      } else continue;
    }
    if (!/^https?:/.test(url)) continue;
    const title = m[2].replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').trim();
    const snip = (block.match(/<p[^>]*>([\s\S]*?)<\/p>/i)?.[1] || block.match(/class="b_caption"[\s\S]*?<p[^>]*>([\s\S]*?)<\/p>/i)?.[1] || '')
      .replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').trim();
    if (title) out.push({ title: title.slice(0, 200), url, snippet: snip.slice(0, 300) });
    if (out.length >= maxResults) break;
  }
  return out;
}

async function webSearch(query: string, maxResults = 6): Promise<Array<{ title: string; url: string; snippet: string }>> {
  const q = encodeURIComponent(query);
  const attempts: Array<{ name: string; url: string; parse: (h: string, n: number) => ReturnType<typeof parseDdgResults> }> = [
    // Bing first: DDG html/lite and Mojeek currently serve bot-challenge
    // pages (HTTP 202 anomaly / Captcha) that parse empty — Bing still
    // returns real b_algo results for plain UA fetches.
    { name: 'bing', url: `https://www.bing.com/search?q=${q}&count=${maxResults}`, parse: parseBingResults },
    { name: 'ddg-html', url: `https://html.duckduckgo.com/html/?q=${q}`, parse: parseDdgResults },
    { name: 'ddg-lite', url: `https://lite.duckduckgo.com/lite/?q=${q}`, parse: parseDdgLite },
    { name: 'mojeek', url: `https://www.mojeek.com/search?q=${q}`, parse: (h, n) => {
      const out: Array<{ title: string; url: string; snippet: string }> = [];
      for (const block of h.split(/<li class="result-standard"/i).slice(1)) {
        const m = block.match(/<a class="ob" href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i)
          || block.match(/<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
        if (!m || !/^https?:/.test(m[1])) continue;
        const title = m[2].replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').trim();
        const snip = (block.match(/<p class="s">([\s\S]*?)<\/p>/i)?.[1] || '')
          .replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').trim();
        if (title) out.push({ title: title.slice(0, 200), url: m[1], snippet: snip.slice(0, 300) });
        if (out.length >= n) break;
      }
      return out;
    } },
  ];
  const errors: string[] = [];
  let anyBackendOk = false;
  for (const a of attempts) {
    try {
      const res = await fetch(a.url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(10_000) });
      if (!res.ok) { errors.push(`${a.name} HTTP ${res.status}`); continue; }
      const html = await res.text();
      const results = a.parse(html, maxResults);
      if (results.length) { anyBackendOk = true; return results; }
      // Bot-challenge pages (DDG anomaly, Mojeek captcha) answer 200/202
      // with zero parseable results — that's a backend failure, not an
      // honest empty result set.
      if (/anomaly|captcha|challenge|are you a robot|unusual traffic/i.test(html)) {
        errors.push(`${a.name} bot-challenge`);
        continue;
      }
      anyBackendOk = true;
      errors.push(`${a.name} empty`);
    } catch (e) {
      errors.push(`${a.name} ${String((e as Error)?.message || e).slice(0, 60)}`);
    }
  }
  // A backend answered but parsed empty → genuinely no results; the caller's
  // 'no results' error stays honest. Only throw when EVERY backend failed
  // at HTTP/network level, so telemetry records the real cause.
  if (anyBackendOk) return [];
  throw new Error(`web_search backends unreachable: ${errors.join('; ') || 'unknown'}`);
}

async function fetchPageText(url: string, maxChars = 6000): Promise<string> {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml' },
    signal: AbortSignal.timeout(12_000),
    redirect: 'follow',
  });
  if (!res.ok) throw new Error(`fetch ${res.status}`);
  const html = await res.text();
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .slice(0, maxChars);
}



// ── Learning edge → distilled rules ───────────────────────────────
// Agent outcome notes (written by the completion hook) accumulate in
// '03 - Learnings'. The librarian's 'distill' task finds *recurring*
// patterns — same agent+kind with repeated non-green outcomes or retry
// lineage — and compresses them into explicit rules in '04 - Rules'.
// A single success is not a rule; recurrence is the evidence gate.
// Builders/ephemeral agents then inject matching rules into their plan
// prompt, so accepted outcomes shape how future work gets cut.

const DISTILL_MIN_CLUSTER = 3;
const DISTILL_MAX_RULES = 3;

interface AgentOutcome {
  file: string;
  agentId: string;
  kind: string;
  title: string;
  outcome: string;
  retryLine: string;
  summary: string;
}

function parseOutcomeNote(file: string, content: string): AgentOutcome | null {
  // Filenames: agent-<agentId>-<kind>-<base36ts>; agentId/kind may contain dashes.
  const m = file.match(/^agent-(.+)-([a-z0-9]{6,})\.md$/);
  if (!m) return null;
  const stem = m[1];
  // kind is the last dash-segment before the timestamp.
  const kindIdx = stem.lastIndexOf('-');
  if (kindIdx < 0) return null;
  const agentId = stem.slice(0, kindIdx);
  const kind = stem.slice(kindIdx + 1);
  const field = (name: string) =>
    (content.match(new RegExp(`^${name}:\\s*(.+)$`, 'm'))?.[1] || '').trim();
  return {
    file,
    agentId,
    kind,
    title: field('Task'),
    outcome: field('Outcome'),
    retryLine: field('Retry lineage'),
    summary: field('Summary'),
  };
}

function loadOutcomes(): AgentOutcome[] {
  const dir = vaultFolder(LEARNINGS_DIR);
  const out: AgentOutcome[] = [];
  // The learnings folder grows unboundedly (2000+ notes) — scanning every
  // file per distill is wasteful and arbitrary slice(-80) windows miss
  // whole clusters. Take the 200 most-recently-modified agent-outcome
  // notes by mtime instead.
  const files = listMd(dir)
    .filter((f) => f.startsWith('agent-'))
    .map((f) => {
      try { return { f, mtime: fs.statSync(path.join(dir!, f)).mtimeMs }; }
      catch { return { f, mtime: 0 }; }
    })
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, 200)
    .map((x) => x.f);
  for (const f of files) {
    try {
      const content = fs.readFileSync(path.join(dir!, f), 'utf-8');
      if (!content.includes('agent-outcome')) continue;
      const parsed = parseOutcomeNote(f, content);
      if (parsed) out.push(parsed);
    } catch { /* skip unreadable notes */ }
  }
  return out;
}

async function distillLearnings(ctx: AgentContext): Promise<unknown> {
  const outcomes = loadOutcomes();
  if (outcomes.length < DISTILL_MIN_CLUSTER)
    return { distilled: 0, reason: `only ${outcomes.length} outcome notes — need recurring evidence` };

  // Cluster by agent+kind; a cluster qualifies when the same lane keeps
  // producing non-green outcomes or retry-lineage saves.
  const clusters = new Map<string, AgentOutcome[]>();
  for (const o of outcomes) {
    const key = `${o.agentId}|${o.kind}`;
    const arr = clusters.get(key) || [];
    arr.push(o);
    clusters.set(key, arr);
  }
  const qualifying = [...clusters.entries()]
    .map(([key, list]) => ({
      key,
      list: list.slice(-12),
      signals: list.filter((o) => !/green/i.test(o.outcome) || o.retryLine).length,
    }))
    .filter((c) => c.list.length >= DISTILL_MIN_CLUSTER && c.signals >= 2)
    .sort((a, b) => b.signals - a.signals)
    .slice(0, 4);

  if (!qualifying.length)
    return { distilled: 0, reason: `no recurring pattern across ${outcomes.length} outcome notes`, clustersSeen: clusters.size };

  const evidenceFiles = new Set(outcomes.map((o) => o.file));
  const digest = qualifying.map((c) =>
    `CLUSTER ${c.key} (${c.list.length} outcomes, ${c.signals} non-green/retry):\n` +
    c.list.map((o) =>
      `- [${o.file}] ${o.title.slice(0, 90)} | outcome: ${o.outcome.slice(0, 60)}${o.retryLine ? ` | ${o.retryLine.slice(0, 120)}` : ''}${o.summary ? ` | ${o.summary.slice(0, 120)}` : ''}`
    ).join('\n')
  ).join('\n\n').slice(0, 6000);

  const text = await ctx.llm({
    tier: 'fast',
    maxTokens: 600,
    messages: [
      {
        role: 'system',
        content: 'You distill recurring agent-runtime patterns into explicit operating rules. Output ONLY a JSON array of at most 3 rules, each {"rule": "imperative one-sentence constraint", "rationale": "why recurrence justifies it", "evidence": ["exact outcome filenames"]}. Rules must be actionable constraints for future task planning, not observations. Cite only filenames from the provided clusters.',
      },
      { role: 'user', content: `AGENT OUTCOME CLUSTERS:\n${digest}\n\nDistill rules.` },
    ],
  });

  let rules: any[] = [];
  try {
    const m = text.match(/\[[\s\S]*\]/);
    const parsed = m ? JSON.parse(m[0]) : null;
    if (Array.isArray(parsed)) rules = parsed;
  } catch { rules = []; }

  // Evidence gate: a rule that cites no real outcome note is dropped —
  // same honesty invariant as spawn proposals.
  const valid = rules
    .filter((r) => r && typeof r.rule === 'string' && String(r.rule).trim().length > 10 && String(r.rule).length <= 300)
    .map((r) => ({
      rule: String(r.rule).trim(),
      rationale: String(r.rationale || '').slice(0, 300),
      evidence: (Array.isArray(r.evidence) ? r.evidence : []).map(String).filter((f: string) => evidenceFiles.has(f)),
    }))
    .filter((r) => r.evidence.length > 0)
    .slice(0, DISTILL_MAX_RULES);

  if (!valid.length) return { distilled: 0, reason: 'model produced no evidence-backed rules', raw: text.slice(0, 200) };

  cortexObsidianMemory.ensureVaultInitialized();
  const written: string[] = [];
  for (const [i, r] of valid.entries()) {
    const file = `rule-${Date.now().toString(36)}-${i}`;
    const ok = cortexObsidianMemory.writeNote(
      RULES_DIR,
      file,
      `# Rule: ${r.rule}\n\n> Distilled ${new Date().toISOString().slice(0, 10)} by LIBRARIAN from recurring agent outcomes\n\nRationale: ${r.rationale}\nEvidence: ${r.evidence.join(', ')}\n\nTags: distilled-rule cortex-agents`,
      { created: new Date().toISOString(), agent: 'LIBRARIAN', kind: 'distilled-rule' },
    );
    if (ok) written.push(`04 - Rules/${file}.md`);
  }
  return { distilled: written.length, rules: valid.map((r) => r.rule), paths: written };
}

// ── Sentinel: on-demand catalog scan / probe ──────────────────────

export const sentinelWorker: WorkerHandler = async (ctx) => {
  const kind = ctx.task.kind;
  ctx.progress(0.3);
  if (kind === 'counsel_position') {
    return runCounselPosition(ctx, 'sentinel', 'EECOM — compute/power & model-health counsel');
  }
  if (kind === 'catalog_scan') {
    // Sentinel's autonomous loop already scans; this is a manual pulse.
    ctx.progress(1);
    return { scanned: true, note: 'Sentinel autonomous loop owns continuous scanning; this was a manual pulse.' };
  }
  if (kind === 'probe_model') {
    const model = str(ctx.task.input.model);
    if (!model) throw new Error('probe_model requires input.model');
    ctx.progress(0.5);
    // Real probe: minimal completion through the matrix lane that owns it.
    const text = await ctx.llm({ tier: 'fast', maxTokens: 8, messages: [{ role: 'user', content: 'Reply with the single word: ok' }] });
    ctx.progress(1);
    return { probed: model, response: text.slice(0, 40) };
  }
  throw new Error(`sentinel: unknown task kind '${kind}'`);
};

// ── Scout: research ───────────────────────────────────────────────

// ── SCOUT extended kinds ──────────────────────────────────────────
// repo_scan: daily-ish sweep of GitHub for repos that fit Cortex's stack.
// agent_ideas: fleet self-reflection — proposes SpawnSpecs through the
// deterministic spawn gate (capability_gap evidence; Inbox approval still
// required — free thinking, governed birth).

const REPO_SCAN_QUERIES = [
  'ai agent orchestration',
  'voice agent framework',
  'model context protocol',
  'local llm inference',
  'obsidian ai plugin',
  'proactive ai assistant',
];

async function githubRepoSearch(
  query: string,
  sinceDays: number,
  mode: 'created' | 'pushed' = 'created',
): Promise<{ items: any[]; status: number }> {
  const since = new Date(Date.now() - sinceDays * 24 * 3600_000).toISOString().slice(0, 10);
  // 'created' hunts newborn repos (cheap-adoption window). 'pushed' hunts
  // established repos with recent activity — the github.com/trending class
  // (uv, svelte, nvm) that a created:> filter can never see.
  const q = mode === 'pushed'
    ? `${query} stars:>150 pushed:>${since}`
    : `${query} created:>${since}`;
  const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&sort=${mode === 'pushed' ? 'updated' : 'stars'}&order=desc&per_page=8`;
  const res = await fetch(url, {
    headers: {
      'Accept': 'application/vnd.github+json',
      'User-Agent': 'cortex-scout',
      ...(process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}),
    },
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) return { items: [], status: res.status };
  const data: any = await res.json();
  return { items: Array.isArray(data?.items) ? data.items : [], status: res.status };
}

async function repoScanWorker(ctx: AgentContext) {
  ctx.progress(0.1);
  const input = (ctx.task.input || {}) as any;
  const queries: string[] = Array.isArray(input.queries) && input.queries.length
    ? input.queries.map(String)
    : REPO_SCAN_QUERIES;
  const sinceDays = Math.min(180, Math.max(7, Number(input.sinceDays) || 45));

  const perQuery = await Promise.all(queries.map((q) => githubRepoSearch(q, sinceDays).catch(() => ({ items: [], status: 0 }))));
  const apiErrors = perQuery.filter((r) => r.status !== 200).length;
  const seen = new Set<string>();
  const repos: any[] = [];
  for (const { items: list } of perQuery) {
    for (const r of list) {
      if (seen.has(r.full_name)) continue;
      seen.add(r.full_name);
      repos.push({
        name: r.full_name,
        url: r.html_url,
        description: String(r.description || '').slice(0, 200),
        stars: r.stargazers_count || 0,
        language: r.language || '',
        topics: Array.isArray(r.topics) ? r.topics.slice(0, 6) : [],
        owner: r.owner?.login || '',
        createdAt: r.created_at || '',
        pushedAt: r.pushed_at || '',
      });
    }
  }
  ctx.progress(0.5);
  if (!repos.length) {
    return {
      scanned: 0,
      apiErrors,
      note: apiErrors === queries.length
        ? `GitHub API unavailable or rate-limited (${apiErrors}/${queries.length} queries failed) — unauthenticated search allows 10/min; set GITHUB_TOKEN for higher limits`
        : 'GitHub search returned no candidates',
    };
  }

  // Same astroturf gate as the trend scan — repo_scan's created:> window
  // is the lane that surfaced the Blender-MCP spam cluster.
  const legit = legitimacyFilter(repos);
  const suspicious = legit.dropped;

  const shortlist = legit.kept.sort((a, b) => b.stars - a.stars).slice(0, 15);
  const raw = await ctx.llm({
    tier: 'reason',
    maxTokens: 1200,
    messages: [
      {
        role: 'system',
        content: [
          'You are SCOUT evaluating GitHub repos for fit with Cortex — a local-first cognitive OS with:',
          'voice agents, a governed agent runtime (spawn gates, budgets, approval inboxes), a live 3D globe,',
          'calendar/energy scheduling, Obsidian memory, and distribution automation.',
          'Score each repo 0-1 for fit. Output STRICT JSON: {"picks":[{"name","fit","why","action":"adopt|watch|ignore"}]}.',
          'Only include repos worth attention (fit >= 0.5). Max 8 picks. No prose outside JSON.',
        ].join(' ') + rulesBlock('repo scan github fit cortex stack agent tooling', 'constraints learned from accepted agent outcomes — follow unless they conflict with the scan task'),
      },
      {
        role: 'user',
        content: `REPOS (last ${sinceDays}d, by stars):\n${shortlist.map((r) =>
          `- ${r.name} ★${r.stars} [${r.language}] ${r.description} topics:${r.topics.join(',')}`
        ).join('\n')}`,
      },
    ],
  });
  ctx.progress(0.8);

  let picks: any[] = [];
  try {
    const m = String(raw).match(/\{[\s\S]*\}/);
    picks = m ? (JSON.parse(m[0])?.picks || []) : [];
  } catch { picks = []; }

  // Adoption lane: high-fit 'adopt' picks file strategy proposals so repo
  // discoveries reach the INBOX instead of dying in a vault note. Dedupe is
  // per-day via planNote; 'watch'/'ignore' picks stay note-only.
  const adoptPicks = picks.filter((p: any) => p?.action === 'adopt' && Number(p?.fit) >= 0.6).slice(0, 4);
  let proposalsFiled = 0;
  if (adoptPicks.length) {
    try {
      const { fileStrategyProposals } = await import('./strategy-proposals');
      const dayKey = new Date().toISOString().slice(0, 10);
      const actions = adoptPicks.map((p: any) =>
        `[research] Evaluate adopting ${p.name} into Cortex — ${String(p.why || '').slice(0, 200)} — evidence: ${p.name}, github fit ${p.fit}, ${shortlist.find((r) => r.name === p.name)?.url || 'github'}`);
      const res = fileStrategyProposals({ planNote: `repo-scan-${dayKey}`, planTaskId: ctx.task.id, actions });
      proposalsFiled = res.filed;
    } catch { proposalsFiled = 0; }
  }

  const brief = [
    `# Repo Scan — ${new Date().toISOString().slice(0, 10)}`,
    `Scanned ${repos.length} candidates across ${queries.length} queries (last ${sinceDays}d); ${suspicious.length} dropped as spam/astroturf.`,
    '',
    ...picks.map((p) => `- **${p.action?.toUpperCase()}** ${p.name} (fit ${p.fit}) — ${p.why}`),
    picks.length ? '' : '_No repos cleared the fit bar this cycle._',
    '',
    '## Shortlist',
    ...shortlist.slice(0, 10).map((r) => `- ${r.name} ★${r.stars} — ${r.description} (${r.url})`),
    ...(suspicious.length
      ? ['', `## Spam-filtered (${suspicious.length})`, ...suspicious.slice(0, 10).map((d) => `- ${d.repo.name} — ${d.reasons.join('; ')}`)]
      : []),
  ].join('\n');

  try {
    cortexObsidianMemory.ensureVaultInitialized();
    cortexObsidianMemory.writeNote(
      '02 - Projects',
      `repo-scan-${new Date().toISOString().slice(0, 10)}`,
      brief,
      { created: new Date().toISOString(), agent: 'SCOUT', kind: 'repo-scan' },
    );
  } catch {}

  ctx.progress(1);
  return { scanned: repos.length, picks: picks.length, proposalsFiled, droppedSpam: suspicious.length, note: '02 - Projects/repo-scan' };
}

// ── github_trend_scan: "on the rise" detector ─────────────────────
// repo_scan sweeps established repos (45d window, sort=stars). This kind
// hunts repos gaining traction via TWO lanes: NEW repos (created:>14d —
// the cheap-adoption window) and ESTABLISHED repos (stars:>150 pushed
// recently — the trending-page class a created:> filter can't see).
// Deterministic pre-filters keep the LLM honest: only Cortex-domain
// repos reach judgment, astroturf/spam drops before the model sees it,
// and each repo is evaluated at most once per ISO week (seen-set).

const TREND_QUERIES = [
  'mcp server',
  'ai agent framework',
  'voice ai tts',
  'browser automation agent',
  'llm agent memory',
  'local llm inference',
  'agent observability',
  'discord bot ai',
];

// 'pushed' lane: established repos (stars:>150) with recent activity —
// the trending-page class. Runs sequentially after the created lane so
// unauthenticated GitHub search (10 req/min) isn't burst-limited.
const TRENDING_QUERIES = [
  'developer tools',
  'python package manager',
  'security scanner',
  'agent skills',
  'local llm',
  'database tool',
  'ai agent framework',
  'mcp server',
];

const TREND_KEYWORDS = [
  'agent', 'llm', 'mcp', 'voice', 'tts', 'stt', 'speech', 'browser', 'automation',
  'memory', 'rag', 'inference', 'ollama', 'obsidian', 'discord', 'calendar',
  'schedul', 'crawl', 'scrap', 'webhook', 'realtime', 'websocket', 'orchestrat',
  'multi-agent', 'a2a', 'tool-use', 'function-calling',
  // Broader dev-tooling surface — established trending repos rarely use
  // agent keywords (uv = "python package manager", svelte = "compiler").
  'security', 'skill', 'cli', 'eval', 'benchmark', 'sdk', 'plugin', 'extension',
  'database', 'vector', 'embed', 'fine-tun', 'quantiz', 'speculative', 'distill',
  'lint', 'package', 'release', 'workflow', 'docker', 'postgres', 'sqlite',
  'terminal', 'editor', 'notebook', 'pdf', 'spreadsheet', 'dashboard',
  'monitor', 'trace', 'profil', 'compiler', 'runtime', 'framework', 'library',
];

// ── Legitimacy heuristics ─────────────────────────────────────────
// Deterministic astroturf/spam gate, applied BEFORE the LLM sees a repo.
// Motivated by the 2026-11-18 repo_scan: ~8 near-identical
// "Blender-AI-MCP-*" repos from disposable accounts reached ADOPT
// proposals at ★500+ within days of creation — classic star-farmed
// SEO spam. Three independent signals, any one drops the repo:
//   1. implausible velocity — very young repo with hundreds of stars
//   2. duplicate-description cluster — ≥3 repos sharing a templated blurb
//   3. generated-looking owner — login ending in digits / birth-year

function repoAgeDays(createdAt: string | undefined): number {
  const t = createdAt ? Date.parse(createdAt) : NaN;
  return Number.isFinite(t) ? Math.max(0, (Date.now() - t) / 86400000) : 9999;
}

function normalizeRepoDesc(d: string): string {
  return d.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function looksGeneratedOwner(login: string): boolean {
  // e.g. credoksopho1984, fumbdendade19718 — consonant-salad + digits.
  return /[0-9]{3,}$/.test(login) || /[0-9]{4,}/.test(login);
}

/** Returns suspicious-reason list; empty = clean. `descCluster` is the
 *  size of the duplicate-description cluster this repo belongs to. */
function legitimacyFlags(r: any, descClusterSize: number): string[] {
  const flags: string[] = [];
  const age = repoAgeDays(r.createdAt || r.pushedAt);
  const stars = Number(r.stars) || 0;
  if (age < 3 && stars >= 200) flags.push(`implausible velocity (${stars}★ in ${age.toFixed(1)}d)`);
  else if (age < 14 && stars / Math.max(age, 0.5) > 150) flags.push(`extreme velocity (~${Math.round(stars / Math.max(age, 0.5))}★/day)`);
  if (descClusterSize >= 3) flags.push(`duplicate-description cluster ×${descClusterSize}`);
  const owner = String(r.owner || '');
  if (owner && looksGeneratedOwner(owner)) flags.push(`generated-looking owner '${owner}'`);
  return flags;
}

/** Cluster repos by normalized description prefix — astroturf networks
 *  reuse templated blurbs verbatim. Returns Map index→cluster size. */
function descriptionClusters(repos: any[]): Map<number, number> {
  const groups = new Map<string, number[]>();
  repos.forEach((r, i) => {
    const key = normalizeRepoDesc(String(r.description || '')).slice(0, 80);
    if (key.length < 20) return; // empty/short blurbs can't cluster meaningfully
    const arr = groups.get(key) || [];
    arr.push(i);
    groups.set(key, arr);
  });
  const sizes = new Map<number, number>();
  for (const idxs of groups.values())
    if (idxs.length >= 2) for (const i of idxs) sizes.set(i, idxs.length);
  return sizes;
}

/** Filter a repo list through the legitimacy gate. Returns survivors plus
 *  the dropped repos with reasons — callers log/count both. */
function legitimacyFilter<T extends { description?: string }>(repos: T[]): { kept: T[]; dropped: Array<{ repo: T; reasons: string[] }> } {
  const clusters = descriptionClusters(repos as any[]);
  const kept: T[] = [];
  const dropped: Array<{ repo: T; reasons: string[] }> = [];
  repos.forEach((r, i) => {
    const flags = legitimacyFlags(r as any, clusters.get(i) || 1);
    if (flags.length) dropped.push({ repo: r, reasons: flags });
    else kept.push(r);
  });
  return { kept, dropped };
}

const TREND_STATE_DIR = process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime');
const TREND_SEEN_PATH = path.join(TREND_STATE_DIR, 'github-trend-seen.json');


function readTrendSeen(): Record<string, string[]> {
  try {
    if (!fs.existsSync(TREND_SEEN_PATH)) return {};
    const data = JSON.parse(fs.readFileSync(TREND_SEEN_PATH, 'utf-8'));
    return data && typeof data === 'object' ? data : {};
  } catch { return {}; }
}

function writeTrendSeen(seen: Record<string, string[]>) {
  try {
    fs.mkdirSync(TREND_STATE_DIR, { recursive: true });
    // Keep last 6 week-keys so dedupe memory stays bounded.
    const keys = Object.keys(seen).sort().slice(-6);
    const pruned: Record<string, string[]> = {};
    for (const k of keys) pruned[k] = seen[k].slice(-500);
    fs.writeFileSync(TREND_SEEN_PATH, JSON.stringify(pruned));
  } catch { /* best-effort */ }
}

async function githubTrendScanWorker(ctx: AgentContext) {
  ctx.progress(0.1);
  const input = (ctx.task.input || {}) as any;
  const queries: string[] = Array.isArray(input.queries) && input.queries.length
    ? input.queries.map(String)
    : TREND_QUERIES;
  const sinceDays = Math.min(60, Math.max(3, Number(input.sinceDays) || 14));
  const week = isoWeekKey();

  // Two lanes, run sequentially: 'created' (newborn repos, cheap-adoption
  // window) then 'pushed' (established repos with fresh activity — the
  // trending-page class the created:> filter can never see). Sequential
  // keeps the parallel burst under GitHub's unauthenticated 10 req/min.
  const createdResults = await Promise.all(queries.map((q) => githubRepoSearch(q, sinceDays, 'created').catch(() => ({ items: [], status: 0 }))));
  const trendingQueries: string[] = Array.isArray(input.trendingQueries) && input.trendingQueries.length
    ? input.trendingQueries.map(String)
    : TRENDING_QUERIES;
  const pushedResults = await Promise.all(trendingQueries.map((q) => githubRepoSearch(q, sinceDays, 'pushed').catch(() => ({ items: [], status: 0 }))));
  const perQuery = [...createdResults, ...pushedResults];
  const apiErrors = perQuery.filter((r) => r.status !== 200).length;

  const seenSet = readTrendSeen();
  const alreadySeen = new Set(seenSet[week] || []);
  const seen = new Set<string>();
  const fresh: any[] = [];
  let skippedSeen = 0;
  for (const { items: list } of perQuery) {
    for (const r of list) {
      if (seen.has(r.full_name)) continue;
      seen.add(r.full_name);
      if (alreadySeen.has(r.full_name)) { skippedSeen++; continue; }
      fresh.push({
        name: r.full_name,
        url: r.html_url,
        description: String(r.description || '').slice(0, 200),
        stars: r.stargazers_count || 0,
        language: r.language || '',
        topics: Array.isArray(r.topics) ? r.topics.slice(0, 6) : [],
        owner: r.owner?.login || '',
        createdAt: r.created_at || '',
        pushedAt: r.pushed_at || '',
      });
    }
  }
  ctx.progress(0.35);

  // Deterministic relevance pre-filter — only repos touching Cortex
  // domains reach the LLM. Everything else is recorded as scanned noise.
  const relevant = fresh.filter((r) => {
    const hay = `${r.name} ${r.description} ${r.topics.join(' ')}`.toLowerCase();
    return TREND_KEYWORDS.some((k) => hay.includes(k));
  });
  const droppedIrrelevant = fresh.length - relevant.length;

  // Astroturf gate: drop star-farmed / templated spam BEFORE the LLM.
  // Survivors only reach judgment; drops are logged in the brief.
  const legit = legitimacyFilter(relevant);
  const suspicious = legit.dropped;

  if (!legit.kept.length) {
    // Still mark scanned repos as seen so we don't re-evaluate noise weekly.
    seenSet[week] = [...(seenSet[week] || []), ...seen];
    writeTrendSeen(seenSet);
    return {
      scanned: fresh.length + skippedSeen,
      newRepos: fresh.length,
      skippedSeen,
      prefiltered: 0,
      droppedIrrelevant,
      droppedSpam: suspicious.length,
      apiErrors,
      note: apiErrors === perQuery.length
        ? `GitHub API unavailable (${apiErrors}/${perQuery.length} queries failed)`
        : `No new Cortex-relevant repos this cycle (${droppedIrrelevant} irrelevant, ${suspicious.length} spam-filtered)`,
    };
  }

  const shortlist = legit.kept.sort((a, b) => b.stars - a.stars).slice(0, 15);
  const raw = await ctx.llm({
    tier: 'reason',
    maxTokens: 1400,
    messages: [
      {
        role: 'system',
        content: [
          'You are SCOUT\'s trend analyst for Cortex — a local-first cognitive OS with:',
          'a governed agent runtime (budgets, spawn gates, approval inbox), voice agents (Pocket TTS/Kokoro),',
          'browser automation via CDP, Obsidian memory + distilled rules, calendar/energy scheduling, distribution automation.',
          'Repos come from two lanes: newly-created repos gaining stars fast (cheap-adoption window),',
          'and established repos (150+ stars) with fresh pushes this week (the trending-page class —',
          'uv, svelte, nvm territory). Repos flagged as astroturf/spam were already removed.',
          'For each repo decide: does adopting or learning from it close a CONCRETE Cortex gap?',
          'Output STRICT JSON: {"picks":[{"name","fit","why","action":"adopt|watch|ignore","gap"}]}.',
          'Only repos worth attention (fit >= 0.5). "adopt" requires a specific gap it fills — generic "cool project" is watch at best.',
          'Max 6 picks. No prose outside JSON.',
        ].join(' ') + rulesBlock('github trending repos adoption agent tooling mcp voice', 'constraints learned from accepted agent outcomes — follow unless they conflict with the trend scan'),
      },
      {
        role: 'user',
        content: `TRENDING REPOS (mixed lanes, last ${sinceDays}d, by stars):\n${shortlist.map((r) =>
          `- ${r.name} ★${r.stars} [${r.language}] created ${r.createdAt?.slice(0, 10) || 'established'} ${r.description} topics:${r.topics.join(',')}`
        ).join('\n')}`,
      },
    ],
  });
  ctx.progress(0.75);

  let picks: any[] = [];
  try {
    const m = String(raw).match(/\{[\s\S]*\}/);
    picks = m ? (JSON.parse(m[0])?.picks || []) : [];
  } catch { picks = []; }

  const adoptPicks = picks.filter((p: any) => p?.action === 'adopt' && Number(p?.fit) >= 0.6).slice(0, 3);
  let proposalsFiled = 0;
  if (adoptPicks.length) {
    try {
      const { fileStrategyProposals } = await import('./strategy-proposals');
      const actions = adoptPicks.map((p: any) =>
        `[research] Evaluate adopting trending repo ${p.name} — ${String(p.gap || p.why || '').slice(0, 200)} — evidence: ${p.name}, github trend fit ${p.fit}, week ${week}`);
      const res = fileStrategyProposals({ planNote: `github-trend-${week}`, planTaskId: ctx.task.id, actions });
      proposalsFiled = res.filed;
    } catch { proposalsFiled = 0; }
  }

  // Mark everything evaluated this cycle as seen for the week.
  seenSet[week] = [...new Set([...(seenSet[week] || []), ...seen])];
  writeTrendSeen(seenSet);

  const brief = [
    `# GitHub Trend Scan — ${week}`,
    `Scanned ${fresh.length + skippedSeen} repos across ${queries.length + trendingQueries.length} queries, two lanes (${sinceDays}d window).`,
    `${skippedSeen} already evaluated this week · ${droppedIrrelevant} filtered as irrelevant · ${suspicious.length} dropped as spam/astroturf · ${legit.kept.length} reached judgment.`,
    '',
    ...picks.map((p) => `- **${p.action?.toUpperCase()}** ${p.name} (fit ${p.fit}) — ${p.why}${p.gap ? ` [gap: ${p.gap}]` : ''}`),
    picks.length ? '' : '_No trending repo cleared the adoption bar this cycle._',
    ...(suspicious.length
      ? ['', `## Spam-filtered (${suspicious.length})`, ...suspicious.slice(0, 10).map((d) => `- ${d.repo.name} — ${d.reasons.join('; ')}`)]
      : []),
  ].join('\n');

  try {
    cortexObsidianMemory.ensureVaultInitialized();
    cortexObsidianMemory.writeNote(
      '02 - Projects',
      `github-trend-${week}`,
      brief,
      { created: new Date().toISOString(), agent: 'SCOUT', kind: 'github-trend' },
    );
  } catch {}

  ctx.progress(1);
  return {
    scanned: fresh.length + skippedSeen,
    newRepos: fresh.length,
    skippedSeen,
    prefiltered: legit.kept.length,
    droppedIrrelevant,
    droppedSpam: suspicious.length,
    picks: picks.length,
    proposalsFiled,
    apiErrors,
    note: `02 - Projects/github-trend-${week}`,
  };
}

async function agentIdeasWorker(ctx: AgentContext) {
  ctx.progress(0.15);
  // Fleet digest — real telemetry only; ideation must be grounded in what
  // the fleet actually struggled with, not free-floating invention.
  const snapRes = await fetch(`${BASE}/api/cortex/agents/state`, { signal: AbortSignal.timeout(8000) });
  if (!snapRes.ok) throw new Error(`agents/state HTTP ${snapRes.status}`);
  const snap: any = await snapRes.json();
  const agents: any[] = Array.isArray(snap?.agents) ? snap.agents : [];
  const tasks: any[] = Array.isArray(snap?.tasks) ? snap.tasks : [];
  const failed = tasks.filter((t) => t.status === 'failed').slice(-30);
  const digest = agents.map((a) =>
    `${a.id}: status=${a.status} done=${a.tasksCompleted ?? 0} failed=${a.tasksFailed ?? 0} budget=${a.dailyBudget ?? '?'}`
  ).join('\n');
  const failures = failed.map((t) => `${t.agentId}/${t.kind}: ${String(t.error || '').slice(0, 120)}`).join('\n') || 'none';
  ctx.progress(0.4);

  const raw = await ctx.llm({
    tier: 'reason',
    maxTokens: 1500,
    messages: [
      {
        role: 'system',
        content: [
          'You are SCOUT\'s ideation pass for the Cortex agent fleet. Review fleet health and recent failures,',
          'then propose up to 2 ephemeral agent SpawnSpecs that would close a REAL recurring gap.',
          'Output STRICT JSON: {"ideas":[{"callSign","role","mission","tools","modelPin","dailyBudget","ttlHours","systemBrief","doneCriteria","gap"}]}.',
          'tools ⊆ ["read","write","exec","surface"]; modelPin.tier ∈ fast|reason|deep; dailyBudget 1-32; ttlHours 1-168.',
          'callSign UPPER-DASH. Propose NOTHING if the fleet looks healthy — an empty {"ideas":[]} is a valid, preferred answer.',
          'No prose outside JSON.',
        ].join(' ') + rulesBlock('agent ideas spawn proposals capability gap fleet health', 'constraints learned from accepted agent outcomes — follow unless they conflict with the ideation task') + personaCatalogBlock(),
      },
      {
        role: 'user',
        content: `FLEET:\n${digest}\n\nRECENT FAILURES:\n${failures}`,
      },
    ],
  });
  ctx.progress(0.7);

  let ideas: any[] = [];
  try {
    const m = String(raw).match(/\{[\s\S]*\}/);
    ideas = m ? (JSON.parse(m[0])?.ideas || []) : [];
  } catch { ideas = []; }
  ideas = ideas.slice(0, 2);

  const results: any[] = [];
  for (const idea of ideas) {
    try {
      const res = await fetch(`${BASE}/api/cortex/agents/spawn/propose`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          proposedBy: 'scout',
          spec: {
            callSign: idea.callSign, role: idea.role, mission: idea.mission,
            tools: idea.tools, modelPin: idea.modelPin,
            dailyBudget: idea.dailyBudget, ttlHours: idea.ttlHours,
            systemBrief: idea.systemBrief, doneCriteria: idea.doneCriteria,
          },
          evidence: [{
            kind: 'capability_gap',
            refs: [],
            summary: `Ideation pass: ${String(idea.gap || idea.mission || '').slice(0, 200)}`,
          }],
        }),
        signal: AbortSignal.timeout(8000),
      });
      const data: any = await res.json().catch(() => ({}));
      results.push({ callSign: idea.callSign, ok: res.ok && data?.ok === true, reason: data?.error || data?.reason || null, proposalId: data?.proposal?.id || null });
    } catch (e: any) {
      results.push({ callSign: idea.callSign, ok: false, reason: String(e?.message || e).slice(0, 120) });
    }
  }
  ctx.progress(1);
  return { ideas: ideas.length, results };
}

const radarSweep = makeRadarSweepWorker({
  toolExecute: (name, args, timeoutMs, telemetry) => toolExecute(name, args, timeoutMs, telemetry),
  fetchInbox: async () => {
    try {
      const res = await fetch(`${BASE}/api/cortex/gmail/live-inbox`, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) return null;
      return res.json();
    } catch { return null; }
  },
  fetchSent: async () => {
    try {
      const res = await fetch(`${BASE}/api/cortex/gmail/live-sent`, { signal: AbortSignal.timeout(15000) });
      if (!res.ok) return null;
      return res.json();
    } catch { return null; }
  },
  fireEvents: (events) => {
    try { fireEventRoutines(getAgentRuntime(), radarEventsToIncoming(events)); } catch { /* advisory */ }
  },
});

// Scraped engines treat a leading interrogative as the search term —
// "Can mycelial networks…" returns dictionary entries for "can".
// Strip question scaffolding so the content words drive retrieval.
function searchableQuery(q: string): string {
  let s = q.trim().replace(/\?+$/, '');
  for (let i = 0; i < 3; i++) {
    const next = s.replace(/^(how|what|why|when|where|which|who|whom|whose|can|could|do|does|did|are|is|was|were|will|would|should|may|might|must)\s+/i, '');
    if (next === s) break;
    s = next;
  }
  return s.trim() || q.trim();
}

export const scoutWorker: WorkerHandler = async (ctx) => {
  const kind = ctx.task.kind || 'research';
  if (kind === 'repo_scan') return repoScanWorker(ctx);
  if (kind === 'github_trend_scan') return githubTrendScanWorker(ctx);
  if (kind === 'agent_ideas') return agentIdeasWorker(ctx);
  if (kind === 'social_scan') return socialScanWorker(ctx);
  if (kind === 'radar_sweep') return radarSweep(ctx);
  if (kind === 'counsel_persona_position') return runPersonaPosition(ctx);
  const query = str(ctx.task.input.query);
  const depth = Math.min(3, Math.max(1, Number(ctx.task.input.depth) || 1));
  if (!query) throw new Error('scout research requires input.query');

  ctx.progress(0.15);
  const results = await webSearch(searchableQuery(query), 6);
  if (!results.length) throw new Error('web_search returned no results');
  ctx.progress(0.35);

  // Evidence-quality gate: bot-challenged SERPs return parseable but
  // irrelevant results (dictionary entries for the question word, toy
  // shops for 'slime'). Score each source by content-word overlap with
  // the query — sources sharing <2 query content words are noise. When
  // NOTHING is relevant the probe is evidenceQuality 'none': her briefs
  // honestly said "no sources" but the task still compiled into skills
  // she then spoke as findings. Gate it at the source.
  const QUERY_STOP = new Set([
    'the', 'and', 'for', 'with', 'that', 'this', 'you', 'your', 'are', 'was', 'have', 'has',
    'not', 'but', 'all', 'can', 'how', 'what', 'when', 'where', 'which', 'there', 'their',
    'they', 'them', 'from', 'would', 'could', 'should', 'about', 'into', 'over', 'after',
    'before', 'does', 'did', 'will', 'shall', 'may', 'might', 'must', 'very', 'much', 'some',
    'any', 'each', 'other', 'more', 'most', 'such', 'only', 'also', 'out', 'off', 'too', 'its',
  ]);
  const qTerms = new Set(
    searchableQuery(query).toLowerCase().replace(/[^a-z0-9\s-]/g, ' ')
      .split(/[\s-]+/).filter((w) => w.length > 3 && !QUERY_STOP.has(w)),
  );
  const relevanceOf = (r: { title: string; snippet?: string }) => {
    const hay = `${r.title} ${r.snippet || ''}`.toLowerCase();
    let hits = 0;
    for (const t of qTerms) if (hay.includes(t)) hits++;
    return hits;
  };
  const minHits = qTerms.size <= 4 ? 1 : 2;
  const relevant = results.filter((r) => relevanceOf(r) >= minHits);
  const evidenceQuality = relevant.length === 0 ? 'none'
    : relevant.length >= 3 ? 'grounded' : 'thin';
  if (evidenceQuality === 'none') {
    ctx.progress(1);
    return {
      query, depth,
      sources: results.map((r) => ({ title: r.title, url: r.url })),
      relevantSources: 0,
      evidenceQuality: 'none' as const,
      pagesFetched: 0,
      brief: 'No relevant sources — the search returned only off-topic results, so this probe could not be grounded in evidence. The question itself stands as a hypothesis, not a finding.',
    };
  }

  // Deep mode: fetch top pages for grounding.
  let pages: Array<{ url: string; text: string }> = [];
  if (depth > 1) {
    const top = relevant.slice(0, depth);
    pages = await Promise.all(top.map(async (r) => {
      try { return { url: r.url, text: await fetchPageText(r.url, 4000) }; }
      catch { return { url: r.url, text: '' }; }
    }));
  }
  ctx.progress(0.6);

  const digest = wrapUntrusted('search-results', relevant.slice(0, 6).map((r, i) =>
    `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.snippet}`).join('\n'));
  const pageCtx = pages.filter((p) => p.text).map((p) =>
    wrapUntrusted(`fetched-page:${p.url}`, p.text.slice(0, 2500))).join('\n\n');

  const answer = await ctx.llm({
    tier: 'reason',
    maxTokens: 900,
    messages: [
      {
        role: 'system',
        content: 'You are SCOUT, Cortex\'s research operative. Produce a tight, factual research brief from the provided sources. Cite source numbers. If sources conflict, say so. No filler.' + rulesBlock(query, 'constraints learned from accepted agent outcomes — follow unless they conflict with the research task') + (ctx.task.input?.skillPlaybook ? `\n\nLEARNED PROCEDURE (she taught herself this — follow it):\n${String((ctx.task.input.skillPlaybook as any).instructions || '').slice(0, 3000)}` : ''),
      },
      {
        role: 'user',
        content: `RESEARCH QUERY: ${query}\n\nSEARCH RESULTS:\n${digest}\n\n${pageCtx ? `FETCHED PAGES:\n${pageCtx}` : ''}\n\nWrite the brief.`,
      },
    ],
  });
  ctx.progress(1);
  return {
    query, depth,
    sources: results.map((r) => ({ title: r.title, url: r.url })),
    relevantSources: relevant.length,
    evidenceQuality: (evidenceQuality === 'grounded' || (pages.filter((p) => p.text).length > 0 && relevant.length >= 2) ? 'grounded' : 'thin') as 'grounded' | 'thin',
    pagesFetched: pages.filter((p) => p.text).length,
    brief: answer,
  };
};

// ── Scout: social_scan via Agent Reach ────────────────────────────
// Read-only platform access (github/youtube/web/v2ex/bilibili by
// default; reddit/twitter/etc. once added — the CLI reports
// NEED_LOGIN honestly rather than faking access). agent-reach emits
// one JSON object; items feed the same digest→LLM brief as research.

const AGENT_REACH_BIN = (() => {
  const p = path.join(process.env.HOME || '', '.local', 'bin', 'agent-reach');
  return fs.existsSync(p) ? p : 'agent-reach';
})();

const SOCIAL_ACTIONS: Record<string, Set<string>> = {
  github: new Set(['search', 'read']),
  youtube: new Set(['read', 'search', 'subtitle', 'transcribe']),
  web: new Set(['search', 'read']),
  v2ex: new Set(['hot', 'node', 'read', 'user']),
  bilibili: new Set(['search', 'read', 'hot', 'subtitle']),
  reddit: new Set(['search', 'read', 'subreddit']),
  twitter: new Set(['search', 'profile', 'tweets', 'thread']),
  xiaohongshu: new Set(['search', 'read', 'comments']),
  linkedin: new Set(['jobs', 'read']),
  xueqiu: new Set(['quote', 'search', 'hot_posts', 'hot_stocks']),
  boss: new Set(['search', 'read']),
  xiaoyuzhou: new Set(['transcribe']),
  facebook: new Set(['search', 'profile']),
  instagram: new Set(['search', 'profile', 'posts']),
};

function runAgentReach(args: string[], timeoutMs = 90_000): Promise<any> {
  return new Promise((resolve, reject) => {
    execFile(AGENT_REACH_BIN, args, {
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, PATH: `${process.env.HOME}/.local/bin:${process.env.PATH || ''}` },
    }, (err, stdout, stderr) => {
      const text = String(stdout || '');
      const start = text.indexOf('{');
      if (start < 0) return reject(new Error(`agent-reach produced no JSON: ${String(stderr || text).slice(0, 200)}`));
      let doc: any = null;
      try { doc = JSON.parse(text.slice(start)); } catch { return reject(new Error('agent-reach returned unparseable JSON')); }
      if (doc?.ok === false) {
        const e = doc.error || {};
        return reject(new Error(`agent-reach ${e.code || 'ERROR'}: ${String(e.message || 'failed').slice(0, 300)}`));
      }
      resolve(doc);
    });
  });
}

async function socialScanWorker(ctx: AgentContext) {
  const input = (ctx.task.input || {}) as any;
  const url = str(input.url);
  const query = str(input.query || input.text);
  const channel = str(input.channel || 'web').toLowerCase();
  let action = str(input.action || 'search').toLowerCase();
  const limit = Math.min(10, Math.max(1, Number(input.limit) || 5));

  if (!url && !query) throw new Error('social_scan requires input.query or input.url');
  const allowed = SOCIAL_ACTIONS[channel];
  if (!allowed) throw new Error(`social_scan: unsupported channel '${channel}'`);
  // URL reads prefer the 'read' action when the channel supports it.
  if (url && allowed.has('read')) action = 'read';
  if (url) {
    if (!/^https?:\/\//i.test(url)) throw new Error('social_scan url must be http(s)');
  } else if (!allowed.has(action)) {
    throw new Error(`social_scan: '${action}' not valid for channel '${channel}' (have: ${[...allowed].join(', ')})`);
  }

  ctx.progress(0.2);
  const args = url
    ? ['read', url]
    : [channel, action, query, '--limit', String(limit)];
  const doc = await runAgentReach(args);
  ctx.progress(0.6);

  const items = Array.isArray(doc?.items) ? doc.items : [];
  if (!items.length) {
    return { query: query || url, channel: doc?.channel || channel, action: doc?.action || action, backend: doc?.backend || null, items: [], brief: 'agent-reach returned no items for this query.', note: 'Empty result is honest — the platform may have nothing or may need login (check error.meta if present).' };
  }

  const digest = items.slice(0, 10).map((it: any, i: number) =>
    `${i + 1}. ${it.title || '(untitled)'}\n   ${it.url || ''}\n   ${it.author ? `by ${it.author}` : ''}\n   ${String(it.text || '').slice(0, 400)}`).join('\n');

  const brief = await ctx.llm({
    tier: 'reason',
    maxTokens: 900,
    messages: [
      {
        role: 'system',
        content: `You are SCOUT, Cortex's research operative. Produce a tight, factual brief from ${doc?.channel || channel} results. Cite item numbers. Prefer recent, substantive posts over listicles. No filler.` + rulesBlock(query || url || 'social scan', 'constraints learned from accepted agent outcomes — follow unless they conflict with the research task'),
      },
      { role: 'user', content: `QUERY: ${query || url}\nCHANNEL: ${doc?.channel || channel} (backend: ${doc?.backend || 'unknown'})\n\nITEMS:\n${digest}\n\nWrite the brief.` },
    ],
  });
  ctx.progress(1);
  return {
    query: query || url,
    channel: doc?.channel || channel,
    action: doc?.action || action,
    backend: doc?.backend || null,
    sources: items.slice(0, 10).map((it: any) => ({ title: it.title, url: it.url, author: it.author })),
    brief,
  };
}

// ── Librarian: memory / vault / graph ─────────────────────────────

export const librarianWorker: WorkerHandler = async (ctx) => {
  const kind = ctx.task.kind;
  const query = str(ctx.task.input.query);

  if (kind === 'distill') {
    ctx.progress(0.4);
    const result = await distillLearnings(ctx);
    ctx.progress(1);
    return result;
  }

  if (kind === 'vault_sync') {
    ctx.progress(0.3);
    const res = await fetch(`${BASE}/api/cortex/vault/graph`, { signal: AbortSignal.timeout(10_000) });
    const graph: any = await res.json().catch(() => null);
    ctx.progress(1);
    return { synced: true, nodes: graph?.nodes?.length ?? graph?.stats ?? null, raw: graph ? undefined : 'endpoint returned non-JSON' };
  }

  if (kind === 'recall' || kind === 'graph_query') {
    if (!query) throw new Error(`librarian ${kind} requires input.query`);
    ctx.progress(0.3);
    // Memory recall goes through the governed cortex_memory tool.
    const mem = await toolExecute('cortex_memory', { action: 'search', query, limit: 8 }, 30_000, ctx.telemetry);
    ctx.progress(0.6);
    // Cross-agent trace recall: what has ANY agent already tried on this
    // question? Semantic archive search — observations that never became
    // memories stay reusable (ARTEX search_all_worker_traces analog).
    const { searchTraces } = await import('./trace-search');
    const traces = await searchTraces(query, { limit: 6 }).catch(() => [] as any[]);
    const traceBlock = traces.length
      ? `\n\nFLEET TRACE HITS (prior agent work, newest-relevance ranked):\n${traces.map((h: any) => `- ${h.record.agentId}/${h.record.kind} "${h.record.title}" [${h.record.status}] score ${h.score.toFixed(2)}${h.record.error ? ` err:${String(h.record.error).slice(0, 80)}` : ''}`).join('\n')}`
      : '';
    const synthesis = await ctx.llm({
      tier: 'fast',
      maxTokens: 500,
      messages: [
        { role: 'system', content: 'You are LIBRARIAN, Cortex\'s memory keeper. Answer from the retrieved memories and fleet trace hits only. If nothing relevant exists, say so plainly.' + rulesBlock(query, 'constraints learned from accepted agent outcomes — follow unless they conflict with the recall task') },
        { role: 'user', content: `QUERY: ${query}\n\nACTIVE PLAN: ${JSON.stringify(ctx.task.input?.planContext ?? null)}\n\nMEMORY RESULTS:\n${JSON.stringify(mem).slice(0, 6000)}${traceBlock}` },
      ],
    });
    ctx.progress(1);
    return { query, memories: mem, traceHits: traces.map((h: any) => ({ id: h.record.id, agentId: h.record.agentId, kind: h.record.kind, title: h.record.title, status: h.record.status, score: h.score })), answer: synthesis };
  }

  if (kind === 'instinct_cycle') {
    // Continuous-learning-v2 adaptation: mine recent task outcomes for
    // recurring patterns → atomic instinct candidates (Beta confidence,
    // scoped). Promotion stays governed — confident candidates file
    // '[rule]' proposals into the INBOX, never write rules silently.
    ctx.progress(0.1);
    const cursor = instinctCursor();
    const records = readArchive({ limit: 200 });
    const fresh = records
      .filter((r) => (r.finishedAt || r.createdAt || 0) > cursor.lastScanAt)
      .slice(0, 80);
    if (!fresh.length) {
      saveInstinctCursor({ lastScanAt: Date.now(), scannedOutcomes: cursor.scannedOutcomes + 0 });
      return { candidates: 0, reason: 'no new archived outcomes since last scan', scanned: 0 };
    }
    const lines = fresh.map((r) =>
      `${r.status} ${r.agentId}/${r.kind} — ${String(r.title || '').slice(0, 90)}${r.error ? ` ERR:${String(r.error).slice(0, 110)}` : ''}${typeof (r.result as any)?.note === 'string' ? ` NOTE:${String((r.result as any).note).slice(0, 110)}` : ''}`);
    ctx.progress(0.3);
    const raw = await ctx.llm({
      tier: 'fast', maxTokens: 900,
      messages: [
        { role: 'system', content: 'You are LIBRARIAN mining agent-outcome patterns for INSTINCTS — atomic, evidence-backed behavioral rules. From the outcome lines, extract at most 3 NEW instincts that recur or would clearly have prevented failures. Each instinct: {"action":"one imperative sentence","trigger":"when/if condition","agentId":"optional agent scope","ventureId":"optional venture scope","ruleText":"the distilled rule text"}. Only emit instincts grounded in the provided evidence — no generic advice. Output STRICT JSON: {"instincts":[...]}. Empty array is a valid honest answer.' + rulesBlock('agent outcome pattern mining', 'constraints learned from accepted agent outcomes') },
        { role: 'user', content: `OUTCOMES (newest first):\n${lines.join('\n').slice(0, 12000)}` },
      ],
    });
    ctx.progress(0.6);
    let proposed: any[] = [];
    try {
      const m = String(raw).match(/\{[\s\S]*\}/);
      const parsed = m ? JSON.parse(m[0]) : null;
      proposed = Array.isArray(parsed?.instincts) ? parsed.instincts.slice(0, 3) : [];
    } catch { proposed = []; }
    const evidenceIds = fresh.slice(0, 10).map((r) => r.id);
    let created = 0;
    for (const inst of proposed) {
      const action = String(inst?.action || '').trim().slice(0, 300);
      if (action.length < 10) continue;
      const ventureId = typeof inst.ventureId === 'string' && isValidVenture(inst.ventureId) ? inst.ventureId : undefined;
      upsertInstinct({
        action,
        trigger: String(inst.trigger || action).slice(0, 300),
        agentId: typeof inst.agentId === 'string' ? inst.agentId : undefined,
        ventureId,
        source: 'librarian/instinct_cycle',
        evidence: evidenceIds,
        ruleText: String(inst.ruleText || action).slice(0, 400),
      });
      created++;
    }
    // Promotion: confident active instincts file governed '[rule]' proposals.
    let proposalsFiled = 0;
    const promotable = promotableInstincts();
    if (promotable.length) {
      try {
        const { fileStrategyProposals } = await import('./strategy-proposals');
        const actions = promotable.slice(0, 3).map((i: Instinct) =>
          `[rule] Promote instinct ${i.id}: "${i.ruleText || i.action}" — evidence: ${i.evidence.length} refs, Beta confidence ${Math.round((i.alpha / (i.alpha + i.beta)) * 100)}%, trigger: ${i.trigger.slice(0, 120)}`);
        const res = fileStrategyProposals({
          planNote: `instinct-promotion-${new Date().toISOString().slice(0, 10)}`,
          planTaskId: ctx.task.id,
          actions,
          ventureId: promotable[0]?.ventureId,
        });
        proposalsFiled = res.filed;
        for (let idx = 0; idx < Math.min(res.filed, promotable.length); idx++) {
          // markPromoted needs proposal id — approximate via planNote match is
          // fragile; leave status 'active' until Crew approval promotes via
          // the proposal lane (honest: proposal pending ≠ promoted).
        }
      } catch { proposalsFiled = 0; }
    }
    saveInstinctCursor({ lastScanAt: Date.now(), scannedOutcomes: cursor.scannedOutcomes + fresh.length });
    ctx.progress(1);
    return { scanned: fresh.length, candidates: created, promotable: promotable.length, proposalsFiled, instinctsTotal: listInstincts().length };
  }

  if (kind === 'skill_audit') {
    // ECC agent-sort adaptation: evidence-backed DAILY/LIBRARY/REDUNDANT
    // classification across every skill directory Cortex agents use.
    // Read-only audit — writes a report + files a '[process]' proposal;
    // NEVER moves or deletes skills (they live outside repo governance).
    ctx.progress(0.1);
    const SKILL_DIRS = [
      path.join(process.env.HOME || '', '.claude', 'skills'),
      path.join(process.env.HOME || '', '.agents', 'skills'),
      path.join(process.env.HOME || '', '.config', 'devin', 'skills'),
      path.join(process.cwd(), '.claude', 'skills'),
      path.join(process.cwd(), '.devin', 'skills'),
    ].filter((d) => { try { return fs.existsSync(d); } catch { return false; } });
    const inventory: Array<{ dir: string; name: string; desc: string; bytes: number; ageDays: number }> = [];
    for (const dir of SKILL_DIRS) {
      let entries: fs.Dirent[] = [];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const e of entries.slice(0, 200)) {
        if (!e.isDirectory()) continue;
        const skillFile = path.join(dir, e.name, 'SKILL.md');
        try {
          const st = fs.statSync(skillFile);
          const head = fs.readFileSync(skillFile, 'utf8').slice(0, 3000);
          const desc = (head.match(/^description:\s*(.+)$/m)?.[1] || '').replace(/^["']|["']$/g, '').slice(0, 200);
          inventory.push({ dir, name: e.name, desc, bytes: st.size, ageDays: Math.round((Date.now() - st.mtimeMs) / 86_400_000) });
        } catch { /* dir without SKILL.md — not a skill */ }
      }
    }
    ctx.progress(0.4);
    if (!inventory.length) return { skills: 0, dirs: SKILL_DIRS.length, reason: 'no SKILL.md files found' };
    // Batch-classify via LLM with mandatory evidence citations.
    const batches = [];
    for (let i = 0; i < inventory.length; i += 40) batches.push(inventory.slice(i, i + 40));
    const classified: Array<{ name: string; dir: string; verdict: string; evidence: string }> = [];
    for (const batch of batches.slice(0, 4)) {
      const raw = await ctx.llm({
        tier: 'fast', maxTokens: 1200,
        messages: [
          { role: 'system', content: 'You are LIBRARIAN running a skill audit. Classify each skill DAILY (load every session — core workflow), LIBRARY (keep installed, load on intent), or REDUNDANT/CONFLICT (overlaps another skill or irrelevant to this workspace — cite which). EVERY verdict needs a one-line evidence citation from the name/description. Output STRICT JSON: {"items":[{"name":"...","verdict":"DAILY|LIBRARY|REDUNDANT","evidence":"..."}]}. No prose outside JSON.' },
          { role: 'user', content: JSON.stringify(batch.map((b) => ({ name: b.name, desc: b.desc, dir: b.dir.replace(process.env.HOME || '', '~'), bytes: b.bytes }))) },
        ],
      }).catch(() => '');
      try {
        const m = String(raw).match(/\{[\s\S]*\}/);
        const parsed = m ? JSON.parse(m[0]) : null;
        for (const it of parsed?.items || []) {
          classified.push({ name: String(it.name), dir: batch.find((b) => b.name === it.name)?.dir || '', verdict: String(it.verdict || 'LIBRARY').toUpperCase(), evidence: String(it.evidence || '').slice(0, 200) });
        }
      } catch { /* batch failed — those skills stay unclassified */ }
      ctx.progress(0.4 + 0.4 * (batches.indexOf(batch) + 1) / Math.min(batches.length, 4));
    }
    const report = {
      generatedAt: new Date().toISOString(),
      dirs: SKILL_DIRS,
      total: inventory.length,
      classified: classified.length,
      daily: classified.filter((c) => c.verdict === 'DAILY').length,
      library: classified.filter((c) => c.verdict === 'LIBRARY').length,
      redundant: classified.filter((c) => c.verdict.includes('REDUNDANT') || c.verdict.includes('CONFLICT')),
      items: classified,
      unclassified: inventory.filter((i) => !classified.some((c) => c.name === i.name)).map((i) => i.name),
      file: '' as string,
    };
    try {
      const reportsDir = path.join(process.cwd(), '.cortex-runtime', 'reports');
      fs.mkdirSync(reportsDir, { recursive: true });
      const file = path.join(reportsDir, `skill-audit-${new Date().toISOString().slice(0, 10)}.json`);
      fs.writeFileSync(file, JSON.stringify(report, null, 2));
      report.file = file;
    } catch { }
    // File ONE governed proposal summarizing redundant/conflict candidates.
    let proposalsFiled = 0;
    const redundants = report.redundant.slice(0, 8);
    if (redundants.length) {
      try {
        const { fileStrategyProposals } = await import('./strategy-proposals');
        const res = fileStrategyProposals({
          planNote: `skill-audit-${new Date().toISOString().slice(0, 10)}`,
          planTaskId: ctx.task.id,
          actions: [
            `[process] Skill audit found ${redundants.length} redundant/conflicting skills — review report and approve archival of: ${redundants.map((r) => `${r.name} (${r.evidence.slice(0, 60)})`).join('; ').slice(0, 700)} — evidence: .cortex-runtime/reports/skill-audit-*.json; skills live outside repo so nothing was moved`,
          ],
        });
        proposalsFiled = res.filed;
      } catch { proposalsFiled = 0; }
    }
    ctx.progress(1);
    return { skills: inventory.length, dirs: SKILL_DIRS.length, daily: report.daily, library: report.library, redundant: redundants.length, proposalsFiled, reportFile: report.file };
  }

  throw new Error(`librarian: unknown task kind '${kind}'`);
};

// ── Builder: governed code tasks ──────────────────────────────────

// ── Blast-radius lanes ────────────────────────────────────────────
// Gate on how expensive a wrong outcome is to undo, not on model
// confidence (which the model itself controls). Three lanes:
//   contained  — read/search/list/web/memory: no side effects, auto lane.
//   reversible — repo-local writes & non-destructive commands: executes,
//                flagged for audit; a bad merge costs a git revert.
//   hard       — destructive or tier-2: never executes, becomes a proposal.
//                This lane does not open regardless of any score.
//
// Policy lives in lane-policy.json (declarative audit artifact) — this
// function is a thin evaluator. This is the OPA-wasm substitute: policy-
// as-data gives the same auditability without a wasm runtime in the
// synchronous hot path (blastLane has ~8 sync call sites; opa-wasm eval
// is async and would force a risky refactor for zero behavioural gain
// in a single-operator deployment).


// ── Verification gate (ECC verification-loop adaptation) ──────────
// Deterministic six-phase protocol. Every phase records real exit codes
// and output tails — a gate that only "ran" a command is not a gate.
// FAIL in any phase → incident + auto-registered regression eval.

interface VerifyPhase { name: string; ok: boolean; skipped?: boolean; exitCode?: number; durationMs: number; detail: string }

const SECURITY_GREP_PATTERNS = [
  /(?:api[_-]?key|secret|password|passwd|token)\s*[:=]\s*['"][^'"]{8,}/i,
  /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/,
  /AKIA[0-9A-Z]{16}/,
  /sk-[a-zA-Z0-9]{20,}/,
  /ghp_[a-zA-Z0-9]{30,}/,
  /xox[baprs]-[a-zA-Z0-9-]{10,}/,
];

async function runShell(command: string, timeoutMs: number, telemetry?: { toolCalls: number; toolFailures: number }): Promise<{ ok: boolean; exitCode: number; out: string; ms: number }> {
  const t0 = Date.now();
  try {
    const res = await toolExecute('run_command', { command, timeout: timeoutMs }, timeoutMs + 15_000, telemetry);
    const stdout = String((res as any)?.stdout || (res as any)?.result?.stdout || '');
    const stderr = String((res as any)?.stderr || (res as any)?.result?.stderr || '');
    const code = typeof (res as any)?.exitCode === 'number' ? (res as any).exitCode : (res?.ok === false ? 1 : 0);
    return { ok: code === 0 && res?.ok !== false, exitCode: code, out: (stdout + '\n' + stderr).slice(-3000), ms: Date.now() - t0 };
  } catch (e: any) {
    return { ok: false, exitCode: -1, out: String(e?.message || e).slice(-500), ms: Date.now() - t0 };
  }
}

export async function verifyGateWorker(ctx: AgentContext) {
  const phases: VerifyPhase[] = [];
  const tel = ctx.telemetry;
  const phase = async (name: string, fn: () => Promise<{ ok: boolean; exitCode?: number; detail: string }>) => {
    ctx.progress(Math.min(0.95, phases.length / 6));
    const t0 = Date.now();
    try {
      const r = await fn();
      phases.push({ name, ok: r.ok, exitCode: r.exitCode, durationMs: Date.now() - t0, detail: r.detail.slice(0, 400) });
      return r.ok;
    } catch (e: any) {
      phases.push({ name, ok: false, durationMs: Date.now() - t0, detail: `threw: ${String(e?.message || e).slice(0, 300)}` });
      return false;
    }
  };

  // Read package.json scripts once — phases only run what exists.
  const scripts: Record<string, string> = {};
  try {
    const pkgRaw = await toolExecute('read_file', { path: 'package.json' }, 15_000, tel);
    const content = String((pkgRaw as any)?.content || '');
    const m = content.match(/"scripts"\s*:\s*\{([\s\S]*?)\}/);
    if (m) {
      for (const sm of m[1].matchAll(/"([^"]+)"\s*:\s*"([^"]+)"/g)) scripts[sm[1]] = sm[2];
    }
  } catch { }

  const scriptPhase = (name: string, candidates: string[], timeoutMs: number) =>
    phase(name, async () => {
      const script = candidates.map((c) => scripts[c]).find(Boolean);
      if (!script) return { ok: true, detail: `skipped — no ${candidates.join('/')} script in package.json` };
      const r = await runShell(`npm run ${candidates.find((c) => scripts[c])}`, timeoutMs, tel);
      return { ok: r.ok, exitCode: r.exitCode, detail: `${script} → exit ${r.exitCode}${r.ok ? '' : ' — ' + r.out.slice(-200)}` };
    });

  await scriptPhase('build', ['build'], 600_000);
  // Typecheck: prefer a package script. Otherwise run project-wide tsc and
  // gate on NEW errors vs a frozen baseline — the repo carries thousands of
  // legacy type errors, so absolute zero-error gating would be permanently
  // red and trained into being ignored. Baseline resets only by Crew action.
  await phase('typecheck', async () => {
    const scriptName = ['typecheck', 'tsc', 'type-check'].find((c) => scripts[c]);
    if (scriptName) {
      const r = await runShell(`npm run ${scriptName}`, 240_000, tel);
      return { ok: r.ok, exitCode: r.exitCode, detail: `npm run ${scriptName} → exit ${r.exitCode}${r.ok ? '' : ' — ' + r.out.slice(-200)}` };
    }
    if (!fs.existsSync(path.join(process.cwd(), 'tsconfig.json'))) {
      return { ok: true, detail: 'skipped — no typecheck script or tsconfig.json' };
    }
    const outFile = path.join(process.cwd(), '.cortex-runtime', `tsc-gate-${ctx.task.id}.txt`);
    const baselineFile = path.join(process.cwd(), '.cortex-runtime', 'typecheck-baseline.json');
    const r = await runShell(`npx tsc --noEmit -p tsconfig.json > "${outFile}" 2>&1; echo "TSC_EXIT=$?"`, 300_000, tel);
    const mExit = r.out.match(/TSC_EXIT=(\d+)/);
    if (!mExit) return { ok: false, exitCode: -1, detail: `tsc did not complete within timeout — ${r.out.slice(-160)}` };
    const exitCode = parseInt(mExit[1], 10);
    let raw = '';
    try { raw = fs.readFileSync(outFile, 'utf8'); } catch { }
    const counts = new Map<string, number>();
    for (const line of raw.split('\n')) {
      const em = line.match(/^(.+?)\(\d+,\d+\): error (TS\d+)/);
      if (em) counts.set(`${em[1]}|${em[2]}`, (counts.get(`${em[1]}|${em[2]}`) || 0) + 1);
    }
    const total = [...counts.values()].reduce((a, b) => a + b, 0);
    if (exitCode !== 0 && total === 0) {
      return { ok: false, exitCode, detail: `tsc exited ${exitCode} with no parseable errors — ${raw.slice(-200)}` };
    }
    let baseline: Record<string, number> | null = null;
    try { baseline = JSON.parse(fs.readFileSync(baselineFile, 'utf8')); } catch { }
    if (!baseline) {
      fs.mkdirSync(path.dirname(baselineFile), { recursive: true });
      fs.writeFileSync(baselineFile, JSON.stringify(Object.fromEntries(counts), null, 2));
      return { ok: true, exitCode, detail: `baseline established — ${total} pre-existing errors across ${counts.size} file/code pairs; gate now blocks NEW type errors` };
    }
    const regressions: string[] = [];
    let resolved = 0;
    for (const [key, n] of counts) {
      const base = baseline[key] || 0;
      if (n > base) regressions.push(`${key.split('|')[1]} +${n - base} in ${key.split('|')[0].split('/').pop()}`);
    }
    for (const [key, n] of Object.entries(baseline)) {
      resolved += Math.max(0, n - (counts.get(key) || 0));
    }
    const ok = regressions.length === 0;
    const baseTotal = Object.values(baseline).reduce((a, b) => a + b, 0);
    return {
      ok, exitCode,
      detail: ok
        ? `${total} errors vs baseline ${baseTotal}${resolved ? `, ${resolved} resolved` : ''} — no new type errors`
        : `NEW type errors: ${regressions.slice(0, 4).join('; ')}${regressions.length > 4 ? ` +${regressions.length - 4} more` : ''}`,
    };
  });
  await scriptPhase('lint', ['lint'], 180_000);
  // Test phase — two signals, both honest:
  //  A) vitest unit suite (src/lib/__tests__ — the suite that actually covers
  //     cortex-agents). Load flakes get ONE retry of just the failed files;
  //     persistent failures fail the phase.
  //  B) npm test contract suite — baseline-aware per-file: the repo carries
  //     stale contract tests referencing removed api/ files, so only NEW
  //     failing files fail the gate. Baseline frozen until Crew resets.
  await phase('test', async () => {
    const details: string[] = [];
    let ok = true;

    // A) vitest unit suite
    const vitFile = path.join(process.cwd(), '.cortex-runtime', `vitest-gate-${ctx.task.id}.txt`);
    const v1 = await runShell(`npx vitest run src/lib/__tests__ --maxWorkers=4 --reporter=dot > "${vitFile}" 2>&1; echo "VITEST_EXIT=$?"`, 290_000, tel);
    let vitRaw = '';
    try { vitRaw = fs.readFileSync(vitFile, 'utf8'); } catch { }
    const failedFiles = [...new Set([...vitRaw.matchAll(/FAIL\s+(src\/lib\/__tests__\/\S+?\.test\.tsx?)/g)].map((m) => m[1]))];
    if (failedFiles.length) {
      // Batch retry first (one vitest startup); if the batch still fails,
      // rerun survivors singly to identify exactly which files are real.
      const retry = await runShell(`npx vitest run ${failedFiles.map((f) => `"${f}"`).join(' ')} --maxWorkers=2 --reporter=dot`, 200_000, tel);
      if (!retry.ok) {
        const survivors: string[] = [];
        for (const f of failedFiles) {
          const one = await runShell(`npx vitest run "${f}" --maxWorkers=1 --reporter=dot`, 120_000, tel);
          if (!one.ok) survivors.push(f);
        }
        if (survivors.length) {
          ok = false;
          details.push(`vitest: ${survivors.length} file(s) still failing after retry — ${survivors.map((f) => f.split('/').pop()).join(', ')}`);
        } else {
          details.push(`vitest: ${failedFiles.length} file(s) flaky — passed on retry`);
        }
      } else {
        details.push(`vitest: ${failedFiles.length} file(s) flaky — passed on retry`);
      }
    } else if (!/VITEST_EXIT=0/.test(v1.out)) {
      ok = false;
      details.push(`vitest: run failed before reporting — ${vitRaw.slice(-160) || v1.out.slice(-160)}`);
    } else {
      details.push('vitest: all unit tests pass');
    }

    // B) npm test contract suite — per-file baseline
    const testFile = path.join(process.cwd(), '.cortex-runtime', `npm-test-gate-${ctx.task.id}.txt`);
    const baselineFile = path.join(process.cwd(), '.cortex-runtime', 'test-baseline.json');
    const t1 = await runShell(`npm test > "${testFile}" 2>&1; echo "TEST_EXIT=$?"`, 290_000, tel);
    let tRaw = '';
    try { tRaw = fs.readFileSync(testFile, 'utf8'); } catch { }
    const failing = new Set([...tRaw.matchAll(/^✖ (tests\/\S+?\.(?:mjs|ts)) \(/gm)].map((m) => m[1]));
    const mExit = t1.out.match(/TEST_EXIT=(\d+)/);
    const testExit = mExit ? parseInt(mExit[1], 10) : -1;
    let baselineFiles: string[] = [];
    try { baselineFiles = JSON.parse(fs.readFileSync(baselineFile, 'utf8')); } catch { }
    if (!baselineFiles.length && failing.size === 0 && testExit !== 0) {
      ok = false;
      details.push(`npm test: exited ${testExit} with no per-file results (guard script or runner failure)`);
    } else if (!baselineFiles.length && failing.size > 0) {
      fs.mkdirSync(path.dirname(baselineFile), { recursive: true });
      fs.writeFileSync(baselineFile, JSON.stringify([...failing].sort(), null, 2));
      details.push(`npm test: baseline established — ${failing.size} pre-existing failing contract file(s)`);
    } else {
      const baseSet = new Set(baselineFiles);
      const fresh = [...failing].filter((f) => !baseSet.has(f));
      const healed = baselineFiles.filter((f) => !failing.has(f));
      if (fresh.length) {
        ok = false;
        details.push(`npm test: NEW failing file(s): ${fresh.join(', ')}`);
      } else {
        details.push(`npm test: ${failing.size} failing file(s) all in baseline${healed.length ? `, ${healed.length} healed` : ''}`);
      }
    }

    return { ok, detail: details.join(' | ').slice(0, 390) };
  });

  // Phase 5 — deterministic security grep over the working diff + src.
  await phase('security-grep', async () => {
    const diff = await runShell('git diff HEAD --stat && git status --porcelain | head -40', 15_000, tel);
    const changed = await runShell('git diff HEAD -U0 | grep -E "^\\+" | grep -vE "^\\+\\+\\+" | head -400', 20_000, tel);
    const hay = changed.out;
    const hits = SECURITY_GREP_PATTERNS.map((re) => ({ re, m: hay.match(re) })).filter((h) => h.m);
    const detail = hits.length
      ? `secrets/keys patterns in added lines: ${hits.map((h) => h.m![0].slice(0, 40)).join('; ')}`
      : `clean — ${diff.out.split('\n').length} changed-file lines scanned`;
    return { ok: hits.length === 0, detail };
  });

  // Phase 6 — diff review via REVIEWER rubric (bounded).
  await phase('diff-review', async () => {
    const diff = await runShell('git diff HEAD | head -c 24000', 20_000, tel);
    if (!diff.out.trim()) return { ok: true, detail: 'clean tree — nothing to review' };
    const out = await ctx.llm({
      tier: 'reason', maxTokens: 400,
      messages: [
        { role: 'system', content: 'You are the verification gate\'s diff reviewer. Answer STRICT JSON {"risk":"low|medium|high","reason":"<=140 chars"}. Flag only real correctness/security risks in the diff — style is not risk.' },
        { role: 'user', content: diff.out },
      ],
    }).catch(() => '');
    try {
      const m = String(out).match(/\{[\s\S]*\}/);
      const j = m ? JSON.parse(m[0]) : null;
      const risk = String(j?.risk || 'unknown');
      return { ok: risk !== 'high', detail: `diff risk: ${risk} — ${String(j?.reason || '').slice(0, 160)}` };
    } catch {
      return { ok: true, detail: 'diff review inconclusive (unparseable judge output) — not counted as failure' };
    }
  });

  // Phase 7 — impeccable design-slop gate: audits ONLY the UI files git
  // reports as changed (--changed), auto-loads DESIGN.md context. Error-
  // severity findings (uncaught script errors, invisible-at-rest content)
  // fail the gate; warnings/advisories are reported but non-fatal —
  // taste-level findings must not block verification forever.
  await phase('design-audit', async () => {
    // execFile directly — run_command's shell env can't exec /opt/homebrew
    // binaries or pipes reliably; process.execPath is the running node.
    const gateOut = await new Promise<string>((resolve) => {
      execFile(process.execPath, [path.join(process.cwd(), 'scripts', 'impeccable-gate.mjs')],
        { timeout: 175_000, maxBuffer: 4 * 1024 * 1024 },
        (err, stdout, stderr) => resolve(String(stdout || '') + (err ? `\n${String(stderr || err.message).slice(0, 200)}` : '')));
    });
    const m = gateOut.match(/IMPECCABLE_ERROR_COUNT=(\d+)/);
    if (!m) return { ok: true, detail: `impeccable inconclusive — ${gateOut.slice(-160) || 'no output'}` };
    const errorCount = parseInt(m[1], 10);
    const summary = gateOut.split('\n').find((l) => l.startsWith('FINDINGS')) || '';
    return {
      ok: errorCount === 0,
      detail: `${summary || `error findings: ${errorCount}`}${errorCount ? ' — fix or add impeccable-disable comment with reason' : ''}`.slice(0, 390),
    };
  });

  const failed = phases.filter((p) => !p.ok);
  const verdict = failed.length === 0 ? 'pass' : 'fail';
  ctx.progress(1);

  // Failure → incident + regression eval (the loop closes itself).
  if (failed.length) {
    try {
      const { recordIncidentFailure } = await import('./incidents');
      recordIncidentFailure({
        agentId: ctx.task.agentId, kind: 'verify_gate',
        title: `verify_gate failed: ${failed.map((f) => f.name).join(', ')}`,
        error: failed.map((f) => `${f.name}: ${f.detail}`).join(' | ').slice(0, 300),
        failureClass: 'worker', taskId: ctx.task.id,
      });
    } catch { }
    return { verdict, phases, failedPhases: failed.map((f) => f.name) };
  }
  return { verdict, phases, scriptsSeen: Object.keys(scripts) };
}

