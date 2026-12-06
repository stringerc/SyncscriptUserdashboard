/**
 * CortexEveningDeck — 6:30 PM Interactive Proof-of-Work Presentation Modal.
 *
 * Displays Cortex's verified end-of-day slide deck across:
 *   1. Executive Scoreboard & Daily North-Star Goal
 *   2. Multi-Agent Execution DAG & ContextPassport Provenance
 *   3. Triaged Emails / SMS / Legal Motions & Drafted Deliverables
 *   4. GitHub Repository Commits & Diff Stats (per repo)
 *   5. Tier-2 Approvals Awaiting Your Decision Tonight
 *
 * Keyboard navigation: Left / Right / Space.
 */

import React, { useEffect, useState, useCallback } from 'react';
import type { EveningPresentation, PresentationSlide } from '../../lib/cortex-agents/evening-presentation';

const MONO = "'IBM Plex Mono', monospace";
const INK = '#e0f2fe';
const DIM = 'rgba(148,163,184,0.68)';

const TONE_BORDER: Record<string, string> = {
  positive: 'rgba(52,211,153,0.45)',
  accent: 'rgba(56,189,248,0.45)',
  warn: 'rgba(251,191,36,0.48)',
  neutral: 'rgba(148,163,184,0.22)',
};

export const CortexEveningDeck: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const [pres, setPres] = useState<EveningPresentation | null>(null);
  const [slideIdx, setSlideIdx] = useState(0);
  const [loading, setLoading] = useState(true);
  const [compiling, setCompiling] = useState(false);
  const [renderingBrag, setRenderingBrag] = useState(false);
  const [showBragReel, setShowBragReel] = useState(false);
  const [busyAction, setBusyAction] = useState(false);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadLatest = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/cortex/presentation/latest?autocompile=1', { cache: 'no-store' });
      const data = await res.json();
      if (data?.ok && data.presentation) {
        setPres(data.presentation);
        setSlideIdx(0);
      } else {
        setError(data?.error || 'Presentation unavailable');
      }
    } catch (e: any) {
      setError(e?.message || 'Failed to load 6:30 PM briefing');
    } finally {
      setLoading(false);
    }
  }, []);

  const recompile = useCallback(async () => {
    setCompiling(true);
    setError(null);
    try {
      const res = await fetch('/api/cortex/presentation/compile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const data = await res.json();
      if (data?.ok && data.presentation) {
        setPres(data.presentation);
        setSlideIdx(0);
      } else {
        setError(data?.error || 'Recompile failed');
      }
    } catch (e: any) {
      setError(e?.message || 'Recompile failed');
    } finally {
      setCompiling(false);
    }
  }, []);

  const renderBragMp4 = useCallback(async () => {
    setRenderingBrag(true);
    setError(null);
    setActionNotice(null);
    try {
      const res = await fetch('/api/cortex/presentation/render-brag', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dayKey: pres?.dayKey }),
      });
      const data = await res.json();
      if (data?.ok && data.presentation) {
        setPres(data.presentation);
        setShowBragReel(true);
        setActionNotice(
          `Rendered /brag MP4 (${data.brag?.durationSec || 20}s @ ${data.brag?.fps || 30}fps) in ${Math.round((data.brag?.renderMs || 0) / 1000)}s.`,
        );
      } else {
        setError(data?.error || 'Brag MP4 render failed');
      }
    } catch (e: any) {
      setError(e?.message || 'Brag MP4 render error');
    } finally {
      setRenderingBrag(false);
    }
  }, [pres?.dayKey]);

  const runWorktreeAction = useCallback(async (repoPath: string, action: 'merge' | 'discard') => {
    setBusyAction(true);
    setActionNotice(null);
    try {
      const res = await fetch('/api/cortex/presentation/worktree-action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repoPath, action, dayKey: pres?.dayKey }),
      });
      const data = await res.json();
      setActionNotice(data?.message || (data?.ok ? `Worktree ${action} completed` : data?.error || `Worktree ${action} failed`));
      await recompile();
    } catch (e: any) {
      setError(e?.message || `Worktree ${action} failed`);
    } finally {
      setBusyAction(false);
    }
  }, [pres?.dayKey, recompile]);

  const stageReplyDraft = useCallback(async (opts: { channel: 'gmail' | 'imessage'; subject: string; deliverablePath?: string; proposalId?: string }) => {
    setBusyAction(true);
    setActionNotice(null);
    try {
      const res = await fetch('/api/cortex/daily/stage-reply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(opts),
      });
      const data = await res.json();
      if (data?.ok) {
        setActionNotice(
          data.gmail?.openedInChrome
            ? `Opened Gmail Draft compose window for "${opts.subject}" (never auto-sent).`
            : `Staged ${opts.channel} reply draft locally at ${data.stagedPath || '.cortex-runtime/staged-replies'}.`,
        );
      } else {
        setError(data?.error || 'Failed to stage reply');
      }
    } catch (e: any) {
      setError(e?.message || 'Stage reply failed');
    } finally {
      setBusyAction(false);
    }
  }, []);

  useEffect(() => {
    loadLatest();
  }, [loadLatest]);

  const slides: PresentationSlide[] = pres?.slides || [];
  const clampedIdx = Math.max(0, Math.min(slides.length - 1, slideIdx));
  const slide = slides[clampedIdx];

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      if (e.key === 'ArrowRight' || e.key === ' ') {
        e.preventDefault();
        setSlideIdx((i) => Math.min(Math.max(0, slides.length - 1), i + 1));
      }
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setSlideIdx((i) => Math.max(0, i - 1));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, slides.length]);

  return (
    <div style={{
      position: 'fixed', inset: 0, zIndex: 45,
      background: 'rgba(2,4,12,0.94)', backdropFilter: 'blur(12px)',
      display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
      padding: 20, fontFamily: MONO, color: INK,
    }}>
      <div style={{
        width: 'min(960px, 95vw)', maxHeight: '90vh', display: 'flex', flexDirection: 'column',
        background: 'linear-gradient(160deg, rgba(10,16,32,0.98), rgba(5,9,20,0.98))',
        border: '1px solid rgba(56,189,248,0.28)', borderRadius: 10,
        boxShadow: '0 24px 70px rgba(0,0,0,0.65)', overflow: 'hidden',
      }}>
        {/* Header */}
        <div style={{
          display: 'flex', justifyContent: 'space-between', alignItems: 'center',
          padding: '12px 18px', borderBottom: '1px solid rgba(148,163,184,0.16)',
          background: 'rgba(15,23,42,0.75)',
        }}>
          <div>
            <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: '0.26em', color: '#38bdf8' }}>
              CORTEX 6:30 PM PROOF-OF-WORK BRIEFING
            </div>
            <div style={{ fontSize: 9, color: DIM, marginTop: 2 }}>
              {pres ? `${pres.longDate} · Shift ${pres.shiftMode} · ${pres.scoreboard.tasksCompleted} tasks · ${pres.scoreboard.gitCommits} commits` : 'Compiling verified workspace telemetry...'}
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <button onClick={() => setShowBragReel((v) => !v)} style={deckBtn('#a855f7', false)}>
              {showBragReel ? '▥ SLIDE VIEW' : '▶ BRAG REEL'}
            </button>
            <button onClick={renderBragMp4} disabled={renderingBrag} style={deckBtn('#34d399', renderingBrag)}>
              {renderingBrag ? 'RENDERING MP4…' : '🎬 RENDER BRAG MP4'}
            </button>
            <button onClick={recompile} disabled={compiling} style={deckBtn('#38bdf8', compiling)}>
              {compiling ? 'COMPILING…' : '↻ RECOMPILE'}
            </button>
            <button onClick={onClose} style={deckBtn('#94a3b8', false)}>✕ CLOSE</button>
          </div>
        </div>

        {/* Slide Body */}
        <div style={{ flex: 1, overflowY: 'auto', padding: '22px 26px' }} className="ambient-scrollbar">
          {loading && !pres && <div style={{ fontSize: 11, color: DIM }}>Assembling commits, DAG plans, and deliverables…</div>}
          {error && <div style={{ fontSize: 10, color: '#f87171', marginBottom: 12 }}>ERROR: {error}</div>}
          {actionNotice && <div style={{ fontSize: 10, color: '#34d399', marginBottom: 12, padding: '6px 10px', border: '1px solid rgba(52,211,153,0.35)', borderRadius: 4, background: 'rgba(52,211,153,0.08)' }}>{actionNotice}</div>}

          {showBragReel && (
            <div style={{ marginBottom: 18, background: 'rgba(2,6,23,0.85)', border: '1px solid rgba(168,85,247,0.38)', borderRadius: 8, padding: 12 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8, fontSize: 10, color: '#e9d5ff' }}>
                <span>/BRAG HYPERFRAMES PRESENTATION ({pres?.brag?.rendered ? 'RENDERED MP4 + POSTER READY' : 'INTERACTIVE MOTION COMPOSITION PREVIEW'})</span>
                <span style={{ color: DIM }}>{pres?.brag?.musicTrack || 'happy-beats-business-moves-vol-12'}</span>
              </div>
              {pres?.brag?.rendered ? (
                <video
                  controls
                  poster={`/api/cortex/presentation/media/brag.jpg?v=${pres.generatedAt}`}
                  src={`/api/cortex/presentation/media/brag.mp4?v=${pres.generatedAt}`}
                  style={{ width: '100%', aspectRatio: '16 / 9', borderRadius: 6, background: '#000' }}
                />
              ) : (
                <iframe
                  title="Brag Hyperframes Composition"
                  src={`/api/cortex/presentation/media/composition/index.html?v=${pres?.generatedAt || 0}`}
                  style={{ width: '100%', aspectRatio: '16 / 9', border: 'none', borderRadius: 6, background: '#070b14' }}
                />
              )}
            </div>
          )}

          {slide && (
            <div>
              <div style={{ fontSize: 9, letterSpacing: '0.22em', color: '#38bdf8', fontWeight: 700, marginBottom: 6 }}>
                {slide.kicker} · SLIDE {clampedIdx + 1} / {slides.length}
              </div>
              <h2 style={{ margin: '0 0 6px', fontSize: 20, color: '#f8fafc', fontFamily: 'Inter, system-ui, sans-serif' }}>
                {slide.title}
              </h2>
              {slide.subtitle && (
                <p style={{ margin: '0 0 18px', fontSize: 12, color: DIM, lineHeight: 1.5, fontFamily: 'Inter, system-ui, sans-serif' }}>
                  {slide.subtitle}
                </p>
              )}

              {slide.metrics && slide.metrics.length > 0 && (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(145px, 1fr))', gap: 10, marginBottom: 18 }}>
                  {slide.metrics.map((m) => (
                    <div key={m.label} style={{
                      background: 'rgba(15,23,42,0.8)',
                      border: `1px solid ${TONE_BORDER[m.tone || 'neutral']}`,
                      borderRadius: 6, padding: '10px 12px',
                    }}>
                      <div style={{ fontSize: 18, fontWeight: 800, color: '#f8fafc' }}>{m.value}</div>
                      <div style={{ fontSize: 8, letterSpacing: '0.12em', color: DIM, textTransform: 'uppercase', marginTop: 3 }}>
                        {m.label}
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {slide.highlights.length > 0 && (
                <ul style={{ margin: '0 0 16px', paddingLeft: 18, display: 'grid', gap: 7, fontSize: 12, lineHeight: 1.5, color: '#cbd5e1', fontFamily: 'Inter, system-ui, sans-serif' }}>
                  {slide.highlights.map((h, i) => <li key={i}>{h}</li>)}
                </ul>
              )}

              {slide.repo && (
                <div style={{ background: 'rgba(2,6,23,0.7)', border: '1px solid rgba(148,163,184,0.18)', borderRadius: 6, padding: 12 }}>
                  <div style={{ fontSize: 10, color: DIM, marginBottom: 8 }}>
                    Branch <span style={{ color: '#38bdf8' }}>{slide.repo.branch}</span> · {slide.repo.commits.length} commit(s) · +{slide.repo.totalInsertions}/-{slide.repo.totalDeletions} lines · {slide.repo.dirtyFiles} dirty
                  </div>
                  {slide.repo.commits.length === 0 ? (
                    <div style={{ fontSize: 10, color: DIM }}>No commits pushed since midnight in this repository.</div>
                  ) : (
                    <div style={{ display: 'grid', gap: 5 }}>
                      {slide.repo.commits.slice(0, 10).map((c) => (
                        <div key={c.hash} style={{ fontSize: 10, display: 'flex', gap: 8, alignItems: 'baseline' }}>
                          <code style={{ color: '#38bdf8' }}>{c.shortHash}</code>
                          <span style={{ color: INK, flex: 1 }}>{c.subject}</span>
                          <span style={{ color: '#34d399', whiteSpace: 'nowrap' }}>+{c.insertions}/-{c.deletions}</span>
                        </div>
                      ))}
                    </div>
                  )}
                  {slide.repo.worktree && (
                    <div style={{ marginTop: 12, borderTop: '1px dashed rgba(56,189,248,0.28)', paddingTop: 10 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 6 }}>
                        <div style={{ fontSize: 10, color: '#bae6fd', fontWeight: 700 }}>
                          ISOLATED WORKTREE: <code>{slide.repo.worktree.branch}</code> ({slide.repo.worktree.aheadCommits.length} commit(s) · {slide.repo.worktree.dirtyFiles} dirty)
                        </div>
                        <div style={{ display: 'flex', gap: 6 }}>
                          <button
                            disabled={busyAction}
                            onClick={() => runWorktreeAction(slide.repo!.path, 'merge')}
                            style={deckBtn('#34d399', busyAction)}
                          >
                            MERGE WORKTREE
                          </button>
                          <button
                            disabled={busyAction}
                            onClick={() => runWorktreeAction(slide.repo!.path, 'discard')}
                            style={deckBtn('#f87171', busyAction)}
                          >
                            DISCARD
                          </button>
                        </div>
                      </div>
                      {slide.repo.worktree.diffStat && (
                        <pre style={{ margin: 0, fontSize: 9, color: DIM, whiteSpace: 'pre-wrap' }}>{slide.repo.worktree.diffStat}</pre>
                      )}
                    </div>
                  )}
                </div>
              )}

              {slide.deliverables && slide.deliverables.length > 0 && (
                <div style={{ display: 'grid', gap: 8, marginTop: 12 }}>
                  {slide.deliverables.map((d) => (
                    <div key={d.file} style={{ background: 'rgba(15,23,42,0.75)', border: '1px solid rgba(56,189,248,0.2)', borderRadius: 6, padding: 10 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, fontSize: 10, color: '#bae6fd', fontWeight: 700 }}>
                        <span>{d.title}</span>
                        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                          <span style={{ color: DIM }}>{d.file} ({d.bytes} B)</span>
                          <button
                            disabled={busyAction}
                            onClick={() => stageReplyDraft({ channel: 'gmail', subject: d.title, deliverablePath: d.path })}
                            style={deckBtn('#fbbf24', busyAction)}
                          >
                            OPEN GMAIL DRAFT
                          </button>
                        </div>
                      </div>
                      <pre style={{ margin: '6px 0 0', whiteSpace: 'pre-wrap', fontSize: 9, color: DIM, maxHeight: 110, overflowY: 'auto' }}>
                        {d.preview}
                      </pre>
                    </div>
                  ))}
                </div>
              )}

              {slide.proposals && slide.proposals.length > 0 && (
                <div style={{ display: 'grid', gap: 6, marginTop: 12 }}>
                  {slide.proposals.map((p) => (
                    <div key={p.id} style={{ background: 'rgba(251,191,36,0.06)', border: '1px solid rgba(251,191,36,0.28)', borderRadius: 6, padding: 9, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                      <div style={{ fontSize: 10, color: INK }}>
                        <span style={{ color: '#fbbf24', fontWeight: 700 }}>[{p.agentId.toUpperCase()}]</span> {p.title}
                      </div>
                      <button
                        disabled={busyAction}
                        onClick={() => stageReplyDraft({ channel: 'gmail', subject: p.title, proposalId: p.id })}
                        style={deckBtn('#fbbf24', busyAction)}
                      >
                        STAGE GMAIL DRAFT
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer Controls */}
        <div style={{
          display: 'flex', justifyContent: 'space-between', alignItems: 'center',
          padding: '10px 18px', borderTop: '1px solid rgba(148,163,184,0.16)',
          background: 'rgba(15,23,42,0.75)',
        }}>
          <button onClick={() => setSlideIdx((i) => Math.max(0, i - 1))} disabled={clampedIdx <= 0} style={deckBtn('#38bdf8', clampedIdx <= 0)}>
            ← PREV
          </button>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', justifyContent: 'center' }}>
            {slides.map((s, i) => (
              <button
                key={s.id}
                onClick={() => setSlideIdx(i)}
                style={{
                  background: i === clampedIdx ? 'rgba(56,189,248,0.28)' : 'rgba(148,163,184,0.1)',
                  border: `1px solid ${i === clampedIdx ? '#38bdf8' : 'rgba(148,163,184,0.25)'}`,
                  color: i === clampedIdx ? '#e0f2fe' : DIM,
                  fontFamily: MONO, fontSize: 8, padding: '3px 8px', borderRadius: 4, cursor: 'pointer',
                }}
              >
                {i + 1}
              </button>
            ))}
          </div>
          <button onClick={() => setSlideIdx((i) => Math.min(slides.length - 1, i + 1))} disabled={clampedIdx >= slides.length - 1} style={deckBtn('#38bdf8', clampedIdx >= slides.length - 1)}>
            NEXT →
          </button>
        </div>
      </div>
    </div>
  );
};

function deckBtn(color: string, disabled: boolean): React.CSSProperties {
  return {
    background: disabled ? 'rgba(148,163,184,0.06)' : `${color}1c`,
    border: `1px solid ${disabled ? 'rgba(148,163,184,0.15)' : `${color}66`}`,
    color: disabled ? 'rgba(148,163,184,0.4)' : color,
    fontFamily: MONO, fontSize: 9, letterSpacing: '0.14em',
    padding: '5px 12px', borderRadius: 4, cursor: disabled ? 'default' : 'pointer',
  };
}

export default CortexEveningDeck;
