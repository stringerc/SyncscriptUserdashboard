/**
 * Learned skills — self-taught procedural knowledge store.
 *
 * Follows the agentskills.io open format: each skill is a directory
 * containing SKILL.md with YAML frontmatter (name + description) and a
 * markdown body of instructions. Progressive disclosure, lite edition:
 * names+descriptions ride the expression state; full bodies load only
 * when a task matches.
 *
 * Storage: .cortex-runtime/learned-skills/<slug>/SKILL.md — durable,
 * survives restarts, portable (any agentskills-compatible tool can read it).
 */

import fs from 'node:fs';
import path from 'node:path';

const ROOT = () => path.join(process.cwd(), '.cortex-runtime', 'learned-skills');

export interface LearnedSkillMeta {
  name: string;
  slug: string;
  description: string;
  updatedAt: number;
}

export function slugifySkill(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'skill';
}

function skillDir(slug: string): string {
  return path.join(ROOT(), slug);
}

function parseFrontmatter(raw: string): { name: string; description: string; body: string } {
  const m = raw.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!m) return { name: '', description: '', body: raw };
  const fm = m[1];
  const get = (key: string) => {
    const line = fm.split('\n').find((l) => l.startsWith(`${key}:`));
    return line ? line.slice(key.length + 1).trim().replace(/^["']|["']$/g, '') : '';
  };
  return { name: get('name'), description: get('description'), body: m[2].trim() };
}

export function saveLearnedSkill(opts: {
  name: string;
  description: string;
  body: string;
  source?: string;
}): { ok: boolean; slug?: string; error?: string } {
  try {
    const slug = slugifySkill(opts.name);
    const dir = skillDir(slug);
    fs.mkdirSync(dir, { recursive: true });
    const fm = [
      '---',
      `name: ${slug}`,
      `description: ${String(opts.description).replace(/\n/g, ' ').slice(0, 500)}`,
      'metadata:',
      `  source: ${opts.source || 'cortex-self-taught'}`,
      `  learnedAt: ${new Date().toISOString()}`,
      '---',
      '',
      String(opts.body).trim(),
      '',
    ].join('\n');
    fs.writeFileSync(path.join(dir, 'SKILL.md'), fm);
    return { ok: true, slug };
  } catch (e: any) {
    return { ok: false, error: String(e?.message || e) };
  }
}

export function loadLearnedSkill(slugOrName: string): { meta: LearnedSkillMeta; body: string } | null {
  try {
    const slug = slugifySkill(slugOrName);
    const file = path.join(skillDir(slug), 'SKILL.md');
    if (!fs.existsSync(file)) return null;
    const raw = fs.readFileSync(file, 'utf8');
    const { name, description, body } = parseFrontmatter(raw);
    return {
      meta: { name: name || slug, slug, description, updatedAt: fs.statSync(file).mtimeMs },
      body,
    };
  } catch {
    return null;
  }
}

export interface SkillStats {
  uses: number;
  successes: number;
  failures: number;
  lastUsed: number;
  lastOutcome: 'success' | 'failure' | null;
}

function statsFile(slug: string): string {
  return path.join(skillDir(slug), 'stats.json');
}

export function getSkillStats(slug: string): SkillStats {
  try {
    return { uses: 0, successes: 0, failures: 0, lastUsed: 0, lastOutcome: null, ...JSON.parse(fs.readFileSync(statsFile(slug), 'utf8')) };
  } catch {
    return { uses: 0, successes: 0, failures: 0, lastUsed: 0, lastOutcome: null };
  }
}

/** Selm-lite lifecycle: every dispatched task carrying a skillSlug reports
 *  its terminal outcome here. Promotion is earned, not declared — a skill
 *  proves itself through use, and chronic failure demotes it out of
 *  retrieval entirely. */
export function recordSkillOutcome(slug: string, ok: boolean): SkillStats {
  const st = getSkillStats(slug);
  st.uses += 1;
  if (ok) st.successes += 1; else st.failures += 1;
  st.lastUsed = Date.now();
  st.lastOutcome = ok ? 'success' : 'failure';
  try { fs.mkdirSync(skillDir(slug), { recursive: true }); fs.writeFileSync(statsFile(slug), JSON.stringify(st)); } catch { }
  return st;
}

export function skillEvidenceQuality(slug: string): 'proven' | 'unproven' | 'failing' | 'suspect' {
  const st = getSkillStats(slug);
  if (st.uses >= 3 && st.successes / st.uses < 0.34) return 'failing';
  if (st.uses >= 3 && st.successes / st.uses < 0.6) return 'suspect';
  if (st.successes >= 2 && st.successes / Math.max(1, st.uses) >= 0.6) return 'proven';
  return 'unproven';
}

export function listLearnedSkills(): LearnedSkillMeta[] {
  try {
    const root = ROOT();
    if (!fs.existsSync(root)) return [];
    const out: LearnedSkillMeta[] = [];
    for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const loaded = loadLearnedSkill(ent.name);
      if (loaded) out.push(loaded.meta);
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  } catch {
    return [];
  }
}

const STOP = new Set(['the', 'and', 'for', 'with', 'how', 'what', 'when', 'where', 'that', 'this', 'from', 'into', 'your', 'you', 'are', 'can', 'could', 'should', 'would', 'about', 'using', 'use', 'make', 'build', 'create', 'like', 'new', 'any', 'all']);

function tokens(s: string): Set<string> {
  return new Set(s.toLowerCase().replace(/[^a-z0-9\s-]/g, ' ').split(/[\s-]+/)
    // Light plural stemming so 'filings' matches 'filing', 'factors' matches
    // 'factor' — exact-token matching missed every inflected form. ('ing' is
    // deliberately NOT stripped: 'filing'→'fil' would drop below the length floor.)
    .map((w) => w.replace(/(ies|es|s)$/, (m) => (m === 'ies' ? 'y' : '')))
    .filter((w) => w.length > 3 && !STOP.has(w)));
}

/** Chat-path injection: given the user's latest message, return a system-
 *  prompt block listing her self-taught skills — full procedure inline when
 *  one matches, names-only otherwise so she knows the capability exists and
 *  can load it via GET /api/cortex/self/learned-skills?load=<slug>. */
export function learnedSkillDigest(userText: string): string {
  const all = listLearnedSkills();
  if (!all.length) return '';
  const roster = all.slice(0, 12)
    .map((s) => `- ${s.name}: ${s.description.slice(0, 120)}`)
    .join('\n');
  const hit = matchLearnedSkill(userText, 0.3);
  const matched = hit ? loadLearnedSkill(hit.slug) : null;
  const matchedBlock = matched
    ? `\n\nMATCHED PROCEDURE — follow this; she taught herself it:\n${matched.body.slice(0, 3500)}`
    : '';
  return `\n\n[LEARNED SKILLS — procedures she researched and compiled herself. When a task matches one, follow its steps instead of improvising. Load any full body via GET /api/cortex/self/learned-skills?load=<slug>.]\n${roster}${matchedBlock}`;
}

/** Progressive-disclosure matcher: score a task/request text against every
 *  learned skill's name+description. Returns the best match over threshold,
 *  or null. Cheap enough to run inside the submitTask decorator. */
export function matchLearnedSkill(text: string, threshold = 0.34): { slug: string; score: number } | null {
  const q = tokens(String(text || ''));
  if (q.size < 3) return null;
  let best: { slug: string; score: number } | null = null;
  for (const meta of listLearnedSkills()) {
    // Lifecycle gate: chronically failing skills stop matching — a bad
    // procedure is worse than none. 'suspect' keeps matching but loses
    // to any healthier competitor on tie-breaks.
    const q_ = skillEvidenceQuality(meta.slug);
    if (q_ === 'failing') continue;
    const d = tokens(`${meta.name} ${meta.description}`);
    if (d.size === 0) continue;
    let overlap = 0;
    for (const w of q) if (d.has(w)) overlap++;
    let score = overlap / Math.min(q.size, d.size);
    if (q_ === 'proven') score += 0.05; // earned trust earns retrieval priority
    if (q_ === 'suspect') score -= 0.05;
    if (overlap >= 3 && score >= threshold && (!best || score > best.score)) {
      best = { slug: meta.slug, score };
    }
  }
  return best;
}
