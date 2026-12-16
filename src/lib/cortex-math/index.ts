/**
 * cortex-math — the recursive mathematical layer (L0–L6 architecture).
 *
 * L0 lean/Charter.lean — verified kernel: governance spec as proved
 *    theorems (scripts/verify-lean-kernel.mjs → lean-kernel.json)
 * L1 effects.ts      — algebraic-effect action types (TACIT/okay-effects pattern)
 * L2 sheaf.ts        — beliefs as sheaf sections; dream cycle = sheafification
 * L3 conformal.ts    — split-conformal calibration, distribution-free coverage
 * L4 active-inference— expected free energy over drive states
 * L5 stepindex.ts    — guarded (fuel-bounded) recursive self-modeling
 * L6 mdl.ts + induction.ts — MDL skill induction via compression distance
 *
 * mathLayerDigest() below is the live self-state surface: every number
 * comes from real runtime files — honest nulls when evidence is absent.
 * The digest is depth-guarded (L5): recursive self-queries beyond
 * SELF_MODEL_MAX_DEPTH return a shallow honest answer, never diverge.
 */
import fs from 'node:fs';
import path from 'node:path';
import * as effects from './effects';
import * as conformal from './conformal';
import * as sheaf from './sheaf';
import * as activeInference from './active-inference';
import * as stepindex from './stepindex';
import * as mdl from './mdl';
import * as induction from './induction';
import * as planPhasor from './plan-phasor';
import * as spectralGap from './spectral-gap';
import * as cognitiveKuramoto from './cognitive-kuramoto';
import * as controllability from './controllability';
import * as persistence from './persistence';
import * as renormalization from './renormalization';
import * as sheafCohomology from './sheaf-cohomology';
import * as stochasticResonance from './stochastic-resonance';
import * as phiProxy from './phi-proxy';
import * as homologyH1 from './homology-h1';
import * as h1Pairs from './h1-pairs';
import * as cechCohomology from './cech-cohomology';
import * as phiTemporal from './phi-temporal';
import * as sheafH1 from './sheaf-h1';
import * as kuramotoDynamics from './kuramoto-dynamics';

const IS_NODE = typeof process !== 'undefined' && !!process?.versions?.node;
// Lazy: this module is imported by client components too — a top-level
// process.env/cwd read crashes the browser bundle ("process is not defined").
const RUNTIME = () => process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime');

export { effects, conformal, sheaf, activeInference, stepindex, mdl, induction, planPhasor, spectralGap, cognitiveKuramoto, controllability, persistence, renormalization, sheafCohomology, stochasticResonance, phiProxy, homologyH1, h1Pairs, cechCohomology, phiTemporal, sheafH1, kuramotoDynamics };

function readJsonl<T = any>(file: string, maxLines = 2000): T[] {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-maxLines)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) as T[];
  } catch { return []; }
}

function readJson<T = any>(file: string): T | null {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; } catch { return null; }
}

// ── L2 shared mapping: dream-insights hypotheses → belief sections ──────
// Used by BOTH mathLayerDigest and the consolidation sheaf-reconcile
// pass so self-state and dream-time revision see the same geometry.

const NEGATION_CUE = /\b(never|no |not |fails?|without|zero |epiphenomenal|cannot|don't|doesn't|isn't|aren't)\b/i;

function insightContexts(claim: string): string[] {
  // Topic tags: salient content tokens, so sections over the same
  // subject overlap even when phrased differently. 'dream' is the
  // ambient context all insights share.
  const tags = new Set<string>(['dream']);
  for (const t of claim.toLowerCase().replace(/[^a-z0-9_]+/g, ' ').split(' ')) {
    if (t.length > 3 && !['the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'been', 'are', 'was', 'were'].includes(t)) {
      tags.add(t);
      if (tags.size >= 6) break;
    }
  }
  return [...tags];
}

export function sectionsFromDreamInsights(insights: any[]): sheaf.BeliefSection[] {
  return insights.map((h: any, i: number) => {
    const claim = String(h?.claim || '');
    return {
      id: String(h?.id || `hyp-${i}`),
      proposition: claim,
      contexts: insightContexts(claim),
      polarity: NEGATION_CUE.test(claim) ? (-1 as const) : (1 as const),
      confidence: typeof h?.confidence === 'number' ? h.confidence : 0.5,
      ts: Number(h?.generatedAt || 0),
    };
  }).filter((s) => s.proposition);
}

/** L5: depth-guarded self-query over the math layer. Recursive callers
 *  pass depth+1; at SELF_MODEL_MAX_DEPTH the answer degrades to a
 *  shallow marker — termination is structural, not hoped-for. */
export function guardedMathDigest(depth = 0): ReturnType<typeof mathLayerDigest> {
  if (depth >= stepindex.SELF_MODEL_MAX_DEPTH) {
    return { depthLimited: true, maxDepth: stepindex.SELF_MODEL_MAX_DEPTH } as any;
  }
  return mathLayerDigest(depth + 1);
}

/** Live digest of the math layer for self-state — all values measured. */
export function mathLayerDigest(depth = 0) {
  if (!IS_NODE) return null;
  if (depth >= stepindex.SELF_MODEL_MAX_DEPTH) {
    return { depthLimited: true, maxDepth: stepindex.SELF_MODEL_MAX_DEPTH };
  }

  // L0 kernel: last verified result of `verify:lean-kernel`.
  const kernel = readJson<any>(path.join(RUNTIME(), 'lean-kernel.json'));

  // L2 sheaf: dream-insights hypotheses as belief sections.
  const insights = readJsonl<any>(path.join(RUNTIME(), 'dream-insights.jsonl'), 500);
  const sections = sectionsFromDreamInsights(insights);
  const contradictions = sheaf.findContradictions(sections);
  const { consistent, rejected } = sheaf.glue(sections);

  // L3 conformal: goal-forecast predictions vs resolved outcomes.
  // Resolved pairs require an outcome ledger — goal-verification.json
  // 'pending' is empty until goals resolve, so pairs=0 is the honest state.
  const forecastLog = readJsonl<any>(path.join(RUNTIME(), 'goal-forecast-log.jsonl'), 500);
  const predictions = forecastLog.length;

  // L6 mdl: task-archive outcome titles available for compression analysis,
  // plus the last induction pass if one has run.
  const archive = readJsonl<any>(path.join(RUNTIME(), 'task-archive.jsonl'), 400);
  const outcomes = archive.filter((t: any) => t.status === 'completed' && t.title)
    .map((t: any) => `${t.agentId}:${String(t.title).slice(0, 120)}`);
  const inductionState = readJson<any>(path.join(RUNTIME(), 'mdl-skills.json'));

  // Revenue meter (WISH-028): latest Gumroad snapshot vs milestone ladder.
  let revenue = null;
  try {
    const snaps = readJsonl<any>(path.join(RUNTIME(), 'revenue.jsonl'), 200);
    const ok = [...snaps].reverse().find((s) => s.ok && typeof s.totalEarnings === 'number');
    const milestones = [1000, 10000, 100000, 1000000];
    const total = ok?.totalEarnings ?? null;
    revenue = {
      totalEarnings: total, balance: ok?.balance ?? null, last7d: ok?.last7d ?? null,
      checkedAt: ok?.checkedAt ?? null, snapshots: snaps.length,
      nextMilestone: total === null ? milestones[0] : (milestones.find((m) => total < m) ?? null),
      progressTo1M: total === null ? null : Math.round((total / 1_000_000) * 10000) / 100,
    };
  } catch {}

  // Plan-phasor interference: pending strategy proposals as phasors —
  // same agent+resource scheduled in-phase = prospective pile-up.
  let planInterferenceReport = null;
  try {
    const sp = readJson<any>(path.join(RUNTIME(), 'strategy-proposals.json'));
    const list = Array.isArray(sp) ? sp : (sp?.proposals || []);
    const pending = list.filter((p: any) => ['pending', 'approved'].includes(p.status));
    planInterferenceReport = planPhasor.planInterference(pending.map((p: any) => ({
      id: String(p.id || ''),
      resourceKey: `${p.agentId || 'any'}:${String(p.title || p.action || '').slice(0, 60)}`,
      startMs: p.decidedAt ? Date.parse(p.decidedAt) : (p.createdAt ? Date.parse(p.createdAt) : null),
      weight: p.priority != null ? Number(p.priority) : 0.5,
      label: String(p.title || '').slice(0, 80),
    })));
  } catch { }

  // Spectral-gap fragility: fleet dependency graph Laplacian λ₂ + Fiedler
  // bottleneck — robustness that R(t) coherence cannot see.
  const FLEET_NODES = ['cortex-vite', 'magpie', 'phoenix', 'perception-vlm', 'emotion-ser', 'speaches', 'mlx-lm', 'mlx-abliterated', 'parakeet-stt', 'chatterbox-tts', 'imsg-rpc'];
  const FLEET_EDGES = [
    { a: 'cortex-vite', b: 'magpie' }, { a: 'cortex-vite', b: 'perception-vlm' },
    { a: 'cortex-vite', b: 'emotion-ser' }, { a: 'cortex-vite', b: 'speaches' },
    { a: 'cortex-vite', b: 'mlx-lm' }, { a: 'cortex-vite', b: 'mlx-abliterated' },
    { a: 'cortex-vite', b: 'parakeet-stt' }, { a: 'cortex-vite', b: 'chatterbox-tts' },
    { a: 'cortex-vite', b: 'imsg-rpc' }, { a: 'cortex-vite', b: 'phoenix' },
    { a: 'speaches', b: 'parakeet-stt' }, { a: 'parakeet-stt', b: 'chatterbox-tts' },
  ];
  const spectralReport = spectralGap.spectralGap(FLEET_NODES, FLEET_EDGES);

  // Resonance-coupled conformal: map live coherenceScore → adaptive α.
  let resonanceConformal = null;
  try {
    const rs = readJson<any>(path.join(RUNTIME(), 'resonance', 'latest.json'));
    const coh = typeof rs?.resonance?.coherenceScore === 'number' ? rs.resonance.coherenceScore : null;
    if (coh !== null) {
      resonanceConformal = {
        coherence: +coh.toFixed(4),
        alphaAtNominal01: +conformal.adaptiveAlpha(0.1, coh).toFixed(4),
        stale: false,
      };
    }
  } catch { }

  return {
    depth,
    kernel: kernel
      ? { verified: !!kernel.verified, checkedAt: kernel.checkedAt ?? null, declarations: kernel.declarations ?? null }
      : { verified: false, checkedAt: null, note: 'run npm run verify:lean-kernel' },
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
    mdl: {
      module: 'mdl',
      outcomesSampled: outcomes.length,
      inducedPatterns: inductionState?.patterns?.length ?? 0,
      inductionAt: inductionState?.computedAt ?? null,
    },
    revenue,
    planPhasor: planInterferenceReport
      ? { planCount: planInterferenceReport.planCount, resourceGroups: planInterferenceReport.resourceGroups, maxCoherence: +planInterferenceReport.maxCoherence.toFixed(4), pileups: planInterferenceReport.pileups, topGroup: planInterferenceReport.groups[0] ? { resourceKey: planInterferenceReport.groups[0].resourceKey, coherence: +planInterferenceReport.groups[0].coherence.toFixed(4), plans: planInterferenceReport.groups[0].plans.length } : null }
      : { note: 'no pending proposals' },
    spectralGap: spectralReport,
    resonanceConformal,
    cognitiveKuramoto: (() => {
      const trace = readJsonl<any>(path.join(RUNTIME(), 'attention-trace.jsonl'), 500);
      const bcasts = readJsonl<any>(path.join(RUNTIME(), 'workspace-broadcasts.jsonl'), 300);
      if (!trace.length) return { note: 'no attention trace yet' };
      const r = cognitiveKuramoto.cognitiveKuramoto(trace, bcasts);
      return {
        decisions: r.decisions,
        sources: r.sources,
        orderParameter: +r.orderParameter.toFixed(4),
        ignitionCorrelation: r.ignitionCorrelation === null ? null : +r.ignitionCorrelation.toFixed(4),
        transitions: r.transitions,
        topOscillators: r.oscillators.slice(0, 6).map((o) => ({
          source: o.source, events: o.events, wins: o.wins,
          phase: +o.phase.toFixed(3), frequency: +o.frequency.toFixed(3),
        })),
        note: r.note,
      };
    })(),
    controllability: (() => {
      const r = controllability.fleetControllability(FLEET_NODES, FLEET_EDGES);
      return {
        nodes: r.nodes,
        bestActuator: r.bestActuator,
        topTier: r.topTier ?? null,
        worstActuator: r.worstActuator,
        controllableNodes: r.controllableNodes,
        topActuators: r.actuators.slice(0, 5).map((a) => ({
          node: a.node,
          gramianTrace: +a.gramianTrace.toFixed(4),
          minEigen: a.minEigen === null ? null : +a.minEigen.toFixed(6),
        })),
        note: r.note,
      };
    })(),
    resonanceTopology: resonanceTopologyCached(sections),
  };
}

// ── resonanceTopology: expensive topology/RG/H1/SR/phi/Kuramoto analysis
// over the 10s resonance history + attention trace. Cached 5min — the
// flag-complex GF(2) ranks are the costly part and self-state is polled
// frequently; staleness is honest (computedAt travels with the value).
const TOPO_CACHE_TTL_MS = 5 * 60_000;
let topoCache: { at: number; value: any } | null = null;

function resonanceTopologyCached(sections: sheaf.BeliefSection[]): any {
  const now = Date.now();
  if (topoCache && now - topoCache.at < TOPO_CACHE_TTL_MS) return topoCache.value;
  try {
    topoCache = { at: now, value: computeResonanceTopology(sections) };
  } catch {
    topoCache = { at: now, value: { note: 'resonance topology computation failed' } };
  }
  return topoCache.value;
}

function computeResonanceTopology(sections: sheaf.BeliefSection[]): any {
  const hist = readJsonl<any>(path.join(RUNTIME(), 'resonance', 'history.jsonl'), 5000);
  if (hist.length < 50) return { note: 'insufficient resonance history' };
  {
      const topoChannels: Record<string, any> = {};
      const rgChannels: Record<string, any> = {};
      for (const ch of ['R', 'agg', 'entropy', 'tail']) {
        const vals = hist.map((h: any) => h[ch]).filter((v: any) => typeof v === 'number');
        const pr = persistence.analyzeChannel(ch, vals);
        if (pr) topoChannels[ch] = {
          samples: pr.samples, bars: pr.bars,
          dominantPersistence: pr.dominant ? +pr.dominant.persistence.toFixed(4) : null,
          barcodeEntropy: +pr.entropy.toFixed(4),
          significantRegimes: pr.significant,
        };
      }
      for (const ch of ['R', 'entropy', 'tail']) {
        const vals = hist.map((h: any) => h[ch]).filter((v: any) => typeof v === 'number');
        const rr = renormalization.renormalize(vals);
        if (rr) rgChannels[ch] = {
          hurstExponent: rr.hurstExponent,
          coarseAutocorr: rr.coarseAutocorr === null ? null : +rr.coarseAutocorr.toFixed(4),
          coherenceDecay: rr.coherenceDecay,
          interpretation: rr.interpretation,
          levels: rr.levels.map((l) => ({ window: l.windowLabel, blocks: l.blocks, mean: +l.mean.toFixed(4) })),
        };
      }
      return {
        persistence: { channels: topoChannels, note: 'H0 sublevel persistence per channel — exact merge-tree bars; barcode entropy = regime turbulence.' },
        renormalization: { channels: rgChannels, note: 'Block-average RG of the 10s series — Hurst exponent + coherence decay.' },
        sheafCohomology: (() => {
          const r = sheafCohomology.sheafCohomology(sections);
          return {
            sections: r.sections, contexts: r.contexts,
            frustratedEdges: r.frustratedEdges,
            obstructionRank: r.obstructionRank,
            frustrationIndex: +r.frustrationIndex.toFixed(4),
            hotContexts: r.hotContexts,
            note: r.note,
          };
        })(),
        stochasticResonance: (() => {
          const out: Record<string, any> = {};
          for (const ch of ['R', 'agg', 'tail']) {
            const vals = hist.map((h: any) => h[ch]).filter((v: any) => typeof v === 'number');
            const r = stochasticResonance.stochasticResonance(vals, ch);
            if (r) out[ch] = {
              anomalies: r.anomalies,
              baselineDPrime: r.baselineDPrime,
              optimalSigma: r.optimalSigma,
              optimalDPrime: r.optimalDPrime,
              interpretation: r.interpretation,
            };
          }
          return { channels: out, note: 'SR sweep on subthreshold-band anomalies (robust-z band); optimalSigma/dPrime per channel.' };
        })(),
        phiProxy: (() => {
          const trace = readJsonl<any>(path.join(RUNTIME(), 'attention-trace.jsonl'), 500);
          if (trace.length < 50) return { note: 'insufficient attention trace' };
          const co = new Map<string, number>();
          const nodeSet = new Set<string>();
          for (const d of trace) {
            const srcs = [...new Set(((d.candidates || []) as any[]).map((c: any) => cognitiveKuramoto.sourceLabel(String(c.text || ''), String(c.kind || 'inner'))))];
            for (const s of srcs) nodeSet.add(s);
            for (let i = 0; i < srcs.length; i++) for (let j = i + 1; j < srcs.length; j++) {
              const k = [srcs[i], srcs[j]].sort().join('|');
              co.set(k, (co.get(k) || 0) + 1);
            }
          }
          const r = phiProxy.phiProxy([...nodeSet], co);
          return {
            nodes: r.nodes, edges: r.edges,
            phiProxy: +r.phiProxy.toFixed(4),
            integrationRatio: r.integrationRatio === null ? null : +r.integrationRatio.toFixed(4),
            partitionsEvaluated: r.partitionsEvaluated,
            mip: r.mip ? { partition: r.mip.partition, mutualInformation: +r.mip.mutualInformation.toFixed(4) } : null,
            note: r.note,
          };
        })(),
        homologyH1: (() => {
          const pts: Array<[number, number]> = [];
          for (let i = 10; i < hist.length; i += 7) {
            const h = hist[i];
            if (typeof h.R === 'number' && typeof h.tail === 'number') pts.push([h.R, h.tail]);
          }
          const r = homologyH1.flagComplexPersistence(pts);
          if (!r) return { note: 'insufficient points for flag complex' };
          return {
            points: r.points,
            maxBeta1: r.maxBeta1,
            loopPersistence: +r.loopPersistence.toFixed(4),
            loopOnsetEpsilon: r.loopOnsetEpsilon === null ? null : +r.loopOnsetEpsilon.toFixed(4),
            curve: r.curve.map((c) => ({ eps: +c.epsilon.toFixed(4), b0: c.beta0, b1: c.beta1, edges: c.edges, triangles: c.triangles, truncated: !!c.truncated })),
            note: r.note,
          };
        })(),
        h1Pairs: (() => {
          const pts: Array<[number, number]> = [];
          for (let i = 10; i < hist.length; i += 7) {
            const h = hist[i];
            if (typeof h.R === 'number' && typeof h.tail === 'number') pts.push([h.R, h.tail]);
          }
          const r = h1Pairs.h1PersistencePairs(pts);
          if (!r) return { note: 'insufficient points for H1 pairs' };
          return {
            points: r.points, edges: r.edges, triangles: r.triangles,
            positiveEdges: r.positiveEdges, pairs: r.pairs,
            finiteBars: r.finiteBars, essential: r.essential,
            totalPersistence: +r.totalPersistence.toFixed(4),
            barcodeEntropy: +r.entropy.toFixed(4),
            longestBar: r.longestBar ? { birth: +r.longestBar.birth.toFixed(4), death: r.longestBar.death === null ? null : +r.longestBar.death.toFixed(4), persistence: r.longestBar.persistence === Infinity ? null : +r.longestBar.persistence.toFixed(4) } : null,
            bars: r.bars.slice(0, 8).map((b) => ({ birth: +b.birth.toFixed(4), death: b.death === null ? null : +b.death.toFixed(4), persistence: b.persistence === Infinity ? null : +b.persistence.toFixed(4) })),
            truncated: r.truncated, computeMs: r.computeMs,
            note: r.note,
          };
        })(),
        cechCohomology: (() => {
          const r = cechCohomology.cechCohomology(sections);
          if (!r) return { note: 'insufficient context structure (<3 contexts)' };
          return {
            contexts: r.contexts, edges: r.edges, triangles: r.triangles,
            components: r.components, h1Rank: r.h1Rank,
            loopContexts: r.loopContexts,
            topEdges: r.topEdges.map((e) => ({ a: e.a, b: e.b, support: e.support })),
            note: r.note,
          };
        })(),
        sheafH1Content: (() => {
          const r = sheafH1.sheafH1Content(sections);
          if (!r) return { note: 'insufficient belief structure for content sheaf' };
          return {
            contexts: r.contexts, edges: r.edges, triangles: r.triangles,
            h1Rank: r.h1Rank,
            cocycleDefect: r.cocycleDefect,
            meanRestriction: r.meanRestriction,
            weakestOverlaps: r.weakestOverlaps,
            strongestOverlaps: r.strongestOverlaps,
            rankC0: r.rankC0, rankC1: r.rankC1,
            computeNote: r.note,
            note: 'Čech H¹ with content-derived restriction maps — the non-constant-coefficient version. h1Rank>0 = beliefs fail to glue around overlap cycles.',
          };
        })(),
        phiTemporal: (() => {
          const trace = readJsonl<any>(path.join(RUNTIME(), 'attention-trace.jsonl'), 500);
          if (trace.length < 50) return { note: 'insufficient attention trace' };
          const r = phiTemporal.phiTemporal(trace);
          if (!r) return { note: 'insufficient winner-state transitions' };
          return {
            states: r.states, transitions: r.transitions,
            phiTemporal: r.phiTemporal,
            meanCrossMI: r.meanCrossMI,
            integrationRatio: r.integrationRatio,
            partitionsEvaluated: r.partitionsEvaluated,
            mip: r.mip ? { partition: r.mip.partition, crossMI: +r.mip.crossMI.toFixed(4) } : null,
            topStates: r.topStates,
            note: r.note,
          };
        })(),
        kuramotoForecast: (() => {
          const trace = readJsonl<any>(path.join(RUNTIME(), 'attention-trace.jsonl'), 500);
          if (trace.length < 50) return { note: 'insufficient attention trace' };
          const r = kuramotoDynamics.kuramotoForecast(trace);
          if (!r) return { note: 'fewer than 3 active sources' };
          return {
            sources: r.sources,
            couplingK: r.couplingK,
            peakR: r.peakR,
            ignitionAtCycles: r.ignitionAtCycles,
            interpretation: r.interpretation,
            rTrajectory: r.rTrajectory,
            topOmega: r.fittedOmega.slice(0, 5).map((o) => ({ source: o.source, omega: o.omega })),
            note: r.note,
          };
        })(),
      };
  }
}
