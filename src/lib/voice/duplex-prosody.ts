/**
 * duplex-prosody.ts — Dessa-inspired full-duplex acoustic layer for Cortex.
 *
 * Designed strictly for zero degradation on constrained Apple Silicon (16 GB):
 *   1. AcousticRingBuffer: bounded 16 kHz circular Float32Array (8s = 512 KB fixed),
 *      capturing user vocal manner from the existing EOU PCM stream with zero
 *      extra AudioContext or mic allocation.
 *   2. fuseAcousticAndLexicalEmotion: combines live PCM prosody (rmsEnergy,
 *      pitchHzMean, pitchHzVar, pauseRatio, syllableRate) with lexical EmotionState
 *      to pick the authentic Cortana emotion stem (:8912), calibrated speed, and a
 *      terse acoustic manner directive.
 *   3. shouldPlayDelayedBackchannel & shouldSoftDuck: deterministic gates preventing
 *      premature filler chatter on fast turns and false speaker-bleed ducking.
 */

import { analyzeVoiceProsody, type VoiceProsody } from '../../utils/voice-prosody';

export interface LexicalEmotionRead {
  primary: string;
  confidence: number;
  arousal: number;
  valence?: number;
}

export interface FusedVocalDelivery {
  /** Verified Cortana voice id ('cortana' or live :8912 emotion clone). */
  voice: string;
  /** Bounded playback speed multiplier in [0.90, 1.09]. */
  speed: number;
  /** Effective fused emotion label for signal-bus / telemetry. */
  emotion: string;
  /** Measured acoustic cadence category when PCM prosody was sampled. */
  acousticStyle: 'rushed' | 'hesitant' | 'animated' | 'subdued' | 'balanced' | 'none';
  /** Concise LLM manner instruction citing only real measured acoustic cues. */
  mannerDirective: string;
}

export const DUPLEX_SAMPLE_RATE = 16_000;
export const DUPLEX_WINDOW_SECONDS = 8;
export const DUPLEX_BUFFER_SAMPLES = DUPLEX_SAMPLE_RATE * DUPLEX_WINDOW_SECONDS; // 512 KB Float32Array

/** Pre-synthesized micro-acknowledgments warmed once on voice boot (0ms runtime wait). */
export const MICRO_BACKCHANNEL_LINES = ['Got it.', 'On it.', 'One sec.'] as const;

/** Fixed-memory circular PCM ring buffer for zero-overhead turn prosody reads. */
export class AcousticRingBuffer {
  private readonly buf: Float32Array;
  private writeIdx = 0;
  private filled = 0;

  constructor(capacitySamples = DUPLEX_BUFFER_SAMPLES) {
    this.buf = new Float32Array(Math.max(256, capacitySamples));
  }

  push(samples: Float32Array): void {
    const cap = this.buf.length;
    for (let i = 0; i < samples.length; i++) {
      this.buf[this.writeIdx] = samples[i];
      this.writeIdx = (this.writeIdx + 1) % cap;
      if (this.filled < cap) this.filled++;
    }
  }

  /** Extract ordered tail samples from oldest to newest (bounded to maxSamples when specified). */
  snapshot(maxSamples?: number): Float32Array {
    if (this.filled <= 0) return new Float32Array(0);
    const count = maxSamples && maxSamples > 0 ? Math.min(this.filled, maxSamples) : this.filled;
    const out = new Float32Array(count);
    const cap = this.buf.length;
    const start = (this.writeIdx - count + cap) % cap;
    for (let i = 0; i < count; i++) {
      out[i] = this.buf[(start + i) % cap];
    }
    return out;
  }

  /** Analyze up to the trailing 2.5s window so turn prosody stays <5ms on the main thread. */
  analyze(sampleRate = DUPLEX_SAMPLE_RATE): VoiceProsody | null {
    if (this.filled < sampleRate * 0.25) return null;
    const tailWindow = Math.min(this.filled, Math.round(sampleRate * 2.5));
    return analyzeVoiceProsody(this.snapshot(tailWindow), sampleRate);
  }

  reset(): void {
    this.writeIdx = 0;
    this.filled = 0;
  }

  get sampleCount(): number {
    return this.filled;
  }
}

// Mapped strictly to the pre-warmed Cortana emotion clones (warmTtsEngine warms
// cortana_warm, cortana_calm, cortana_urgent sequentially at startup so runtime
// synthesis stays ~0.5-1.5s with zero cold stem reload stalls).
const LEXICAL_TO_CORTANA_VOICE: Record<string, { voice: string; baseSpeed: number }> = {
  stressed: { voice: 'cortana_calm', baseSpeed: 0.94 },
  sad: { voice: 'cortana_warm', baseSpeed: 0.93 },
  angry: { voice: 'cortana_calm', baseSpeed: 0.94 },
  tired: { voice: 'cortana_warm', baseSpeed: 0.91 },
  confused: { voice: 'cortana_warm', baseSpeed: 0.95 },
  excited: { voice: 'cortana_urgent', baseSpeed: 1.05 },
  happy: { voice: 'cortana_warm', baseSpeed: 1.01 },
};

/**
 * Fuse lexical emotion + acoustic PCM prosody into an authentic Cortana voice stem,
 * bounded playback speed, and grounded LLM delivery directive.
 */
export function fuseAcousticAndLexicalEmotion(
  lexical: LexicalEmotionRead | null | undefined,
  acoustic: VoiceProsody | null | undefined,
  opts?: { isMetaOrThinking?: boolean },
): FusedVocalDelivery {
  const clampSpeed = (s: number) => Number(Math.max(0.9, Math.min(1.09, s)).toFixed(3));

  let acousticStyle: FusedVocalDelivery['acousticStyle'] = 'none';
  if (acoustic && acoustic.durationMs >= 250) {
    const syl = acoustic.syllableRate ?? 0;
    const varPitch = acoustic.pitchHzVar ?? 0;
    if ((syl >= 2.0 && acoustic.rmsEnergy >= 0.4 && acoustic.pauseRatio <= 0.18) || (syl >= 3.0 && acoustic.rmsEnergy >= 0.32) || acoustic.rmsEnergy >= 0.65) {
      acousticStyle = 'rushed';
    } else if (acoustic.pauseRatio >= 0.48) {
      acousticStyle = 'hesitant';
    } else if (varPitch >= 0.22 && acoustic.rmsEnergy >= 0.30) {
      acousticStyle = 'animated';
    } else if (acoustic.rmsEnergy > 0 && acoustic.rmsEnergy <= 0.14) {
      acousticStyle = 'subdued';
    } else {
      acousticStyle = 'balanced';
    }
  }

  const hasLexical = !!lexical && lexical.confidence >= 0.45 && lexical.primary !== 'neutral' && lexical.primary !== 'calm';
  const primary = hasLexical ? lexical.primary : acousticStyle === 'rushed' ? 'urgent' : acousticStyle === 'hesitant' ? 'warm' : acousticStyle === 'subdued' ? 'calm' : acousticStyle === 'animated' ? 'curious' : 'neutral';

  // Meta / thinking fillers stay plain 'cortana' to avoid jarring shifts on transient cues
  if (opts?.isMetaOrThinking) {
    return {
      voice: 'cortana',
      speed: clampSpeed(acousticStyle === 'rushed' ? 0.98 : 0.94),
      emotion: primary,
      acousticStyle,
      mannerDirective: '',
    };
  }

  let voice = 'cortana';
  let speed = 1.0;

  if (hasLexical && LEXICAL_TO_CORTANA_VOICE[lexical.primary]) {
    const mapped = LEXICAL_TO_CORTANA_VOICE[lexical.primary];
    voice = mapped.voice;
    speed = mapped.baseSpeed;
    if (lexical.primary === 'excited' || lexical.primary === 'happy') {
      speed = Math.min(1.09, 0.98 + lexical.arousal * 0.1);
    }
  } else if (acousticStyle === 'rushed') {
    voice = 'cortana_urgent';
    speed = 1.04;
  } else if (acousticStyle === 'hesitant') {
    voice = 'cortana_warm';
    speed = 0.95;
  } else if (acousticStyle === 'subdued') {
    voice = 'cortana_calm';
    speed = 0.94;
  } else if (acousticStyle === 'animated') {
    voice = 'cortana_warm';
    speed = 1.03;
  }

  // Acoustic modulation refines lexical speed without wild jumps
  if (acousticStyle === 'rushed' && hasLexical && !['stressed', 'sad', 'angry', 'tired'].includes(lexical.primary)) {
    speed = Math.max(speed, 1.03);
  } else if (acousticStyle === 'subdued' || acousticStyle === 'hesitant') {
    speed = Math.min(speed, 0.96);
  }

  const parts: string[] = [];
  if (acoustic) {
    const cues: string[] = [`rms=${acoustic.rmsEnergy.toFixed(2)}`, `pauseRatio=${acoustic.pauseRatio.toFixed(2)}`];
    if (acoustic.syllableRate != null) cues.push(`pace=${acoustic.syllableRate.toFixed(1)}syl/s`);
    if (acoustic.pitchHzVar != null) cues.push(`pitchVar=${acoustic.pitchHzVar.toFixed(2)}`);

    if (acousticStyle === 'rushed') {
      parts.push(`USER VOCAL MANNER (${cues.join(', ')}): hurried/high-energy — lead directly with the bottom line, no filler.`);
    } else if (acousticStyle === 'hesitant') {
      parts.push(`USER VOCAL MANNER (${cues.join(', ')}): measured pauses — speak steadily and offer clear orientation.`);
    } else if (acousticStyle === 'subdued') {
      parts.push(`USER VOCAL MANNER (${cues.join(', ')}): soft/low-energy — respond warmly and keep effort light.`);
    } else if (acousticStyle === 'animated') {
      parts.push(`USER VOCAL MANNER (${cues.join(', ')}): animated cadence — match crisp conversational energy.`);
    }
  }

  return {
    voice,
    speed: clampSpeed(speed),
    emotion: primary,
    acousticStyle,
    mannerDirective: parts.join(' '),
  };
}

export interface DelayedBackchannelCheck {
  elapsedMs: number;
  firstSentenceSent: boolean;
  isUserSpeaking: boolean;
  isSpeakingNow: boolean;
  socialSkip: boolean;
  interrupted: boolean;
}

/** Play 0ms cached micro-ack ONLY on genuinely slow turns when floor is free. */
export function shouldPlayDelayedBackchannel(c: DelayedBackchannelCheck): boolean {
  if (c.interrupted || c.socialSkip || c.firstSentenceSent || c.isSpeakingNow || c.isUserSpeaking) {
    return false;
  }
  return c.elapsedMs >= 420;
}

export interface SoftDuckCheck {
  aiSpeaking: boolean;
  vadConsecutiveSpeechFrames: number;
  sileroProb: number;
  micRms: number;
  ambientFloor: number;
}

/**
 * Require sustained Silero probability (> 0.55 for >= 3 consecutive frames ~96ms)
 * or strong direct mic energy over noise floor before ducking gain, eliminating pops/bleed.
 */
export function shouldSoftDuck(c: SoftDuckCheck): boolean {
  if (!c.aiSpeaking) return false;
  if (c.sileroProb >= 0.55 && c.vadConsecutiveSpeechFrames >= 3) return true;
  if (c.sileroProb === 0 && c.vadConsecutiveSpeechFrames >= 2 && c.micRms >= Math.max(0.035, c.ambientFloor * 3.0)) {
    return true;
  }
  return false;
}
