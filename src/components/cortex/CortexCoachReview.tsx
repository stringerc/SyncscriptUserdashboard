/**
 * CortexCoachReview — live execution-coach verdict feed.
 *
 * Every pre-dispatch coaching verdict (phone calls, cortex_coach tool
 * evaluations) plus the recipient graph it learns from. Data comes from
 * GET /api/cortex/coach/verdicts, polled every 30s — the coaching layer
 * as a live glance, not a log dive.
 */
import React, { useEffect, useState } from 'react';
import { C } from './cortex-demo-helpers';

const MONO = '"IBM Plex Mono", ui-monospace, monospace';

const VERDICT_META: Record<string, { label: string; color: string }> = {
  proceed: { label: 'PROCEED', color: C.green },
  revise: { label: 'REVISE', color: C.amber },
  hold: { label: 'HOLD', color: C.red },
};

function timeAgo(ts: number): string {
  const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

interface CoachVerdictRow {
  ts?: number;
  recipient?: string;
  action?: string;
  verdict?: string;
  reception?: string;
  confidence?: number;
  score?: number | null;
  deliberation?: { persona: string; position: string }[];
  findings?: { kind: string; severity: string; claim: string }[];
  durationMs?: number;
  goalId?: string;
  revisionOf?: number;
  revisionImproved?: boolean | null;
}

interface RecipientRow {
  ref: string;
  name?: string;
  outboundCount?: number;
  inboundCount?: number;
  responseLatencySamples?: number[];
  stanceHistory?: { at: number; stance: string; note?: string }[];
  topics?: string[];
  updatedAt?: number;
}

interface CalibrationBand { n: number; replies: number; replyRate: number }
interface CalibrationReport {
  resolved: number; pending: number; uncalibrated: boolean;
  bands: Record<string, CalibrationBand>;
  meanConfidence: number | null; overallReplyRate: number | null;
}

export function CortexCoachReview() {
  const [verdicts, setVerdicts] = useState<CoachVerdictRow[]>([]);
  const [recipients, setRecipients] = useState<RecipientRow[]>([]);
  const [calibration, setCalibration] = useState<CalibrationReport | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const r = await fetch('/api/cortex/coach/verdicts', { cache: 'no-store' });
        const j = await r.json();
        if (!alive) return;
        if (j.ok) { setVerdicts(j.verdicts || []); setRecipients(j.recipients || []); setCalibration(j.calibration || null); setError(null); }
        else setError(j.error || 'coach feed unavailable');
      } catch (e: any) {
        if (alive) setError(String(e?.message || e));
      }
    };
    load();
    const t = setInterval(load, 30_000);
    return () => { alive = false; clearInterval(t); };
  }, []);

  return (
    <div style={{
      height: '100%', overflowY: 'auto', padding: '12px 14px',
      fontFamily: MONO, color: C.text, background: C.bg,
      display: 'flex', flexDirection: 'column', gap: 10,
    }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
        <div style={{ fontSize: 12, letterSpacing: 2, color: C.cyan }}>EXECUTION COACH</div>
        <div style={{ fontSize: 9, color: C.dim }}>
          {error ? error : `${verdicts.length} verdicts · ${recipients.length} recipients`}
        </div>
      </div>

      <div style={{ fontSize: 9, color: C.dim, border: `1px solid ${C.border}`, borderRadius: 4, padding: '6px 8px' }}>
        Pre-dispatch reception checks on outbound calls, messages and documents — simulated through the recipient's observed history, evidence-cited, advisory by default.
      </div>

      {/* Calibration strip — are the reception forecasts actually right? */}
      {calibration && (
        <div style={{ fontFamily: MONO, fontSize: 9, color: C.dim, border: `1px solid ${C.border}`, borderRadius: 4, padding: '6px 8px' }}>
          <span style={{ color: C.cyan, letterSpacing: 1 }}>CALIBRATION </span>
          {calibration.uncalibrated ? (
            <span>uncalibrated — {calibration.resolved} resolved outcome{calibration.resolved === 1 ? '' : 's'}, {calibration.pending} pending (need ~5 to score)</span>
          ) : (
            <span>
              {calibration.resolved} resolved · {calibration.pending} pending · reply rate {calibration.overallReplyRate != null ? `${Math.round(calibration.overallReplyRate * 100)}%` : '—'}
              {calibration.meanConfidence != null ? ` · mean confidence ${Math.round(calibration.meanConfidence * 100)}%` : ''}
              {Object.entries(calibration.bands).map(([band, b]) => (
                <span key={band}> · {band}: pred→{Math.round(b.replyRate * 100)}% hit (n={b.n})</span>
              ))}
            </span>
          )}
        </div>
      )}

      {verdicts.length === 0 && (
        <div style={{ fontSize: 10, color: C.dim }}>
          No coached actions yet — place a call via cortex_phone_call or evaluate a draft via cortex_coach and verdicts appear here.
        </div>
      )}

      {verdicts.map((v, i) => {
        const meta = VERDICT_META[v.verdict || ''] || { label: v.verdict?.toUpperCase() || '?', color: C.dim };
        return (
          <div key={i} style={{ border: `1px solid ${C.border}`, borderRadius: 4, padding: '8px 10px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ fontSize: 8.5, fontWeight: 800, letterSpacing: '0.1em', color: meta.color, border: `1px solid ${meta.color}55`, borderRadius: 2, padding: '0 5px' }}>
                {meta.label}
              </span>
              <span style={{ fontSize: 10, color: C.text, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {v.recipient} · {v.action}
              </span>
              <span style={{ fontSize: 8.5, color: C.dim }}>{v.ts ? timeAgo(v.ts) : ''}</span>
            </div>
            {typeof v.revisionOf === 'number' && (
              <div style={{ fontSize: 8.5, marginTop: 3 }}>
                <span style={{ color: C.purple || C.cyan }}>↻ recheck</span>
                {v.revisionImproved === true && <span style={{ color: C.green || C.cyan }}> — reception improved</span>}
                {v.revisionImproved === false && <span style={{ color: C.amber }}> — no improvement</span>}
              </div>
            )}
            {v.reception && v.reception !== 'unknown' && (
              <div style={{ fontSize: 9, color: C.dim, marginTop: 4 }}>
                reception: <span style={{ color: C.cyan }}>{v.reception}</span>
                {typeof v.confidence === 'number' ? ` (${Math.round(v.confidence * 100)}%)` : ''}
                {typeof v.score === 'number' ? <> · score <span style={{ color: v.score >= 70 ? C.green : v.score >= 40 ? C.amber : C.red }}>{v.score}</span></> : null}
              </div>
            )}
            {(v.deliberation || []).length > 0 && (
              <div style={{ marginTop: 4 }}>
                {v.deliberation!.slice(0, 3).map((d, j) => (
                  <div key={j} style={{ fontSize: 8.5, color: C.dim }}>
                    <span style={{ color: C.purple || C.cyan }}>{d.persona}</span>: {d.position}
                  </div>
                ))}
              </div>
            )}
            {(v.findings || []).slice(0, 3).map((f, j) => (
              <div key={j} style={{ fontSize: 9, color: f.severity === 'block' ? C.red : f.severity === 'caution' ? C.amber : C.dim, marginTop: 3 }}>
                [{f.severity}] {f.claim}
              </div>
            ))}
          </div>
        );
      })}

      {recipients.length > 0 && (
        <div>
          <div style={{ fontFamily: MONO, fontSize: 9, letterSpacing: 1.5, color: C.dim, textTransform: 'uppercase', marginBottom: 4 }}>
            RECIPIENT GRAPH
          </div>
          {recipients.slice(0, 12).map((r) => {
            const lat = r.responseLatencySamples?.length
              ? [...r.responseLatencySamples].sort((a, b) => a - b)[Math.floor(r.responseLatencySamples.length / 2)]
              : null;
            const lastStance = r.stanceHistory?.[r.stanceHistory.length - 1];
            return (
              <div key={r.ref} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '3px 2px', borderBottom: '1px solid rgba(148,163,184,0.07)', fontSize: 9.5 }}>
                <span style={{ color: C.text, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {r.name || r.ref}
                </span>
                <span style={{ color: C.dim }}>{r.outboundCount || 0}→ / {(r.inboundCount || 0)}←</span>
                {lat != null && <span style={{ color: C.dim }}>{Math.round(lat / 3600_000)}h reply</span>}
                {lastStance && <span style={{ color: C.amber }}>{lastStance.stance}</span>}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
