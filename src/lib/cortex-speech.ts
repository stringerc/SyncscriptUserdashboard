/**
 * cortex-speech.ts — One-line Cortana TTS channel for UI-initiated actions.
 *
 * Voice turns already speak their replies; this covers the other half —
 * clicks. Dispatches 'cortex-viz-speak', which useVisualizerVoice listens
 * for and routes through speakStreamSentence (Cartesia → Kokoro).
 * Works with the mic off: TTS doesn't need the microphone.
 *
 * Optional emotion rides through to her cloned emotional voice — the
 * server resolves cortana_<emotion> to the matching .safetensors
 * performance embedding, so the same woman sounds tender vs. urgent.
 */

export interface CortexSpeakOptions {
  emotion?: string;
}

/** Her emotion palette → cloned performance voices. The TTS handler
 *  resolves cortana_<emotion> to the matching safetensors embedding, so
 *  the same woman sounds tender vs. urgent. Unknown/missing → default. */
const HER_EMOTIONS = new Set([
  'tender', 'intimate', 'warm', 'curious', 'playful',
  'excited', 'urgent', 'weary', 'reflective', 'calm',
]);

export function emotionToVoice(emotion?: string | null): string {
  const e = (emotion || '').trim().toLowerCase();
  return HER_EMOTIONS.has(e) ? `cortana_${e}` : 'cortana';
}

export function cortexSpeak(text: string, opts?: CortexSpeakOptions): void {
  if (typeof window === 'undefined' || !text?.trim()) return;
  window.dispatchEvent(new CustomEvent('cortex-viz-speak', {
    detail: opts?.emotion ? { text: text.trim(), emotion: opts.emotion } : text.trim(),
  }));
}
