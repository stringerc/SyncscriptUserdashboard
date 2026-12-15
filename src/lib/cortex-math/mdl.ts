/**
 * mdl.ts — L6: Minimum Description Length skill induction
 * (Rissanen; Vitányi & Li normalization).
 *
 * A skill is a compressed explanation of experience: the best skill
 * for a set of task outcomes is the one minimizing
 *   L(skill) + L(data | skill)
 * We approximate with Normalized Compression Distance (NCD) using
 * zlib — real compression, not a heuristic score:
 *   NCD(x,y) = (C(xy) - min(C(x),C(y))) / max(C(x),C(y))
 *   ∈ [0,1]; 0 = identical structure, 1 = unrelated.
 *
 * Applications: cluster task-archive outcomes by NCD to discover
 * reusable skill patterns; score candidate skills by how well they
 * compress the traces they claim to explain — "she learned X" becomes
 * a measurable bit reduction, not a narrative.
 */
import zlib from 'node:zlib';

const IS_NODE = typeof process !== 'undefined' && !!process?.versions?.node;

/** zlib-deflate size in bytes — the compressor. */
export function compressedSize(s: string): number {
  if (!IS_NODE) return s.length; // browser fallback: uncompressed length
  return zlib.deflateSync(Buffer.from(s, 'utf8')).length;
}

function C(s: string): number {
  return compressedSize(s);
}

/** Normalized Compression Distance between two strings. */
export function ncd(a: string, b: string): number {
  const ca = C(a), cb = C(b), cab = C(a + '\n' + b);
  const denom = Math.max(ca, cb, 1);
  return Math.min(1, Math.max(0, (cab - Math.min(ca, cb)) / denom));
}

/** MDL score of a candidate "skill" (a textual rule/pattern) against
 *  the set of task outcomes it claims to explain: total compressed
 *  size of outcomes given the skill vs without it.
 *  Returns bits saved — positive = the skill compresses experience. */
export function mdlBitsSaved(skillText: string, outcomes: string[]): number {
  if (!outcomes.length) return 0;
  const joined = outcomes.join('\n---\n');
  const without = C(joined);
  // Ideal-case: outcomes minus what the skill already explains.
  // Approximation: compress skill+outcomes vs outcomes alone.
  const withSkill = C(skillText + '\n' + joined);
  return (without - withSkill) / Math.LN2; // bytes→bits
}

/** Cluster outcomes by NCD similarity — greedy leader clustering.
 *  Returns clusters of indices; threshold ~0.5-0.7 typical. */
export function clusterByNCD(
  items: string[],
  threshold = 0.6,
  maxComparisons = 400,
): number[][] {
  const n = items.length;
  const clusters: number[][] = [];
  const assigned = new Array(n).fill(false);
  let comparisons = 0;
  for (let i = 0; i < n; i++) {
    if (assigned[i]) continue;
    const cluster = [i];
    assigned[i] = true;
    for (let j = i + 1; j < n && comparisons < maxComparisons; j++) {
      if (assigned[j]) continue;
      comparisons++;
      if (ncd(items[i], items[j]) <= threshold) {
        cluster.push(j);
        assigned[j] = true;
      }
    }
    clusters.push(cluster);
  }
  return clusters;
}

/** Two-part MDL score: L(skill) + L(data | skill) vs L(data).
 *  `residuals` are the outcomes with the skill's explained content
 *  already removed — the honest conditional-coding approximation.
 *  bitsSaved > 0 means the skill genuinely compresses experience:
 *  the cost of stating the skill plus the compressed residuals is
 *  smaller than compressing the raw outcomes. */
export function mdlBitsSavedTwoPart(skillText: string, outcomes: string[], residuals: string[]): number {
  if (!outcomes.length) return 0;
  const without = C(outcomes.join('\n---\n'));
  const withSkill = C(skillText) + C(residuals.join('\n---\n'));
  return (without - withSkill) / Math.LN2; // bytes→bits
}

/** Score a learned-skill candidate: bits saved per outcome + coverage. */
export function skillScore(skillText: string, outcomes: string[]): {
  bitsSaved: number; perOutcome: number; n: number;
} {
  const bits = mdlBitsSaved(skillText, outcomes);
  return { bitsSaved: bits, perOutcome: outcomes.length ? bits / outcomes.length : 0, n: outcomes.length };
}
