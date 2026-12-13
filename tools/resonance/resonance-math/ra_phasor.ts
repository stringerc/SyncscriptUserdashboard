/**
 * RA-Phasor: Complex Phasor Algebra
 * Coherent superposition for phase planning
 */

export interface Phasor {
  a: number;  // Amplitude (magnitude, >= 0)
  phi: number; // Phase (radians)
}

/**
 * Normalize phase to [-π, π]
 */
function normalizePhase(phi: number): number {
  let p = phi % (2 * Math.PI);
  if (p <= -Math.PI) p += 2 * Math.PI;
  if (p > Math.PI) p -= 2 * Math.PI;
  return p;
}

/**
 * Add two phasors (vector addition in complex plane)
 */
export function add(z1: Phasor, z2: Phasor): Phasor {
  const x1 = z1.a * Math.cos(z1.phi);
  const y1 = z1.a * Math.sin(z1.phi);
  const x2 = z2.a * Math.cos(z2.phi);
  const y2 = z2.a * Math.sin(z2.phi);

  const x = x1 + x2;
  const y = y1 + y2;

  return {
    a: Math.hypot(x, y),
    phi: Math.atan2(y, x)
  };
}

/**
 * Multiply two phasors (complex multiplication)
 * Magnitudes multiply, phases add
 */
export function mul(z1: Phasor, z2: Phasor): Phasor {
  return {
    a: z1.a * z2.a,
    phi: normalizePhase(z1.phi + z2.phi)
  };
}

/**
 * Scale a phasor by a real scalar.
 * FIXED: Preserves non-negative magnitude (a >= 0) by flipping phase by π when c < 0.
 * Normalizes phase to [-π, π].
 */
export function scalarMult(z: Phasor, c: number): Phasor {
  if (c >= 0) {
    return {
      a: z.a * c,
      phi: normalizePhase(z.phi)
    };
  } else {
    // c < 0: flip phase by π, magnitude becomes positive
    return {
      a: z.a * (-c),
      phi: normalizePhase(z.phi + Math.PI)
    };
  }
}

/**
 * Conjugate: negate phase
 */
export function conj(z: Phasor): Phasor {
  return {
    a: z.a,
    phi: normalizePhase(-z.phi)
  };
}

/**
 * Phase difference: z1 * conj(z2)
 */
export function phaseDiff(z1: Phasor, z2: Phasor): Phasor {
  return mul(z1, conj(z2));
}

/**
 * Create phasor from rectangular coordinates
 */
export function fromRect(x: number, y: number): Phasor {
  return {
    a: Math.hypot(x, y),
    phi: Math.atan2(y, x)
  };
}

/**
 * Create phasor from polar coordinates (magnitude, phase)
 * Ensures magnitude is non-negative
 */
export function fromPolar(a: number, phi: number): Phasor {
  if (a < 0) {
    return { a: -a, phi: normalizePhase(phi + Math.PI) };
  }
  return { a, phi: normalizePhase(phi) };
}

/**
 * Convert to rectangular coordinates
 */
export function toRect(z: Phasor): { x: number; y: number } {
  return {
    x: z.a * Math.cos(z.phi),
    y: z.a * Math.sin(z.phi)
  };
}

/**
 * Create phasor from complex number (real + imaginary)
 */
export function fromComplex(re: number, im: number): Phasor {
  return fromRect(re, im);
}

/**
 * Get real part
 */
export function real(z: Phasor): number {
  return z.a * Math.cos(z.phi);
}

/**
 * Get imaginary part
 */
export function imag(z: Phasor): number {
  return z.a * Math.sin(z.phi);
}

/**
 * Phase-only phasor (unit magnitude)
 */
export function phaseOnly(phi: number): Phasor {
  return { a: 1, phi: normalizePhase(phi) };
}

/**
 * Zero phasor
 */
export const ZERO: Phasor = { a: 0, phi: 0 };

/**
 * Unit phasor (1 + 0i)
 */
export const ONE: Phasor = { a: 1, phi: 0 };

/**
 * Check if two phasors are approximately equal
 */
export function equals(z1: Phasor, z2: Phasor, eps: number = 1e-12): boolean {
  return Math.abs(z1.a - z2.a) < eps &&
         Math.abs(normalizePhase(z1.phi - z2.phi)) < eps;
}

/**
 * Phasor array sum (coherent superposition)
 */
export function sum(phasors: Phasor[]): Phasor {
  let x = 0, y = 0;
  for (const z of phasors) {
    x += z.a * Math.cos(z.phi);
    y += z.a * Math.sin(z.phi);
  }
  return { a: Math.hypot(x, y), phi: Math.atan2(y, x) };
}

/**
 * Phasor array weighted sum
 */
export function weightedSum(phasors: Phasor[], weights: number[]): Phasor {
  if (phasors.length !== weights.length) {
    throw new Error('Phasors and weights length mismatch');
  }
  let x = 0, y = 0;
  for (let i = 0; i < phasors.length; i++) {
    const w = weights[i];
    x += w * phasors[i].a * Math.cos(phasors[i].phi);
    y += w * phasors[i].a * Math.sin(phasors[i].phi);
  }
  return { a: Math.hypot(x, y), phi: Math.atan2(y, x) };
}

// ============================================================================
// Legacy exports (restored for backward compatibility)
// ============================================================================

/**
 * Subtract two phasors: z1 - z2 = z1 + (-1) * z2
 */
export function subtract(z1: Phasor, z2: Phasor): Phasor {
  return add(z1, scalarMult(z2, -1));
}

/**
 * Legacy alias for conjugate
 */
export const conjugate = conj;

/**
 * Legacy alias: magnitude(z) => z.a
 */
export function magnitude(z: Phasor): number {
  return z.a;
}

/**
 * Legacy alias: phase(z) => z.phi
 */
export function phase(z: Phasor): number {
  return z.phi;
}

/**
 * Check if two phasors are phase-aligned within threshold (radians)
 */
export function isAligned(z1: Phasor, z2: Phasor, threshold: number = 0.1): boolean {
  const diff = Math.abs(normalizePhase(z1.phi - z2.phi));
  return diff < threshold || diff > 2 * Math.PI - threshold;
}

/**
 * Legacy zero factory
 */
export const zero = () => ZERO;