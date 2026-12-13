/**
 * Resonance Algebra: Unified Semiring Interface
 * 
 * A semiring (S, ⊕, ⊗, 0, 1) is an algebraic structure with:
 * - (S, ⊕, 0) is a commutative monoid (addition)
 * - (S, ⊗, 1) is a monoid (multiplication)
 * - ⊗ distributes over ⊕
 * - 0 is absorbing for ⊗: 0 ⊗ a = a ⊗ 0 = 0
 * 
 * This module provides the generic Semiring<A> interface and concrete
 * implementations for Max-Plus, Min-Plus, Log, and Viterbi semirings.
 * It also provides generic algorithms: matrix multiplication and
 * Kleene star (Floyd-Warshall closure).
 */

export interface Semiring<A> {
  /** Additive identity (zero) */
  readonly zero: A;
  /** Multiplicative identity (one) */
  readonly one: A;
  /** Addition (⊕) - commutative, associative */
  add(a: A, b: A): A;
  /** Multiplication (⊗) - associative, distributes over add */
  mul(a: A, b: A): A;
  /** Equality check for elements */
  equals(a: A, b: A): boolean;
}

/**
 * Generic matrix multiplication over any semiring.
 * C[i][j] = ⊕_k (A[i][k] ⊗ B[k][j])
 * 
 * @param A - m × n matrix
 * @param B - n × p matrix
 * @param semiring - Semiring instance defining operations
 * @returns m × p matrix
 */
export function matrixMul<A>(A: A[][], B: A[][], semiring: Semiring<A>): A[][] {
  const m = A.length;
  const n = A[0]?.length ?? 0;
  const p = B[0]?.length ?? 0;
  
  if (n !== B.length) {
    throw new Error(`Matrix dimension mismatch: A is ${m}×${n}, B is ${B.length}×${p}`);
  }
  
  const result: A[][] = Array.from({ length: m }, () => 
    Array.from({ length: p }, () => semiring.zero)
  );
  
  for (let i = 0; i < m; i++) {
    for (let j = 0; j < p; j++) {
      let sum = semiring.zero;
      for (let k = 0; k < n; k++) {
        const prod = semiring.mul(A[i][k], B[k][j]);
        sum = semiring.add(sum, prod);
      }
      result[i][j] = sum;
    }
  }
  
  return result;
}

/**
 * Kleene star (Floyd-Warshall closure) over a semiring.
 * Computes A* = I ⊕ A ⊕ A² ⊕ A³ ⊕ ... 
 * For path problems, this gives the closure of all path weights.
 * 
 * Uses Floyd-Warshall algorithm: O(n³)
 * 
 * @param W - n × n weight matrix (W[i][j] = weight of edge i→j, zero = no edge)
 * @param semiring - Semiring instance
 * @returns n × n closure matrix where result[i][j] = ⊕ over all paths i→j
 */
export function kleeneStar<A>(W: A[][], semiring: Semiring<A>): A[][] {
  const n = W.length;
  if (n === 0) return [];
  
  // Initialize: D = W with diagonal = one (identity paths)
  const D: A[][] = Array.from({ length: n }, (_, i) =>
    Array.from({ length: n }, (_, j) =>
      i === j ? semiring.one : W[i][j]
    )
  );
  
  // Floyd-Warshall: D[i][j] = D[i][j] ⊕ (D[i][k] ⊗ D[k][j])
  for (let k = 0; k < n; k++) {
    for (let i = 0; i < n; i++) {
      const Dik = D[i][k];
      if (semiring.equals(Dik, semiring.zero)) continue;
      for (let j = 0; j < n; j++) {
        const Dkj = D[k][j];
        if (semiring.equals(Dkj, semiring.zero)) continue;
        const path = semiring.mul(Dik, Dkj);
        D[i][j] = semiring.add(D[i][j], path);
      }
    }
  }
  
  return D;
}

/**
 * Max-Plus Semiring (Tropical)
 * - ⊕ = max
 * - ⊗ = +
 * - 0 = -Infinity
 * - 1 = 0
 * Used for: longest paths, critical path analysis, scheduling
 */
export const MaxPlusSemiring: Semiring<number> = {
  zero: -Infinity,
  one: 0,
  add: (a, b) => Math.max(a, b),
  mul: (a, b) => {
    if (a === -Infinity || b === -Infinity) return -Infinity;
    return a + b;
  },
  equals: (a, b) => a === b,
};

/**
 * Min-Plus Semiring
 * - ⊕ = min
 * - ⊗ = +
 * - 0 = +Infinity
 * - 1 = 0
 * Used for: shortest paths, min-plus convolution, network calculus
 */
export const MinPlusSemiring: Semiring<number> = {
  zero: Infinity,
  one: 0,
  add: (a, b) => Math.min(a, b),
  mul: (a, b) => {
    if (a === Infinity || b === Infinity) return Infinity;
    return a + b;
  },
  equals: (a, b) => a === b,
};

/**
 * Log Semiring (Log-Sum-Exp)
 * - ⊕ = logAddExp (log-sum-exp)
 * - ⊗ = +
 * - 0 = -Infinity (log(0))
 * - 1 = 0 (log(1))
 * Used for: probabilistic computations, HMM forward algorithm
 */
export const LogSemiring: Semiring<number> = {
  zero: -Infinity,
  one: 0,
  add: (a, b) => {
    if (a === -Infinity) return b;
    if (b === -Infinity) return a;
    const max = Math.max(a, b);
    return max + Math.log(Math.exp(a - max) + Math.exp(b - max));
  },
  mul: (a, b) => {
    if (a === -Infinity || b === -Infinity) return -Infinity;
    return a + b;
  },
  equals: (a, b) => a === b,
};

/**
 * Viterbi Semiring (Max-Product)
 * - ⊕ = max
 * - ⊗ = *
 * - 0 = 0
 * - 1 = 1
 * Used for: Viterbi algorithm (most probable path), max-product inference
 */
export const ViterbiSemiring: Semiring<number> = {
  zero: 0,
  one: 1,
  add: (a, b) => Math.max(a, b),
  mul: (a, b) => a * b,
  equals: (a, b) => a === b,
};

/**
 * Boolean Semiring
 * - ⊕ = OR
 * - ⊗ = AND
 * - 0 = false
 * - 1 = true
 * Used for: reachability, transitive closure
 */
export const BooleanSemiring: Semiring<boolean> = {
  zero: false,
  one: true,
  add: (a, b) => a || b,
  mul: (a, b) => a && b,
  equals: (a, b) => a === b,
};