/**
 * pages.ts — agent-built shareable pages (Rakazo "Pages").
 *
 * A `page_build` task asks an agent to produce a self-contained HTML
 * artifact; we persist it under .cortex-runtime/pages/<slug>/ and serve
 * it at /share/p/<slug> behind a sandboxing CSP. Agents compose with
 * their own LLM call — the runtime only stores and serves; nothing here
 * executes agent HTML in the app origin.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { AgentContext, WorkerHandler } from './runtime';
import { DETERMINISTIC_TASKS } from './lights';

const STATE_DIR = process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime');
const PAGES_DIR = path.join(STATE_DIR, 'pages');
const MAX_PAGES = 100;
const MAX_HTML_BYTES = 512 * 1024;

export interface PageMeta {
  id: string;
  slug: string;
  title: string;
  createdBy: string;
  taskId?: string;
  createdAt: number;
  bytes: number;
}

function metaPath(slug: string) { return path.join(PAGES_DIR, slug, 'meta.json'); }
function htmlPath(slug: string) { return path.join(PAGES_DIR, slug, 'index.html'); }

export function slugify(s: string): string {
  return String(s || 'page').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'page';
}

export function listPages(): PageMeta[] {
  try {
    return fs.readdirSync(PAGES_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => { try { return JSON.parse(fs.readFileSync(metaPath(d.name), 'utf8')) as PageMeta; } catch { return null; } })
      .filter((m): m is PageMeta => !!m)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, MAX_PAGES);
  } catch { return []; }
}

export function getPage(slug: string): { meta: PageMeta; html: string } | null {
  // Slugs are already slugified at save time — validate, don't re-slugify
  // (slugify truncates to 48 chars and would mangle stored slugs).
  const safe = String(slug || '').replace(/[^a-z0-9-]/g, '');
  if (!safe || safe.length > 80) return null;
  try {
    const meta = JSON.parse(fs.readFileSync(metaPath(safe), 'utf8')) as PageMeta;
    const html = fs.readFileSync(htmlPath(safe), 'utf8');
    return { meta, html };
  } catch { return null; }
}

export function removePage(slug: string): boolean {
  const safe = String(slug || '').replace(/[^a-z0-9-]/g, '');
  if (!safe || safe.length > 80) return false;
  const dir = path.join(PAGES_DIR, safe);
  if (!fs.existsSync(dir)) return false;
  try { fs.rmSync(dir, { recursive: true, force: true }); return true; } catch { return false; }
}

/** Persist a page. Returns the share slug. */
export function savePage(opts: { title: string; html: string; createdBy: string; taskId?: string }): { ok: boolean; slug?: string; error?: string } {
  const html = String(opts.html || '');
  if (html.length < 50) return { ok: false, error: 'html too small to be a page' };
  if (Buffer.byteLength(html) > MAX_HTML_BYTES) return { ok: false, error: 'page exceeds 512KB' };
  if (!/<html|<!doctype/i.test(html)) return { ok: false, error: 'not an HTML document' };
  const slug = `${slugify(opts.title)}-${Date.now().toString(36)}`;
  try {
    fs.mkdirSync(path.join(PAGES_DIR, slug), { recursive: true });
    fs.writeFileSync(htmlPath(slug), html);
    const meta: PageMeta = {
      id: slug, slug, title: String(opts.title).slice(0, 120),
      createdBy: String(opts.createdBy).slice(0, 40),
      taskId: opts.taskId, createdAt: Date.now(), bytes: Buffer.byteLength(html),
    };
    fs.writeFileSync(metaPath(slug), JSON.stringify(meta, null, 1));
    // Cap the library.
    const all = listPages();
    if (all.length > MAX_PAGES) {
      for (const old of all.slice(MAX_PAGES)) {
        try { fs.rmSync(path.join(PAGES_DIR, old.slug), { recursive: true, force: true }); } catch {}
      }
    }
    return { ok: true, slug };
  } catch (e: any) {
    return { ok: false, error: String(e?.message || 'save failed').slice(0, 120) };
  }
}

/** The page_build worker — reserved kind, intercepted in the pump like
 *  group_speak. The agent writes the HTML; we only store + serve it. */
export function makePageBuildHandler(): WorkerHandler {
  return async (ctx: AgentContext) => {
    const instruction = String(ctx.task.input.instruction || ctx.task.title || '');
    if (!instruction) return { error: 'page_build requires input.instruction' };
    const agentId = String(ctx.task.agentId);

    const html = await ctx.llm({
      tier: 'reason',
      maxTokens: 6000,
      messages: [{
        role: 'user',
        content: `You are ${agentId}, building a shareable page for the operator.\n\nREQUEST: ${instruction}\n\nProduce ONE complete self-contained HTML document:\n- <!doctype html> + <html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">\n- ALL CSS inline in <style>; ALL JS inline in <script>; NO external resources (no CDNs, fonts, images from URLs — use inline SVG/CSS art if needed)\n- Dark theme preferred (deep navy/black bg, light text) unless the request implies otherwise\n- Real content only — no lorem ipsum, no placeholder boxes\n- Output ONLY the raw HTML document, no markdown fences, no commentary`,
      }],
    });

    const doc = String(html || '').trim()
      .replace(/^```(?:html)?\s*/i, '').replace(/```\s*$/, '')
      .trim();
    const title = String(ctx.task.input.title || instruction).slice(0, 80);
    const saved = savePage({ title, html: doc, createdBy: agentId, taskId: ctx.task.id });
    if (!saved.ok) return { error: saved.error };
    return {
      page: { slug: saved.slug, title, url: `/share/p/${saved.slug}`, bytes: doc.length },
      note: 'Page published — share the /share/p/ URL.',
    };
  };
}

// Side-effect registration: 'page_build' dispatchable fleet-wide.
DETERMINISTIC_TASKS['page_build'] = makePageBuildHandler();
