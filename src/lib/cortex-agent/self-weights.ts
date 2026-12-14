/**
 * self-weights.ts — weight inspection for Cortex's own architecture.
 *
 * Google's interpretability work read activations inside open weights.
 * Cortex's served LLM weights are remote and opaque — but her OWN
 * parameter tables are local, numeric, and fully inspectable:
 *
 *   dynamics-learned.json  — bandit effect estimates per action/metric
 *                          (n, mean, m2 → standard error → z-score).
 *                          This IS her learned weight matrix: which
 *                          actions her experience says help or hurt.
 *   learned-skills/<slug>/stats.json — per-skill use/success counters with
 *                          evidence-quality grades (proven→failing).
 *   self-manifest.jsonl   — versioned architecture snapshots + diff.
 *
 * Everything here is measured. A weight with n=0 is reported as
 * unmeasured, never as zero — absence of evidence is not evidence.
 */
import fs from 'node:fs';
import path from 'node:path';
import { listLearnedSkills, getSkillStats, skillEvidenceQuality } from './learned-skills';
import { selfManifestDiff, type SelfManifestDiff } from './self-manifest';

const IS_NODE = typeof window === 'undefined' && typeof process !== 'undefined' && !!process?.versions?.node;
const RUNTIME = () => path.join(process.cwd(), '.cortex-runtime');

interface EffectStat { n: number; mean: number; m2: number }

export interface WeightRow {
  action: string;
  metric: string;
  n: number;
  mean: number;
  se: number | null;   // standard error of the mean; null when n<2
  z: number | null;    // mean/se — |z|>2 ≈ statistically distinguishable from 0
}

/** Bandit effect table with uncertainty — her literal learned weights. */
export function inspectLearnedWeights(): { actions: number; rows: WeightRow[] } {
  if (!IS_NODE) return { actions: 0, rows: [] };
  let effects: Record<string, Record<string, EffectStat>> = {};
  try {
    const j = JSON.parse(fs.readFileSync(path.join(RUNTIME(), 'dynamics-learned.json'), 'utf8'));
    effects = j?.effects || {};
  } catch { return { actions: 0, rows: [] }; }
  const rows: WeightRow[] = [];
  for (const [action, metrics] of Object.entries(effects)) {
    for (const [metric, s] of Object.entries(metrics || {})) {
      const n = Number(s?.n) || 0;
      const mean = Number(s?.mean) || 0;
      const m2 = Number(s?.m2) || 0;
      // Welford M2 → sample variance → SE of mean. n<2 → unmeasured.
      const se = n > 1 ? Math.sqrt((m2 / (n - 1)) / n) : null;
      const z = se && se > 0 ? Math.round((mean / se) * 100) / 100 : null;
      rows.push({ action, metric, n, mean: Math.round(mean * 10000) / 10000, se: se === null ? null : Math.round(se * 10000) / 10000, z });
    }
  }
  // Most-measured first — she inspects what she's confident about.
  rows.sort((a, b) => b.n - a.n);
  return { actions: Object.keys(effects).length, rows };
}

export interface SkillWeight {
  slug: string;
  name: string;
  uses: number;
  successes: number;
  successRate: number | null;
  quality: 'proven' | 'unproven' | 'failing' | 'suspect';
  lastUsedAt: string | null;
}

/** Learned skills with measured outcomes — acquired-capability weights. */
export function inspectSkillWeights(): SkillWeight[] {
  if (!IS_NODE) return [];
  return listLearnedSkills().map((m: any) => {
    const slug = String(m.slug || m.name || '');
    const st = getSkillStats(slug);
    return {
      slug,
      name: String(m.name || slug),
      uses: st.uses,
      successes: st.successes,
      successRate: st.uses > 0 ? Math.round((st.successes / st.uses) * 1000) / 1000 : null,
      quality: skillEvidenceQuality(slug),
      lastUsedAt: st.lastUsed ? new Date(st.lastUsed).toISOString() : null,
    };
  });
}

export interface SelfWeightsReport {
  learnedEffects: { actions: number; rows: WeightRow[] };
  skills: SkillWeight[];
  manifest: SelfManifestDiff | null;
  note: string;
}

/** Full weight inspection — the honest answer to "show me your weights". */
export function getSelfWeights(): SelfWeightsReport {
  return {
    learnedEffects: inspectLearnedWeights(),
    skills: inspectSkillWeights(),
    manifest: selfManifestDiff(),
    note: 'Served-LLM weights are remote API parameters — not inspectable. These are Cortex\'s OWN learned parameters: bandit effect estimates (mean±SE, z-score), skill outcome counters, and architecture snapshots. n<2 → se/z null = unmeasured, not zero.',
  };
}
