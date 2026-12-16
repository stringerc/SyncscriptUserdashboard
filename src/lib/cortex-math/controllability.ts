/**
 * controllability — can she STEER the fleet, not just watch it?
 *
 * Linearize the Kuramoto consensus dynamics around phase-lock:
 *   δθ̇ = −L δθ + B u
 * where L is the fleet dependency Laplacian (same graph as
 * spectral-gap) and B selects which service receives a control input
 * (delay injection, throttle, restart — the resonance controller's
 * one-directional actuator).
 *
 * For each candidate single-node actuator v, the infinite-horizon
 * controllability Gramian on the STABLE disagreement subspace is
 *   W_v = Q diag-modified Qᵀ,  W_ij = Σ_{k,l} Q_ik Q_jl Q_vi Q_vl / (λ_k + λ_l)
 * computed in the eigenbasis of L. The zero eigenvalue (consensus
 * mode) is excluded — she cannot steer the fleet's mean phase, only
 * its disagreement, which is exactly what coherence R measures.
 *
 * Report per node: gramianTrace (control authority — higher = more
 * steering power per unit energy) and minEigen (worst-case steering
 * direction). bestActuator = argmax trace. Honest caveat: the graph
 * encodes known couplings, not measured traffic; Gramian is a
 * structural upper bound on controllability.
 */

import { jacobiEigen, type FleetEdge } from './spectral-gap';

export interface ControllabilityReport {
  nodes: number;
  edges: number;
  /** Per-node control authority (Gramian trace on disagreement subspace). */
  actuators: Array<{ node: string; gramianTrace: number; minEigen: number | null }>;
  /** Highest-leverage single service to actuate (null when top tier ties). */
  bestActuator: string | null;
  /** Equivalent-best actuators when the graph symmetry ties them. */
  topTier?: string[];
  /** Lowest-leverage actuator — often the hub (symmetric input can't
   *  create disagreement). */
  worstActuator: string | null;
  /** How many nodes are meaningfully controllable (trace > 1% of max). */
  controllableNodes: number;
  note: string;
}

const EIGEN_EPS = 1e-9;

export function fleetControllability(nodes: string[], edges: FleetEdge[]): ControllabilityReport {
  const names = [...new Set(nodes)];
  const n = names.length;
  if (n < 3) {
    return { nodes: n, edges: edges.length, actuators: [], bestActuator: null, worstActuator: null, controllableNodes: 0, note: 'fewer than 3 nodes' };
  }
  const idx = new Map(names.map((s, i) => [s, i]));
  const L = Array.from({ length: n }, () => Array(n).fill(0));
  for (const e of edges) {
    const i = idx.get(e.a), j = idx.get(e.b);
    if (i === undefined || j === undefined || i === j) continue;
    const w = e.weight ?? 1;
    L[i][j] -= w; L[j][i] -= w;
    L[i][i] += w; L[j][j] += w;
  }
  // Dynamics δθ̇ = −Lδθ: stable modes have λ_k > 0 (L is PSD, λ_1 = 0).
  const { values, vectors } = jacobiEigen(L);
  // vectors[k][i]?? — jacobiEigen returns vectors as columns: vectors[row][col]
  // where col = eigenvector index. Check: vectors = idx.map(i => Array(n, (_,k)=>v[k][i]))
  // → vectors[eigIdx][nodeIdx]. Confirmed by spectral-gap usage f=vectors[1].
  const Q = vectors; // Q[k][i] = component i of eigenvector k
  const stable = values.map((v, k) => ({ v, k })).filter((x) => x.v > EIGEN_EPS);

  const actuators = names.map((node, vi) => {
    // W restricted to stable subspace, in eigenbasis:
    // M_kl = Q[k][vi]*Q[l][vi] / (λ_k + λ_l); W = Q_stableᵀ M Q_stable
    // trace(W) = Σ_i Σ_{k,l stable} Q[k][i] M_kl Q[l][i]
    //         = Σ_{k,l} M_kl * (Σ_i Q[k][i] Q[l][i]) = Σ_{k,l} M_kl δ_kl = Σ_k M_kk
    // (eigenvectors orthonormal → trace collapses beautifully)
    let trace = 0;
    let minEig = Infinity;
    // For minEigen we'd need full W; approximate via diagonal dominance:
    // compute full W on stable subspace (n_stable ≤ n ≤ ~30 — cheap).
    const m = stable.length;
    const W = Array.from({ length: m }, () => Array(m).fill(0));
    for (let a = 0; a < m; a++) {
      for (let b = 0; b < m; b++) {
        const ka = stable[a].k, kb = stable[b].k;
        W[a][b] = (Q[ka][vi] * Q[kb][vi]) / (values[ka] + values[kb]);
      }
      trace += W[a][a];
    }
    // Smallest eigenvalue of W via Jacobi (W is symmetric PSD on subspace).
    if (m >= 2) {
      const { values: wv } = jacobiEigen(W);
      minEig = Math.max(0, wv[0]);
    } else {
      minEig = W[0]?.[0] ?? 0;
    }
    return { node, gramianTrace: trace, minEigen: minEig === Infinity ? null : minEig };
  });
  actuators.sort((a, b) => b.gramianTrace - a.gramianTrace);
  const maxTrace = actuators[0]?.gramianTrace ?? 0;
  // Symmetric graphs tie exactly — report the top TIER honestly rather
  // than crowning an arbitrary winner.
  const topTier = actuators.filter((a) => a.gramianTrace >= maxTrace * 0.999).map((a) => a.node);
  const uniqueBest = topTier.length === 1 ? topTier[0] : null;
  return {
    nodes: n,
    edges: edges.length,
    actuators: actuators.slice(0, 12),
    bestActuator: uniqueBest,
    topTier: topTier.length > 1 ? topTier : undefined,
    worstActuator: actuators[actuators.length - 1]?.node ?? null,
    controllableNodes: actuators.filter((a) => a.gramianTrace > maxTrace * 0.01).length,
    note: 'Linearized Kuramoto consensus on the known-coupling graph. Gramian on the disagreement subspace (consensus mode unsteerable by design). Structural upper bound — edges are known couplings, not measured traffic.',
  };
}
