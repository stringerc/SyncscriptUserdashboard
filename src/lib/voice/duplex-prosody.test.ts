import { describe, expect, it } from 'vitest';
import {
  AcousticRingBuffer,
  DUPLEX_BUFFER_SAMPLES,
  DUPLEX_SAMPLE_RATE,
  fuseAcousticAndLexicalEmotion,
  shouldPlayDelayedBackchannel,
  shouldSoftDuck,
} from './duplex-prosody';
import { analyzeVoiceProsody } from '../../utils/voice-prosody';

/** Generate synthetic 16 kHz mono speech-like waveform with controllable syllable pulse rate & pause ratio. */
function makeSyntheticSpeech(opts: {
  durationSec: number;
  amplitude: number;
  f0Hz?: number;
  pulsesPerSec?: number;
  silentFraction?: number;
}): Float32Array {
  const n = Math.floor(opts.durationSec * DUPLEX_SAMPLE_RATE);
  const out = new Float32Array(n);
  const f0 = opts.f0Hz ?? 145;
  const pulses = opts.pulsesPerSec ?? 3.5;
  const silentFrac = opts.silentFraction ?? 0.2;
  const activeSamples = Math.floor(n * (1 - silentFrac));

  for (let i = 0; i < activeSamples; i++) {
    const t = i / DUPLEX_SAMPLE_RATE;
    // Discrete syllable bursts (distinct pauses between syllables so 128ms RMS tracks cadence)
    const phase = (pulses * t) % 1;
    const env = phase < 0.55 ? Math.sin((phase / 0.55) * Math.PI) : 0.05;
    out[i] = opts.amplitude * env * Math.sin(2 * Math.PI * f0 * t);
  }
  return out;
}

describe('Project Dessa-Duplex acoustic fusion & zero-degradation gates', () => {
  it('maintains bounded 8s circular PCM window across wrap-around without leaks', () => {
    const ring = new AcousticRingBuffer(1600); // 100ms ring for wrap test
    const chunkA = new Float32Array(1000).fill(0.25);
    const chunkB = new Float32Array(1000).fill(0.75);
    ring.push(chunkA);
    ring.push(chunkB);
    expect(ring.sampleCount).toBe(1600);
    const snap = ring.snapshot();
    expect(snap.length).toBe(1600);
    // Oldest 400 samples fell off; first 600 remain 0.25, trailing 1000 are 0.75
    expect(snap[0]).toBeCloseTo(0.25, 5);
    expect(snap[599]).toBeCloseTo(0.25, 5);
    expect(snap[600]).toBeCloseTo(0.75, 5);
    expect(snap[1599]).toBeCloseTo(0.75, 5);

    ring.reset();
    expect(ring.sampleCount).toBe(0);
    expect(ring.analyze()).toBeNull();
  });

  it('classifies rushed vs hesitant vocal acoustics and selects matching Cortana emotion stems', () => {
    const rushedPcm = makeSyntheticSpeech({
      durationSec: 2.4,
      amplitude: 0.42,
      f0Hz: 185,
      pulsesPerSec: 3.6,
      silentFraction: 0.04,
    });
    const rushedProsody = analyzeVoiceProsody(rushedPcm, DUPLEX_SAMPLE_RATE);
    expect(rushedProsody).not.toBeNull();
    const rushed = fuseAcousticAndLexicalEmotion(
      { primary: 'neutral', confidence: 0.3, arousal: 0.4 },
      rushedProsody,
    );
    expect(rushed.acousticStyle).toBe('rushed');
    expect(rushed.voice).toBe('cortana_urgent');
    expect(rushed.speed).toBeGreaterThanOrEqual(1.03);
    expect(rushed.mannerDirective).toContain('USER VOCAL MANNER');

    const hesitantPcm = makeSyntheticSpeech({
      durationSec: 2.2,
      amplitude: 0.08,
      f0Hz: 115,
      pulsesPerSec: 1.5,
      silentFraction: 0.62,
    });
    const hesitantProsody = analyzeVoiceProsody(hesitantPcm, DUPLEX_SAMPLE_RATE);
    expect(hesitantProsody).not.toBeNull();
    const hesitant = fuseAcousticAndLexicalEmotion(
      { primary: 'neutral', confidence: 0.2, arousal: 0.2 },
      hesitantProsody,
    );
    expect(hesitant.acousticStyle).toBe('hesitant');
    expect(hesitant.voice).toBe('cortana_warm');
    expect(hesitant.speed).toBeLessThanOrEqual(0.96);
  });

  it('keeps meta/thinking fillers on plain cortana voice cleanly', () => {
    const stressed = fuseAcousticAndLexicalEmotion(
      { primary: 'stressed', confidence: 0.85, arousal: 0.7 },
      null,
      { isMetaOrThinking: true },
    );
    expect(stressed.voice).toBe('cortana');
    expect(stressed.mannerDirective).toBe('');

    const stressedMain = fuseAcousticAndLexicalEmotion(
      { primary: 'stressed', confidence: 0.85, arousal: 0.7 },
      null,
      { isMetaOrThinking: false },
    );
    expect(stressedMain.voice).toBe('cortana_calm');
    expect(stressedMain.speed).toBeLessThan(1.0);
  });

  it('enforces zero-chatter delayed micro-backchannel and anti-bleed soft-ducking gates', () => {
    // Suppresses backchannel before 420ms, on fast replies, on greetings, or while user talks
    expect(shouldPlayDelayedBackchannel({
      elapsedMs: 250, firstSentenceSent: false, isUserSpeaking: false, isSpeakingNow: false, socialSkip: false, interrupted: false,
    })).toBe(false);
    expect(shouldPlayDelayedBackchannel({
      elapsedMs: 500, firstSentenceSent: true, isUserSpeaking: false, isSpeakingNow: false, socialSkip: false, interrupted: false,
    })).toBe(false);
    expect(shouldPlayDelayedBackchannel({
      elapsedMs: 500, firstSentenceSent: false, isUserSpeaking: true, isSpeakingNow: false, socialSkip: false, interrupted: false,
    })).toBe(false);
    expect(shouldPlayDelayedBackchannel({
      elapsedMs: 500, firstSentenceSent: false, isUserSpeaking: false, isSpeakingNow: false, socialSkip: true, interrupted: false,
    })).toBe(false);
    expect(shouldPlayDelayedBackchannel({
      elapsedMs: 420, firstSentenceSent: false, isUserSpeaking: false, isSpeakingNow: false, socialSkip: false, interrupted: false,
    })).toBe(true);

    // Soft-ducking rejects single-frame noise clicks & requires sustained Silero or strong AEC RMS
    expect(shouldSoftDuck({
      aiSpeaking: true, vadConsecutiveSpeechFrames: 1, sileroProb: 0.9, micRms: 0.1, ambientFloor: 0.01,
    })).toBe(false);
    expect(shouldSoftDuck({
      aiSpeaking: false, vadConsecutiveSpeechFrames: 5, sileroProb: 0.9, micRms: 0.1, ambientFloor: 0.01,
    })).toBe(false);
    expect(shouldSoftDuck({
      aiSpeaking: true, vadConsecutiveSpeechFrames: 3, sileroProb: 0.62, micRms: 0.02, ambientFloor: 0.01,
    })).toBe(true);
  });

  it('stress-tests 50 trailing-window ring-buffer analyses under 500ms (<10ms per turn)', () => {
    const ring = new AcousticRingBuffer(DUPLEX_BUFFER_SAMPLES);
    const full8s = makeSyntheticSpeech({ durationSec: 8, amplitude: 0.2, pulsesPerSec: 3.6 });
    ring.push(full8s);

    const t0 = performance.now();
    for (let i = 0; i < 50; i++) {
      const p = ring.analyze(DUPLEX_SAMPLE_RATE);
      expect(p?.durationMs).toBe(2500);
    }
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(500);
  });
});
