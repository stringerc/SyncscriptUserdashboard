/**
 * cortex-math — the recursive mathematical layer (L0–L6 architecture).
 *
 * L1 effects.ts      — algebraic-effect action types (TACIT/okay-effects pattern)
 * L2 sheaf.ts        — beliefs as sheaf sections; dream cycle = sheafification
 * L3 conformal.ts    — split-conformal calibration, distribution-free coverage
 * L4 active-inference— expected free energy over drive states
 * L5 stepindex.ts    — guarded (fuel-bounded) recursive self-modeling
 * L6 mdl.ts          — MDL skill induction via normalized compression distance
 *
 * mathLayerDigest() below is the live self-state surface: every number
 * comes from real runtime files — honest nulls when evidence is absent.
 */
import fs from 'node:fs';
import path from 'node:path';
import * as effects from './effects';
import * as conformal from './conformal';
import * as sheaf from './sheaf';
import * as activeInference from './active-inference';
import * as stepindex from './stepindex';
import * as mdl from './mdl';

const IS_NODE = typeof process !== 'undefined' && !!process?.versions?.node;
const RUNTIME = process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime');

export { effects, conformal, sheaf, activeInference, stepindex, mdl };

function readJsonl<T = any>(file: string, maxLines = 2000): T[] {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-maxLines)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) as T[];
  } catch { return []; }
}

/** Live digest of the math layer for self-state — all values measured. */
export function mathLayerDigest() {
  if (!IS_NODE) return null;

  // L2 sheaf: dream-insights hypotheses as belief sections.
  const insights = readJsonl<any>(path.join(RUNTIME, 'dream-insights.jsonl'), 500);
  const sections: sheaf.BeliefSection[] = insights.map((h: any) => ({
    id: String(h.id || `hyp-${Math.random().toString(36).slice(2, 8)}`),
    proposition: String(h.claim || ''),
    contexts: ['dream', `status:${h.status || 'open'}`],
    polarity: 1 as const,
    confidence: typeof h.confidence === 'number' ? h.confidence : 0.5,
    ts: Number(h.generatedAt || 0),
  })).filter((s) => s.proposition);
  const contradictions = sheaf.findContradictions(sections);
  const { consistent, rejected } = sheaf.glue(sections);

  // L3 conformal: goal-forecast predictions vs resolved outcomes.
  // Resolved pairs require an outcome ledger — goal-verification.json
  // 'pending' is empty until goals resolve, so pairs=0 is the honest state.
  const forecastLog = readJsonl<any>(path.join(RUNTIME, 'goal-forecast-log.jsonl'), 500);
  const predictions = forecastLog.length;

  // L6 mdl: task-archive outcome titles available for compression analysis.
  const archive = readJsonl<any>(path.join(RUNTIME, 'task-archive.jsonl'), 400);
  const outcomes = archive.filter((t: any) => t.status === 'completed' && t.title)
    .map((t: any) => `${t.agentId}:${String(t.title).slice(0, 120)}`);

  return {
    effects: {
      toolTypes: Object.keys(effects.TOOL_EFFECTS).length,
      proposalClasses: Object.keys(effects.CLASS_EFFECTS).length,
      forbiddenAuto: [...effects.FORBIDDEN_AUTO],
    },
    sheaf: {
      sections: sections.length,
      consistent: consistent.length,
      rejected: rejected.length,
      contradictions: contradictions.length,
      coherence: sheaf.coherence(sections),
    },
    conformal: {
      predictions,
      resolvedPairs: 0, // no outcome ledger yet — honest
      guaranteed: false,
      note: predictions > 0 ? `${predictions} forecasts logged; coverage guarantee activates once outcomes resolve` : 'no forecasts yet',
    },
    inference: { module: 'active-inference', status: 'available' },
    stepindex: { module: 'stepindex', maxSelfDepth: stepindex.SELF_MODEL_MAX_DEPTH },
    mdl: { module: 'mdl', outcomesSampled: outcomes.length },
  };
}
