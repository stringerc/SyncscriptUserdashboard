/**
 * Flux routing — the slime-mold import (Physarum polycephalum).
 *
 * Physarum solves networks with no brain: flux through a tube thickens
 * it, unused tubes decay. The Cortex analog: every (task-kind → agent)
 * dispatch is flux through an edge. Proven pairings thicken (higher
 * routing weight), failures thin them, and edges decay passively when
 * no flux passes — exactly the local-rule reinforcement that grew the
 * Tokyo rail network.
 *
 * This is STRUCTURAL learning, distinct from the bandit layer
 * (learning.ts): the bandit picks generation parameters per agent;
 * flux records which AGENT a kind of work actually flows through well.
 *
 * Honesty contract:
 *   - Edges start at neutral 0.5 with zero updates — no learned
 *     preference means callers fall back to their explicit choice.
 *   - Weights are EMA of observed outcomes + passive decay; they are
 *     statistics, not authority. Flux never overrides an explicit
 *     agentId — 'auto' routing is opt-in per plan item.
 *   - Written ONLY by the learning layer on task transitions — agents
 *     cannot forge their own tubes. Persisted to
 *     .cortex-runtime/agent-flux.json, inspectable like agent-plans.
 */

import fs from 'node:fs';
import path from 'node:path';

const STATE_DIR = process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime');
const FLUX_PATH = path.join(STATE_DIR, 'agent-flux.json');
/** Passive decay time constant — tubes shrink without flux (~7 days). */
const TAU_MS = 7 * 24 * 3600_000;
/** EMA rate — how fast observed outcomes move the weight. */
const ALPHA = 0.3;
const NEUTRAL = 0.5;
const MAX_EDGES = 500;

export interface FluxEdge {
  kind: string;
  agentId: string;
  /** Routing weight in [0,1]. 0.5 = no evidence either way. */
  w: number;
  updates: number;
  successes: number;
  failures: number;
  rewardSum: number;
  lastTs: number;
}

/** kind → agentId → edge. Nested so arbitrary kind/agent strings are safe. */
type FluxStore = Record<string, Record<string, FluxEdge>>;

let store: FluxStore | null = null;

function load(): FluxStore {
  if (store) return store;
  try {
    const j = JSON.parse(fs.readFileSync(FLUX_PATH, 'utf8'));
    store = j && typeof j === 'object' ? j : {};
  } catch { store = {}; }
  return store!;
}

function save(): void {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const s = load();
    // Bound the map: evict stalest edges past cap, then drop empty kinds.
    const flat = fluxMap();
    if (flat.length > MAX_EDGES) {
      const keep = new Map<string, Set<string>>();
      for (const e of flat.slice(0, MAX_EDGES)) {
        (keep.get(e.kind) || keep.set(e.kind, new Set()).get(e.kind)!).add(e.agentId);
      }
      for (const [kind, agents] of Object.entries(s)) {
        const allowed = keep.get(kind);
        for (const agentId of Object.keys(agents)) {
          if (!allowed?.has(agentId)) delete agents[agentId];
        }
        if (!Object.keys(agents).length) delete s[kind];
      }
    }
    const tmp = FLUX_PATH + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(s));
    fs.renameSync(tmp, FLUX_PATH);
  } catch { /* flux is advisory — never break the runtime */ }
}

/** Passive decay: weight relaxes toward 0 (tube shrinks) as time since
 *  last flux grows — Physarum's unused-path atrophy. Lazy on access. */
function decayed(e: FluxEdge, now: number): FluxEdge {
  const dt = Math.max(0, now - e.lastTs);
  if (dt <= 0) return e;
  const factor = Math.exp(-dt / TAU_MS);
  const w = NEUTRAL + (e.w - NEUTRAL) * factor;
  return { ...e, w, lastTs: now };
}

/**
 * Record a task outcome as flux through the (kind → agent) edge.
 * reward follows the bandit convention: completed=1, partial≈0.5,
 * failed=0. Successes thicken toward 1, failures thin toward 0;
 * both move the EMA by ALPHA.
 */
export function recordFluxOutcome(kind: string, agentId: string, reward: number): void {
  try {
    const now = Date.now();
    const s = load();
    const agents = (s[kind] ||= {});
    const e = decayed(agents[agentId] || {
      kind, agentId, w: NEUTRAL, updates: 0,
      successes: 0, failures: 0, rewardSum: 0, lastTs: now,
    }, now);
    const r = Math.max(0, Math.min(1, reward));
    e.w = Math.max(0, Math.min(1, e.w + ALPHA * (r - e.w)));
    e.updates += 1;
    e.rewardSum += r;
    if (r >= 0.5) e.successes += 1; else e.failures += 1;
    e.lastTs = now;
    agents[agentId] = e;
    save();
  } catch { /* flux is advisory — never break the runtime */ }
}

/**
 * Rank candidate agents for a kind by learned flux. Edges with zero
 * updates score NEUTRAL — cold start is honest, not invented.
 * Returns [] when no candidate has any recorded flux (caller falls
 * back to its explicit default).
 */
export function fluxRank(kind: string, candidates: string[]): Array<{ agentId: string; weight: number; updates: number; successRate: number | null }> {
  const now = Date.now();
  const agents = load()[kind] || {};
  const out = candidates.map((agentId) => {
    const e = agents[agentId];
    const d = e ? decayed(e, now) : null;
    return {
      agentId,
      weight: d ? d.w : NEUTRAL,
      updates: d ? d.updates : 0,
      successRate: d && d.updates > 0 ? d.successes / d.updates : null,
    };
  });
  const anyLearned = out.some((r) => r.updates > 0);
  return anyLearned ? out.sort((a, b) => b.weight - a.weight) : [];
}

/** Pick the best agent for a kind, or null when nothing is learned —
 *  callers MUST fall back to their explicit default on null. */
export function fluxPick(kind: string, candidates: string[]): string | null {
  const ranked = fluxRank(kind, candidates);
  if (!ranked.length) return null;
  return ranked[0].agentId;
}

/** Full map for observability — every recorded edge, decayed. */
export function fluxMap(): FluxEdge[] {
  const now = Date.now();
  const s = load();
  const out: FluxEdge[] = [];
  for (const [kind, agents] of Object.entries(s)) {
    for (const e of Object.values(agents)) out.push(decayed(e, now));
  }
  return out.sort((a, b) => b.updates - a.updates || b.w - a.w);
}
