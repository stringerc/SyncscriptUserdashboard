/**
 * RA-Log: Log-Domain Semiring
 * For probabilistic accumulation in predictors
 * 
 * Operations:
 * - ⊗ (multiply): a + b (log-domain addition)
 * - ⊕ (add): log-sum-exp(a, b) or max(a, b) for Viterbi
 */

/**
 * Log-domain zero: log(0) = -Infinity
 */
export const LOG_ZERO = -Infinity;

/**
 * Log-domain one: log(1) = 0
 */
export const LOG_ONE = 0;

/**
 * Log-sum-exp: log(exp(a) + exp(b)) computed stably.
 * Handles -Infinity correctly: logAddExp(-Infinity, x) = x
 */
export function logAddExp(a: number, b: number): number {
  if (a === LOG_ZERO) return b;
  if (b === LOG_ZERO) return a;
  const max = Math.max(a, b);
  return max + Math.log(Math.exp(a - max) + Math.exp(b - max));
}

/**
 * Log-domain subtraction: log(exp(a) - exp(b)) for a > b.
 * Returns LOG_ZERO if a <= b (result would be <= 0).
 */
export function logSubExp(a: number, b: number): number {
  if (a <= b) return LOG_ZERO;
  if (b === LOG_ZERO) return a;
  return a + Math.log(1 - Math.exp(b - a));
}

/**
 * Log-domain multiplication: log(exp(a) * exp(b)) = a + b
 * Zero-absorption: if either operand is LOG_ZERO (-Infinity), result is LOG_ZERO
 */
export function logMul(a: number, b: number): number {
  if (a === LOG_ZERO || b === LOG_ZERO) return LOG_ZERO;
  return a + b;
}

/**
 * Log-domain division: log(exp(a) / exp(b)) = a - b
 */
export function logDiv(a: number, b: number): number {
  return a - b;
}

/**
 * Log-domain exponentiation: log(exp(a)^b) = a * b
 */
export function logPow(a: number, b: number): number {
  return a * b;
}

/**
 * Convert probability to log-domain
 */
export function toLog(p: number): number {
  if (p <= 0) return LOG_ZERO;
  return Math.log(p);
}

/**
 * Convert log-domain to probability
 */
export function fromLog(lp: number): number {
  if (lp === LOG_ZERO) return 0;
  return Math.exp(lp);
}

/**
 * Normalize log-probabilities so they sum to 1 (in linear space).
 * Returns log-domain normalized values.
 */
export function logNormalize(logProbs: number[]): number[] {
  if (logProbs.length === 0) return [];
  
  // Find max for numerical stability
  let max = LOG_ZERO;
  for (const lp of logProbs) {
    if (lp > max) max = lp;
  }
  
  if (max === LOG_ZERO) {
    // All -Infinity, return uniform
    const uniform = Math.log(1 / logProbs.length);
    return logProbs.map(() => uniform);
  }
  
  // Compute log-sum-exp
  let sumExp = 0;
  for (const lp of logProbs) {
    sumExp += Math.exp(lp - max);
  }
  const logSum = max + Math.log(sumExp);
  
  // Normalize
  return logProbs.map(lp => lp - logSum);
}

/**
 * Log-domain blend: log(w1 * exp(a) + w2 * exp(b)) where w1 + w2 = 1
 * Handles edge cases: w1=0, w2=0, w1=1, w2=1
 */
export function logBlend(a: number, b: number, w1: number, w2: number = 1 - w1): number {
  // Guard edge cases for weights
  if (w1 <= 0) return b;
  if (w2 <= 0) return a;
  if (w1 >= 1) return a;
  if (w2 >= 1) return b;
  
  const logW1 = Math.log(w1);
  const logW2 = Math.log(w2);
  
  return logAddExp(a + logW1, b + logW2);
}

/**
 * Log-domain softmax: log(softmax(x))_i = x_i - logSumExp(x)
 */
export function logSoftmax(logits: number[]): number[] {
  if (logits.length === 0) return [];
  
  let max = LOG_ZERO;
  for (const x of logits) {
    if (x > max) max = x;
  }
  
  if (max === LOG_ZERO) {
    const uniform = Math.log(1 / logits.length);
    return logits.map(() => uniform);
  }
  
  let sumExp = 0;
  for (const x of logits) {
    sumExp += Math.exp(x - max);
  }
  const logSum = max + Math.log(sumExp);
  
  return logits.map(x => x - logSum);
}

/**
 * Log-domain cumulative sum (log of cumulative sum of exp)
 * Useful for prefix sums in log space
 */
export function logCumSum(logVals: number[]): number[] {
  const result: number[] = [];
  let running = LOG_ZERO;
  
  for (const v of logVals) {
    running = logAddExp(running, v);
    result.push(running);
  }
  
  return result;
}

/**
 * LogSemiring implementation for generic algorithms
 * - ⊕ = logAddExp
 * - ⊗ = +
 * - 0 = -Infinity
 * - 1 = 0
 */
// Canonical implementation lives in semiring.ts
export { LogSemiring } from './semiring';

// Re-export for convenience
export { logAddExp as add, logMul as mul, LOG_ZERO as zero, LOG_ONE as one };

// Legacy aliases for backward compatibility
export const logMax = (a: number, b: number) => Math.max(a, b);
export function logSum(values: number[]): number { return values.reduce(logAddExp, LOG_ZERO); }
export const toLogDomain = toLog;
export const fromLogDomain = fromLog;