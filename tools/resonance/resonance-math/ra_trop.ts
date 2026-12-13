/**
 * RA-Trop: Tropical (Max-Plus) Semiring
 * For path costs, scheduling composition, critical-path reasoning
 *
 * Operations:
 * - ⊕ (add): max(a, b)
 * - ⊗ (multiply): a + b
 * - 0 = -Infinity
 * - 1 = 0
 */

/**
 * Tropical zero: -Infinity (identity for max)
 */
export const TROP_ZERO = -Infinity;

/**
 * Tropical one: 0 (identity for +)
 */
export const TROP_ONE = 0;

/**
 * Tropical addition (⊕): max
 */
export function tropAdd(a: number, b: number): number {
  return Math.max(a, b);
}

/**
 * Tropical multiplication (⊗): a + b
 */
export function tropMul(a: number, b: number): number {
  if (a === TROP_ZERO || b === TROP_ZERO) return TROP_ZERO;
  return a + b;
}

/**
 * Tropical matrix multiplication: C = A ⊗ B
 * C[i][j] = max_k (A[i][k] + B[k][j])
 */
export function tropMatMul(A: number[][], B: number[][]): number[][] {
  const m = A.length;
  const n = A[0]?.length ?? 0;
  const p = B[0]?.length ?? 0;

  if (n !== B.length) {
    throw new Error(`Matrix dimension mismatch: A is ${m}×${n}, B is ${B.length}×${p}`);
  }

  const C: number[][] = Array.from({ length: m }, () =>
    Array.from({ length: p }, () => TROP_ZERO)
  );

  for (let i = 0; i < m; i++) {
    for (let j = 0; j < p; j++) {
      let max = TROP_ZERO;
      for (let k = 0; k < n; k++) {
        const a = A[i][k];
        const b = B[k][j];
        if (a === TROP_ZERO || b === TROP_ZERO) continue;
        max = Math.max(max, a + b);
      }
      C[i][j] = max;
    }
  }

  return C;
}

/**
 * Tropical matrix power: A^k
 */
export function tropMatPow(A: number[][], k: number): number[][] {
  if (k < 0) throw new Error('Exponent must be non-negative');
  const n = A.length;
  if (n === 0) return [];

  // Identity matrix in tropical: 0 on diagonal, -Infinity elsewhere
  let result: number[][] = Array.from({ length: n }, (_, i) =>
    Array.from({ length: n }, (_, j) => i === j ? TROP_ONE : TROP_ZERO)
  );

  let base = A;
  let exp = k;

  while (exp > 0) {
    if (exp & 1) {
      result = tropMatMul(result, base);
    }
    base = tropMatMul(base, base);
    exp >>= 1;
  }

  return result;
}

/**
 * Critical path in a DAG using max-plus algebra.
 * Accepts EITHER:
 *   - adjacency matrix: number[][] where graph[u][v] = weight of edge u→v, or -Infinity if no edge
 *   - edge list: Array<[number, number, number]> where each tuple is [u, v, weight]
 *
 * Optional 2nd arg: numNodes (required for edge-list form, inferred for matrix form)
 * Optional 3rd arg: source = 0
 *
 * Returns { path, cost, distances, predecessors } where:
 * - path: number[] = reconstructed critical path from source to furthest reachable node
 * - cost: number = max weight of any path from source (TROP_ZERO if unreachable)
 * - distances[v] = max weight of any path from source to v
 * - predecessors[v] = previous node on a max-weight path (or -1)
 *
 * FIXED: distances[source] = TROP_ONE (0) instead of TROP_ZERO (-Infinity)
 * FIXED: explicit -Infinity guards in relaxation
 * FIXED: visited guard in path reconstruction to prevent infinite loops on positive cycles
 */
export function criticalPath(
  graph: number[][] | Array<[number, number, number]>,
  numNodes?: number,
  source: number = 0
): { path: number[]; cost: number; distances: number[]; predecessors: number[] } {
  if (graph.length === 0) {
    const emptyLen = Math.max(0, numNodes ?? 0);
    return {
      path: [],
      cost: TROP_ZERO,
      distances: Array(emptyLen).fill(TROP_ZERO),
      predecessors: Array(emptyLen).fill(-1),
    };
  }

  // Detect input form: edge list has tuple length 3 AND either non-square rows or explicit numNodes without non-finite node indices
  const hasNonFiniteNodeIdx = graph.some((row) => row.length === 3 && (!Number.isFinite(row[0]) || !Number.isFinite(row[1])));
  const allSquare = graph.every((row) => row.length === graph.length);
  const isEdgeList =
    Array.isArray(graph[0]) &&
    graph[0].length === 3 &&
    !hasNonFiniteNodeIdx &&
    (!allSquare || numNodes !== undefined);

  let adjMatrix: number[][];
  let n: number;

  if (isEdgeList) {
    const edges = graph as Array<[number, number, number]>;
    if (numNodes === undefined) {
      throw new Error('numNodes required when passing edge list');
    }
    n = numNodes;
    adjMatrix = Array.from({ length: n }, () =>
      Array.from({ length: n }, () => TROP_ZERO)
    );
    for (const [u, v, w] of edges) {
      if (u >= 0 && u < n && v >= 0 && v < n) {
        adjMatrix[u][v] = Math.max(adjMatrix[u][v], w);
      }
    }
  } else {
    adjMatrix = graph as number[][];
    n = adjMatrix.length;
    if (numNodes !== undefined && numNodes !== n) {
      throw new Error(`numNodes (${numNodes}) does not match matrix dimension (${n})`);
    }
  }

  const distances: number[] = Array(n).fill(TROP_ZERO);
  const predecessors: number[] = Array(n).fill(-1);

  if (n === 0 || source < 0 || source >= n) {
    return { path: [], cost: TROP_ZERO, distances, predecessors };
  }

  // Source starts at TROP_ONE (0), not TROP_ZERO (-Infinity)
  distances[source] = TROP_ONE;

  // Relax edges up to n - 1 times (Bellman-Ford for longest paths)
  for (let iter = 0; iter < n - 1; iter++) {
    let updated = false;
    for (let u = 0; u < n; u++) {
      if (distances[u] === TROP_ZERO) continue;
      for (let v = 0; v < n; v++) {
        const w = adjMatrix[u][v];
        if (w === TROP_ZERO) continue;
        // Explicit -Infinity guard
        const cand = distances[u] + w;
        if (cand > distances[v]) {
          distances[v] = cand;
          predecessors[v] = u;
          updated = true;
        }
      }
    }
    if (!updated) break;
  }

  // Find furthest reachable node from source (max distance)
  let target = source;
  let maxDist = TROP_ZERO;
  for (let v = 0; v < n; v++) {
    if (distances[v] > maxDist) {
      maxDist = distances[v];
      target = v;
    }
  }

  // Reconstruct path with visited cycle guard
  const path: number[] = [];
  let current = target;
  const visited = new Set<number>();

  while (current !== -1 && current !== source) {
    if (visited.has(current)) {
      // Cycle detected - break to prevent infinite loop
      break;
    }
    visited.add(current);
    path.push(current);
    current = predecessors[current];
  }

  if (current === source) {
    path.push(source);
  }

  path.reverse();

  return {
    path,
    cost: maxDist,
    distances,
    predecessors
  };
}

/**
 * Tropical shortest path (min-plus) using distance matrix.
 * distance[u][v] = weight of edge u→v, or Infinity if no edge.
 * Returns { path, cost, distances, predecessors } for shortest path from source.
 */
export function tropicalShortestPath(
  distance: number[][],
  source: number = 0
): { path: number[]; cost: number; distances: number[]; predecessors: number[] } {
  const n = distance.length;
  const INF = Infinity;

  const distances: number[] = Array(n).fill(INF);
  const predecessors: number[] = Array(n).fill(-1);

  distances[source] = 0;

  // Relax edges up to n - 1 times (Bellman-Ford for shortest paths)
  for (let iter = 0; iter < n - 1; iter++) {
    let updated = false;
    for (let u = 0; u < n; u++) {
      if (distances[u] === INF) continue;
      for (let v = 0; v < n; v++) {
        const w = distance[u][v];
        if (w === INF) continue;
        const cand = distances[u] + w;
        if (cand < distances[v]) {
          distances[v] = cand;
          predecessors[v] = u;
          updated = true;
        }
      }
    }
    if (!updated) break;
  }

  // Find closest reachable node (min distance, excluding source)
  let target = source;
  let minDist = INF;
  for (let v = 0; v < n; v++) {
    if (v !== source && distances[v] < minDist) {
      minDist = distances[v];
      target = v;
    }
  }

  // Reconstruct path with visited cycle guard
  const path: number[] = [];
  let current = target;
  const visited = new Set<number>();

  while (current !== -1 && current !== source) {
    if (visited.has(current)) {
      break;
    }
    visited.add(current);
    path.push(current);
    current = predecessors[current];
  }

  if (current === source) {
    path.push(source);
  }

  path.reverse();

  return {
    path,
    cost: minDist === INF ? TROP_ZERO : minDist,
    distances,
    predecessors
  };
}

/**
 * MaxPlusSemiring implementation for generic algorithms
 * - ⊕ = max
 * - ⊗ = +
 * - 0 = -Infinity
 * - 1 = 0
 */
export const MaxPlusSemiring = {
  zero: TROP_ZERO,
  one: TROP_ONE,
  add: tropAdd,
  mul: tropMul,
  equals: (a: number, b: number) => a === b,
} as const;

// Re-export kleeneStar from semiring.ts for convenience
export { kleeneStar } from './semiring';

// Re-export MaxPlusSemiring from semiring.ts for convenience
export { MaxPlusSemiring as SemiringMaxPlus } from './semiring';

// Alias for convenience
export const tropMatrixMul = tropMatMul;

// Re-export for convenience
export { tropAdd as add, tropMul as mul, TROP_ZERO as zero, TROP_ONE as one };