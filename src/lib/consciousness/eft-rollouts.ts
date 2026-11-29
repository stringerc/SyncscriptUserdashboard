/**
 * Episodic Future Thinking — explicit counterfactual rollout evaluation.
 *
 * Before she commits an utterance, she may roll candidate branches forward
 * in imagination and score the expected consequences. This is the
 * deliberative counterpart to the workspace's bid competition: the
 * GlobalWorkspace picks WHO gets the floor; EFT asks WHAT to do with it.
 *
 * Honesty contract:
 *   - The LLM scorer path (injectable `scorer(prompt)`) asks a reasoner to
 *     simulate each branch against her current state and return strict
 *     JSON scores. No network happens inside this module — the caller
 *     supplies the model call or nothing happens.
 *   - The heuristic scorer is a PROXY, not real simulation. It encodes
 *     only shallow regularities (repetition, suppressed motives, stance
 *     conservatism, drive-implied speech pressure). Its rationales say so.
 *     Do not let downstream code treat heuristic scores as evidence.
 *   - Every evaluation is logged to .cortex-runtime/eft-rollouts.json
 *     (capped at MAX_DECISIONS) with an inputs hash + full branch scores —
 *     the same provenance discipline as the belief ledger.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export type BranchAction = 'speak' | 'silent' | 'speak_alt';
export type Stance = 'guarded' | null | undefined;

export interface RolloutBranch {
  id: string;
  label: string;
  action: BranchAction;
  text?: string;
  emotion?: string;
}

export interface RolloutContext {
  userLastSaid?: string;
  worldModel?: any;
  drives?: any;
  stance?: Stance;
  suppressedBids?: any[];
  recentUtterances?: string[];
  /** Optional precomputed speech impulse {score, threshold, ...} when the
   *  caller already has it — avoids re-deriving a proxy from drives. */
  speechImpulse?: { score?: number; threshold?: number } | null;
}

export interface BranchResult {
  id: string;
  label: string;
  action: BranchAction;
  predictedUserState: string;
  predictedSurprise: number;      // 0-1, higher = more expected surprise
  expectedFreeEnergy: number;     // 0-1, LOWER is better
  rationale: string;
  /** Convenience: 1 - expectedFreeEnergy. Higher is better. */
  score: number;
}

export interface DecideResult {
  chosen: BranchResult & { contested?: boolean };
  all: BranchResult[];
}

export interface RolloutLogEntry {
  id: string;
  ts: number;
  kind: 'evaluation' | 'decision';
  scorer: 'llm' | 'heuristic';
  inputsHash: string;
  chosenId?: string;
  chosenLabel?: string;
  margin?: number;
  contested?: boolean;
  branches: Array<{
    id: string; label: string; action: BranchAction;
    predictedSurprise: number; expectedFreeEnergy: number; score: number;
    rationale: string; predictedUserState: string;
  }>;
}

export interface EvaluateInput {
  context: RolloutContext;
  branches: RolloutBranch[];
  scorer?: (prompt: string) => Promise<string>;
}

const MAX_DECISIONS = 200;
const DECISION_MARGIN = 0.05;

function clamp01(n: unknown, fallback = 0.5): number {
  const v = Number(n);
  if (!Number.isFinite(v)) return fallback;
  return Math.max(0, Math.min(1, v));
}

function num(n: unknown, fallback: number): number {
  const v = Number(n);
  return Number.isFinite(v) ? v : fallback;
}

function hashInputs(input: EvaluateInput): string {
  const material = JSON.stringify({
    c: {
      userLastSaid: input.context?.userLastSaid ?? null,
      worldModel: input.context?.worldModel ?? null,
      drives: input.context?.drives ?? null,
      stance: input.context?.stance ?? null,
      suppressedBids: input.context?.suppressedBids ?? null,
      recentUtterances: input.context?.recentUtterances ?? null,
      speechImpulse: input.context?.speechImpulse ?? null,
    },
    b: (input.branches || []).map((b) => ({ id: b.id, action: b.action, text: b.text ?? null, emotion: b.emotion ?? null })),
  });
  return crypto.createHash('sha256').update(material).digest('hex').slice(0, 16);
}

/** Word-overlap similarity in [0,1] — honest cheap repetition detector. */
function textSimilarity(a: string, b: string): number {
  const toks = (s: string) => new Set(
    String(s || '').toLowerCase().replace(/[^a-z0-9\s']/g, ' ').split(/\s+/).filter((t) => t.length > 2),
  );
  const A = toks(a); const B = toks(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  return inter / Math.max(A.size, B.size);
}

interface LedgerShape { decisions: RolloutLogEntry[] }

export class EpisodicFutureThinking {
  private ledger: LedgerShape;
  private readonly file: string;
  private lastScorerKind: 'llm' | 'heuristic' = 'heuristic';

  constructor(runtimeDir = path.join(process.cwd(), '.cortex-runtime')) {
    this.file = path.join(runtimeDir, 'eft-rollouts.json');
    this.ledger = this.load();
  }

  private load(): LedgerShape {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return { decisions: Array.isArray(raw?.decisions) ? raw.decisions.slice(-MAX_DECISIONS) : [] };
    } catch {
      return { decisions: [] };
    }
  }

  private persist(): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify(this.ledger, null, 2));
    } catch { /* best-effort; ledger still works in memory */ }
  }

  recentDecisions(n = 10): RolloutLogEntry[] {
    return this.ledger.decisions.slice(-(Math.max(1, n)));
  }

  /**
   * Evaluate all candidate branches against her current state.
   * One batched scorer call when a scorer is supplied; the deterministic
   * heuristic otherwise. Every call is appended to the decision log.
   */
  async evaluateBranches(input: EvaluateInput): Promise<BranchResult[]> {
    const branches = Array.isArray(input?.branches) ? input.branches : [];
    if (branches.length === 0) return [];

    let scorerKind: 'llm' | 'heuristic' = 'heuristic';
    this.lastScorerKind = scorerKind;
    let llmScores: Map<string, Partial<BranchResult>> | null = null;

    if (typeof input.scorer === 'function') {
      const prompt = buildRolloutPrompt(input.context, branches);
      try {
        const raw = await input.scorer(prompt);
        llmScores = parseLlmScores(raw, branches);
        if (llmScores) scorerKind = 'llm';
        this.lastScorerKind = scorerKind;
      } catch {
        llmScores = null; // honest fallback — a failed scorer degrades to heuristic
      }
    }

    const results = branches.map((b) => {
      const llm = llmScores?.get(b.id);
      return llm
        ? finalizeResult(b, llm, 'llm')
        : heuristicScore(b, input.context);
    });

    this.log({
      kind: 'evaluation', scorer: scorerKind, inputsHash: hashInputs(input), branches: results,
    });
    return results;
  }

  /**
   * Evaluate then commit: lowest expectedFreeEnergy wins, but only if it
   * beats the runner-up by DECISION_MARGIN — otherwise the status-quo
   * branch (first in the list) is kept and flagged contested.
   */
  async decide(input: EvaluateInput): Promise<DecideResult> {
    const branches = Array.isArray(input?.branches) ? input.branches : [];
    if (branches.length === 0) return { chosen: null as any, all: [] };

    // evaluateBranches logs an 'evaluation' entry; the decision entry below
    // records the commitment — two audit rows, one per epistemic act.
    const all = await this.evaluateBranches(input);
    const sorted = [...all].sort((a, b) => a.expectedFreeEnergy - b.expectedFreeEnergy);
    const best = sorted[0];
    const runnerUp = sorted[1];
    const margin = runnerUp ? best.expectedFreeEnergy - runnerUp.expectedFreeEnergy : 1;

    let chosen: BranchResult & { contested?: boolean };
    if (runnerUp && Math.abs(margin) < DECISION_MARGIN) {
      // Dead heat — do not let noise pick for her. Status quo holds.
      const statusQuo = all.find((r) => r.id === branches[0].id) || all[0];
      chosen = { ...statusQuo, contested: true };
    } else {
      chosen = best;
    }

    this.log({
      kind: 'decision',
      scorer: this.lastScorerKind,
      inputsHash: hashInputs(input),
      chosenId: chosen.id, chosenLabel: chosen.label,
      margin: Number(margin.toFixed(4)), contested: !!chosen.contested,
      branches: all,
    });
    return { chosen, all };
  }

  private log(entry: Omit<RolloutLogEntry, 'id' | 'ts'>): void {
    this.ledger.decisions.push({
      ...entry,
      id: `eft-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      ts: Date.now(),
    });
    if (this.ledger.decisions.length > MAX_DECISIONS) {
      this.ledger.decisions = this.ledger.decisions.slice(-MAX_DECISIONS);
    }
    this.persist();
  }
}

// ── Scoring internals ──────────────────────────────────────────────────

function buildRolloutPrompt(ctx: RolloutContext, branches: RolloutBranch[]): string {
  const compact = {
    drives: ctx.drives ?? null,
    stance: ctx.stance ?? null,
    worldModel: ctx.worldModel ?? null,
    speechImpulse: ctx.speechImpulse ?? null,
    userLastSaid: ctx.userLastSaid ?? null,
    suppressedBids: (ctx.suppressedBids || []).slice(0, 5).map((b: any) => ({
      specialistId: b?.specialistId || b?.id || '?',
      topic: b?.topic || null, preview: String(b?.preview || '').slice(0, 120),
    })),
    recentUtterances: (ctx.recentUtterances || []).slice(-5),
    branches: branches.map((b) => ({
      id: b.id, action: b.action, label: b.label,
      text: b.text ? String(b.text).slice(0, 160) : null,
      emotion: b.emotion ?? null,
    })),
  };
  return [
    'You are Cortex running an explicit episodic-future-thinking rollout.',
    'Her current state and candidate actions are below. For EACH branch,',
    'predict the likely user state and estimate two numbers:',
    '  predictedSurprise: 0-1, how surprising/unexpected the outcome would be',
    '  expectedFreeEnergy: 0-1, LOWER IS BETTER (surprise + repetition +',
    '    social risk + drive mismatch)',
    'Also give a one-line rationale and a short predictedUserState string.',
    'Rules: silence is often the best branch when nothing live wants saying;',
    'guarded stance raises the cost of branches likely to escalate;',
    'when userLastSaid is present she was spoken to directly — silence then',
    'ignores a direct question and carries real relational cost; score it',
    'accordingly, not as a free default;',
    'a speak_alt branch that voices a suppressed motive can score well if',
    'it genuinely matters more than the default.',
    'Return ONLY strict JSON:',
    '{"branches":[{"id":"<branch id>","predictedUserState":"...",',
    '"predictedSurprise":0.0,"expectedFreeEnergy":0.0,"rationale":"..."}]}',
    '',
    JSON.stringify(compact),
  ].join('\n');
}

function parseLlmScores(raw: string, branches: RolloutBranch[]): Map<string, Partial<BranchResult>> | null {
  try {
    const text = String(raw || '');
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    const parsed = JSON.parse(text.slice(start, end + 1));
    const list = Array.isArray(parsed?.branches) ? parsed.branches : null;
    if (!list) return null;
    const map = new Map<string, Partial<BranchResult>>();
    for (const item of list) {
      if (!item || typeof item.id !== 'string') continue;
      const match = branches.find((b) => b.id === item.id);
      if (!match) continue;
      map.set(match.id, {
        predictedSurprise: clamp01(item.predictedSurprise),
        expectedFreeEnergy: clamp01(item.expectedFreeEnergy),
        predictedUserState: typeof item.predictedUserState === 'string'
          ? item.predictedUserState.slice(0, 160) : 'unspecified',
        rationale: typeof item.rationale === 'string'
          ? item.rationale.slice(0, 240) : 'llm rollout score',
      });
    }
    // Require at least one branch scored; partial coverage falls back per-branch.
    return map.size > 0 ? map : null;
  } catch {
    return null;
  }
}

function finalizeResult(b: RolloutBranch, s: Partial<BranchResult>, kind: 'llm' | 'heuristic'): BranchResult {
  const efe = clamp01(s.expectedFreeEnergy, 0.5);
  return {
    id: b.id,
    label: b.label,
    action: b.action,
    predictedUserState: String(s.predictedUserState || 'unspecified').slice(0, 160),
    predictedSurprise: clamp01(s.predictedSurprise),
    expectedFreeEnergy: efe,
    rationale: `${kind === 'llm' ? 'llm' : 'heuristic'} rollout — ${String(s.rationale || '').slice(0, 200)}`,
    score: clamp01(1 - efe),
  };
}

const HEURISTIC_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'you', 'your', 'are', 'was', 'have', 'has',
  'not', 'but', 'all', 'can', 'her', 'his', 'him', 'she', 'they', 'them', 'from', 'would',
  'could', 'should', 'about', 'into', 'over', 'after', 'before', 'what', 'when', 'where',
  'which', 'there', 'here', 'just', 'like', 'than', 'then', 'been', 'being', 'does', 'did',
  'will', 'shall', 'may', 'might', 'must', 'very', 'much', 'some', 'any', 'each', 'other',
  'more', 'most', 'such', 'only', 'also', 'out', 'off', 'too', 'its', 'our', 'are', 'who',
]);

function contentTokens(s: string): Set<string> {
  return new Set(
    String(s || '').toLowerCase().replace(/[^a-z0-9\s']/g, ' ')
      .split(/[\s-]+/).filter((t) => t.length > 3 && !HEURISTIC_STOPWORDS.has(t)),
  );
}

/**
 * Deterministic proxy scorer. HONEST LIMIT: this is not simulation — it is
 * a weighted regularity check over drive state, repetition, suppressed
 * motives, and stance. Treat its output as a cheap prior, never as
 * evidence about what the user will actually do.
 */
function heuristicScore(b: RolloutBranch, ctx: RolloutContext): BranchResult {
  const drives = ctx?.drives || {};
  const energy = num(drives.energy, 0.7);
  const autonomy = num(drives.autonomy, 0.7);
  const goalProgress = num(drives.goalProgress, 0.7);
  const socialBond = num(drives.socialBond, 0.7);
  const predAcc = num(drives.predictionAccuracy, ctx?.worldModel ? num(ctx.worldModel.predictionAccuracy, 0.7) : 0.7);
  const worldErr = num(ctx?.worldModel?.errorEma ?? ctx?.worldModel?.lastPredictionError, 0.3);

  // Speech pressure proxy: high energy + autonomy + low goal satisfaction
  // approximates a live impulse to speak. NOT the real volition accumulator.
  const speechPressure = clamp01(
    0.35 * energy + 0.30 * autonomy + 0.20 * (1 - goalProgress) + 0.15 * (1 - socialBond),
    0.5,
  );
  const impulse = ctx?.speechImpulse
    ? { score: num(ctx.speechImpulse.score, speechPressure), threshold: num(ctx.speechImpulse.threshold, 0.6) }
    : { score: speechPressure, threshold: 0.55 };
  const impulseLive = impulse.score >= impulse.threshold * 0.7;

  // Repetition penalty: token overlap against her recent utterances.
  const recent = Array.isArray(ctx?.recentUtterances) ? ctx.recentUtterances : [];
  const sim = b.action === 'silent' ? 0
    : recent.reduce((m, u) => Math.max(m, textSimilarity(String(b.text || b.label || ''), String(u || ''))), 0);

  // Suppressed-motive resonance: a speak_alt branch whose words/emotion
  // share content tokens with a bid that lost the workspace floor gets a
  // bonus — the inner council's case, cheaply detected by token overlap.
  const bids = Array.isArray(ctx?.suppressedBids) ? ctx.suppressedBids : [];
  const bidTokens = new Set<string>();
  for (const x of bids) {
    for (const t of contentTokens(`${x?.specialistId || ''} ${x?.topic || ''} ${x?.preview || ''}`)) {
      bidTokens.add(t);
    }
  }
  const branchTokens = contentTokens(`${b.emotion || ''} ${b.text || ''} ${b.label || ''}`);
  let shared = 0;
  for (const t of branchTokens) if (bidTokens.has(t)) shared++;
  const suppressedResonance = b.action === 'speak_alt' && bidTokens.size > 0
    ? clamp01(shared / Math.min(bidTokens.size, 6), 0)
    : 0;

  // Surprise estimate: silence barely surprises; speech inherits the
  // contact-model's current error; guarded stance amplifies speech risk.
  const baseSurprise = b.action === 'silent'
    ? 0.15
    : clamp01(0.3 + 0.5 * worldErr + 0.2 * (1 - predAcc), 0.4);
  const guarded = ctx?.stance === 'guarded';
  const surprisePenalty = b.action === 'silent' ? 0
    : guarded ? clamp01((b.action === 'speak_alt' ? 0.10 : 0.05) + baseSurprise * 0.25) : 0;
  const predictedSurprise = clamp01(baseSurprise + surprisePenalty, 0.2);

  // Free energy components (all 0-1, weighted into one proxy):
  //   - drive mismatch: speaking when pressure is low, or silence while
  //     an impulse is genuinely live, both cost.
  //   - repetition: re-saying recent words costs.
  //   - stance risk: guarded amplifies surprise-driven cost.
  //   - suppressed motive unvoiced: speak_alt resonance reduces cost.
  let efe: number;
  if (b.action === 'silent') {
    const unexpressedCost = impulseLive ? clamp01((impulse.score - impulse.threshold * 0.7) * 0.9, 0.55) : 0;
    efe = 0.25 * unexpressedCost + 0.10 * sim + (guarded ? 0.05 : 0);
  } else {
    const mismatch = b.action === 'speak' ? clamp01(1 - speechPressure, 0.5) : clamp01(1 - speechPressure * 0.8, 0.5);
    const noveltyBonus = b.action === 'speak_alt' ? suppressedResonance * 0.25 : 0;
    efe = 0.40 * mismatch
      + 0.25 * sim
      + 0.20 * predictedSurprise
      + (guarded ? 0.15 * predictedSurprise : 0)
      - noveltyBonus;
  }
  efe = clamp01(efe, 0.5);

  const predictedUserState = b.action === 'silent'
    ? (impulseLive ? 'user continues unheard; tension persists' : 'quiet continues comfortably')
    : guarded
      ? 'user may read the remark as guarded or pointed'
      : 'user likely receives the remark warmly';

  return finalizeResult(b, {
    predictedSurprise,
    expectedFreeEnergy: efe,
    predictedUserState,
    rationale: `heuristic proxy — impulse=${impulse.score.toFixed(2)}/${impulse.threshold.toFixed(2)}, `
      + `repetition=${sim.toFixed(2)}, surprise=${predictedSurprise.toFixed(2)}, `
      + `stance=${guarded ? 'guarded' : 'open'}, suppressedResonance=${suppressedResonance.toFixed(2)}. `
      + 'Not a real rollout — a regularity prior.',
  }, 'heuristic');
}

let singleton: EpisodicFutureThinking | null = null;
export function getEpisodicFutureThinking(): EpisodicFutureThinking {
  if (!singleton) singleton = new EpisodicFutureThinking();
  return singleton;
}
