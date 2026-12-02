import React, { Suspense, lazy, useEffect, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Copy, Check, Volume2, ArrowDown } from 'lucide-react';
import {
  C, preprocessMarkdown, cortexMarkdownComponents,
  type ChatMessage,
} from './cortex-demo-helpers';
import type { CortexArtifact } from '../../lib/cortex-artifacts';

const ArtifactRenderer = lazy(() => import('./artifacts/ArtifactRenderer'));
import { useCortexChatMessages, setCortexChatMessages, getCortexChatSnapshot } from '../../lib/cortex-chat-store';
import { createSpeechArbiter } from '../../lib/cortex-tts-arbiter';
import type { CortexSignalBusPayload } from './CortexVisualizer';

const DRAWER_CSS = `
  @keyframes cx-drawer-in {
    from { transform: translateX(48px); opacity: 0; }
    to   { transform: translateX(0); opacity: 1; }
  }
  @keyframes cx-caret-blink {
    0%, 100% { opacity: 1; }
    50% { opacity: 0.15; }
  }
  @keyframes cx-shimmer-slide {
    0% { transform: translateX(-100%); }
    100% { transform: translateX(100%); }
  }
  @keyframes cx-wave-bar {
    0%, 100% { height: 4px; opacity: 0.45; }
    50% { height: 16px; opacity: 1; }
  }
  .cx-drawer-scroll::-webkit-scrollbar { width: 5px; }
  .cx-drawer-scroll::-webkit-scrollbar-thumb { background: rgba(148,233,255,0.18); border-radius: 3px; }
`;

const STATE_LABEL: Record<string, { label: string; color: string }> = {
  idle: { label: 'STANDBY', color: '#67e8f9' },
  listening: { label: 'LISTENING', color: '#34d399' },
  thinking: { label: 'PROCESSING', color: '#a78bfa' },
  speaking: { label: 'SPEAKING', color: '#67e8f9' },
  working: { label: 'WORKING', color: '#e879f9' },
};

function InlineProcessingBubble({ payload }: { payload: CortexSignalBusPayload }) {
  const isWorking = payload.state === 'working';
  const color = isWorking ? '#e879f9' : '#a78bfa';
  const badgeLabel = isWorking ? 'WORKING' : 'PROCESSING';
  const statusText = payload.text || (isWorking ? 'Executing system tools…' : 'Synthesizing response…');

  return (
    <div style={{ marginBottom: 14 }} className="cx-drawer-msg cx-inline-processing">
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 5 }}>
        <span style={{
          fontSize: 9, fontWeight: 700, letterSpacing: '0.28em',
          color: C.cyan,
          fontFamily: '"IBM Plex Mono", monospace',
        }}>
          CORTEX
        </span>
        <span style={{
          display: 'inline-flex', alignItems: 'center', gap: 5,
          padding: '2px 8px', borderRadius: 10,
          background: `${color}18`, border: `1px solid ${color}44`,
          fontSize: 8.5, fontWeight: 700, letterSpacing: '0.2em',
          color: color, fontFamily: '"IBM Plex Mono", monospace',
        }}>
          <span style={{
            width: 5, height: 5, borderRadius: '50%',
            background: color, boxShadow: `0 0 6px ${color}`,
            animation: 'pulse 1s infinite',
          }} />
          {badgeLabel}
        </span>
        {payload.tool && (
          <span style={{
            fontSize: 8.5, padding: '1px 5px', borderRadius: 2,
            background: 'rgba(232,121,249,0.18)', border: '1px solid rgba(232,121,249,0.45)',
            color: '#f0abfc', fontFamily: '"IBM Plex Mono", monospace', letterSpacing: '0.08em',
          }}>
            {payload.tool}()
          </span>
        )}
      </div>

      <div style={{
        padding: '10px 14px', borderRadius: 12,
        background: `linear-gradient(135deg, ${color}1f, rgba(6,10,18,0.5) 65%)`,
        backdropFilter: 'blur(14px)', WebkitBackdropFilter: 'blur(14px)',
        border: `1px solid ${color}4d`,
        boxShadow: `0 6px 24px rgba(0,0,0,0.3), 0 0 20px ${color}1f`,
        position: 'relative', overflow: 'hidden',
        display: 'flex', flexDirection: 'column', gap: 8,
      }}>
        {/* Shimmer line across top border */}
        <div style={{
          position: 'absolute', top: 0, left: 0, width: '100%', height: 1,
          background: `linear-gradient(90deg, transparent, ${color}, transparent)`,
          animation: 'cx-shimmer-slide 2.2s infinite ease-in-out',
        }} />

        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          {/* Animated 3-bar audio/computation waveform */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 3, height: 16 }}>
            <span style={{ width: 3, borderRadius: 2, background: color, animation: 'cx-wave-bar 0.9s infinite ease-in-out', animationDelay: '0ms' }} />
            <span style={{ width: 3, borderRadius: 2, background: color, animation: 'cx-wave-bar 0.9s infinite ease-in-out', animationDelay: '180ms' }} />
            <span style={{ width: 3, borderRadius: 2, background: color, animation: 'cx-wave-bar 0.9s infinite ease-in-out', animationDelay: '360ms' }} />
          </div>

          <div style={{
            fontSize: 12.5, lineHeight: 1.5,
            color: '#e8fbff', fontFamily: '"IBM Plex Mono", monospace',
            display: 'flex', alignItems: 'center', gap: 4, flex: 1,
            overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          }}>
            <span>{statusText}</span>
            <span style={{ color, animation: 'cx-caret-blink 0.8s infinite' }}>▌</span>
          </div>
        </div>

        {/* Real-time thought stream ticker */}
        {payload.thought && (
          <div style={{
            fontSize: 9.5, color: '#bae6fd', fontFamily: '"IBM Plex Mono", monospace',
            background: 'rgba(2, 6, 23, 0.7)', padding: '3px 8px', borderRadius: 3,
            border: '1px solid rgba(56, 189, 248, 0.25)',
            display: 'flex', gap: 6, alignItems: 'center',
            overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          }}>
            <span style={{ color: 'var(--ss-accent)', fontWeight: 700, letterSpacing: '0.1em' }}>THOUGHT:</span>
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{payload.thought}</span>
            <span style={{ color: 'var(--ss-accent)' }}>▮</span>
          </div>
        )}

        {/* Cognitive Multi-Stage Progress Bar */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <div style={{
            flex: 1, height: 4, background: 'rgba(15,23,42,0.85)', borderRadius: 2,
            border: `1px solid ${color}35`, overflow: 'hidden',
          }}>
            {typeof payload.missionProgress === 'number' && payload.missionProgress >= 0 ? (
              <div style={{
                width: `${Math.round(payload.missionProgress * 100)}%`, height: '100%',
                background: `linear-gradient(90deg, var(--ss-accent), ${color})`,
                transition: 'width 0.4s ease',
              }} />
            ) : (
              <div style={{
                width: '40%', height: '100%',
                background: `linear-gradient(90deg, transparent, ${color}, transparent)`,
                animation: 'cx-shimmer-slide 1.4s infinite ease-in-out',
              }} />
            )}
          </div>
          <span style={{
            fontSize: 9, fontWeight: 700, color, fontVariantNumeric: 'tabular-nums', fontFamily: '"IBM Plex Mono", monospace',
          }}>
            {typeof payload.missionProgress === 'number' && payload.missionProgress >= 0
              ? `${Math.round(payload.missionProgress * 100)}%`
              : isWorking ? '70%' : '35%'}
          </span>
        </div>
      </div>
    </div>
  );
}

const stripMarkdown = (md: string) =>
  md
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[#>*_`~|-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

// Split long replies into TTS-sized chunks on sentence boundaries so playback
// reads the ENTIRE message — matching what Cortex speaks live.
const chunkForSpeech = (text: string, size = 1800): string[] => {
  if (text.length <= size) return text ? [text] : [];
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > size) {
    let cut = rest.lastIndexOf('. ', size);
    if (cut < size * 0.5) cut = rest.lastIndexOf(' ', size);
    if (cut < size * 0.4) cut = size;
    chunks.push(rest.slice(0, cut + 1).trim());
    rest = rest.slice(cut + 1).trim();
  }
  if (rest) chunks.push(rest);
  return chunks;
};

interface TranscriptMessageProps {
  msg: ChatMessage;
  speaking: boolean;
  onSpeak: (msgId: string, text: string) => void;
}

function TranscriptMessage({ msg, speaking, onSpeak }: TranscriptMessageProps) {
  const [copied, setCopied] = useState(false);
  const isUser = msg.role === 'user';
  const isAi = msg.role === 'ai' || msg.role === 'cortex';

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(msg.content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch { }
  };

  if (msg.role === 'system' || msg.role === 'tool') {
    return (
      <div style={{ marginBottom: 10, opacity: 0.75 }}>
        <div style={{ fontSize: 9, letterSpacing: '0.24em', color: C.dim, marginBottom: 3 }}>
          {msg.role === 'tool' ? '◈ TOOL' : '◈ SYSTEM'}
        </div>
        <div style={{ fontSize: 11, color: C.dim, fontFamily: '"IBM Plex Mono", monospace', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
          {msg.content.slice(0, 600)}
        </div>
      </div>
    );
  }

  return (
    <div style={{ marginBottom: 14 }} className="cx-drawer-msg">
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 5 }}>
        <span style={{
          fontSize: 9, fontWeight: 700, letterSpacing: '0.28em',
          color: isUser ? 'rgba(148,233,255,0.55)' : C.cyan,
          fontFamily: '"IBM Plex Mono", monospace',
        }}>
          {isUser ? 'YOU' : 'CORTEX'}
        </span>
        {msg.streaming && (
          <span style={{
            width: 5, height: 5, borderRadius: '50%', background: C.cyan,
            boxShadow: `0 0 6px ${C.cyan}`, animation: 'pulse 1s infinite',
          }} />
        )}
        {isAi && !msg.streaming && (
          <button
            onClick={() => onSpeak(msg.id, msg.content)}
            title={speaking ? 'Stop playback' : 'Play response aloud'}
            style={{
              background: 'none', border: 'none', cursor: 'pointer',
              color: speaking ? 'var(--ss-accent-bright)' : 'rgba(148,233,255,0.4)', padding: 2,
              display: 'flex', alignItems: 'center',
            }}
          >
            <Volume2 size={11} />
          </button>
        )}
        <button
          onClick={copy}
          title="Copy"
          style={{
            marginLeft: isAi && !msg.streaming ? 0 : 'auto', background: 'none', border: 'none', cursor: 'pointer',
            color: copied ? 'var(--ss-success)' : 'rgba(148,233,255,0.4)', padding: 2,
            display: 'flex', alignItems: 'center',
          }}
        >
          {copied ? <Check size={11} /> : <Copy size={11} />}
        </button>
      </div>
      {isUser ? (
        <div style={{
          display: 'inline-block', maxWidth: '92%',
          background: 'rgba(148,233,255,0.16)',
          backdropFilter: 'blur(14px)', WebkitBackdropFilter: 'blur(14px)',
          border: '1px solid rgba(148,233,255,0.32)',
          borderRadius: '14px 14px 4px 14px',
          padding: '9px 13px',
          fontSize: 13, lineHeight: 1.55, color: C.user,
          boxShadow: '0 6px 24px rgba(0,0,0,0.28)',
        }}>
          {msg.content}
        </div>
      ) : (
        <div style={{
          fontSize: 13.5, lineHeight: 1.65, color: C.ai,
          padding: '11px 15px', borderRadius: 12,
          background: 'linear-gradient(135deg, rgba(103,232,249,0.16), rgba(167,139,250,0.11) 55%, rgba(4,8,14,0.38))',
          backdropFilter: 'blur(14px)', WebkitBackdropFilter: 'blur(14px)',
          border: '1px solid rgba(148,233,255,0.24)',
          boxShadow: '0 6px 24px rgba(0,0,0,0.28)',
        }}>
          <ReactMarkdown remarkPlugins={[remarkGfm]} components={cortexMarkdownComponents}>
            {preprocessMarkdown(msg.content)}
          </ReactMarkdown>
          {!msg.streaming && msg.meta?.artifacts && msg.meta.artifacts.length > 0 && (
            <Suspense fallback={null}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 8 }}>
                {msg.meta.artifacts.map((a: CortexArtifact) => (
                  <ArtifactRenderer
                    key={a.id}
                    artifact={a}
                    compact
                    onExpand={(art) => window.dispatchEvent(new CustomEvent('cortex-open-artifact', { detail: art }))}
                    onPin={(art) => window.dispatchEvent(new CustomEvent('cortex-pin-artifact', { detail: art }))}
                  />
                ))}
              </div>
            </Suspense>
          )}
          {msg.streaming && msg.content && (
            <span style={{ display: 'inline-block', width: 8, height: 15, background: C.cortex, borderRadius: 1, marginLeft: 2, verticalAlign: 'middle', animation: 'cx-caret-blink 0.9s steps(1) infinite' }} />
          )}
        </div>
      )}
    </div>
  );
}

interface CortexChatDrawerProps {
  open: boolean;
  onClose: () => void;
  payload: CortexSignalBusPayload;
  onSubmitText?: (text: string) => void;
}

function CortexChatDrawerInner({ open, onClose, payload, onSubmitText }: CortexChatDrawerProps) {
  const messages = useCortexChatMessages();
  const scrollRef = useRef<HTMLDivElement>(null);
  const [draft, setDraft] = useState('');
  const [chatMenuOpen, setChatMenuOpen] = useState(false);
  const [wakeWord, setWakeWord] = useState(() =>
    typeof localStorage !== 'undefined' && localStorage.getItem('cortex.wakeWord') === '1');
  const toggleWakeWord = () => {
    setWakeWord(v => {
      const next = !v;
      try { localStorage.setItem('cortex.wakeWord', next ? '1' : '0'); } catch {}
      return next;
    });
  };
  const [speakingId, setSpeakingId] = useState<string | null>(null);
  const [showJump, setShowJump] = useState(false);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audioUrlRef = useRef<string | null>(null);
  const speechCancelRef = useRef<(() => void) | null>(null);
  // Read-aloud is a cortana voice path outside useVoiceStream — it joins
  // the same cross-surface speech mutex so it can't talk over Cortex.
  const speechArbiterRef = useRef<ReturnType<typeof createSpeechArbiter> | null>(null);
  const speechArbiter = (speechArbiterRef.current ??= createSpeechArbiter('chat-drawer-readaloud'));
  const speechHbRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const clearSpeechHb = React.useCallback(() => {
    if (speechHbRef.current) { clearInterval(speechHbRef.current); speechHbRef.current = null; }
  }, []);
  const st = STATE_LABEL[payload.state] ?? STATE_LABEL.idle;
  const hydratedRef = useRef(false);
  const hydrateAttemptsRef = useRef(0);

  // Merge server-side history (disk backup) into the store by id — runs once
  // per mount, and retries (max 3) whenever the drawer opens with an empty
  // transcript, so a proxy restart mid-fetch doesn't lose the session.
  const hydrate = () => {
    if (hydratedRef.current && hydrateAttemptsRef.current > 0) return;
    if (hydrateAttemptsRef.current >= 3) return;
    hydrateAttemptsRef.current += 1;
    fetch('/api/cortex/chat-history', { cache: 'no-store' })
      .then((r) => r.json())
      .then((d) => {
        hydratedRef.current = true;
        const msgs = Array.isArray(d?.messages) ? d.messages : [];
        if (!msgs.length) return;
        const current = getCortexChatSnapshot().messages;
        const existingIds = new Set(current.map((m) => m.id));
        const newHistory = msgs
          .filter((m: any) => !existingIds.has(m.id))
          .map((m: any) => ({ ...m, streaming: false }));
        if (newHistory.length) {
          // Server holds the durable tail — prepend anything we're missing.
          setCortexChatMessages([...newHistory, ...current]);
        }
      })
      .catch(() => { /* retry on next open */ });
  };

  useEffect(() => {
    if (hydratedRef.current) return;
    hydrate();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Re-attempt hydration when the drawer opens and the transcript is empty
  // (e.g. first fetch raced a proxy restart).
  useEffect(() => {
    if (open && messages.length === 0) hydrate();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const isCortexBusy = payload.state === 'thinking' || payload.state === 'working';
  const lastMsg = messages[messages.length - 1];
  const isStreamingWithoutContent = Boolean(lastMsg && lastMsg.streaming && !lastMsg.content);
  const isWaitingAfterUser = Boolean(lastMsg && lastMsg.role === 'user');
  const isProcessing = isCortexBusy || isStreamingWithoutContent || isWaitingAfterUser;

  // Auto-scroll on new content / streaming growth / state transitions
  useEffect(() => {
    if (!open) return;
    const el = scrollRef.current;
    if (!el) return;
    const isNearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
    if (isNearBottom || isWaitingAfterUser) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages, open, payload.text, payload.state, isProcessing, isWaitingAfterUser]);

  // Jump to the latest message on every open and when async history
  // hydration lands — the drawer is a live console, not an archive.
  const lastCountRef = useRef(-1);
  useEffect(() => {
    if (!open) { lastCountRef.current = -1; return; }
    const justOpened = lastCountRef.current === -1;
    const hydrated = lastCountRef.current === 0 && messages.length > 0;
    lastCountRef.current = messages.length;
    if (!justOpened && !hydrated) return;
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const el = scrollRef.current;
        if (el) el.scrollTop = el.scrollHeight;
      });
    });
  }, [open, messages.length]);

  // Stop any in-flight playback when the drawer closes
  useEffect(() => {
    if (open) return;
    speechCancelRef.current?.();
    speechCancelRef.current = null;
    audioRef.current?.pause();
    speechSynthesis.cancel();
    clearSpeechHb();
    speechArbiter.release();
    setSpeakingId(null);
  }, [open, speechArbiter, clearSpeechHb]);

  useEffect(() => () => {
    speechCancelRef.current?.();
    audioRef.current?.pause();
    speechSynthesis.cancel();
    clearSpeechHb();
    speechArbiter.release();
    if (audioUrlRef.current) URL.revokeObjectURL(audioUrlRef.current);
  }, [speechArbiter, clearSpeechHb]);

  // Chat overflow menu — close on outside click / Escape / drawer close
  useEffect(() => {
    if (!chatMenuOpen) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as HTMLElement | null;
      if (t?.closest?.('[data-chat-menu]')) return;
      setChatMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setChatMenuOpen(false); };
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [chatMenuOpen]);
  useEffect(() => { if (!open) setChatMenuOpen(false); }, [open]);

  const stopSpeech = () => {
    speechCancelRef.current?.();
    speechCancelRef.current = null;
    audioRef.current?.pause();
    clearSpeechHb();
    speechArbiter.release();
    setSpeakingId(null);
  };

  const handleSpeak = async (msgId: string, rawText: string) => {
    if (speakingId === msgId) { stopSpeech(); return; }
    stopSpeech();
    // User clicked read-aloud — explicit intent, so barge in over whatever
    // surface is currently speaking (they yield on their next heartbeat).
    speechArbiter.steal();
    clearSpeechHb();
    speechHbRef.current = setInterval(() => {
      if (speechArbiter.heartbeat() === 'stolen') {
        speechCancelRef.current?.();
        speechCancelRef.current = null;
        clearSpeechHb();
        speechArbiter.release();
        setSpeakingId(null);
      }
    }, 1000);
    const text = stripMarkdown(rawText);
    const chunks = chunkForSpeech(text);
    if (!chunks.length) return;
    const urls: string[] = [];
    let idx = 0;
    let dead = false;
    speechCancelRef.current = () => {
      dead = true;
      urls.forEach((u) => URL.revokeObjectURL(u));
      urls.length = 0;
    };
    const cleanup = () => {
      if (speechCancelRef.current) { speechCancelRef.current(); speechCancelRef.current = null; }
      clearSpeechHb();
      speechArbiter.release();
      setSpeakingId(null);
    };
    const playNext = async () => {
      if (dead) return;
      if (idx >= chunks.length) { cleanup(); return; }
      try {
        // Primary conversational voice: Local server TTS chain (Pocket Cortana clone on :8911)
        // exactly matching Cortex conversational speech when typing.
        const res = await fetch('/api/cortex/tts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: chunks[idx], voice: (() => { try { return localStorage.getItem('cortex_cartesia_voice') || 'cortana'; } catch { return 'cortana'; } })() }),
        });
        if (res.ok) {
          const blob = await res.blob();
          if (blob.size > 200) {
            if (dead) return;
            const url = URL.createObjectURL(blob);
            urls.push(url);
            const audio = new Audio(url);
            audioRef.current = audio;
            audio.onended = () => { idx += 1; void playNext(); };
            audio.onerror = () => { idx += 1; void playNext(); };
            await audio.play();
            return;
          }
        }
        throw new Error('local tts empty');
      } catch {
        if (dead) return;
        // Neural TTS unreachable — read the remainder via browser speech, whole reply
        const rest = chunks.slice(idx).join(' ');
        try {
          speechSynthesis.cancel();
          const u = new SpeechSynthesisUtterance(rest.slice(0, 4000));
          u.rate = 1.02;
          u.onend = cleanup;
          speechSynthesis.speak(u);
        } catch { cleanup(); }
      }
    };
    setSpeakingId(msgId);
    void playNext();
  };

  const scrollToBottom = () => {
    const el = scrollRef.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  };

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    setShowJump(el.scrollHeight - el.scrollTop - el.clientHeight > 160);
  };

  if (!open) return null;

  const submitDraft = () => {
    const q = draft.trim();
    if (!q) return;
    setDraft('');
    if (onSubmitText) {
      onSubmitText(q);
    } else {
      window.location.href = `/cortex/chat?q=${encodeURIComponent(q)}`;
    }
  };

  return (
    <div
      data-cortex-chat-drawer=""
      role="dialog"
      aria-modal="true"
      aria-label="Cortex Uplink Chat"
      style={{
        position: 'absolute', top: 0, right: 0, bottom: 0, width: 'min(400px, 88vw)',
        zIndex: 42, display: 'flex', flexDirection: 'column',
        background: 'transparent',
        boxShadow: 'none',
        animation: 'cx-drawer-in 0.35s cubic-bezier(0.16,1,0.3,1) both',
        fontFamily: "'DM Sans', ui-sans-serif, system-ui, sans-serif",
        pointerEvents: 'none',
      }}>
      <style>{DRAWER_CSS}</style>

      {/* Overflow menu — floating glass chip, top-right. Replaces the old
          header bar so the drawer doesn't reserve a header row. */}
      <div data-chat-menu style={{ position: 'absolute', top: 78, right: 12, zIndex: 5, pointerEvents: 'auto' }}>
        <button
          onClick={() => setChatMenuOpen(v => !v)}
          title="Chat options"
          aria-label="Chat options"
          aria-haspopup="true"
          aria-expanded={chatMenuOpen}
          style={{
            width: 26, height: 26, borderRadius: 8, cursor: 'pointer',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            background: chatMenuOpen ? 'rgba(56,189,248,0.2)' : 'rgba(6,10,18,0.55)',
            border: `1px solid ${chatMenuOpen ? C.borderBright : C.border}66`,
            color: chatMenuOpen ? C.cyan : C.dim,
            backdropFilter: 'blur(12px)', WebkitBackdropFilter: 'blur(12px)',
            fontSize: 13, fontWeight: 700, letterSpacing: '0.05em',
            transition: 'all 0.2s',
          }}
        >⋯</button>
        {chatMenuOpen && (
          <div style={{
            position: 'absolute', top: 32, right: 0, width: 168,
            padding: 4, borderRadius: 10,
            background: 'rgba(6,10,18,0.92)',
            border: `1px solid ${C.border}88`,
            backdropFilter: 'blur(16px)', WebkitBackdropFilter: 'blur(16px)',
            boxShadow: '0 12px 32px rgba(0,0,0,0.55)',
            display: 'flex', flexDirection: 'column', gap: 2,
          }}>
            <div style={{ fontSize: 8, letterSpacing: '0.28em', color: 'rgba(148,233,255,0.4)', padding: '4px 8px 2px' }}>
              {st.label} · UPLINK
            </div>
            <a
              href="/cortex/chat"
              style={{
                textDecoration: 'none', padding: '7px 10px', borderRadius: 6,
                color: C.cyan, fontSize: 10, fontWeight: 600, letterSpacing: '0.16em',
                fontFamily: '"IBM Plex Mono", monospace',
              }}
            >OPEN FULL CHAT →</a>
            <button
              onClick={toggleWakeWord}
              style={{
                textAlign: 'left', padding: '7px 10px', borderRadius: 6, cursor: 'pointer',
                background: 'none', border: 'none',
                color: wakeWord ? C.cyan : C.dim, fontSize: 10, fontWeight: 600, letterSpacing: '0.16em',
                fontFamily: '"IBM Plex Mono", monospace',
              }}
            >WAKE WORD · {wakeWord ? 'ON' : 'OFF'}</button>
            <button
              onClick={() => { setChatMenuOpen(false); onClose(); }}
              style={{
                textAlign: 'left', padding: '7px 10px', borderRadius: 6, cursor: 'pointer',
                background: 'none', border: 'none',
                color: C.dim, fontSize: 10, fontWeight: 600, letterSpacing: '0.16em',
                fontFamily: '"IBM Plex Mono", monospace',
              }}
            >CLOSE DRAWER</button>
          </div>
        )}
      </div>

      {/* Transcript — transparent; bubbles carry their own glass */}
      <div className="cx-drawer-scroll" style={{ position: 'relative', flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0, pointerEvents: (messages.length > 0 || isProcessing) ? 'auto' : 'none', paddingTop: 34 }}>
        <div ref={scrollRef} onScroll={onScroll} style={{ flex: 1, overflowY: 'auto', padding: '12px 8px' }}>
        {messages.length === 0 && !isProcessing ? (
          <div style={{ padding: '40px 12px', textAlign: 'center' }}>
            <div style={{ fontSize: 10, letterSpacing: '0.34em', color: C.dim, marginBottom: 8 }}>— SILENT CHANNEL —</div>
            <div style={{ fontSize: 12, color: 'rgba(232,251,255,0.6)', lineHeight: 1.7 }}>
              No transcript yet. Speak or open full chat — everything Cortex says appears here live.
            </div>
          </div>
        ) : (
          <>
            {messages.map((m) => (
              <TranscriptMessage
                key={m.id}
                msg={m}
                speaking={speakingId === m.id}
                onSpeak={handleSpeak}
              />
            ))}
            {isProcessing && <InlineProcessingBubble payload={payload} />}
          </>
        )}
        </div>
        {showJump && (
          <button
            onClick={scrollToBottom}
            title="Jump to latest"
            style={{
              position: 'absolute', bottom: 10, left: '50%', transform: 'translateX(-50%)',
              display: 'flex', alignItems: 'center', gap: 5,
              padding: '5px 12px', borderRadius: 12, cursor: 'pointer',
              background: 'rgba(4,8,14,0.85)', border: `1px solid ${C.borderBright}`,
              color: C.cyan, fontSize: 9, fontWeight: 700, letterSpacing: '0.18em',
              fontFamily: '"IBM Plex Mono", monospace',
              backdropFilter: 'blur(8px)', boxShadow: '0 4px 16px rgba(0,0,0,0.4)',
            }}
          >
            <ArrowDown size={10} /> LATEST
          </button>
        )}
      </div>

      {/* Live caption — what Cortex is saying right now */}
      <div style={{
        padding: '8px 14px', margin: '0 4px',
        borderRadius: 12,
        background: 'rgba(6,10,18,0.45)',
        border: `1px solid ${C.border}55`,
        backdropFilter: 'blur(14px)', WebkitBackdropFilter: 'blur(14px)',
        flexShrink: 0,
        pointerEvents: 'auto',
      }}>
        <div style={{ fontSize: 8, letterSpacing: '0.32em', color: 'rgba(148,233,255,0.4)', marginBottom: 5 }}>
          ── LIVE TRANSMISSION ──
        </div>
        <div style={{
          fontSize: 12, lineHeight: 1.55, minHeight: 20,
          color: payload.text ? '#e8fbff' : 'rgba(148,233,255,0.35)',
          fontFamily: '"IBM Plex Mono", monospace',
          textShadow: payload.text ? `0 0 14px ${st.color}44` : 'none',
        }}>
          {payload.text || 'Awaiting signal'}
          {payload.text && <span style={{ color: st.color }}> ▌</span>}
        </div>
      </div>

      {/* Composer — floating glass bar at the bottom */}
      <div style={{
        display: 'flex', gap: 8, padding: '10px 12px', margin: '0 4px 4px',
        borderRadius: 14,
        background: 'rgba(6,10,18,0.55)',
        border: `1px solid ${C.borderBright}55`,
        backdropFilter: 'blur(16px)', WebkitBackdropFilter: 'blur(16px)',
        boxShadow: '0 10px 40px rgba(0,0,0,0.4)',
        flexShrink: 0,
        pointerEvents: 'auto',
      }}>
        <input aria-label="Chat message"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') submitDraft(); }}
          placeholder="Ask Cortex — voice & tools run here…"
          style={{
            flex: 1, padding: '9px 13px', borderRadius: 8, fontSize: 12,
            background: 'rgba(148,233,255,0.07)',
            border: `1px solid ${C.border}`,
            backdropFilter: 'blur(8px)', WebkitBackdropFilter: 'blur(8px)',
            color: C.text, outline: 'none', fontFamily: 'inherit',
          }}
        />
        <button
          onClick={submitDraft}
          style={{
            padding: '8px 14px', borderRadius: 6, cursor: 'pointer',
            background: 'rgba(103,232,249,0.10)', border: `1px solid ${C.borderBright}`,
            color: C.cyan, fontSize: 10, fontWeight: 700, letterSpacing: '0.18em',
            fontFamily: '"IBM Plex Mono", monospace',
          }}
        >
          SEND →
        </button>
      </div>
    </div>
  );
}

export const CortexChatDrawer = React.memo(CortexChatDrawerInner, (prev, next) => {
  return (
    prev.open === next.open &&
    prev.payload.state === next.payload.state &&
    prev.payload.text === next.payload.text &&
    prev.payload.stage === next.payload.stage &&
    prev.payload.tool === next.payload.tool &&
    prev.payload.thought === next.payload.thought
  );
});
