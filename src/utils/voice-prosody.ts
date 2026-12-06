/**
 * voice-prosody.ts — lightweight acoustic-feature extraction from mic PCM.
 *
 * Runs client-side on the Float32Array captured before STT transcription,
 * so her Theory-of-Mind registers HOW he sounded (energy, pitch movement,
 * pacing, pauses) even when the words are brief. Everything here is a
 * real measurement — frames too quiet or too noisy report null rather
 * than a fabricated value.
 */

export interface VoiceProsody {
  durationMs: number;
  /** Mean RMS amplitude across frames, 0..1. */
  rmsEnergy: number;
  /** Median voiced-frame f0 via autocorrelation, Hz. Null when no
   *  frame crossed the voicing bar (whisper, noise, very short take). */
  pitchHzMean: number | null;
  /** Coefficient of variation of voiced f0 — expressiveness, not just
   *  pitch height. High = animated, low = flat/monotone. */
  pitchHzVar: number | null;
  /** Fraction of frames below the silence threshold — hesitation,
   *  trailing off, careful speech all raise this. */
  pauseRatio: number;
  /** Amplitude-envelope peaks per second — a rough syllable-rate proxy
   *  for speech pace. Null under ~1.5s of audio. */
  syllableRate: number | null;
}

const FRAME = 2048;
const HOP = 1024;
const SILENCE_RMS = 0.012;
const VOICED_RMS = 0.02;

function frameRms(samples: Float32Array, start: number, len: number): number {
  let sum = 0;
  const end = Math.min(start + len, samples.length);
  for (let i = start; i < end; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / Math.max(1, end - start));
}

/** Coarse-to-fine autocorrelation pitch estimate for one frame. Returns Hz or null. */
function estimatePitch(samples: Float32Array, start: number, len: number, sampleRate: number): number | null {
  const minLag = Math.floor(sampleRate / 400);   // 400 Hz ceiling
  const maxLag = Math.min(Math.floor(sampleRate / 60), len - 1); // 60 Hz floor
  if (maxLag <= minLag) return null;
  const r0 = frameRms(samples, start, len);
  if (r0 < VOICED_RMS) return null;

  const corrAt = (lag: number): number => {
    let dot = 0, e1 = 0, e2 = 0;
    for (let i = 0; i < len - lag; i += 2) { // decimate ×2 — f0 doesn't need full rate
      const a = samples[start + i], b = samples[start + lag + i];
      dot += a * b; e1 += a * a; e2 += b * b;
    }
    return dot / Math.sqrt(e1 * e2 + 1e-9);
  };

  let bestLag = 0, bestCorr = 0;
  for (let lag = minLag; lag <= maxLag; lag += 3) {
    const corr = corrAt(lag);
    if (corr > bestCorr) { bestCorr = corr; bestLag = lag; }
  }
  const coarseLag = bestLag;
  for (let lag = Math.max(minLag, coarseLag - 2); lag <= Math.min(maxLag, coarseLag + 2); lag++) {
    if (lag === coarseLag) continue;
    const corr = corrAt(lag);
    if (corr > bestCorr) { bestCorr = corr; bestLag = lag; }
  }
  if (bestCorr < 0.3 || bestLag <= 0) return null;
  return sampleRate / bestLag;
}

export function analyzeVoiceProsody(samples: Float32Array, sampleRate: number): VoiceProsody | null {
  if (!samples || samples.length < FRAME || !(sampleRate > 0)) return null;
  const durationMs = (samples.length / sampleRate) * 1000;
  const frameCount = Math.max(1, Math.floor((samples.length - FRAME) / HOP) + 1);

  const rmsVals: number[] = [];
  const pitches: number[] = [];
  const voicedRms: number[] = [];
  let pauseFrames = 0;

  let voicedFrames = 0;
  for (let f = 0; f < frameCount; f++) {
    const start = f * HOP;
    const rms = frameRms(samples, start, FRAME);
    rmsVals.push(rms);
    if (rms < SILENCE_RMS) { pauseFrames++; continue; }
    if (rms >= VOICED_RMS) {
      // Stride pitch estimation every 2nd voiced frame on long windows (>1s)
      if (frameCount <= 24 || voicedFrames % 2 === 0) {
        const f0 = estimatePitch(samples, start, FRAME, sampleRate);
        if (f0) { pitches.push(f0); voicedRms.push(rms); }
      }
      voicedFrames++;
    }
  }
  if (!rmsVals.length) return null;

  const meanRms = rmsVals.reduce((a, b) => a + b, 0) / rmsVals.length;
  pitches.sort((a, b) => a - b);
  const pitchHzMean = pitches.length
    ? Number(pitches[Math.floor(pitches.length / 2)].toFixed(1))
    : null;
  let pitchHzVar: number | null = null;
  if (pitches.length > 2) {
    const mean = pitches.reduce((a, b) => a + b, 0) / pitches.length;
    const sd = Math.sqrt(pitches.reduce((a, b) => a + (b - mean) * (b - mean), 0) / pitches.length);
    pitchHzVar = Number((sd / Math.max(1, mean)).toFixed(3));
  }

  // Envelope peaks → rough syllable rate. Peak = voiced frame whose RMS
  // exceeds both neighbours by 25%; min separation ~150ms avoids
  // double-counting within one syllable.
  let syllableRate: number | null = null;
  if (durationMs >= 1500) {
    const minSepFrames = Math.max(1, Math.round((150 / 1000) * sampleRate / HOP));
    let peaks = 0, lastPeak = -minSepFrames * 2;
    for (let f = 1; f < rmsVals.length - 1; f++) {
      if (rmsVals[f] < VOICED_RMS) continue;
      if (rmsVals[f] > rmsVals[f - 1] * 1.25 && rmsVals[f] >= rmsVals[f + 1] && f - lastPeak >= minSepFrames) {
        peaks++; lastPeak = f;
      }
    }
    syllableRate = Number(((peaks / (durationMs / 1000))).toFixed(2));
  }

  return {
    durationMs: Math.round(durationMs),
    rmsEnergy: Number(Math.min(1, meanRms * 4).toFixed(3)),
    pitchHzMean,
    pitchHzVar,
    pauseRatio: Number((pauseFrames / rmsVals.length).toFixed(3)),
    syllableRate,
  };
}
