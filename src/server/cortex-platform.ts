/**
 * Shared platform helpers extracted from vite.config.ts top-level scope
 * (ELITE_AUDIT_2026-12 Phase 3): env loading, provider circuit breaker,
 * LLM trace tap + daily token budget, accomplishments ledger, dev pricing
 * replies, tool-result screening, in-process Remotion renderer.
 * Used by vite.config.ts itself and the src/server/*-routes.ts modules.
 */
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { readFileSync } from 'fs';
import { pathToFileURL } from 'url';
import { loadEnv } from 'vite';
import { screenUntrustedContent } from '../lib/prompt-guard';

export function loadCortexEnv(mode: string): Record<string, string> {
  const env = loadEnv(mode, process.cwd(), '');
  for (const key of Object.keys(env)) {
    const v = env[key];
    if (typeof v === 'string' && v.startsWith('encrypted:') && process.env[key]) {
      env[key] = process.env[key] as string;
    }
  }
  return env;
}

/** First value of an env var (comma-list aware, quote-stripped). dotenvx has
 *  already decrypted process.env by the time middlewares run. */
export function resolveEnvKey(name: string): string {
  const v = process.env[name];
  if (typeof v !== 'string' || !v) return '';
  return v.split(',')[0].trim().replace(/^["']|["']$/g, '');
}

// ── In-process Remotion renderer ──────────────────────────────────────────
// render_video used to spawn `node render-video.mjs` per call, which re-bundles
// the composition (~30-60s) every render. This keeps @remotion/bundler +
// @remotion/renderer loaded in the Vite process with a cached serveUrl per
// entry point, serialised through a promise queue (renders are CPU/IO heavy —
// parallel renders thrash the machine). Falls back to the subprocess path if
// the in-process import fails.
interface RemotionApi {
  bundle: (opts: any) => Promise<string>;
  ensureBrowser: () => Promise<any>;
  renderMedia: (opts: any) => Promise<any>;
  renderStill: (opts: any) => Promise<any>;
  selectComposition: (opts: any) => Promise<any>;
}
let __remotionApi: RemotionApi | null = null;
const __remotionServeUrls = new Map<string, string>();
let __remotionQueue: Promise<unknown> = Promise.resolve();

async function getRemotionApi(remotionDir: string): Promise<RemotionApi | null> {
  if (__remotionApi) return __remotionApi;
  try {
    const imp = async (pkg: string) => {
      const url = pathToFileURL(path.join(remotionDir, 'node_modules', pkg, 'dist', 'index.js')).href;
      const mod: any = await import(url);
      return mod?.default ?? mod;
    };
    const bundler: any = await imp('@remotion/bundler');
    const renderer: any = await imp('@remotion/renderer');
    const pick = (m: any, names: string[]) => names.map((n) => m?.[n]).find(Boolean);
    __remotionApi = {
      bundle: pick(bundler, ['bundle']),
      ensureBrowser: pick(renderer, ['ensureBrowser']),
      renderMedia: pick(renderer, ['renderMedia']),
      renderStill: pick(renderer, ['renderStill']),
      selectComposition: pick(renderer, ['selectComposition']),
    } as RemotionApi;
    if (!__remotionApi.bundle || !__remotionApi.renderMedia) __remotionApi = null;
    return __remotionApi;
  } catch {
    return null;
  }
}

function enqueueRemotion<T>(job: () => Promise<T>): Promise<T> {
  const run = __remotionQueue.then(job, job);
  __remotionQueue = run.then(() => undefined, () => undefined);
  return run;
}

export async function renderVideoInProcess(opts: {
  remotionDir: string;
  composition: string;
  outputPath: string;
  inputProps?: any;
  frames?: string;
  onProgress?: (pct: number) => void;
}): Promise<{ ok: boolean; error?: string }> {
  return enqueueRemotion(async () => {
    const api = await getRemotionApi(opts.remotionDir);
    if (!api) return { ok: false, error: 'in-process renderer unavailable' };
    const entryPoint = path.join(opts.remotionDir, 'src', 'index.ts');
    let serveUrl = __remotionServeUrls.get(entryPoint);
    if (!serveUrl) {
      serveUrl = await api.bundle({ entryPoint, rootDir: opts.remotionDir });
      __remotionServeUrls.set(entryPoint, serveUrl);
    }
    const browserInfo = await api.ensureBrowser();
    const browserExecutable = typeof browserInfo === 'string' ? browserInfo : browserInfo?.path ?? null;
    const composition = await api.selectComposition({
      serveUrl, id: opts.composition, inputProps: opts.inputProps, browserExecutable,
    });
    const [f0, f1] = opts.frames ? opts.frames.split('-').map((s) => parseInt(s, 10)) : [0, composition.durationInFrames - 1];
    await api.renderMedia({
      composition,
      serveUrl,
      codec: 'h264',
      outputLocation: opts.outputPath,
      inputProps: opts.inputProps,
      frameRange: [Number.isFinite(f0) ? f0 : 0, Number.isFinite(f1) ? f1 : composition.durationInFrames - 1],
      chromiumOptions: { gl: process.env.REMOTION_GL ?? 'angle' },
      browserExecutable,
      onProgress: opts.onProgress ? ({ progress }: any) => opts.onProgress!(Math.round(progress * 100)) : undefined,
    });
    return { ok: true };
  });
}

// Screen a list of tool results (search hits, fetched snippets) for
// indirect prompt injection. Each item's title+snippet is untrusted
// third-party text. Unsafe items are dropped; the caller surfaces
// `withheld` count + worst verdict so the model knows coverage shrank.
export async function screenToolResults<T extends { title?: string; snippet?: string; url?: string }>(
  items: T[],
): Promise<{ results: T[]; withheld: number; worst: string }> {
  const screened = await Promise.all(items.map(async (item) => {
    const text = `${item.title || ''}\n${item.snippet || ''}`.trim();
    if (!text) return { item, verdict: 'safe' as const };
    const s = await screenUntrustedContent(text);
    return { item, verdict: s.verdict };
  }));
  const order: Record<string, number> = { safe: 0, unknown: 1, suspicious: 2, unsafe: 3 };
  let worst = 'safe';
  for (const s of screened) {
    if ((order[s.verdict] ?? 0) > (order[worst] ?? 0)) worst = s.verdict;
  }
  return {
    results: screened.filter((s) => s.verdict !== 'unsafe').map((s) => s.item),
    withheld: screened.filter((s) => s.verdict === 'unsafe').length,
    worst,
  };
}

export const AGENT_LABELS_SAFE: Record<string, string> = {
  sentinel: 'SENTINEL', scout: 'SCOUT', librarian: 'LIBRARIAN', builder: 'BUILDER',
  reviewer: 'REVIEWER', runner: 'RUNNER', distributor: 'DISTRIBUTOR', warden: 'WARDEN',
  forecaster: 'FORECASTER', prep: 'PREP', devin: 'DEVIN',
};

// Provider circuit breaker + LLM trace tap + daily token budget live in
// llm-provider-trace.ts (single source of truth — re-exported here so route
// modules have one platform import surface).
export { providerCooldown, providerCooling, tripProvider, LLM_TRACES_FILE, recordLLMTrace, llmTokensToday, llmTokenBudget } from './llm-provider-trace';

export const recordCortexAccomplishment = async (item: {
  title: string;
  impact?: string;
  category?: 'productivity' | 'engineering' | 'system' | 'strategy';
  source?: 'automated_tool' | 'user_directive' | 'dream_consolidation';
}) => {
  try {
    const accDir = path.join(os.homedir(), '.openclaw', 'memory', 'accomplishments');
    await fs.mkdir(accDir, { recursive: true });
    const now = new Date();
    const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const filePath = path.join(accDir, `accomplishments-${todayStr}.json`);
    let data: any = {
      date: todayStr,
      velocityScore: 98,
      momentumSummary: 'Operational tasks completed cleanly with zero invariant drift.',
      trajectoryFocus: 'Advance core engineering vectors and sustain high-leverage execution.',
      items: []
    };
    try {
      const raw = await fs.readFile(filePath, 'utf-8');
      data = JSON.parse(raw);
    } catch { }

    const existing = (data.items || []).find((it: any) => it.title === item.title);
    if (!existing) {
      if (!Array.isArray(data.items)) data.items = [];
      data.items.push({
        id: `acc-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        timestamp: Date.now(),
        title: item.title,
        impact: item.impact || 'Completed host operation successfully.',
        category: item.category || 'productivity',
        source: item.source || 'automated_tool',
        verified: true,
      });
      data.velocityScore = Math.min(100, 90 + data.items.length * 2);
      await fs.writeFile(filePath, JSON.stringify(data, null, 2), 'utf-8');
    }
  } catch (err: any) {
    console.warn('[cortex-accomplishments] Failed to record:', err?.message);
  }
};

export const PRICING_INTENT_RE_DEV =
  /\b(price|pricing|plan|plans|cost|how much|monthly|annual|annually|billing|subscription|starter|professional|enterprise|pro|team)\b|\bfree\b(?!\s+up\b)/i;

export type DevPlan = { name: string; price: number; priceAnnual?: number };

export function loadDevPublicPlans(): { trialDays: number; plans: DevPlan[] } {
  try {
    const fp = path.join(process.cwd(), 'api/ai/_lib/nexus-brain/knowledge/public-plans.json');
    return JSON.parse(readFileSync(fp, 'utf8')) as { trialDays: number; plans: DevPlan[] };
  } catch {
    return {
      trialDays: 14,
      plans: [
        { name: 'Free', price: 0 },
        { name: 'Starter', price: 19, priceAnnual: 15 },
        { name: 'Professional', price: 49, priceAnnual: 39 },
        { name: 'Enterprise', price: 99, priceAnnual: 79 },
      ],
    };
  }
}

export function buildDevPricingReply(userText: string): string {
  const { plans: PLANS, trialDays } = loadDevPublicPlans();
  const n = trialDays === 14 ? 'fourteen' : trialDays === 7 ? 'seven' : String(trialDays);
  const trialSuffix = `All paid plans include a ${n} day free trial with no credit card needed.`;
  const q = userText.toLowerCase();
  if (/\bstarter\b/.test(q)) {
    const starter = PLANS.find((p) => p.name.toLowerCase() === 'starter');
    return `Starter is ${starter?.price ?? 19} dollars per month, or ${starter?.priceAnnual ?? 15} dollars per month billed annually. ${trialSuffix}`;
  }
  if (/\bprofessional\b|\bpro\b/.test(q)) {
    const professional = PLANS.find((p) => p.name.toLowerCase() === 'professional');
    return `Professional is ${professional?.price ?? 49} dollars per month, or ${professional?.priceAnnual ?? 39} dollars per month billed annually. ${trialSuffix}`;
  }
  if (/\benterprise\b/.test(q)) {
    const enterprise = PLANS.find((p) => p.name.toLowerCase() === 'enterprise');
    return `Enterprise is ${enterprise?.price ?? 99} dollars per month, or ${enterprise?.priceAnnual ?? 79} dollars per month billed annually. ${trialSuffix}`;
  }
  if (/\bteam\b/.test(q)) {
    const enterprise = PLANS.find((p) => p.name.toLowerCase() === 'enterprise');
    return `We no longer list a separate Team tier. The current top tier is Enterprise at ${enterprise?.price ?? 99} dollars per month, or ${enterprise?.priceAnnual ?? 79} dollars per month billed annually. ${trialSuffix}`;
  }
  const free = PLANS.find((p) => p.name.toLowerCase() === 'free');
  const starter = PLANS.find((p) => p.name.toLowerCase() === 'starter');
  const professional = PLANS.find((p) => p.name.toLowerCase() === 'professional');
  const enterprise = PLANS.find((p) => p.name.toLowerCase() === 'enterprise');
  return `Current pricing is: Free is ${free?.price ?? 0} dollars. Starter is ${starter?.price ?? 19} dollars per month, or ${starter?.priceAnnual ?? 15} dollars per month billed annually. Professional is ${professional?.price ?? 49} dollars per month, or ${professional?.priceAnnual ?? 39} dollars per month billed annually. Enterprise is ${enterprise?.price ?? 99} dollars per month, or ${enterprise?.priceAnnual ?? 79} dollars per month billed annually. ${trialSuffix}`;
}
