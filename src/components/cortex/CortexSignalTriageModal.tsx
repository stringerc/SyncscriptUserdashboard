/**
 * CortexSignalTriageModal — On-demand PDF / Email / SMS Triage & Page-Cited Search.
 *
 * Allows handing Cortex any local PDF path (e.g. a 27-page hearing packet) or
 * incoming email/iMessage body to compile an immediate Sub-Goal, 4-step DAG
 * (`librarian -> scout -> strategist -> builder`), Tier-2 deliverable draft,
 * and interactive page-cited index search.
 */

import React, { useState } from 'react';
import type { TriageResult } from '../../lib/cortex-agents/signal-triage';

const MONO = "'IBM Plex Mono', monospace";
const INK = '#e0f2fe';
const DIM = 'rgba(148,163,184,0.72)';

interface SearchHit {
  page: number;
  heading: string;
  excerpt: string;
  citations: string[];
}

export const CortexSignalTriageModal: React.FC<{ onClose: () => void; onTriaged?: (res: TriageResult) => void }> = ({
  onClose,
  onTriaged,
}) => {
  const [pdfPath, setPdfPath] = useState('/Users/Apple/Desktop/HEARING_PREP_MERGED_NOV30_2026.pdf');
  const [source, setSource] = useState<'document' | 'email' | 'imessage'>('document');
  const [from, setFrom] = useState('Opposing Counsel / Court');
  const [subject, setSubject] = useState('Motion & Hearing Packet Triage');
  const [body, setBody] = useState('');
  const [force, setForce] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<TriageResult | null>(null);

  const [docQuery, setDocQuery] = useState('');
  const [searchBusy, setSearchBusy] = useState(false);
  const [searchHits, setSearchHits] = useState<SearchHit[] | null>(null);

  const submitTriage = async () => {
    setBusy(true);
    setError(null);
    setSearchHits(null);
    try {
      const attachmentPaths = pdfPath.trim() ? [pdfPath.trim()] : [];
      const res = await fetch('/api/cortex/daily/triage', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source,
          from: from.trim() || 'Document Input',
          subject: subject.trim() || 'Document Triage',
          body: body.trim() || undefined,
          attachmentPaths,
          force,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data?.ok) {
        setError(data?.error || 'Triage request failed');
      } else {
        setResult(data);
        onTriaged?.(data);
      }
    } catch (e: any) {
      setError(e?.message || 'Triage request error');
    } finally {
      setBusy(false);
    }
  };

  const runDocSearch = async () => {
    if (!result?.docIndexPath || !docQuery.trim()) return;
    setSearchBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/cortex/daily/search-doc', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          indexPath: result.docIndexPath,
          query: docQuery.trim(),
          topK: 6,
        }),
      });
      const data = await res.json();
      if (data?.ok && Array.isArray(data.hits)) {
        setSearchHits(data.hits);
      } else {
        setError(data?.error || 'Search failed');
      }
    } catch (e: any) {
      setError(e?.message || 'Search failed');
    } finally {
      setSearchBusy(false);
    }
  };

  return (
    <div style={{
      position: 'fixed', inset: 0, zIndex: 50,
      background: 'rgba(2,4,12,0.92)', backdropFilter: 'blur(10px)',
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      padding: 20, fontFamily: MONO, color: INK,
    }}>
      <div style={{
        width: 'min(820px, 94vw)', maxHeight: '90vh', display: 'flex', flexDirection: 'column',
        background: 'linear-gradient(160deg, rgba(10,16,32,0.98), rgba(5,9,20,0.98))',
        border: '1px solid rgba(56,189,248,0.32)', borderRadius: 10, overflow: 'hidden',
      }}>
        <div style={{
          display: 'flex', justifyContent: 'space-between', alignItems: 'center',
          padding: '12px 18px', borderBottom: '1px solid rgba(148,163,184,0.16)',
          background: 'rgba(15,23,42,0.8)',
        }}>
          <div>
            <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: '0.24em', color: '#38bdf8' }}>
              SIGNAL &amp; PDF MOTION TRIAGE ENGINE
            </div>
            <div style={{ fontSize: 9, color: DIM, marginTop: 2 }}>
              Extracts full multi-page PDFs (`pdftotext -layout`), spawns Goal + 4-step DAG, writes Tier-2 deliverable
            </div>
          </div>
          <button onClick={onClose} style={triageBtn('#94a3b8', false)}>✕ CLOSE</button>
        </div>

        <div style={{ flex: 1, overflowY: 'auto', padding: '16px 20px', display: 'grid', gap: 12 }} className="ambient-scrollbar">
          {error && <div style={{ fontSize: 10, color: '#f87171', padding: 8, border: '1px solid rgba(248,113,113,0.3)', borderRadius: 6 }}>{error}</div>}

          <div style={{ display: 'grid', gap: 8 }}>
            <label style={{ fontSize: 9, color: DIM }}>LOCAL PDF / DOCUMENT PATH (OPTIONAL)</label>
            <input
              value={pdfPath}
              onChange={(e) => setPdfPath(e.target.value)}
              placeholder="/Users/Apple/Desktop/your-motion.pdf"
              style={fieldStyle}
            />
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '120px 1fr 1fr', gap: 8 }}>
            <select value={source} onChange={(e) => setSource(e.target.value as any)} style={fieldStyle}>
              <option value="document">Document</option>
              <option value="email">Email</option>
              <option value="imessage">iMessage</option>
            </select>
            <input value={from} onChange={(e) => setFrom(e.target.value)} placeholder="Counterparty / From" style={fieldStyle} />
            <input value={subject} onChange={(e) => setSubject(e.target.value)} placeholder="Subject / Topic" style={fieldStyle} />
          </div>

          <textarea
            rows={3}
            value={body}
            onChange={(e) => setBody(e.target.value)}
            placeholder="Optional email / iMessage body or specific instructions..."
            style={{ ...fieldStyle, resize: 'vertical' }}
          />

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <label style={{ fontSize: 9, color: DIM, display: 'flex', alignItems: 'center', gap: 6 }}>
              <input type="checkbox" checked={force} onChange={(e) => setForce(e.target.checked)} />
              Force re-index &amp; refresh even if already triaged
            </label>
            <button onClick={submitTriage} disabled={busy} style={triageBtn('#38bdf8', busy)}>
              {busy ? 'INDEXING & COMPILING DAG…' : '⚡ TRIAGE & SPAWN GOAL DAG'}
            </button>
          </div>

          {result && (
            <div style={{ borderTop: '1px solid rgba(56,189,248,0.2)', paddingTop: 12, display: 'grid', gap: 10 }}>
              <div style={{ fontSize: 11, color: '#34d399', fontWeight: 700 }}>
                Goal Created: {result.parsed?.goalTitle}
              </div>
              <div style={{ fontSize: 9, color: DIM }}>
                Urgency: <strong style={{ color: '#fbbf24' }}>{result.parsed?.urgency?.toUpperCase()}</strong> · Plan: <code>{result.planId}</code> · Deliverable: <code>{result.deliverablePath}</code>
              </div>

              {result.docIndexPath && (
                <div style={{ display: 'flex', gap: 8 }}>
                  <input
                    value={docQuery}
                    onChange={(e) => setDocQuery(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter') runDocSearch(); }}
                    placeholder="Query all pages of indexed PDF (e.g. Trant continuance exhibit, custody, O.C.G.A.)"
                    style={{ ...fieldStyle, flex: 1 }}
                  />
                  <button onClick={runDocSearch} disabled={searchBusy || !docQuery.trim()} style={triageBtn('#34d399', searchBusy)}>
                    {searchBusy ? 'SEARCHING…' : 'SEARCH PAGES'}
                  </button>
                </div>
              )}

              {(searchHits || result.pageHighlights || []).length > 0 && (
                <div style={{ display: 'grid', gap: 6 }}>
                  <div style={{ fontSize: 9, letterSpacing: '0.16em', color: '#38bdf8', fontWeight: 700 }}>
                    {searchHits ? 'PAGE SEARCH HITS' : 'HIGH-SIGNAL PAGE CITATIONS'}
                  </div>
                  {(searchHits || result.pageHighlights || []).map((h, i) => (
                    <div key={`${h.page}-${i}`} style={{ background: 'rgba(15,23,42,0.8)', border: '1px solid rgba(56,189,248,0.2)', borderRadius: 6, padding: 8 }}>
                      <div style={{ fontSize: 10, color: '#bae6fd', fontWeight: 700 }}>
                        Page {h.page} — {h.heading} {h.citations?.length ? `[${h.citations.join(', ')}]` : ''}
                      </div>
                      <div style={{ fontSize: 9, color: DIM, marginTop: 3 }}>{h.excerpt}</div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

const fieldStyle: React.CSSProperties = {
  background: 'rgba(15,23,42,0.85)',
  border: '1px solid rgba(148,163,184,0.25)',
  borderRadius: 6,
  color: INK,
  fontFamily: MONO,
  fontSize: 10,
  padding: '7px 10px',
  outline: 'none',
};

function triageBtn(color: string, disabled: boolean): React.CSSProperties {
  return {
    background: disabled ? 'rgba(148,163,184,0.06)' : `${color}1c`,
    border: `1px solid ${disabled ? 'rgba(148,163,184,0.15)' : `${color}66`}`,
    color: disabled ? 'rgba(148,163,184,0.4)' : color,
    fontFamily: MONO,
    fontSize: 9,
    letterSpacing: '0.14em',
    padding: '6px 12px',
    borderRadius: 4,
    cursor: disabled ? 'default' : 'pointer',
  };
}

export default CortexSignalTriageModal;
