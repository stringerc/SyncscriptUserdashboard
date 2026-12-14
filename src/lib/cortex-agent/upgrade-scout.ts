/**
 * upgrade-scout.ts — continuous frontier scouting for Cortex.
 *
 * She can't wait for sleep cycles to notice the world moved. This module runs
 * a bounded scouting pass on an interval (wired in vite.config): queries
 * Hacker News (Algolia) and GitHub's public repo search for frontier agentic
 * work — new models, MCP servers, agent techniques, decision models — dedupes
 * against .cortex-runtime/upgrade-scout.jsonl, scores fresh candidates for
 * relevance to HER architecture, and files the best as a 'proposed' wish on
 * WISHLIST.md so upgrades enter the same gate every other wish does.
 *
 * Honest scope: scouting finds candidates; it does not implement them. The
 * wish ledger + operator/Cortex verdicts remain the actuation path. A scout
 * pass NEVER edits code, installs packages, or claims a capability.
 */
import fs from 'node:fs';
import path from 'node:path';

const IS_NODE = typeof window === 'undefined' && typeof process !== 'undefined' && !!process?.versions?.node;
const RUNTIME = () => path.resolve(process.cwd(), '.cortex-runtime');
const SCOUT_FILE = () => path.join(RUNTIME(), 'upgrade-scout.jsonl');
const SCOUT_CAP = 3000;

export type ScoutLlmFn = (system: string, user: string, maxTokens?: number) => Promise<string | null>;

// Registered by vite.config once llmComplete exists in scope (same pattern as
// registerSelfToolCount) — avoids threading the router through every caller.
let llmFn: ScoutLlmFn | null = null;
export function registerScoutLlm(fn: ScoutLlmFn): void { llmFn = fn; }

export interface ScoutCandidate {
  id: string;          // stable dedupe key: source:url-or-repo
  title: string;
  url: string;
  source: 'hn' | 'github';
  points?: number;
  summary?: string;
  score?: number;      // 0-10 relevance to Cortex, null until scored
  why?: string;
  wishFiled?: boolean;
  frontPage?: boolean; // caught by the HN front-page sweep, not a query
  ts: number;
}

export interface ScoutReport {
  ranAt: number;
  queries: string[];
  found: number;
  fresh: number;
  scored: number;
  filed: string[];     // wish ids created this pass
  top: ScoutCandidate[];
  error?: string;
}

// Frontier query rotation — deliberately broad agentic/self-improvement
// surface, not generic tech news.
const HN_QUERIES = [
  'LLM agent tool use',
  'AI agent memory',
  'model context protocol',
  'small language model',
  'self-improving AI agent',
  'LLM evaluation benchmark',
  'agentic workflow',
  'test time compute',
  'computer use',
];
const GH_QUERIES = [
  'mcp server',
  'llm agent framework',
  'agent memory',
  'small language model inference',
  'llm evals',
];

function loadSeen(): Set<string> {
  const seen = new Set<string>();
  try {
    const lines = fs.readFileSync(SCOUT_FILE(), 'utf8').split('\n').filter(Boolean);
    for (const l of lines.slice(-SCOUT_CAP)) {
      try { const r = JSON.parse(l); if (r?.id) seen.add(String(r.id)); } catch { }
    }
  } catch { }
  return seen;
}

function appendEntries(entries: ScoutCandidate[]): void {
  try {
    fs.mkdirSync(RUNTIME(), { recursive: true });
    fs.appendFileSync(SCOUT_FILE(), entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
    // Cap: if file exceeds ~2x cap, keep the newest SCOUT_CAP lines.
    const st = fs.statSync(SCOUT_FILE());
    if (st.size > SCOUT_CAP * 400) {
      const lines = fs.readFileSync(SCOUT_FILE(), 'utf8').split('\n').filter(Boolean);
      fs.writeFileSync(SCOUT_FILE(), lines.slice(-SCOUT_CAP).join('\n') + '\n');
    }
  } catch { }
}

async function fetchJson(url: string, timeoutMs = 10000, headers: Record<string, string> = {}): Promise<any> {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { 'user-agent': 'cortex-upgrade-scout', ...headers } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function scoutHn(query: string): Promise<ScoutCandidate[]> {
  const data = await fetchJson(
    `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(query)}&tags=story&hitsPerPage=5`,
  );
  return (Array.isArray(data?.hits) ? data.hits : [])
    .filter((h: any) => h?.title && h?.url)
    .map((h: any) => ({
      id: `hn:${h.objectID}`,
      title: String(h.title).slice(0, 200),
      url: String(h.url),
      source: 'hn' as const,
      points: Number(h.points) || 0,
      ts: Date.now(),
    }));
}

// Front-page catch-all: viral launches (e.g. a major product drop) won't
// match the niche query rotation — the front page is the safety net.
async function scoutHnFrontPage(): Promise<ScoutCandidate[]> {
  const data = await fetchJson(
    'https://hn.algolia.com/api/v1/search?tags=front_page&hitsPerPage=15',
  );
  return (Array.isArray(data?.hits) ? data.hits : [])
    .filter((h: any) => h?.title && h?.url)
    .map((h: any) => ({
      id: `hn:${h.objectID}`,
      title: String(h.title).slice(0, 200),
      url: String(h.url),
      source: 'hn' as const,
      points: Number(h.points) || 0,
      frontPage: true,
      ts: Date.now(),
    }));
}

async function scoutGithub(query: string): Promise<ScoutCandidate[]> {
  const data = await fetchJson(
    `https://api.github.com/search/repositories?q=${encodeURIComponent(query)}&sort=updated&order=desc&per_page=5`,
    10000,
    { accept: 'application/vnd.github+json' },
  );
  return (Array.isArray(data?.items) ? data.items : [])
    .filter((r: any) => r?.full_name && r?.html_url)
    .map((r: any) => ({
      id: `gh:${r.full_name}`,
      title: `${r.full_name}${r.description ? ` — ${String(r.description).slice(0, 120)}` : ''}`,
      url: String(r.html_url),
      source: 'github' as const,
      points: Number(r.stargazers_count) || 0,
      ts: Date.now(),
    }));
}

const ARCH_DIGEST = [
  'Cortex: autonomous tool-use agent on a Mac host. ~53 sovereign tools (shell, files, web, browser, vision, MCP fleet).',
  'MCP servers: memory-graph, github, composio (1500+ apps), zapier (Gmail/Calendar/Docs/Sheets/Notion).',
  'Self-awareness: measured self-state (commit census, calibration rate from claim audit), versioned self-manifest, weight inspection of local learned tables, adaptive epistemic hedging, failure-driven daily study loop.',
  'Models: API-routed frontier cognition (provider/model recorded per turn) + local MLX models — Qwen2.5-1.5B voice with LoRA fine-tune pipeline, Kev-0.8B decision model (calibrated noul/choice/score) in shadow mode beside claim audit.',
  'Proactive: ambient queue, quiet hours, Bark push + call escalation on measured-severe regressions.',
].join('\n');

async function scoreCandidates(cands: ScoutCandidate[]): Promise<ScoutCandidate[]> {
  if (!cands.length) return cands;
  const llm = llmFn;
  if (!llm) {
    // Heuristic fallback: favor HN stories with traction + github repos with stars.
    return cands.map((c) => ({ ...c, score: Math.min(10, 3 + Math.log10((c.points || 0) + 1) * 3), why: 'heuristic: engagement signal only' }));
  }
  const list = cands.slice(0, 12).map((c, i) => `${i}: [${c.source}${c.frontPage ? '/front-page' : ''}] ${c.title} (${c.url})`).join('\n');
  let out = await llm(
    'You are Cortex\'s upgrade scout. Score each candidate 0-10 for relevance/actionability to the agent architecture described. Candidates tagged /front-page are viral Hacker News stories caught by a catch-all sweep — weigh engagement but still apply the same relevance bar. Reward: techniques she could implement with her existing tool/MCP/local-model stack; new decision/eval/memory methods; small-model advances. Penalize: pure research with no implementation path, marketing, irrelevant domains. Reply ONLY with JSON array: [{"i":0,"score":7,"why":"one line"}].',
    `ARCHITECTURE:\n${ARCH_DIGEST}\n\nCANDIDATES:\n${list}`,
    1200,
  ).catch(() => null);
  const parseScores = (text: string | null): Map<number, { score: number; why: string }> => {
    const m = new Map<number, { score: number; why: string }>();
    const raw = String(text || '').replace(/```json|```/g, '');
    const jsonPart = raw.match(/\[[\s\S]*\]/)?.[0] || raw.match(/\{[\s\S]*\}/)?.[0] || '';
    try {
      let arr: any = JSON.parse(jsonPart || '[]');
      if (!Array.isArray(arr)) arr = [arr];
      for (const r of arr) {
        const i = Number(r?.i ?? r?.index ?? r?.candidate);
        if (Number.isFinite(i)) m.set(i, { score: Number(r.score ?? r.relevance) || 0, why: String(r.why || r.reason || '').slice(0, 200) });
      }
    } catch { }
    return m;
  };
  let scored = parseScores(out);
  if (scored.size === 0) {
    // One stricter retry — smaller models sometimes answer in prose.
    out = await llm(
      'Output ONLY a compact JSON array, no prose, no markdown. Each element: {"i":<candidate index>,"score":<0-10 relevance to the described agent architecture>,"why":"<one line>"}.',
      `CANDIDATES:\n${list}`,
      900,
    ).catch(() => null);
    scored = parseScores(out);
  }
  // LLM unreachable or unparseable → heuristic floor so candidates still rank.
  if (scored.size === 0) {
    return cands.map((c) => ({ ...c, score: Math.min(10, 3 + Math.log10((c.points || 0) + 1) * 3), why: 'heuristic: engagement signal only (llm scoring unavailable)' }));
  }
  return cands.map((c, i) => {
    const s = scored.get(i);
    return s ? { ...c, score: Math.max(0, Math.min(10, s.score)), why: s.why } : { ...c, score: 0, why: 'unscored' };
  });
}

/**
 * One scouting pass. Safe to call on an interval — dedupe makes repeats cheap.
 * Files at most MAX_WISHES_PER_PASS proposals as 'proposed' wishes.
 */
export async function scoutOnce(opts: {
  hnQuery?: string;
  ghQuery?: string;
  maxWishFiles?: number;
  repoRoot?: string;
} = {}): Promise<ScoutReport> {
  const report: ScoutReport = { ranAt: Date.now(), queries: [], found: 0, fresh: 0, scored: 0, filed: [], top: [] };
  if (!IS_NODE) { report.error = 'node-only'; return report; }
  const seen = loadSeen();
  const hnQ = opts.hnQuery || HN_QUERIES[Math.floor(Date.now() / 21600000) % HN_QUERIES.length];
  const ghQ = opts.ghQuery || GH_QUERIES[Math.floor(Date.now() / 21600000) % GH_QUERIES.length];
  report.queries = [hnQ, ghQ];

  const candidates: ScoutCandidate[] = [];
  const [hn, gh, front] = await Promise.allSettled([scoutHn(hnQ), scoutGithub(ghQ), scoutHnFrontPage()]);
  for (const [name, r] of [['hn', hn], ['gh', gh], ['front', front]] as const) {
    if (r.status === 'rejected') console.warn(`[upgrade-scout] ${name} fetch failed:`, String(r.reason?.message || r.reason).slice(0, 120));
  }
  if (hn.status === 'fulfilled') candidates.push(...hn.value);
  if (gh.status === 'fulfilled') candidates.push(...gh.value);
  if (front.status === 'fulfilled') candidates.push(...front.value);
  // Dedupe within the pass — a story caught by both a query and the front
  // page merges, keeping frontPage:true ("viral AND on-topic" = strongest).
  const byId = new Map<string, ScoutCandidate>();
  for (const c of candidates) {
    const prev = byId.get(c.id);
    byId.set(c.id, prev ? { ...prev, ...c, frontPage: prev.frontPage || c.frontPage } : c);
  }
  const merged = [...byId.values()];
  report.found = merged.length;

  // Highest-engagement candidates get scored first — the slice cap must
  // not silently drop a viral front-page story behind niche query hits.
  const fresh = merged.filter((c) => !seen.has(c.id))
    .sort((a, b) => (b.points || 0) - (a.points || 0));
  report.fresh = fresh.length;
  if (!fresh.length) return report;

  const scored = await scoreCandidates(fresh);
  report.scored = scored.filter((c) => (c.score ?? 0) > 0).length;
  const ranked = [...scored].sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
  report.top = ranked.slice(0, 5);

  // Persist everything fresh (scored or not — the log IS the scouting memory).
  appendEntries(ranked);

  // File top proposals as wishes — bounded, deduped by URL against the
  // existing ledger so a rescout never double-files.
  const maxFiles = opts.maxWishFiles ?? 1;
  const threshold = 6;
  try {
    const { loadWishlist, addWish } = await import('./wishlist-ledger');
    const doc = loadWishlist({ repoRoot: opts.repoRoot || process.cwd() });
    const existingText = doc.wishes.map((w) => `${w.wishStatement} ${w.verdictLog.map((v) => v.note).join(' ')}`).join('\n');
    for (const c of ranked) {
      if (report.filed.length >= maxFiles) break;
      if ((c.score ?? 0) < threshold) break;
      if (existingText.includes(c.url)) continue;
      const r = addWish({
        wishStatement: `Evaluate upgrade candidate: ${c.title} — ${c.why || 'scout-rated'} (${c.url})`,
        origin: 'upgrade-scout',
        assignedAgent: 'builder',
        actor: 'upgrade-scout',
        status: 'proposed',
        acceptanceCriteria: [
          'Feasibility assessed against Cortex architecture (tools, MCP fleet, local models)',
          'Implement or reject with a recorded reason in the verdict log',
        ],
      }, { repoRoot: opts.repoRoot || process.cwd() });
      if (r.ok && r.wish) {
        report.filed.push(r.wish.id);
        c.wishFiled = true;
        // Mark the scout-log entry so future passes don't re-file.
        appendEntries([{ ...c, wishFiled: true }]);
      }
    }
  } catch (e: any) {
    console.warn('[upgrade-scout] wish filing failed:', String(e?.message || e).slice(0, 120));
  }
  return report;
}

/** Compact digest for self-state/system_vitals — measured, never guessed. */
export function getScoutDigest(): { lastRunAt: number | null; totalSeen: number; filed: number; topScore: number | null } {
  try {
    const lines = fs.readFileSync(SCOUT_FILE(), 'utf8').split('\n').filter(Boolean);
    let lastRunAt: number | null = null, filed = 0, topScore: number | null = null;
    for (const l of lines.slice(-SCOUT_CAP)) {
      try {
        const r = JSON.parse(l);
        if (typeof r?.ts === 'number') lastRunAt = Math.max(lastRunAt ?? 0, r.ts);
        if (r?.wishFiled) filed++;
        if (typeof r?.score === 'number') topScore = Math.max(topScore ?? 0, r.score);
      } catch { }
    }
    return { lastRunAt, totalSeen: lines.length, filed, topScore };
  } catch {
    return { lastRunAt: null, totalSeen: 0, filed: 0, topScore: null };
  }
}
