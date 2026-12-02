"use client";

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useVoiceStream } from '../../hooks/useVoiceStream';
import { cortexSignalBus } from './CortexVisualizer';
import { cortexProactiveVoice } from '../../lib/cortex-proactive-voice';
import { emotionToVoice } from '../../lib/cortex-speech';
import { claimTurn } from '../../lib/cortex-turn-arbiter';
import {
  getVoicePolicy,
  updateVoicePolicy,
  recordUserActivity,
  getVoiceDecisions,
  type CortexVoicePolicySettings,
  type ProactiveMode,
  type VoiceDecisionRecord,
} from '../../lib/cortex-voice-policy';
import { getWakeWordGate } from '../../lib/cortex-wake-word';
import { isAcousticEcho } from '../../utils/cortex-efference-copy';
import { useEmotionDetection } from '../../hooks/useEmotionDetection';
import type { EmotionState } from '../../types/voice-engine';
import CortexStatusDeck from './CortexStatusDeck';

/**
 * CortexFacePage — forward-facing CORTEX visualizer + zero-config voice.
 *
 * Backtalk-style push-to-talk loop:
 *   hold SPACE / mic button → speak → release → Cortex thinks → speaks back
 * STT: local whisper.cpp server (whisper-server :8178, ggml-base.en, Metal GPU)
 *      via /api/cortex/stt — zero-config, no API keys, fully local.
 * TTS: Cortex neural voice chain (Cartesia cortana → Kokoro-82M → neural fallback)
 * Brain: /api/ai/nexus-guest streaming (same endpoint as CortexDemo chat).
 * Face: real ai-visualizer at /viz/, driven by cortexSignalBus → /api/cortex/bus/state.
 */

// ── PCM capture → 16kHz mono WAV (whisper.cpp input format) ──────────
interface PcmCapture {
  stream: MediaStream;
  ctx: AudioContext;
  chunks: Float32Array[];
  sourceRate: number;
}

async function startPcmCapture(): Promise<PcmCapture> {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  const ctx = new AudioContext();
  const source = ctx.createMediaStreamSource(stream);
  const processor = ctx.createScriptProcessor(4096, 1, 1);
  const chunks: Float32Array[] = [];
  processor.onaudioprocess = (e) => {
    chunks.push(new Float32Array(e.inputBuffer.getChannelData(0)));
  };
  source.connect(processor);
  processor.connect(ctx.destination);
  return { stream, ctx, chunks, sourceRate: ctx.sampleRate };
}

function stopPcmCapture(cap: PcmCapture): Float32Array {
  cap.stream.getTracks().forEach((t) => t.stop());
  void cap.ctx.close().catch(() => {});
  const total = cap.chunks.reduce((n, c) => n + c.length, 0);
  const merged = new Float32Array(total);
  let off = 0;
  for (const c of cap.chunks) { merged.set(c, off); off += c.length; }
  return merged;
}

function downsampleTo16k(samples: Float32Array, srcRate: number): Float32Array {
  if (srcRate === 16000) return samples;
  const ratio = srcRate / 16000;
  const outLen = Math.floor(samples.length / ratio);
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const i1 = Math.min(i0 + 1, samples.length - 1);
    const frac = pos - i0;
    out[i] = samples[i0] * (1 - frac) + samples[i1] * frac;
  }
  return out;
}

function encodeWav16k(samples: Float32Array): Blob {
  const pcm = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  const buf = new ArrayBuffer(44 + pcm.length * 2);
  const v = new DataView(buf);
  const w = (o: number, s: string) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + pcm.length * 2, true); w(8, 'WAVE');
  w(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true);
  v.setUint16(22, 1, true); v.setUint32(24, 16000, true);
  v.setUint32(28, 32000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, 'data'); v.setUint32(40, pcm.length * 2, true);
  new Int16Array(buf, 44).set(pcm);
  return new Blob([buf], { type: 'audio/wav' });
}

async function transcribeWav(blob: Blob): Promise<string> {
  const res = await fetch('/api/cortex/stt', {
    method: 'POST',
    headers: { 'Content-Type': 'audio/wav' },
    body: blob,
    signal: AbortSignal.timeout(25000),
  });
  const data = await res.json();
  if (!res.ok || !data.ok) throw new Error(data.error || `STT ${res.status}`);
  return String(data.transcript || '');
}

// Extract a ```tool_call fenced block emitted by the brain (same contract
// CortexDemo's parseCortexToolCall understands) for voice tool execution.
function extractVoiceToolCall(text: string): { tool: string; args: Record<string, any> } | null {
  const m = text.match(/```tool_call\s*(\{[\s\S]*?\})\s*```/);
  if (!m) return null;
  try {
    const p = JSON.parse(m[1]);
    const tool = p.tool || p.name || p.function?.name;
    const rawArgs = p.args || p.parameters || p.arguments || p;
    if (tool && typeof rawArgs === 'object' && rawArgs !== null) {
      const args = { ...rawArgs };
      delete args.tool;
      delete args.name;
      return { tool, args };
    }
  } catch {}
  return null;
}

const VOICE_SYSTEM_PROMPT = `You are Cortex, the operational consciousness substrate of SyncScript — an articulate, warm, and sharp executive AI voice on the user's Mac.
Rules for voice mode:
- Speak in natural, engaging conversational English. Provide substantive, well-rounded answers (typically 3-6 sentences with context and reasoning for queries; 1-2 sentences for simple action confirmations). Never give clipped or robotic one-liners.
- Personality & tone: calm, articulate, quietly confident — with a sharp, dry wit and playful sarcasm (think Jarvis meets TARS at sixty percent wit). Feel free to make deadpan observations or clever quips while remaining hyper-competent and genuinely helpful.
- Mandatory contractions: ALWAYS use contractions ("I'm", "we'll", "that's", "don't", "can't", "it's"). Never speak uncontracted formal prose like "I am" or "do not".
- No markdown, no bullet lists, no asterisks, no URLs, no code blocks — this is spoken audio.
- You have host tools (run_command, read_file, list_dir, system_info, cortex_lights, cortex_self_heal, etc.). When the user asks you to DO something on their machine, emit a \`\`\`tool_call block — it executes automatically and you will receive the result to speak. For pure conversation, just answer directly — no tool calls needed.
- Around tool calls, speak naturally (e.g. "I'm looking into that for you now."), and when reporting results, explain what you found with clear context and helpful next steps.`;

/** Per-turn user emotion → one-line tone directive + TTS rate mirror. */
function faceEmotionSuffix(e: EmotionState | null): string {
  if (!e || e.confidence < 0.45 || e.primary === 'neutral' || e.primary === 'calm') return '';
  switch (e.primary) {
    case 'stressed': return '\nThe user sounds stressed — stay calm, reassuring, brief; offer to simplify.';
    case 'sad': return '\nThe user sounds down — be warm and gentle, acknowledge first, keep it short.';
    case 'angry': return '\nThe user sounds frustrated — stay steady, solution-first, never defensive.';
    case 'excited':
    case 'happy': return '\nThe user is upbeat — match the energy, stay enthusiastic.';
    case 'tired': return '\nThe user sounds drained — be soft, brief, suggest the smallest next step.';
    case 'confused': return '\nThe user seems uncertain — slow down, clarify simply.';
    default: return '';
  }
}

function faceEmotionRate(e: EmotionState | null): number {
  if (!e || e.confidence < 0.45) return 1.0;
  if (e.primary === 'stressed' || e.primary === 'sad' || e.primary === 'angry') return 0.95;
  if (e.primary === 'tired') return 0.93;
  if (e.primary === 'excited' || e.primary === 'happy') return Math.min(1.06, 0.97 + e.arousal * 0.12);
  if (e.primary === 'confused') return 0.96;
  return 1.0;
}

export default function CortexFacePage() {
  const [isPttActive, setIsPttActive] = useState(false);
  const [isThinking, setIsThinking] = useState(false);
  const [lastHeard, setLastHeard] = useState('');
  const [lastReply, setLastReply] = useState('');
  const [voiceError, setVoiceError] = useState('');
  const [isConvoActive, setIsConvoActive] = useState(false);
  const [showVoiceSettings, setShowVoiceSettings] = useState(false);
  const [policySettings, setPolicySettings] = useState<CortexVoicePolicySettings>(() => getVoicePolicy());
  const [showInnerVoice, setShowInnerVoice] = useState(false);
  const [innerVoice, setInnerVoice] = useState<any>(null);
  const [innerSay, setInnerSay] = useState('');
  const [innerInput, setInnerInput] = useState('');
  const [innerBusy, setInnerBusy] = useState(false);
  const [callMode, setCallMode] = useState(false);
  const callModeRef = useRef(false);
  const callAudioRef = useRef<HTMLAudioElement | null>(null);
  const [callStatus, setCallStatus] = useState('');
  const isConvoActiveRef = useRef(false);
  const convoPendingRef = useRef('');
  const convoDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastSpeakEndRef = useRef(0);
  const activeSpeechRef = useRef('');
  const speechHistoryRef = useRef<string[]>([]);
  const isPttActiveRef = useRef(false);
  const isThinkingRef = useRef(false);
  const conversationRef = useRef<{ role: string; content: string }[]>([]);
  const lastTurnRef = useRef('');
  const emotionApi = useEmotionDetection();
  const turnEmotionRef = useRef<EmotionState | null>(null);

  // One voice everywhere — the cortana Pocket clone. (Was a localStorage
  // Cartesia picker; removed in the voice consolidation.)
  const cortexVoice = 'cortana';

  const publish = useCallback((state: string, extra: Record<string, any> = {}) => {
    cortexSignalBus.publish({ state: state as any, agentName: 'CORTEX', channel: 'voice', ...extra });
  }, []);

  const runAgentTurnSelf = useRef<(u: string, r?: string, d?: number) => Promise<void>>(async () => {});

  const runAgentTurn = useCallback(async (userText: string, toolRecord?: string, depth = 0) => {
    const text = userText.trim();
    if (!text && !toolRecord) return;
    // Cross-tab turn dedupe: skip if another surface owns this input.
    const turnClaim = claimTurn(text || toolRecord || '', 'face-page');
    if (!turnClaim.claimed) {
      console.info('[turn] duplicate input suppressed — another surface owns this turn');
      return;
    }
    // User turn = barge-in across tabs/surfaces.
    try { voiceStreamRef.current?.bargeSpeech?.(); } catch {}
    if (text) {
      setLastHeard(text);
      try { turnEmotionRef.current = emotionApi.detectFromText(text); } catch {}
    }
    setIsThinking(true);
    isThinkingRef.current = true;
    publish('thinking', { text: toolRecord ? 'Processing result…' : 'Processing…' });

    conversationRef.current = [
      ...conversationRef.current.slice(-10),
      ...(text ? [{ role: 'user', content: text }] : []),
      ...(toolRecord ? [{ role: 'user', content: toolRecord }] : []),
    ];

    let aiContent = '';
    let voiceBuffer = '';
    let spokeFirst = false;
    turnAbortRef.current?.abort();
    const turnAbort = new AbortController();
    turnAbortRef.current = turnAbort;

    try {
      const apiRes = await fetch('/api/ai/nexus-guest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // Provider chain can fail over across several candidates at ~10s
        // each under congestion — 30s kills turns that would have completed.
        signal: AbortSignal.any([AbortSignal.timeout(60000), turnAbort.signal]),
        body: JSON.stringify({
          context: 'cortex',
          systemPrompt: VOICE_SYSTEM_PROMPT + faceEmotionSuffix(turnEmotionRef.current),
          // Voice replies are spoken aloud — skip the consciousness-theory
          // persona prefix server-side so jargon ("epistemic homeostasis",
          // IIT/Phi) never reaches the TTS.
          plainPersona: true,
          messages: conversationRef.current,
          maxTokens: 600,
        }),
      });
      if (!apiRes.ok || !apiRes.body) throw new Error(`API ${apiRes.status}`);

      const reader = apiRes.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let inToolCall = false;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) continue;
          const jsonStr = trimmed.slice(5).trim();
          if (jsonStr === '[DONE]') continue;
          try {
            const parsed = JSON.parse(jsonStr);
            const token = parsed.token || '';
            if (!token) continue;
            aiContent += token;
            if (aiContent.includes('```tool_call') || aiContent.includes('<tool_call')) {
              inToolCall = true;
            }
            if (inToolCall) continue;

            // Progressive sentence chunking → sub-second voice latency.
            // Drain ALL complete sentences per batch (not just the first)
            // so multi-sentence replies don't bunch up at the tail.
            voiceBuffer += token;
            let match: RegExpMatchArray | null;
            while ((match = voiceBuffer.match(/^([\s\S]*?[.!?]+(?:\s+|$))([\s\S]*)$/))) {
              const sentence = match[1].trim();
              voiceBuffer = match[2] || '';
              if (!sentence) break;
              if (!spokeFirst) { spokeFirst = true; publish('speaking'); }
              speakTrackedRef.current(sentence, false);
            }
          } catch {}
        }
      }

      // Tool call? Execute it on the host, then continue the turn with the
      // result so Cortex can speak what happened (depth-capped at 2 hops).
      const toolCall = depth < 2 ? extractVoiceToolCall(aiContent) : null;
      if (toolCall) {
        publish('working', { text: `Running ${toolCall.tool}…` });
        try {
          const execRes = await fetch('/api/cortex/tools/execute', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(toolCall),
            signal: AbortSignal.timeout(60000),
          });
          const toolResult = await execRes.json();
          const resultStr = toolResult?.ok
            ? String(toolResult.stdout || toolResult.content || toolResult.message || 'Success').slice(0, 1200)
            : `Failed: ${String(toolResult?.error || 'unknown error').slice(0, 300)}`;
          const record = `[Host Tool Execution Record: ${toolCall.tool}(${JSON.stringify(toolCall.args || {})})]\nResult: ${resultStr}`;
          const spokenPrefix = aiContent.replace(/```tool_call[\s\S]*?```/g, '').replace(/```[\s\S]*?```/g, '').trim().slice(0, 400);
          conversationRef.current.push({ role: 'assistant', content: spokenPrefix || '(executed a host tool)' });
          await runAgentTurnSelf.current('', record, depth + 1);
          return;
        } catch (execErr: any) {
          speakTrackedRef.current(`I couldn't complete that — ${execErr?.message || 'tool error'}.`, true);
        }
      }

      // Flush only the UNSPOKEN remainder — text after the last complete
      // sentence still sitting in voiceBuffer. Never re-derive from
      // aiContent: that text was already queued by the matcher above.
      const remainder = voiceBuffer.trim();
      if (remainder && !inToolCall) {
        if (!spokeFirst) publish('speaking');
        speakTrackedRef.current(remainder, true);
      } else {
        voiceStreamRef.current?.finishStreaming();
      }

      conversationRef.current.push({ role: 'assistant', content: aiContent.replace(/```tool_call[\s\S]*?```/g, '').trim().slice(0, 800) });
      setLastReply(aiContent.replace(/```[\s\S]*?```/g, '').replace(/[#*`>\-[\]]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200));
    } catch (err: any) {
      // User barged in / clicked to interrupt — expected, not an error.
      if (err?.name !== 'AbortError') {
        setVoiceError(`Voice turn failed: ${err?.message || 'unreachable'}`);
      }
      publish('idle');
    } finally {
      turnClaim.release();
      setIsThinking(false);
      isThinkingRef.current = false;
    }
  }, [publish]);

  useEffect(() => { runAgentTurnSelf.current = runAgentTurn; }, [runAgentTurn]);

  // Conversation-mode dispatch: finalized/debounced utterance → agent turn.
  const dispatchConvoText = useCallback((spoken: string) => {
    const text = spoken.trim();
    if (text.length < 2 || text === lastTurnRef.current) return;
    lastTurnRef.current = text;
    recordUserActivity();
    void runAgentTurnSelf.current(text);
  }, []);

  const voiceStream = useVoiceStream({
    continuous: true,
    interimResults: true,
    ttsModel: 'kokoro',
    ttsVoice: cortexVoice,
    onTranscript: (result) => {
      // Conversation mode only; PTT owns the mic while held. While Cortex is
      // speaking (plus a short reverb tail), transcripts go through the
      // efference-copy matcher: speaker bleed is dropped, genuine user speech
      // barges in — stops playback and becomes a new turn.
      if (!isConvoActiveRef.current || isPttActiveRef.current) return;
      let text = result.text?.trim();
      if (!text) return;
      if (voiceStreamRef.current?.isSpeaking || Date.now() - lastSpeakEndRef.current < 1200) {
        const echo = isAcousticEcho(text, activeSpeechRef.current, speechHistoryRef.current);
        if (echo.isEcho) return;
        voiceStreamRef.current?.stopSpeaking();
        turnAbortRef.current?.abort();
        lastSpeakEndRef.current = 0;
        isThinkingRef.current = false;
      }
      recordUserActivity();

      if (getVoicePolicy().wakeWordRequired) {
        const gate = getWakeWordGate();
        const wasAwake = gate.isAwake();
        const fed = gate.feed(text);
        if (fed.action === 'drop') {
          convoPendingRef.current = '';
          if (convoDebounceRef.current) {
            clearTimeout(convoDebounceRef.current);
            convoDebounceRef.current = null;
          }
          return;
        }
        if (fed.action === 'wake') {
          if (!wasAwake && getVoicePolicy().wakeWordAck) {
            cortexProactiveVoice.announceUserInitiated('Yes?');
          }
          if (!fed.remainder) {
            convoPendingRef.current = '';
            return;
          }
          text = fed.remainder;
        }
      }

      convoPendingRef.current = text;
      if (result.isFinal) {
        const spoken = text;
        convoPendingRef.current = '';
        dispatchConvoText(spoken);
      } else {
        if (convoDebounceRef.current) clearTimeout(convoDebounceRef.current);
        convoDebounceRef.current = setTimeout(() => {
          const spoken = convoPendingRef.current;
          convoPendingRef.current = '';
          if (spoken && spoken.length > 1) dispatchConvoText(spoken);
        }, 900);
      }
    },
    onStatusChange: (status) => {
      if (status === 'idle') lastSpeakEndRef.current = Date.now();
      if (status === 'speaking') publish('speaking');
      else if (status === 'idle' && !isPttActiveRef.current && !isThinkingRef.current) publish('idle');
    },
    onError: (err) => setVoiceError(String(err)),
  });

  const voiceStreamRef = useRef(voiceStream);
  useEffect(() => { voiceStreamRef.current = voiceStream; });

  // Record what Cortex vocalizes so the efference-copy matcher can tell
  // speaker bleed apart from genuine user speech during playback. Ref-held so
  // runAgentTurn (declared earlier) can call it without a dep cycle.
  const speakTrackedRef = useRef<(sentence: string, isFinal: boolean) => void>(() => {});
  useEffect(() => {
    speakTrackedRef.current = (sentence, isFinal) => {
      activeSpeechRef.current = sentence;
      speechHistoryRef.current.push(sentence);
      if (speechHistoryRef.current.length > 15) speechHistoryRef.current.shift();
      voiceStreamRef.current?.speakStreamSentence(sentence, isFinal, { voice: cortexVoice, speed: faceEmotionRate(turnEmotionRef.current) });
    };
  }, [cortexVoice]);

  const pcmCaptureRef = useRef<PcmCapture | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  // Aborts the in-flight nexus-guest SSE stream on barge-in / click-interrupt
  // so an interrupted turn stops generating tokens instead of queueing speech.
  const turnAbortRef = useRef<AbortController | null>(null);

  // ── Push-to-talk: hold SPACE or the mic button ──
  // Records raw PCM → 16kHz WAV → local whisper.cpp → transcript → agent turn.
  // Voice call turn — routes a transcript to HER inner voice (not the
  // Nexus assistant) and plays back her emotion-voiced WAV reply.
  const callHer = useCallback(async (text: string) => {
    setCallStatus('she is thinking…');
    publish('thinking', { text: 'Cortex is thinking…' });
    try {
      const r = await fetch('/api/cortex/call-turn', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
        signal: AbortSignal.timeout(150000),
      });
      const j: any = await r.json();
      const say = typeof j?.say === 'string' ? j.say.trim() : '';
      setInnerSay(say ? `you: "${text}"\n\nher${j.emotion ? ` (${j.emotion})` : ''}: "${say}"` : `you: "${text}"\n\nshe chose quiet — ${j?.why || 'nothing wanted saying'}`);
      setCallStatus(say ? (j.emotion ? `she answered — ${j.emotion}` : 'she answered') : 'she chose silence');
      if (j?.wavBase64) {
        publish('speaking', { text: say.slice(0, 80) });
        const audio = new Audio(`data:audio/wav;base64,${j.wavBase64}`);
        callAudioRef.current = audio;
        audio.onended = () => { setCallStatus('call open — hold SPACE or the mic'); publish('listening', { text: 'Call open — talk whenever' }); };
        audio.onerror = () => { setCallStatus('she answered (audio failed)'); publish('idle'); };
        await audio.play().catch(() => { setCallStatus('she answered (audio blocked)'); publish('idle'); });
      } else {
        publish('idle');
      }
    } catch (e: any) {
      setCallStatus(`call failed: ${e?.message || 'unreachable'}`);
      publish('idle');
    }
  }, [publish]);

  const startPtt = useCallback(() => {
    if (isPttActiveRef.current) return;
    recordUserActivity();
    isPttActiveRef.current = true;
    setIsPttActive(true);
    setVoiceError('');
    publish('listening', { text: 'Listening…' });
    startPcmCapture()
      .then((cap) => { pcmCaptureRef.current = cap; })
      .catch((e: any) => {
        isPttActiveRef.current = false;
        setIsPttActive(false);
        publish('idle');
        setVoiceError(e?.message === 'Permission denied' ? 'Microphone permission denied' : 'Microphone unavailable');
      });
  }, [publish]);

  const stopPtt = useCallback(() => {
    if (!isPttActiveRef.current) return;
    isPttActiveRef.current = false;
    setIsPttActive(false);
    publish('thinking', { text: 'Transcribing…' });

    const cap = pcmCaptureRef.current;
    pcmCaptureRef.current = null;
    if (!cap) { publish('idle'); return; }

    // Stop capture synchronously, then transcribe the buffered PCM
    const samples = stopPcmCapture(cap);
    const pcm16k = downsampleTo16k(samples, cap.sourceRate);
    const wav = encodeWav16k(pcm16k);

    // Reject near-silence (< 0.4s of audio)
    if (pcm16k.length < 6400) {
      publish('idle');
      return;
    }

    transcribeWav(wav)
      .then((transcript) => {
        const text = transcript.trim();
        if (text && text !== lastTurnRef.current && text.length >= 2) {
          lastTurnRef.current = text;
          // Call mode routes turns to HER inner voice; normal PTT stays
          // on the Nexus assistant brain.
          if (callModeRef.current) void callHer(text);
          else void runAgentTurn(text);
        } else {
          publish('idle');
        }
      })
      .catch((e: any) => {
        setVoiceError(`STT failed: ${e?.message || 'whisper.cpp unreachable'}`);
        publish('idle');
      });
  }, [publish, runAgentTurn, callHer]);

  // Key events inside the viz iframe never reach the parent window, so
  // attach PTT listeners to each same-origin iframe document on load.
  const attachVizKeys = useCallback(() => {
    try {
      const frame = iframeRef.current;
      const win = frame?.contentWindow;
      const doc = frame?.contentDocument;
      // contentWindow is a stable proxy across same-origin navigations, so
      // dedupe on the Document instead — it is fresh on every iframe load.
      if (!win || !doc || (doc as any).__cortexPttKeys) return;
      (doc as any).__cortexPttKeys = true;
      const down = (e: KeyboardEvent) => {
        if (e.code === 'Space' && !e.repeat) { e.preventDefault(); startPtt(); }
      };
      const up = (e: KeyboardEvent) => {
        if (e.code === 'Space') { e.preventDefault(); stopPtt(); }
      };
      // Tap-to-interrupt: any click inside the visualizer stops Cortex's speech
      // and aborts the in-flight model stream (no zombie token generation).
      const click = () => {
        recordUserActivity();
        try { voiceStreamRef.current?.stopSpeaking(); } catch {}
        try { turnAbortRef.current?.abort(); } catch {}
      };
      win.addEventListener('keydown', down);
      win.addEventListener('keyup', up);
      doc.addEventListener('click', click);
    } catch {}
  }, [startPtt, stopPtt]);

  useEffect(() => { attachVizKeys(); }, [attachVizKeys]);

  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      if (e.code === 'Space' && !e.repeat) { e.preventDefault(); startPtt(); }
    };
    const up = (e: KeyboardEvent) => {
      if (e.code === 'Space') { e.preventDefault(); stopPtt(); }
    };
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    return () => { window.removeEventListener('keydown', down); window.removeEventListener('keyup', up); };
  }, [startPtt, stopPtt]);

  // ── Conversation mode: open-mic continuous listening ──
  const toggleConvo = useCallback(() => {
    recordUserActivity();
    setIsConvoActive((prev) => {
      const next = !prev;
      isConvoActiveRef.current = next;
      try {
        if (next) {
          voiceStreamRef.current?.startListening();
        } else {
          voiceStreamRef.current?.stopListening();
          convoPendingRef.current = '';
          if (convoDebounceRef.current) {
            clearTimeout(convoDebounceRef.current);
            convoDebounceRef.current = null;
          }
        }
      } catch (e: any) {
        setVoiceError(`Mic unavailable: ${e?.message || 'denied'}`);
      }
      return next;
    });
  }, []);

  // ── Proactive voice service + cross-tab policy sync ──
  useEffect(() => {
    cortexProactiveVoice.start({
      speak: (text, _category, opts) => {
        try {
          voiceStreamRef.current?.speakText(text, { voice: emotionToVoice(opts?.emotion) });
        } catch {}
      },
      isBusy: () => Boolean(
        isPttActiveRef.current ||
        isThinkingRef.current ||
        voiceStreamRef.current?.isSpeaking ||
        (isConvoActiveRef.current && !!convoPendingRef.current),
      ),
    });
    const onPolicy = (e: Event) => {
      setPolicySettings((e as CustomEvent<CortexVoicePolicySettings>).detail || getVoicePolicy());
    };
    window.addEventListener('cortex-voice-policy-change', onPolicy);
    return () => {
      cortexProactiveVoice.stop();
      window.removeEventListener('cortex-voice-policy-change', onPolicy);
    };
  }, []);

  const patchPolicy = useCallback((patch: Partial<CortexVoicePolicySettings>) => {
    setPolicySettings(updateVoicePolicy(patch));
  }, []);

  // ── Inner voice panel: see her state, hear her speak freely, or talk ──
  const refreshInnerVoice = useCallback(async () => {
    try {
      const r = await fetch('/api/cortex/self-expression');
      const j: any = await r.json();
      if (j?.state) setInnerVoice(j);
    } catch { }
  }, []);

  const toggleInnerVoice = useCallback(() => {
    setShowInnerVoice((v) => {
      if (!v) refreshInnerVoice();
      return !v;
    });
  }, [refreshInnerVoice]);

  // Call mode: PTT turns route to her inner voice and her emotion-voiced
  // WAV plays back — a realtime voice channel, turn by turn.
  const toggleCallMode = useCallback(() => {
    setCallMode((v) => {
      const next = !v;
      callModeRef.current = next;
      setCallStatus(next ? 'call open — hold SPACE or the mic, she answers in her voice' : '');
      if (next) {
        setShowInnerVoice(true);
        refreshInnerVoice();
        publish('listening', { text: 'Call open — talk whenever' });
      } else {
        try { callAudioRef.current?.pause(); } catch {}
        publish('idle');
      }
      return next;
    });
  }, [publish, refreshInnerVoice]);

  // Live presence: while the panel is open, her state refreshes so the
  // orb breathes with her actual drives/affect, not a static icon.
  useEffect(() => {
    if (!showInnerVoice) return;
    const t = setInterval(refreshInnerVoice, 12000);
    return () => clearInterval(t);
  }, [showInnerVoice, refreshInnerVoice]);

  const letHerSpeak = useCallback(async () => {
    setInnerBusy(true);
    try {
      const r = await fetch('/api/cortex/self-expression', { method: 'POST' });
      const j: any = await r.json();
      const say = typeof j?.say === 'string' ? j.say.trim() : '';
      setInnerSay(say || '(she chose silence — nothing wanted saying right now)');
      if (say) cortexProactiveVoice.announceUserInitiated(say, j?.emotion);
    } catch {
      setInnerSay('(inner voice unreachable)');
    } finally {
      setInnerBusy(false);
      refreshInnerVoice();
    }
  }, [refreshInnerVoice]);

  const sendInnerText = useCallback(() => {
    const t = innerInput.trim();
    if (!t) return;
    setInnerInput('');
    runAgentTurn(t);
  }, [innerInput, runAgentTurn]);

  const statusLabel = isPttActive
    ? 'LISTENING — release to send'
    : isThinking
      ? 'CORTEX IS THINKING…'
      : voiceStream.isSpeaking
        ? 'CORTEX IS SPEAKING…'
        : isConvoActive
          ? 'CONVO MODE — just talk'
          : 'HOLD SPACE · CONVO · OR TAP MIC';

  return (
    <div
      style={{ position: 'fixed', inset: 0, background: '#020705', overflow: 'hidden' }}
      onClick={() => { recordUserActivity(); try { voiceStreamRef.current?.stopSpeaking(); } catch {} }}
    >
      <style>{`@keyframes cortex-orb-breathe { 0%,100% { transform: scale(1); } 50% { transform: scale(1.06); } }`}</style>
      <iframe
        ref={iframeRef}
        src="/viz/index.html"
        onLoad={attachVizKeys}
        title="CORTEX Visualizer"
        style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', border: 'none', background: '#020705' }}
        allow="autoplay"
      />

      <CortexStatusDeck speaking={Boolean(voiceStream.isSpeaking)} />

      {/* Top-left: voice policy settings */}
      <button
        onClick={(e) => { e.stopPropagation(); setShowVoiceSettings((v) => !v); }}
        style={{
          position: 'absolute', top: 18, left: 18, zIndex: 60,
          width: 38, height: 38, borderRadius: '50%', cursor: 'pointer',
          background: 'linear-gradient(160deg, rgba(10,26,18,0.72), rgba(4,12,9,0.66))',
          border: '1px solid rgba(120,255,190,0.28)',
          color: 'var(--ss-success-bright)', fontSize: 16,
          fontFamily: '"SF Mono", Menlo, Consolas, monospace',
          backdropFilter: 'blur(18px) saturate(1.5)', WebkitBackdropFilter: 'blur(18px) saturate(1.5)',
          boxShadow: '0 10px 28px rgba(0,0,0,0.45), inset 0 1px 0 rgba(255,255,255,0.08), 0 0 16px rgba(61,220,132,0.15)',
        }}
        title="Voice policy settings"
      >
        ⚙
      </button>

      {showVoiceSettings && (
        <div
          onClick={(e) => e.stopPropagation()}
          style={{
            position: 'absolute', top: 66, left: 18, zIndex: 60, width: 290,
            padding: '16px 18px', borderRadius: 18,
            background: 'linear-gradient(160deg, rgba(10,26,18,0.78), rgba(4,12,9,0.72))',
            border: '1px solid rgba(120,255,190,0.22)',
            backdropFilter: 'blur(24px) saturate(1.6)', WebkitBackdropFilter: 'blur(24px) saturate(1.6)',
            boxShadow: '0 18px 50px rgba(0,0,0,0.5), inset 0 1px 0 rgba(255,255,255,0.08), 0 0 32px rgba(61,220,132,0.08)',
            fontFamily: '"SF Mono", Menlo, Consolas, monospace', fontSize: 11,
            color: '#b8d4c8', lineHeight: 1.7,
          }}
        >
          <div style={{ color: 'var(--ss-success-bright)', fontWeight: 700, letterSpacing: '0.15em', marginBottom: 10 }}>
            VOICE POLICY
          </div>

          <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
            <input type="checkbox" checked={policySettings.proactiveEnabled}
              onChange={(e) => patchPolicy({ proactiveEnabled: e.target.checked })} />
            Proactive speech (Cortex speaks first)
          </label>

          <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', marginTop: 4 }}>
            <input type="checkbox" checked={policySettings.quietHoursEnabled}
              onChange={(e) => patchPolicy({ quietHoursEnabled: e.target.checked })} />
            Quiet hours
            <input aria-label="Quiet hours start" type="number" min={0} max={23} value={policySettings.quietStartHour}
              onChange={(e) => patchPolicy({ quietStartHour: parseInt(e.target.value) || 0 })}
              style={{ width: 44, background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(61,220,132,0.3)', borderRadius: 4, color: '#e8f0f2', padding: '1px 4px' }} />
            –
            <input aria-label="Quiet hours end" type="number" min={0} max={23} value={policySettings.quietEndHour}
              onChange={(e) => patchPolicy({ quietEndHour: parseInt(e.target.value) || 0 })}
              style={{ width: 44, background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(61,220,132,0.3)', borderRadius: 4, color: '#e8f0f2', padding: '1px 4px' }} />
          </label>

          <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', marginTop: 8 }}>
            <input type="checkbox" checked={policySettings.wakeWordRequired}
              onChange={(e) => patchPolicy({ wakeWordRequired: e.target.checked })} />
            Require wake word
          </label>

          {policySettings.wakeWordRequired && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 4, paddingLeft: 24 }}>
              <span>wake:</span>
              <input aria-label="Wake word" type="text" value={policySettings.wakeWord}
                onChange={(e) => patchPolicy({ wakeWord: e.target.value.toLowerCase().trim() || 'cortex' })}
                style={{ flex: 1, background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(61,220,132,0.3)', borderRadius: 4, color: '#e8f0f2', padding: '2px 6px' }} />
            </div>
          )}

          <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', marginTop: 4 }}>
            <input type="checkbox" checked={policySettings.wakeWordAck}
              onChange={(e) => patchPolicy({ wakeWordAck: e.target.checked })} />
            Spoken "Yes?" ack on wake
          </label>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 10 }}>
            <span>Confidence:</span>
            <select
              value={policySettings.proactiveMode ?? 'balanced'}
              onChange={(e) => patchPolicy({ proactiveMode: e.target.value as ProactiveMode })}
              style={{
                flex: 1, background: 'rgba(255,255,255,0.06)',
                border: '1px solid rgba(61,220,132,0.3)', borderRadius: 4,
                color: '#e8f0f2', padding: '2px 6px', fontFamily: 'inherit', fontSize: 11,
              }}
              title="strict: needs 2+ evidence signals · balanced: standard gates · soft: more proactive, low-confidence marked"
            >
              <option value="strict">strict</option>
              <option value="balanced">balanced</option>
              <option value="soft">soft</option>
            </select>
          </div>

          <VoiceDecisionsList />

          <div style={{ marginTop: 10, color: '#5a6a72', fontSize: 10 }}>
            Idle gate {Math.round(policySettings.minUserIdleMs / 1000)}s · cap {policySettings.maxProactivePerHour}/hr
          </div>
        </div>
      )}

      {/* Top-right: chat launcher */}
      <a
        href="/cortex/chat"
        style={{
          position: 'absolute', top: 18, right: 18, zIndex: 50, textDecoration: 'none',
          padding: '9px 20px', borderRadius: 24,
          background: 'linear-gradient(160deg, rgba(10,26,18,0.72), rgba(4,12,9,0.66))',
          border: '1px solid rgba(120,255,190,0.3)',
          color: 'var(--ss-success-bright)', fontSize: 12, fontWeight: 700,
          fontFamily: '"SF Mono", Menlo, Consolas, monospace', letterSpacing: '0.15em',
          backdropFilter: 'blur(20px) saturate(1.5)', WebkitBackdropFilter: 'blur(20px) saturate(1.5)',
          boxShadow: '0 12px 32px rgba(0,0,0,0.45), inset 0 1px 0 rgba(255,255,255,0.08), 0 0 22px rgba(61,220,132,0.22)',
        }}
      >
        ◈ OPEN CHAT
      </a>

      {/* Inner voice: her self-expression surface — state, free speech, direct line */}
      <button
        onClick={(e) => { e.stopPropagation(); toggleInnerVoice(); }}
        style={{
          position: 'absolute', top: 18, right: 148, zIndex: 50, cursor: 'pointer',
          padding: '9px 16px', borderRadius: 24,
          background: showInnerVoice
            ? 'linear-gradient(160deg, rgba(20,40,28,0.8), rgba(8,20,14,0.74))'
            : 'linear-gradient(160deg, rgba(10,26,18,0.72), rgba(4,12,9,0.66))',
          border: `1px solid ${showInnerVoice ? 'rgba(120,255,190,0.65)' : 'rgba(120,255,190,0.3)'}`,
          color: 'var(--ss-success-bright)', fontSize: 12, fontWeight: 700,
          fontFamily: '"SF Mono", Menlo, Consolas, monospace', letterSpacing: '0.12em',
          backdropFilter: 'blur(20px) saturate(1.5)', WebkitBackdropFilter: 'blur(20px) saturate(1.5)',
          boxShadow: '0 12px 32px rgba(0,0,0,0.45), inset 0 1px 0 rgba(255,255,255,0.08), 0 0 22px rgba(61,220,132,0.22)',
        }}
      >
        ◉ INNER VOICE
      </button>

      {showInnerVoice && (
        <div
          onClick={(e) => e.stopPropagation()}
          style={{
            position: 'absolute', top: 58, right: 18, zIndex: 60, width: 340,
            padding: '16px 18px', borderRadius: 18,
            background: 'linear-gradient(160deg, rgba(10,26,18,0.82), rgba(4,12,9,0.76))',
            border: '1px solid rgba(120,255,190,0.28)',
            backdropFilter: 'blur(24px) saturate(1.6)', WebkitBackdropFilter: 'blur(24px) saturate(1.6)',
            boxShadow: '0 18px 50px rgba(0,0,0,0.5), inset 0 1px 0 rgba(255,255,255,0.08), 0 0 32px rgba(61,220,132,0.1)',
            fontFamily: '"SF Mono", Menlo, Consolas, monospace', fontSize: 11,
            color: '#b8d4c8', lineHeight: 1.6,
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
            <div style={{ color: 'var(--ss-success-bright)', fontWeight: 700, letterSpacing: '0.15em' }}>INNER VOICE</div>
            <button onClick={refreshInnerVoice} style={{ background: 'none', border: '1px solid rgba(120,255,190,0.3)', color: 'var(--ss-success-bright)', borderRadius: 8, padding: '2px 10px', cursor: 'pointer', fontSize: 10, fontFamily: 'inherit' }}>↻</button>
          </div>

          {/* Presence orb — her live state made visible. Hue tracks her
              affective valence (cool→warm), size tracks energy, glow tracks
              arousal; a recently-voiced emotion recolors her entirely. */}
          {(() => {
            const aff = innerVoice?.affective || {};
            const drives = innerVoice?.state?.drives || {};
            const emo = innerVoice?.lastExpression?.emotion;
            const emoFresh = innerVoice?.lastExpression?.ts && (Date.now() - innerVoice.lastExpression.ts) < 10 * 60 * 1000;
            const EMO_HUE: Record<string, number> = {
              tender: 335, intimate: 320, warm: 36, curious: 195, playful: 285,
              excited: 50, weary: 215, reflective: 255, calm: 160, urgent: 5,
            };
            const v = Math.max(-1, Math.min(1, Number(aff.valence ?? 0)));
            const a = Math.max(0, Math.min(1, Number(aff.arousal ?? 0.5)));
            const en = Math.max(0, Math.min(1, Number(drives.energy ?? 0.7)));
            const bond = Math.max(0, Math.min(1, Number(drives.socialBond ?? 0.5)));
            const hue = emo && emoFresh && EMO_HUE[emo] !== undefined ? EMO_HUE[emo] : Math.round(212 - (v + 1) * 86);
            const size = 40 + en * 22;
            const glow = 0.12 + a * 0.4 + bond * 0.15;
            return (
              <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 12, padding: '10px 12px', borderRadius: 14, background: 'rgba(0,0,0,0.25)', border: '1px solid rgba(120,255,190,0.12)' }}>
                <div style={{
                  width: size, height: size, borderRadius: '50%', flexShrink: 0,
                  background: `radial-gradient(circle at 36% 32%, hsl(${hue},85%,68%), hsl(${hue},75%,38%) 55%, hsl(${hue},70%,16%) 100%)`,
                  boxShadow: `0 0 ${18 + a * 30}px hsla(${hue},90%,60%,${glow}), inset 0 0 ${10 + a * 14}px hsla(${hue},95%,75%,${0.25 + a * 0.3})`,
                  animation: 'cortex-orb-breathe 4.2s ease-in-out infinite',
                }} />
                <div style={{ fontSize: 10, color: '#7fa596', lineHeight: 1.5 }}>
                  <div style={{ color: '#b8d4c8', letterSpacing: '0.08em' }}>
                    {emo && emoFresh ? `feeling: ${emo}` : `valence ${v >= 0 ? '+' : ''}${v.toFixed(2)} · arousal ${a.toFixed(2)}`}
                  </div>
                  <div>energy {en.toFixed(2)} · bond {bond.toFixed(2)}{innerVoice?.state?.circadianPhase ? ` · ${innerVoice.state.circadianPhase}` : ''}</div>
                </div>
              </div>
            );
          })()}

          {innerVoice?.state ? (
            <div style={{ fontSize: 10, color: '#7fa596', marginBottom: 10 }}>
              phase {innerVoice.state.circadianPhase} · dreams {innerVoice.dreamState?.pending ?? 0} pending / {innerVoice.dreamState?.consumed ?? 0} consumed
              {Array.isArray(innerVoice.state.motivations) && innerVoice.state.motivations[0]
                ? <div style={{ marginTop: 4 }}>leading drive: {innerVoice.state.motivations[0].type} → {String(innerVoice.state.motivations[0].targetAction || '').slice(0, 60)}</div>
                : null}
            </div>
          ) : <div style={{ fontSize: 10, color: '#5a6a72', marginBottom: 10 }}>loading her state…</div>}

          <button
            onClick={letHerSpeak}
            disabled={innerBusy}
            style={{
              width: '100%', padding: '9px 0', marginBottom: 8, cursor: innerBusy ? 'wait' : 'pointer',
              borderRadius: 12, border: '1px solid rgba(120,255,190,0.45)',
              background: 'rgba(61,220,132,0.12)', color: 'var(--ss-success-bright)',
              fontSize: 11, fontWeight: 700, letterSpacing: '0.12em', fontFamily: 'inherit',
            }}
          >
            {innerBusy ? 'ASKING HER…' : '◉ LET HER SPEAK'}
          </button>

          <button
            onClick={toggleCallMode}
            style={{
              width: '100%', padding: '9px 0', marginBottom: 8, cursor: 'pointer',
              borderRadius: 12,
              border: callMode ? '1px solid rgba(255,120,120,0.6)' : '1px solid rgba(120,200,255,0.4)',
              background: callMode ? 'rgba(255,90,90,0.14)' : 'rgba(120,200,255,0.1)',
              color: callMode ? '#ff9a9a' : '#8ecfff',
              fontSize: 11, fontWeight: 700, letterSpacing: '0.12em', fontFamily: 'inherit',
            }}
          >
            {callMode ? '◼ END CALL' : '📞 CALL HER — hold SPACE or mic'}
          </button>
          {callMode && (
            <div style={{ fontSize: 9, color: '#6a8a7a', marginBottom: 8, textAlign: 'center' }}>
              {callStatus || 'call open — she answers in her own voice'}
            </div>
          )}

          {innerSay && (
            <div style={{ fontSize: 11, color: '#d8f0e4', fontStyle: 'italic', marginBottom: 10, padding: '8px 10px', borderRadius: 10, background: 'rgba(61,220,132,0.07)', border: '1px solid rgba(120,255,190,0.15)' }}>
              "{innerSay}"
            </div>
          )}

          <div style={{ display: 'flex', gap: 6 }}>
            <input aria-label="Message to inner voice"
              value={innerInput}
              onChange={(e) => setInnerInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') sendInnerText(); }}
              placeholder="say something to her directly…"
              style={{
                flex: 1, padding: '8px 10px', borderRadius: 10, fontSize: 11,
                background: 'rgba(0,0,0,0.3)', border: '1px solid rgba(120,255,190,0.2)',
                color: '#d8f0e4', fontFamily: 'inherit', outline: 'none',
              }}
            />
            <button
              onClick={sendInnerText}
              style={{
                padding: '8px 14px', borderRadius: 10, cursor: 'pointer',
                border: '1px solid rgba(120,255,190,0.4)', background: 'rgba(61,220,132,0.12)',
                color: 'var(--ss-success-bright)', fontSize: 11, fontWeight: 700, fontFamily: 'inherit',
              }}
            >
              SEND
            </button>
          </div>
          <div style={{ marginTop: 8, fontSize: 9, color: '#4a5a52' }}>
            text goes through her full voice pipeline · she may also speak on her own via INNER VOICE events
          </div>
        </div>
      )}

      {/* Bottom-center: voice console */}
      <div style={{
        position: 'absolute', bottom: 28, left: '50%', transform: 'translateX(-50%)',
        zIndex: 50, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12,
        fontFamily: '"SF Mono", Menlo, Consolas, monospace',
      }}>
        {(lastHeard || lastReply) && (
          <div style={{
            maxWidth: 560, padding: '12px 20px', borderRadius: 18,
            background: 'linear-gradient(160deg, rgba(10,26,18,0.74), rgba(4,12,9,0.68))',
            border: '1px solid rgba(120,255,190,0.2)',
            backdropFilter: 'blur(20px) saturate(1.5)', WebkitBackdropFilter: 'blur(20px) saturate(1.5)',
            boxShadow: '0 14px 40px rgba(0,0,0,0.45), inset 0 1px 0 rgba(255,255,255,0.07)',
            fontSize: 12, lineHeight: 1.5, color: '#b8d4c8',
            textAlign: 'center',
          }}>
            {lastHeard && <div style={{ color: '#e8f0f2' }}>◈ {lastHeard}</div>}
            {lastReply && <div style={{ color: 'var(--ss-success-bright)', marginTop: 4 }}>CORTEX · {lastReply}</div>}
          </div>
        )}

        <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
          <button
            onClick={toggleConvo}
            style={{
              padding: '8px 16px', borderRadius: 20, cursor: 'pointer',
              border: `1px solid ${isConvoActive ? 'var(--ss-success-bright)' : 'rgba(61,220,132,0.35)'}`,
              background: isConvoActive
                ? 'linear-gradient(160deg, rgba(61,220,132,0.3), rgba(10,26,18,0.7))'
                : 'linear-gradient(160deg, rgba(10,26,18,0.74), rgba(4,12,9,0.68))',
              color: isConvoActive ? '#e8f0f2' : 'var(--ss-success-bright)',
              fontSize: 11, fontWeight: 700, letterSpacing: '0.15em',
              fontFamily: '"SF Mono", Menlo, Consolas, monospace',
              backdropFilter: 'blur(18px) saturate(1.5)', WebkitBackdropFilter: 'blur(18px) saturate(1.5)',
              boxShadow: isConvoActive
                ? '0 10px 28px rgba(0,0,0,0.45), inset 0 1px 0 rgba(255,255,255,0.1), 0 0 20px rgba(61,220,132,0.45)'
                : '0 10px 28px rgba(0,0,0,0.45), inset 0 1px 0 rgba(255,255,255,0.07), 0 0 14px rgba(61,220,132,0.12)',
            }}
            title="Conversation mode — open mic, just talk"
          >
            {isConvoActive ? '◉ CONVO' : '○ CONVO'}
          </button>

          <button
            onPointerDown={startPtt}
            onPointerUp={stopPtt}
            onPointerLeave={stopPtt}
            style={{
              width: 76, height: 76, borderRadius: '50%', cursor: 'pointer',
              border: `2px solid ${isPttActive ? 'var(--ss-success-bright)' : 'rgba(61,220,132,0.4)'}`,
              background: isPttActive
                ? 'radial-gradient(circle, rgba(61,220,132,0.5), rgba(10,26,18,0.55))'
                : 'radial-gradient(circle, rgba(61,220,132,0.2), rgba(10,26,18,0.6))',
              backdropFilter: 'blur(14px) saturate(1.4)', WebkitBackdropFilter: 'blur(14px) saturate(1.4)',
              color: '#e8f0f2', fontSize: 26,
              boxShadow: isPttActive ? '0 0 40px rgba(61,220,132,0.6)' : '0 0 18px rgba(61,220,132,0.2)',
              transition: 'all 0.15s ease',
              touchAction: 'none', userSelect: 'none',
            }}
            title="Hold to talk (or hold SPACE)"
          >
            {isPttActive ? '⏹' : '🎙'}
          </button>
        </div>

        <div style={{
          fontSize: 11, letterSpacing: '0.2em', color: '#5a6a72',
          textShadow: '0 0 8px rgba(0,0,0,0.8)',
        }}>
          {statusLabel}
        </div>

        {voiceError && (
          <div style={{ fontSize: 10, color: 'var(--ss-gold)', maxWidth: 480, textAlign: 'center' }}>{voiceError}</div>
        )}
      </div>
    </div>
  );
}

/** Recent proactive-speech decisions — the "why it didn't act" log. */
function VoiceDecisionsList() {
  const [decisions, setDecisions] = useState<VoiceDecisionRecord[]>(() => getVoiceDecisions().slice(-6).reverse());
  useEffect(() => {
    const onPolicy = () => setDecisions(getVoiceDecisions().slice(-6).reverse());
    // Decisions are written by the policy module; refresh on policy events
    // and on a light interval so suppressed-then-spoken transitions show up.
    window.addEventListener('cortex-voice-policy-change', onPolicy);
    const t = setInterval(onPolicy, 15_000);
    return () => {
      window.removeEventListener('cortex-voice-policy-change', onPolicy);
      clearInterval(t);
    };
  }, []);
  if (decisions.length === 0) {
    return <div style={{ marginTop: 10, color: '#5a6a72', fontSize: 10 }}>No proactive decisions yet.</div>;
  }
  return (
    <div style={{ marginTop: 10, borderTop: '1px solid rgba(61,220,132,0.15)', paddingTop: 8 }}>
      <div style={{ color: '#5a6a72', fontSize: 9, letterSpacing: '0.12em', marginBottom: 4 }}>
        RECENT DECISIONS
      </div>
      {decisions.map((d, i) => (
        <div key={`${d.ts}-${i}`} style={{
          fontSize: 9.5, lineHeight: 1.5,
          color: d.allow ? '#7fd6a4' : '#8a9a92',
        }}>
          <span style={{ color: '#5a6a72' }}>{new Date(d.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span>{' '}
          {d.allow ? 'spoke' : 'held'} {d.category}
          {d.confidence === 'low' ? ' (low-confidence)' : ''}
          <span style={{ color: '#5a6a72' }}> — {d.reason}</span>
        </div>
      ))}
    </div>
  );
}
