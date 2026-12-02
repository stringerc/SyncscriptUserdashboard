/**
 * CortexFoundryNav shared UI kit — palette constants, FoundryView type,
 * nav item catalog, ET-time venture schedule helpers, and the Lamp/Panel/
 * Row primitives every panel renders through. Extracted verbatim.
 */

import React from 'react';

export const MONO = "'IBM Plex Mono', monospace";
export const INK = '#e0f2fe';
export const DIM = 'rgba(148,163,184,0.55)';

export type FoundryView = 'dashboard' | 'tasks' | 'goals' | 'strategic' | 'coach' | 'calendar' | 'agents' | 'models' | 'missions' | 'counsel' | 'simulation' | 'recon' | 'reel' | 'campaigns' | 'inbox' | 'incidents' | 'standup' | 'messages' | 'ventures' | 'evolution' | 'resonance';

export const NAV_ITEMS: { id: FoundryView; glyph: string; label: string; hint: string }[] = [
  { id: 'dashboard', glyph: '◈', label: 'DASHBOARD', hint: 'Mission Control tower board' },
  { id: 'simulation', glyph: '🔮', label: 'SIMULATION', hint: 'MiroFish-style Scenario Simulation Arena' },
  { id: 'recon', glyph: '🎯', label: 'RECON', hint: 'Competitor Intelligence Radar' },
  { id: 'counsel', glyph: '⚖', label: 'COUNSEL', hint: 'Go/No-Go deliberation & Belief Clashes' },
  { id: 'tasks', glyph: '▤', label: 'TASKS', hint: 'Agent task ledger' },
  { id: 'goals', glyph: '◎', label: 'GOALS', hint: 'Life-goal model & drift' },
  { id: 'strategic', glyph: '✦', label: 'STRATEGIC', hint: 'Live strategic review — goal health, drift & forecasts' },
  { id: 'coach', glyph: '◉', label: 'COACH', hint: 'Execution coach — pre-dispatch verdicts & recipient graph' },
  { id: 'calendar', glyph: '▦', label: 'CALENDAR', hint: 'Upcoming events (48h)' },
  { id: 'agents', glyph: '✦', label: 'AGENTS', hint: 'Mission Control roster' },
  { id: 'models', glyph: '⬡', label: 'MODELS', hint: 'Agent model pins + NIM key-pool health' },
  { id: 'missions', glyph: '▶', label: 'MISSIONS', hint: 'Deep-work mission log' },
  { id: 'reel', glyph: '🎬', label: 'REEL', hint: 'Sprint briefing + rendered video library' },
  { id: 'campaigns', glyph: '📣', label: 'CAMPAIGNS', hint: 'Launch campaigns — funnel, verified posts & kill-switch' },
  { id: 'standup', glyph: '⚡', label: 'STANDUP', hint: 'Fleet roll call & daily bids' },
  { id: 'inbox', glyph: '✉', label: 'INBOX', hint: 'Proposals awaiting your decision' },
  { id: 'incidents', glyph: '⚠', label: 'INCIDENTS', hint: 'Failure ticket ledger' },
  { id: 'messages', glyph: '⇄', label: 'COMMS', hint: 'Agent message bus + voice engines' },
  { id: 'resonance', glyph: '∿', label: 'RESONANCE', hint: 'Fleet coherence — R(t), tail health, shadow actuation' },
  { id: 'ventures', glyph: '◈', label: 'VENTURES', hint: 'Enterprise scope — OMNI / GOVTECH / CORTEX' },
  { id: 'evolution', glyph: '◉', label: 'EVOLUTION', hint: 'Evals, instincts & governed self-improvement' },
];

export const HEALTH_COLOR: Record<string, string> = { nominal: '#34d399', degraded: '#fbbf24', critical: '#f87171', 'no-data': '#64748b' };

// ── Venture schedule → calendar events ──────────────────────────────────────
// Posting windows are defined in America/New_York (buyer-peak ET). Convert an
// ET wall time on a given local Date to the real UTC instant.
const ET_DAY_INDEX: Record<string, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
const ET_DTF = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
function etOffsetMs(utcMs: number): number {
  const p: Record<string, string> = {};
  for (const part of ET_DTF.formatToParts(new Date(utcMs))) p[part.type] = part.value;
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second) - utcMs;
}
function etWallToUtc(day: Date, hour: number, minute: number): number {
  const guess = Date.UTC(day.getFullYear(), day.getMonth(), day.getDate(), hour, minute);
  return guess - etOffsetMs(guess);
}
/** Expand a venture card's real schedule (posting windows, next cycle) into
 *  dated calendar events for the next 14 days. ventureId set → chip filters. */
export function ventureScheduleEvents(v: any): any[] {
  const out: any[] = [];
  const label = String(v?.callSign || v?.name || v?.id || 'VENTURE').toUpperCase();
  const windows = v?.postingWindows?.windows;
  if (Array.isArray(windows) && windows.length) {
    const now = Date.now();
    const horizon = now + 14 * 86400_000;
    for (let d = 0; d < 15; d++) {
      // Day-of-week must be the ET calendar day, not local — windows are ET.
      const probe = new Date(now + d * 86400_000);
      const ep: Record<string, string> = {};
      for (const part of ET_DTF.formatToParts(probe)) ep[part.type] = part.value;
      const etDowName = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short' }).format(probe).toLowerCase();
      const dow = ET_DAY_INDEX[etDowName];
      // Anchor on the ET calendar date (local noon avoids DST edge cases).
      const day = new Date(+ep.year, +ep.month - 1, +ep.day, 12);
      const win = windows.find((w: any) => Array.isArray(w?.days) && w.days.includes(dow));
      if (!win) continue;
      for (const t of win.times || []) {
        const [h, m] = String(t).split(':').map(Number);
        if (!Number.isFinite(h) || !Number.isFinite(m)) continue;
        const start = etWallToUtc(day, h, m);
        if (start > now && start <= horizon) {
          out.push({ id: `vp-${v.id}-${start}`, title: `${label} · POST`, start, end: start + 30 * 60_000, kind: 'venture', ventureId: v.id });
        }
      }
    }
  }
  const nextRun = Number(v?.nextRunAt || 0);
  if (v?.status === 'active' && nextRun > Date.now()) {
    out.push({ id: `vr-${v.id}-next`, title: `${label} · CYCLE`, start: nextRun, end: nextRun + 15 * 60_000, kind: 'venture', ventureId: v.id });
  }
  return out;
}
export const STATUS_COLOR: Record<string, string> = {
  running: '#34d399', working: '#34d399', queued: '#fbbf24',
  completed: '#67e8f9', failed: '#f87171', error: '#f87171',
  cancelled: '#64748b', resolved: '#34d399', open: '#f87171',
  healthy: '#34d399', degraded: '#fbbf24', down: '#f87171', idle: '#64748b',
};

export function Lamp({ status }: { status: string }) {
  const c = STATUS_COLOR[status] || DIM;
  return <span style={{ width: 6, height: 6, borderRadius: '50%', background: c, boxShadow: c === 'var(--ss-success)' ? `0 0 5px ${c}` : 'none', flexShrink: 0 }} />;
}

export function Panel({ title, right, onClose, children }: { title: string; right?: React.ReactNode; onClose?: () => void; children: React.ReactNode }) {
  return (
    <div style={{
      position: 'absolute', left: 80, top: '50%', transform: 'translateY(-50%)', zIndex: 25,
      width: 490, maxWidth: 'calc(100vw - 360px)', maxHeight: '76vh', display: 'flex', flexDirection: 'column',
      background: 'linear-gradient(165deg, rgba(8,14,24,0.96), rgba(5,8,15,0.94))',
      border: '1px solid rgba(103,232,249,0.25)', borderLeft: '3px solid var(--ss-accent)', borderRadius: 4,
      padding: '12px 14px', fontFamily: MONO, backdropFilter: 'blur(12px)',
      boxShadow: '0 12px 48px rgba(0,0,0,0.7), 0 0 24px rgba(56,189,248,0.12)',
    }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8, flexShrink: 0 }}>
        <span style={{ fontSize: 12, letterSpacing: '0.3em', color: 'var(--ss-accent-bright)', fontWeight: 700 }}>{title}</span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          {right}
          {onClose && (
            <button
              onClick={onClose}
              title="Close panel"
              style={{
                background: 'transparent', border: '1px solid rgba(148,163,184,0.25)',
                borderRadius: 2, color: 'rgba(148,163,184,0.7)', cursor: 'pointer',
                fontFamily: MONO, fontSize: 9, padding: '1px 6px', lineHeight: 1.2,
                transition: 'all 0.15s',
              }}
              onMouseEnter={(e) => { e.currentTarget.style.color = '#f87171'; e.currentTarget.style.borderColor = '#f87171'; }}
              onMouseLeave={(e) => { e.currentTarget.style.color = 'rgba(148,163,184,0.7)'; e.currentTarget.style.borderColor = 'rgba(148,163,184,0.25)'; }}
            >✕</button>
          )}
        </div>
      </div>
      <div className="ambient-scrollbar" style={{ overflowY: 'auto', flex: 1, minHeight: 0, fontSize: 10.5, color: DIM, lineHeight: 1.7 }}>
        {children}
      </div>
    </div>
  );
}

export const Row: React.FC<{ children: React.ReactNode; border?: boolean }> = ({ children, border = true }) => (
  <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '4px 2px', borderBottom: border ? '1px solid rgba(148,163,184,0.07)' : 'none' }}>
    {children}
  </div>
);

