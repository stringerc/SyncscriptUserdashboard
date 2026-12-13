/**
 * Resonance Calculus (RC)
 * Max-Plus/Min-Plus forecaster for backlog and delay bounds
 * See: Le Boudec/Van Bemten "Applied Queueing Theory"
 */

export interface ArrivalServiceCurves {
  arrival: number[];  // Arrival count per time window
  service: number[];  // Service completion count per time window
}

export interface CalculusDecision {
  action: 'hedge' | 'defer' | 'execute';
  reason: string;
  boundMs: number;
  backlog: number;
}

/**
 * Max-Plus convolution operator (⊗)
 * α ⊗ β(t) = max{α(s) + β(t-s) : s ∈ [0,t]}
 * TROP_ZERO = -Infinity for undefined/missing values
 */
export function maxPlusConvolve(alpha: number[], beta: number[]): number[] {
  const result: number[] = [];
  const TROP_ZERO = -Infinity;
  const n = alpha.length + beta.length - 1;
  
  for (let t = 0; t < n; t++) {
    let max = TROP_ZERO;
    
    for (let s = 0; s <= t; s++) {
      const a = alpha[s];
      const b = beta[t - s];
      if (a === undefined || b === undefined) continue;
      const cand = a + b;
      if (cand > max) max = cand;
    }
    
    result.push(max);
  }
  
  return result;
}

/**
 * Min-Plus deconvolution operator (⊘)
 * (α ⊘ β)(t) = sup_{u >= 0} { α(t + u) - β(u) }
 */
export function minPlusDeconvolve(alpha: number[], beta: number[]): number[] {
  const result: number[] = [];
  
  for (let t = 0; t < alpha.length; t++) {
    let max = -Infinity;
    const maxU = Math.min(beta.length - 1, alpha.length - 1 - t);
    
    for (let u = 0; u <= maxU; u++) {
      const alphaVal = alpha[t + u] ?? 0;
      const betaVal = beta[u] ?? 0;
      max = Math.max(max, alphaVal - betaVal);
    }
    
    result.push(max === -Infinity ? 0 : max);
  }
  
  return result;
}

/**
 * Compute backlog bound from arrival and service curves
 */
export function backlogBound(
  arrivalWindow: number[],
  serviceWindow: number[]
): number {
  let max = -Infinity;
  const n = Math.max(arrivalWindow.length, serviceWindow.length);
  
  for (let t = 0; t < n; t++) {
    const arrival = arrivalWindow[t] ?? 0;
    const service = serviceWindow[t] ?? 0;
    const diff = arrival - service;
    max = Math.max(max, diff);
  }
  
  return Math.max(0, max);
}

/**
 * Estimate delay bound from curves using horizontal deviation
 */
export function delayBound(
  arrivalWindow: number[],
  serviceWindow: number[],
  timeWindowMs: number
): number {
  const n = Math.max(arrivalWindow.length, serviceWindow.length);
  if (n === 0) return 0;
  const binMs = timeWindowMs / n;
  
  // Compute cumulative curves
  const A: number[] = [];
  const B: number[] = [];
  let sumA = 0;
  let sumB = 0;
  
  for (let t = 0; t < n; t++) {
    sumA += arrivalWindow[t] ?? 0;
    sumB += serviceWindow[t] ?? 0;
    A.push(sumA);
    B.push(sumB);
  }
  
  const totalArrivals = A[n - 1];
  const totalService = B[n - 1];
  
  if (totalArrivals <= 0) {
    return 0;
  }
  if (totalArrivals > 0 && totalService <= 0) {
    return Infinity;
  }
  
  let maxDelayMs = 0;
  const avgServicePerBin = totalService / n;
  
  for (let t = 0; t < n; t++) {
    const aT = A[t];
    
    // Find smallest tau >= 0 where B[t + tau] >= A[t]
    let tau = 0;
    while (t + tau < n && B[t + tau] < aT) {
      tau++;
    }
    
    if (t + tau < n) {
      // Found within bounds
      maxDelayMs = Math.max(maxDelayMs, tau * binMs);
    } else {
      // A[t] > B[n - 1], approximate remaining shift
      const remaining = aT - B[n - 1];
      const extraBins = avgServicePerBin > 0 ? remaining / avgServicePerBin : Infinity;
      const totalBins = (n - 1 - t) + extraBins;
      maxDelayMs = Math.max(maxDelayMs, totalBins * binMs);
    }
  }
  
  return Math.max(0, maxDelayMs);
}

/**
 * Resonance Calculus Decision Engine
 */
export class ResonanceCalculus {
  private arrivals: number[] = [];
  private completions: number[] = [];
  private windowSize = 1000; // 1 second window
  private maxSamples = 1000;

  /**
   * Record arrival
   */
  recordArrival(): void {
    this.arrivals.push(Date.now());
    this.trim();
  }

  /**
   * Record completion
   */
  recordCompletion(): void {
    this.completions.push(Date.now());
    this.trim();
  }

  /**
   * Get sliding window counts
   */
  private slidingWindow(windowMs: number, timestamps: number[]): number[] {
    const now = Date.now();
    const cutoff = now - windowMs;
    
    const inWindow = timestamps.filter((ts) => ts >= cutoff);
    
    // Bin into time windows
    const bins: number[] = [];
    const numBins = 10;
    const binSize = windowMs / numBins;
    
    for (let i = 0; i < numBins; i++) {
      const binStart = cutoff + i * binSize;
      const binEnd = cutoff + (i + 1) * binSize;
      
      const count = inWindow.filter((ts) => ts >= binStart && ts < binEnd).length;
      bins.push(count);
    }
    
    return bins;
  }

  /**
   * Make decision based on backlog bounds
   */
  decide(deferBudgetMs: number, hedgeThresholdMs = 100): CalculusDecision {
    const arrivalWindow = this.slidingWindow(this.windowSize, this.arrivals);
    const serviceWindow = this.slidingWindow(this.windowSize, this.completions);
    
    const backlog = backlogBound(arrivalWindow, serviceWindow);
    const delayMs = delayBound(arrivalWindow, serviceWindow, this.windowSize);
    
    if (delayMs > hedgeThresholdMs) {
      return {
        action: 'hedge',
        reason: `High backlog bound ${delayMs.toFixed(1)}ms > ${hedgeThresholdMs}ms`,
        boundMs: delayMs,
        backlog,
      };
    }
    
    if (delayMs > deferBudgetMs / 2) {
      return {
        action: 'defer',
        reason: `Backlog ${delayMs.toFixed(1)}ms allows safe deferral within ${deferBudgetMs}ms`,
        boundMs: delayMs,
        backlog,
      };
    }
    
    return {
      action: 'execute',
      reason: 'Normal backlog',
      boundMs: delayMs,
      backlog,
    };
  }

  /**
   * Get current curves for analysis
   */
  getCurves(): ArrivalServiceCurves {
    return {
      arrival: this.slidingWindow(this.windowSize, this.arrivals),
      service: this.slidingWindow(this.windowSize, this.completions),
    };
  }

  /**
   * Trim old samples
   */
  private trim(): void {
    if (this.arrivals.length > this.maxSamples) {
      this.arrivals = this.arrivals.slice(-this.maxSamples);
    }
    if (this.completions.length > this.maxSamples) {
      this.completions = this.completions.slice(-this.maxSamples);
    }
  }

  /**
   * Reset state
   */
  reset(): void {
    this.arrivals = [];
    this.completions = [];
  }
}


