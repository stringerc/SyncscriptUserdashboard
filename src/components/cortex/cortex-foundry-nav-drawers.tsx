/**
 * CortexFoundryNav drawer/body renderers — extracted verbatim from
 * CortexFoundryNav.tsx. Each function receives the parent component's
 * scope object `s` and destructures the bindings it needs; JSX is unchanged.
 */

import React from 'react';
import { MONO, INK, DIM, NAV_ITEMS, HEALTH_COLOR, ventureScheduleEvents, STATUS_COLOR, Lamp, Panel, Row, type FoundryView } from './cortex-foundry-nav-ui';
import { confirmDialog } from '@/components/ui/confirm-dialog';

// Shared creation drawers — used by the TASKS/GOALS views AND the venture
// console tabs so both surfaces offer the identical create flow.
export function renderNewTaskDrawer(s: any) {
  const {
    handleCreateTask,
    newTaskPriority,
    newTaskStepInput,
    newTaskSteps,
    newTaskTarget,
    newTaskTitle,
    newTaskVenture,
    setNewTaskPriority,
    setNewTaskStepInput,
    setNewTaskSteps,
    setNewTaskTarget,
    setNewTaskTitle,
    setNewTaskVenture,
    setShowNewTask,
    ventures
  } = s as { [k: string]: any; newTaskSteps: any[]; setNewTaskSteps: React.Dispatch<React.SetStateAction<any[]>> };
  return (
    <div style={{
      background: 'rgba(15,23,42,0.92)',
      border: '1px solid rgba(52,211,153,0.45)',
      borderLeft: '3px solid var(--ss-success)',
      borderRadius: 3,
      padding: '10px 12px',
      marginBottom: 10,
      display: 'flex',
      flexDirection: 'column',
      gap: 8,
      boxShadow: '0 4px 20px rgba(0,0,0,0.5)',
    }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <span style={{ fontSize: 9, fontWeight: 800, color: 'var(--ss-success)', letterSpacing: '0.14em' }}>
          + CREATE NEW TASK
        </span>
        <button
          onClick={() => setShowNewTask(false)}
          style={{ background: 'none', border: 'none', color: DIM, cursor: 'pointer', fontSize: 11 }}
        >
          ✕
        </button>
      </div>

      <input
        type="text"
        aria-label="Task description"
        placeholder="Task description / operational goal…"
        value={newTaskTitle}
        onChange={(e) => setNewTaskTitle(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter') handleCreateTask(); }}
        style={{
          background: 'rgba(8,14,24,0.8)',
          border: '1px solid rgba(103,232,249,0.25)',
          color: INK,
          fontFamily: MONO,
          fontSize: 10,
          padding: '5px 8px',
          borderRadius: 2,
          outline: 'none',
        }}
        autoFocus
      />

      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
        <span style={{ fontSize: 8, color: DIM }}>PRIORITY:</span>
        {(['low', 'medium', 'high', 'critical'] as const).map((p) => (
          <button
            key={p}
            type="button"
            onClick={() => setNewTaskPriority(p)}
            style={{
              background: newTaskPriority === p ? 'rgba(52,211,153,0.25)' : 'rgba(8,14,24,0.6)',
              border: `1px solid ${newTaskPriority === p ? 'var(--ss-success)' : 'rgba(103,232,249,0.18)'}`,
              color: newTaskPriority === p ? 'var(--ss-success-light)' : DIM,
              fontFamily: MONO,
              fontSize: 8,
              padding: '2px 6px',
              borderRadius: 2,
              cursor: 'pointer',
            }}
          >
            {p.toUpperCase()}
          </button>
        ))}

        <span style={{ fontSize: 8, color: DIM, marginLeft: 4 }}>TARGET:</span>
        <button
          type="button"
          onClick={() => setNewTaskTarget('user')}
          style={{
            background: newTaskTarget === 'user' ? 'rgba(251,191,36,0.25)' : 'rgba(8,14,24,0.6)',
            border: `1px solid ${newTaskTarget === 'user' ? 'var(--ss-warning-light)' : 'rgba(103,232,249,0.18)'}`,
            color: newTaskTarget === 'user' ? 'var(--ss-warning-light)' : DIM,
            fontFamily: MONO,
            fontSize: 8,
            padding: '2px 6px',
            borderRadius: 2,
            cursor: 'pointer',
          }}
        >
          USER
        </button>
        <button
          type="button"
          onClick={() => setNewTaskTarget('agent')}
          style={{
            background: newTaskTarget === 'agent' ? 'rgba(56,189,248,0.25)' : 'rgba(8,14,24,0.6)',
            border: `1px solid ${newTaskTarget === 'agent' ? 'var(--ss-accent)' : 'rgba(103,232,249,0.18)'}`,
            color: newTaskTarget === 'agent' ? 'var(--ss-accent-light)' : DIM,
            fontFamily: MONO,
            fontSize: 8,
            padding: '2px 6px',
            borderRadius: 2,
            cursor: 'pointer',
          }}
        >
          AGENT
        </button>

        <span style={{ fontSize: 8, color: DIM, marginLeft: 4 }}>VENTURE:</span>
        <button
          type="button"
          onClick={() => setNewTaskVenture('')}
          style={{
            background: !newTaskVenture ? 'rgba(148,163,184,0.2)' : 'rgba(8,14,24,0.6)',
            border: `1px solid ${!newTaskVenture ? 'rgba(148,163,184,0.5)' : 'rgba(103,232,249,0.18)'}`,
            color: !newTaskVenture ? INK : DIM,
            fontFamily: MONO, fontSize: 8, padding: '2px 6px', borderRadius: 2, cursor: 'pointer',
          }}
        >FLEET</button>
        {(ventures?.ventures || []).map((v: any) => (
          <button
            key={v.id}
            type="button"
            onClick={() => setNewTaskVenture(v.id)}
            style={{
              background: newTaskVenture === v.id ? 'rgba(167,139,250,0.25)' : 'rgba(8,14,24,0.6)',
              border: `1px solid ${newTaskVenture === v.id ? 'var(--ss-violet)' : 'rgba(103,232,249,0.18)'}`,
              color: newTaskVenture === v.id ? 'var(--ss-violet-light)' : DIM,
              fontFamily: MONO, fontSize: 8, padding: '2px 6px', borderRadius: 2, cursor: 'pointer',
            }}
          >{v.callSign || v.id.toUpperCase()}</button>
        ))}
      </div>

      <div>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 3 }}>
          <span style={{ fontSize: 8, fontWeight: 800, letterSpacing: '0.18em', color: 'var(--ss-accent-light)' }}>STEPS</span>
          <span style={{ fontSize: 8, color: DIM }}>{newTaskSteps.length ? `${newTaskSteps.length} PLANNED` : 'OPTIONAL'}</span>
        </div>
        {newTaskSteps.map((s, i) => (
          <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 5, marginBottom: 3 }}>
            <span style={{ color: DIM, fontSize: 8.5, minWidth: 16 }}>{i + 1}.</span>
            <span style={{ flex: 1, fontSize: 9.5, color: INK, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{s}</span>
            <button type="button" onClick={() => setNewTaskSteps(prev => prev.filter((_, j) => j !== i))}
              style={{ background: 'none', border: 'none', color: 'var(--ss-rose)', fontSize: 10, cursor: 'pointer', padding: '0 2px' }}>✕</button>
          </div>
        ))}
        <div style={{ display: 'flex', gap: 4 }}>
          <input
            type="text"
            aria-label="Add task step"
            placeholder="add a step…"
            value={newTaskStepInput}
            onChange={(e) => setNewTaskStepInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                const v = newTaskStepInput.trim();
                if (v) { setNewTaskSteps(prev => [...prev, v]); setNewTaskStepInput(''); }
              }
            }}
            style={{ flex: 1, background: 'rgba(8,14,24,0.8)', border: '1px solid rgba(125,211,252,0.25)', color: INK, fontFamily: MONO, fontSize: 9, padding: '3px 7px', borderRadius: 2, outline: 'none' }}
          />
          <button type="button"
            onClick={() => { const v = newTaskStepInput.trim(); if (v) { setNewTaskSteps(prev => [...prev, v]); setNewTaskStepInput(''); } }}
            disabled={!newTaskStepInput.trim()}
            style={{ background: 'rgba(56,189,248,0.15)', border: '1px solid rgba(125,211,252,0.5)', color: 'var(--ss-accent-light)', fontFamily: MONO, fontSize: 8, padding: '0 8px', borderRadius: 2, cursor: newTaskStepInput.trim() ? 'pointer' : 'not-allowed' }}>
            + ADD
          </button>
        </div>
      </div>

      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6, marginTop: 2 }}>
        <button
          onClick={() => setShowNewTask(false)}
          style={{
            background: 'none',
            border: '1px solid rgba(148,163,184,0.25)',
            color: DIM,
            fontFamily: MONO,
            fontSize: 8.5,
            padding: '3px 8px',
            borderRadius: 2,
            cursor: 'pointer',
          }}
        >
          CANCEL
        </button>
        <button
          onClick={handleCreateTask}
          disabled={!newTaskTitle.trim()}
          style={{
            background: '#059669',
            border: '1px solid var(--ss-success)',
            color: 'var(--ss-white)',
            fontFamily: MONO,
            fontSize: 8.5,
            fontWeight: 700,
            padding: '3px 10px',
            borderRadius: 2,
            cursor: newTaskTitle.trim() ? 'pointer' : 'not-allowed',
            boxShadow: '0 0 10px rgba(16,185,129,0.3)',
          }}
        >
          CONFIRM & DISPATCH
        </button>
      </div>
    </div>
  );
}


export function renderNewGoalDrawer(s: any) {
  const {
    handleCreateGoal,
    newGoalHorizon,
    newGoalResInput,
    newGoalResources,
    newGoalStepInput,
    newGoalSteps,
    newGoalTitle,
    newGoalVenture,
    setNewGoalHorizon,
    setNewGoalResInput,
    setNewGoalResources,
    setNewGoalStepInput,
    setNewGoalSteps,
    setNewGoalTitle,
    setNewGoalVenture,
    setShowNewGoal,
    ventures
  } = s as { [k: string]: any; newGoalSteps: any[]; setNewGoalSteps: React.Dispatch<React.SetStateAction<any[]>>; newGoalResources: any[]; setNewGoalResources: React.Dispatch<React.SetStateAction<any[]>> };
  return (
    <div style={{
      background: 'rgba(15,23,42,0.92)',
      border: '1px solid rgba(56,189,248,0.45)',
      borderLeft: '3px solid var(--ss-accent)',
      borderRadius: 3,
      padding: '10px 12px',
      marginBottom: 10,
      display: 'flex',
      flexDirection: 'column',
      gap: 8,
      boxShadow: '0 4px 20px rgba(0,0,0,0.5)',
    }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <span style={{ fontSize: 9, fontWeight: 800, color: 'var(--ss-accent)', letterSpacing: '0.14em' }}>
          + DECLARE LIFE GOAL
        </span>
        <button
          onClick={() => setShowNewGoal(false)}
          style={{ background: 'none', border: 'none', color: DIM, cursor: 'pointer', fontSize: 11 }}
        >
          ✕
        </button>
      </div>

      <input
        type="text"
        aria-label="Goal objective"
        placeholder="Goal objective (e.g. Master neural rendering, Run half-marathon)…"
        value={newGoalTitle}
        onChange={(e) => setNewGoalTitle(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter') handleCreateGoal(); }}
        style={{
          background: 'rgba(8,14,24,0.8)',
          border: '1px solid rgba(103,232,249,0.25)',
          color: INK,
          fontFamily: MONO,
          fontSize: 10,
          padding: '5px 8px',
          borderRadius: 2,
          outline: 'none',
        }}
        autoFocus
      />

      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
        <span style={{ fontSize: 8, color: DIM }}>HORIZON:</span>
        {(['week', 'month', 'quarter', 'year', 'life'] as const).map((h) => (
          <button
            key={h}
            type="button"
            onClick={() => setNewGoalHorizon(h)}
            style={{
              background: newGoalHorizon === h ? 'rgba(56,189,248,0.25)' : 'rgba(8,14,24,0.6)',
              border: `1px solid ${newGoalHorizon === h ? 'var(--ss-accent)' : 'rgba(103,232,249,0.18)'}`,
              color: newGoalHorizon === h ? 'var(--ss-accent-light)' : DIM,
              fontFamily: MONO,
              fontSize: 8,
              padding: '2px 6px',
              borderRadius: 2,
              cursor: 'pointer',
            }}
          >
            {h.toUpperCase()}
          </button>
        ))}
      </div>

      {/* VENTURE selector for the new goal */}
      <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', alignItems: 'center' }}>
        <span style={{ fontSize: 8, color: DIM }}>VENTURE:</span>
        <button type="button" onClick={() => setNewGoalVenture('')} style={{ background: !newGoalVenture ? 'rgba(148,163,184,0.2)' : 'rgba(8,14,24,0.6)', border: `1px solid ${!newGoalVenture ? 'rgba(148,163,184,0.5)' : 'rgba(103,232,249,0.18)'}`, color: !newGoalVenture ? INK : DIM, fontFamily: MONO, fontSize: 8, padding: '2px 6px', borderRadius: 2, cursor: 'pointer' }}>FLEET</button>
        {(ventures?.ventures || []).map((v: any) => (
          <button key={v.id} type="button" onClick={() => setNewGoalVenture(v.id)} style={{ background: newGoalVenture === v.id ? 'rgba(167,139,250,0.25)' : 'rgba(8,14,24,0.6)', border: `1px solid ${newGoalVenture === v.id ? 'var(--ss-violet)' : 'rgba(103,232,249,0.18)'}`, color: newGoalVenture === v.id ? 'var(--ss-violet-light)' : DIM, fontFamily: MONO, fontSize: 8, padding: '2px 6px', borderRadius: 2, cursor: 'pointer' }}>{v.callSign || v.id.toUpperCase()}</button>
        ))}
      </div>

      <div>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 3 }}>
          <span style={{ fontSize: 8, fontWeight: 800, letterSpacing: '0.18em', color: 'var(--ss-accent-light)' }}>STEPS</span>
          <span style={{ fontSize: 8, color: DIM }}>{newGoalSteps.length ? `${newGoalSteps.length} PLANNED` : 'OPTIONAL'}</span>
        </div>
        {newGoalSteps.map((s, i) => (
          <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 5, marginBottom: 3 }}>
            <span style={{ color: DIM, fontSize: 8.5, minWidth: 16 }}>{i + 1}.</span>
            <span style={{ flex: 1, fontSize: 9.5, color: INK, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{s}</span>
            <button type="button" onClick={() => setNewGoalSteps(prev => prev.filter((_, j) => j !== i))}
              style={{ background: 'none', border: 'none', color: 'var(--ss-rose)', fontSize: 10, cursor: 'pointer', padding: '0 2px' }}>✕</button>
          </div>
        ))}
        <div style={{ display: 'flex', gap: 4 }}>
          <input type="text" aria-label="Add goal step" placeholder="add a step…" value={newGoalStepInput}
            onChange={(e) => setNewGoalStepInput(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') { const v = newGoalStepInput.trim(); if (v) { setNewGoalSteps(prev => [...prev, v]); setNewGoalStepInput(''); } } }}
            style={{ flex: 1, background: 'rgba(8,14,24,0.8)', border: '1px solid rgba(125,211,252,0.25)', color: INK, fontFamily: MONO, fontSize: 9, padding: '3px 7px', borderRadius: 2, outline: 'none' }} />
          <button type="button"
            onClick={() => { const v = newGoalStepInput.trim(); if (v) { setNewGoalSteps(prev => [...prev, v]); setNewGoalStepInput(''); } }}
            disabled={!newGoalStepInput.trim()}
            style={{ background: 'rgba(56,189,248,0.15)', border: '1px solid rgba(125,211,252,0.5)', color: 'var(--ss-accent-light)', fontFamily: MONO, fontSize: 8, padding: '0 8px', borderRadius: 2, cursor: newGoalStepInput.trim() ? 'pointer' : 'not-allowed' }}>+ ADD</button>
        </div>
      </div>

      <div>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 3 }}>
          <span style={{ fontSize: 8, fontWeight: 800, letterSpacing: '0.18em', color: 'var(--ss-violet)' }}>RESOURCES</span>
          <span style={{ fontSize: 8, color: DIM }}>{newGoalResources.length ? `${newGoalResources.length} ATTACHED` : 'OPTIONAL'}</span>
        </div>
        {newGoalResources.map((r, i) => (
          <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 5, marginBottom: 3 }}>
            <span style={{ color: DIM, fontSize: 8.5 }}>·</span>
            <span style={{ flex: 1, fontSize: 9.5, color: INK, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r}</span>
            <button type="button" onClick={() => setNewGoalResources(prev => prev.filter((_, j) => j !== i))}
              style={{ background: 'none', border: 'none', color: 'var(--ss-rose)', fontSize: 10, cursor: 'pointer', padding: '0 2px' }}>✕</button>
          </div>
        ))}
        <div style={{ display: 'flex', gap: 4 }}>
          <input type="text" aria-label="Add goal resource" placeholder="resource name / link…" value={newGoalResInput}
            onChange={(e) => setNewGoalResInput(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') { const v = newGoalResInput.trim(); if (v) { setNewGoalResources(prev => [...prev, v]); setNewGoalResInput(''); } } }}
            style={{ flex: 1, background: 'rgba(8,14,24,0.8)', border: '1px solid rgba(167,139,250,0.25)', color: INK, fontFamily: MONO, fontSize: 9, padding: '3px 7px', borderRadius: 2, outline: 'none' }} />
          <button type="button"
            onClick={() => { const v = newGoalResInput.trim(); if (v) { setNewGoalResources(prev => [...prev, v]); setNewGoalResInput(''); } }}
            disabled={!newGoalResInput.trim()}
            style={{ background: 'rgba(167,139,250,0.15)', border: '1px solid rgba(167,139,250,0.5)', color: 'var(--ss-violet-light)', fontFamily: MONO, fontSize: 8, padding: '0 8px', borderRadius: 2, cursor: newGoalResInput.trim() ? 'pointer' : 'not-allowed' }}>+ ADD</button>
        </div>
      </div>

      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6, marginTop: 2 }}>
        <button
          onClick={() => setShowNewGoal(false)}
          style={{
            background: 'none',
            border: '1px solid rgba(148,163,184,0.25)',
            color: DIM,
            fontFamily: MONO,
            fontSize: 8.5,
            padding: '3px 8px',
            borderRadius: 2,
            cursor: 'pointer',
          }}
        >
          CANCEL
        </button>
        <button
          onClick={handleCreateGoal}
          disabled={!newGoalTitle.trim()}
          style={{
            background: 'rgba(56,189,248,0.25)',
            border: '1px solid var(--ss-accent)',
            color: 'var(--ss-accent-light)',
            fontFamily: MONO,
            fontSize: 8.5,
            fontWeight: 700,
            padding: '3px 10px',
            borderRadius: 2,
            cursor: newGoalTitle.trim() ? 'pointer' : 'not-allowed',
            boxShadow: '0 0 10px rgba(56,189,248,0.3)',
          }}
        >
          DECLARE GOAL
        </button>
      </div>
    </div>
  );
}


// Distribution pipeline body — shared between the standalone PIPELINE
// panel (legacy deep-link) and the PIPELINE section inside VENTURES.
export function renderPipelineBody(s: any) {
  const {
    pipeline
  } = s;
    const q = pipeline?.queue;
    const counts = q?.counts || {};
    const typeCounts: Record<string, number> = q?.typeCounts || {};
    const attention: any[] = q?.attention || [];
    const recent: any[] = q?.recent || [];
    const ventureOf = (t: string) =>
      t?.startsWith('omni') ? 'OMNI'
        : (t?.startsWith('govtech') || t?.startsWith('sam_gov')) ? 'GOVTECH'
          : 'GENERAL';
    const ventureCounts: Record<string, number> = {};
    for (const [t, n] of Object.entries(typeCounts)) {
      const v = ventureOf(t);
      ventureCounts[v] = (ventureCounts[v] || 0) + (n as number);
    }
    const age = (ts: number | null | undefined) => {
      if (!ts) return '';
      const m = Math.max(0, Math.floor((Date.now() - ts) / 60000));
      if (m < 60) return `${m}m`;
      const h = Math.floor(m / 60);
      if (h < 48) return `${h}h`;
      return `${Math.floor(h / 24)}d`;
    };
    const VCOLOR: Record<string, string> = { OMNI: '#34d399', GOVTECH: '#fbbf24', GENERAL: '#67e8f9' };
    return (
      <>
        {pipeline === null && <div style={{ padding: '12px 0', color: DIM }}>LOADING…</div>}
        {pipeline && !pipeline.error && (
          <div>
            <div style={{ display: 'flex', gap: 10, alignItems: 'center', marginBottom: 8, flexWrap: 'wrap' }}>
              <span style={{ color: 'var(--ss-success)' }}>✓{counts.done || 0}</span>
              <span style={{ color: 'var(--ss-warning)' }}>◌{counts.pending || 0}</span>
              <span style={{ color: 'var(--ss-danger)' }}>✗{counts.failed || 0}</span>
              <span style={{ color: 'rgba(148,163,184,0.3)' }}>|</span>
              {pipeline.distributor ? (
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                  <Lamp status={pipeline.distributor.status} />
                  <span style={{ color: DIM }}>DISTRIBUTOR {pipeline.distributor.status}</span>
                  <span style={{ color: DIM }}>· {pipeline.distributor.tasksCompleted || 0}✓ {pipeline.distributor.tasksFailed || 0}✗</span>
                </span>
              ) : <span style={{ color: 'var(--ss-danger)' }}>DISTRIBUTOR NOT REGISTERED</span>}
            </div>
            <div style={{ display: 'flex', gap: 6, marginBottom: 10, flexWrap: 'wrap' }}>
              {['OMNI', 'GOVTECH', 'GENERAL'].map((v) => (
                <span key={v} style={{
                  fontSize: 9, letterSpacing: '0.08em', padding: '2px 7px', borderRadius: 2,
                  border: `1px solid ${VCOLOR[v]}55`, color: VCOLOR[v],
                  background: `${VCOLOR[v]}0d`,
                }}>{v} {ventureCounts[v] || 0}</span>
              ))}
              <span style={{ fontSize: 9, color: 'rgba(148,163,184,0.4)', alignSelf: 'center' }}>scope = queue type prefix</span>
            </div>
            {attention.length > 0 && (
              <div style={{ marginBottom: 10 }}>
                <div style={{ fontSize: 9.5, letterSpacing: '0.2em', color: 'var(--ss-warning)', marginBottom: 4 }}>ATTENTION ({attention.length})</div>
                {attention.map((i: any) => (
                  <Row key={i.id}>
                    <span style={{ color: i.status === 'failed' ? 'var(--ss-danger)' : 'var(--ss-warning)', width: 10, flexShrink: 0 }}>{i.status === 'failed' ? '✗' : '◌'}</span>
                    <span style={{ color: 'var(--ss-accent-bright)', flexShrink: 0 }}>{i.type}</span>
                    <span style={{ color: 'rgba(148,163,184,0.45)', flexShrink: 0 }}>{age(i.createdAt)} ago{(i.attempts || 0) > 1 ? ` ×${i.attempts}` : ''}</span>
                    <span style={{ color: 'rgba(248,113,113,0.75)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{i.error || ''}</span>
                  </Row>
                ))}
              </div>
            )}
            {recent.length > 0 && (
              <div>
                <div style={{ fontSize: 9.5, letterSpacing: '0.2em', color: DIM, marginBottom: 4 }}>RECENT</div>
                {recent.slice().reverse().map((i: any) => (
                  <Row key={i.id}>
                    <span style={{ color: i.status === 'done' ? 'var(--ss-success)' : i.status === 'failed' ? 'var(--ss-danger)' : 'var(--ss-warning)', width: 10, flexShrink: 0 }}>{i.status === 'done' ? '✓' : i.status === 'failed' ? '✗' : '◌'}</span>
                    <span style={{ color: 'var(--ss-accent-bright)', flexShrink: 0 }}>{i.type}</span>
                    <span style={{ color: VCOLOR[ventureOf(i.type)], fontSize: 9 }}>{ventureOf(i.type)}</span>
                  </Row>
                ))}
              </div>
            )}
            {!attention.length && !recent.length && (
              <div style={{ padding: '12px 0', color: DIM }}>QUEUE EMPTY — NO DISTRIBUTION ITEMS</div>
            )}
            {pipeline.launchLogTail && (
              <div style={{ marginTop: 10, paddingTop: 8, borderTop: '1px solid rgba(148,163,184,0.1)' }}>
                <div style={{ fontSize: 9.5, letterSpacing: '0.2em', color: DIM, marginBottom: 4 }}>LAUNCH LOG</div>
                <pre style={{ fontSize: 9, color: 'rgba(148,163,184,0.6)', whiteSpace: 'pre-wrap', wordBreak: 'break-word', margin: 0, maxHeight: 90, overflow: 'hidden' }}>
                  {pipeline.launchLogTail.slice(-900)}
                </pre>
              </div>
            )}
          </div>
        )}
        {pipeline?.error && <div style={{ padding: '12px 0', color: 'var(--ss-danger)' }}>PIPELINE STATUS UNREACHABLE</div>}
      </>
    );
}


// PAGES body — agent-built shareable artifacts (COMMS → PAGES).
export function renderPagesBody(s: any) {
  const {
    deletePage,
    pages
  } = s;
  return (
    <div>
      <div style={{ fontSize: 9, color: DIM, marginBottom: 8, lineHeight: 1.5 }}>
        AGENTS PUBLISH SELF-CONTAINED PAGES — dispatch a <span style={{ color: 'var(--ss-violet)' }}>page_build</span> task ("build a status page for X") and the artifact lands here, shareable at its /share/p/ URL.
      </div>
      {pages === null && <div style={{ padding: '12px 0', color: DIM }}>LOADING…</div>}
      {pages !== null && !pages.length && <div style={{ padding: '12px 0', color: DIM }}>NO PAGES YET — ask an agent to build one</div>}
      {(pages || []).map((p: any) => (
        <div key={p.slug} style={{ border: '1px solid rgba(167,139,250,0.15)', borderLeft: '3px solid var(--ss-violet)', borderRadius: 3, padding: '7px 10px', marginBottom: 6, background: 'rgba(167,139,250,0.04)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 6 }}>
            <span style={{ fontSize: 10, fontWeight: 700, color: INK }}>{p.title}</span>
            <span style={{ fontSize: 8.5, color: DIM, whiteSpace: 'nowrap' }}>{p.createdBy} · {(p.bytes / 1024).toFixed(1)}KB · {new Date(p.createdAt).toLocaleDateString()}</span>
          </div>
          <div style={{ display: 'flex', gap: 6, marginTop: 5 }}>
            <button onClick={() => window.open(`/share/p/${p.slug}`, '_blank')}
              style={{ background: 'rgba(167,139,250,0.15)', color: 'var(--ss-violet)', border: '1px solid rgba(167,139,250,0.4)', borderRadius: 3, fontFamily: MONO, fontSize: 9, fontWeight: 700, padding: '2px 9px', cursor: 'pointer' }}>
              OPEN ↗
            </button>
            <button onClick={() => navigator.clipboard?.writeText(`${location.origin}/share/p/${p.slug}`).catch(() => {})}
              style={{ background: 'none', color: DIM, border: '1px solid rgba(148,163,184,0.25)', borderRadius: 3, fontFamily: MONO, fontSize: 9, padding: '2px 9px', cursor: 'pointer' }}>
              COPY LINK
            </button>
            <button onClick={() => deletePage(p.slug)}
              style={{ background: 'none', color: 'var(--ss-danger)', border: '1px solid rgba(248,113,113,0.25)', borderRadius: 3, fontFamily: MONO, fontSize: 9, padding: '2px 9px', cursor: 'pointer' }}>
              DELETE
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}


// COMPUTERS body — per-agent Docker sandboxes: status, take-control
// terminal (ttyd via /computer-term proxy), exec console (COMMS → COMPUTERS).
export function renderComputersBody(s: any) {
  const {
    compBusy,
    computerAction,
    computers,
    deskAgent,
    deskUrl,
    execAgent,
    execBusy,
    execCmd,
    execOut,
    grabScreenshot,
    openDesktop,
    openTerminal,
    runComputerExec,
    setDeskAgent,
    setDeskUrl,
    setExecAgent,
    setExecCmd,
    setShotAgent,
    setShotImg,
    setTermAgent,
    setTermUrl,
    shotAgent,
    shotImg,
    snap,
    termAgent,
    termUrl
  } = s;
    const fleetAgents = (snap.agents || []).filter((a: any) => a.status !== 'retired').map((a: any) => a.id);
    const computerAgentIds = new Set((computers || []).map((c: any) => c.agentId));
    const uncomputered = fleetAgents.filter((id: string) => !computerAgentIds.has(id));
    return (
      <div>
        <div style={{ fontSize: 9, color: DIM, marginBottom: 8, lineHeight: 1.5 }}>
          EACH AGENT CAN OWN A SANDBOXED DOCKER COMPUTER — isolated home + workspace, capped resources, full GUI desktop (Xvfb+chromium). TERMINAL = live shell, DESKTOP = live screen you can click/type in, SCREEN = snapshot.
        </div>
        {computers === null && <div style={{ padding: '12px 0', color: DIM }}>PROBING DOCKER…</div>}
        {computers !== null && !computers.length && !computers[0]?.error && (
          <div style={{ padding: '8px 0', color: DIM, fontSize: 10 }}>NO COMPUTERS YET — start one below</div>
        )}
        {computers?.[0]?.error && <div style={{ padding: '8px 0', color: 'var(--ss-danger)', fontSize: 10 }}>DOCKER UNAVAILABLE — {computers[0].error}</div>}
        {(computers || []).filter((c: any) => !c.error).map((c: any) => (
          <div key={c.name} style={{ border: '1px solid rgba(52,211,153,0.15)', borderLeft: '3px solid var(--ss-success)', borderRadius: 3, padding: '7px 10px', marginBottom: 6, background: 'rgba(52,211,153,0.04)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 6 }}>
              <span style={{ fontSize: 10, fontWeight: 700, color: INK }}>{String(c.agentId).toUpperCase()} <span style={{ color: DIM, fontWeight: 400 }}>· {c.image}</span></span>
              <span style={{ fontSize: 8.5, color: c.status?.startsWith('Up') ? 'var(--ss-success)' : DIM }}>{c.status}</span>
            </div>
            <div style={{ display: 'flex', gap: 6, marginTop: 5, flexWrap: 'wrap' }}>
              {c.terminal && c.status?.startsWith('Up') && (
                <button onClick={() => termAgent === c.agentId ? (setTermAgent(''), setTermUrl('')) : openTerminal(c.agentId)}
                  style={{ background: termAgent === c.agentId ? 'rgba(52,211,153,0.25)' : 'rgba(52,211,153,0.15)', color: 'var(--ss-success)', border: `1px solid ${termAgent === c.agentId ? 'var(--ss-success)' : 'rgba(52,211,153,0.4)'}`, borderRadius: 3, fontFamily: MONO, fontSize: 9, fontWeight: 700, padding: '2px 9px', cursor: 'pointer' }}>
                  {termAgent === c.agentId ? 'CLOSE TERM' : 'TERMINAL ⌨'}
                </button>
              )}
              {c.desktop && c.status?.startsWith('Up') && (
                <button onClick={() => deskAgent === c.agentId ? (setDeskAgent(''), setDeskUrl('')) : openDesktop(c.agentId)}
                  style={{ background: deskAgent === c.agentId ? 'rgba(96,165,250,0.25)' : 'rgba(96,165,250,0.12)', color: 'var(--ss-blue)', border: `1px solid ${deskAgent === c.agentId ? 'var(--ss-blue)' : 'rgba(96,165,250,0.4)'}`, borderRadius: 3, fontFamily: MONO, fontSize: 9, fontWeight: 700, padding: '2px 9px', cursor: 'pointer' }}>
                  {deskAgent === c.agentId ? 'CLOSE DESK' : 'DESKTOP 🖥'}
                </button>
              )}
              {c.terminal && c.status?.startsWith('Up') && (
                <button onClick={() => grabScreenshot(c.agentId)} disabled={compBusy === `screenshot:${c.agentId}`}
                  style={{ background: shotAgent === c.agentId ? 'rgba(251,191,36,0.2)' : 'none', color: shotAgent === c.agentId ? 'var(--ss-warning)' : DIM, border: `1px solid ${shotAgent === c.agentId ? 'var(--ss-warning)' : 'rgba(148,163,184,0.25)'}`, borderRadius: 3, fontFamily: MONO, fontSize: 9, padding: '2px 9px', cursor: 'pointer' }}>
                  {compBusy === `screenshot:${c.agentId}` ? '…' : shotAgent === c.agentId && !shotImg ? 'SHOT…' : 'SCREEN'}
                </button>
              )}
              <button onClick={() => computerAction('stop', c.agentId)} disabled={compBusy === `stop:${c.agentId}`}
                style={{ background: 'none', color: DIM, border: '1px solid rgba(148,163,184,0.25)', borderRadius: 3, fontFamily: MONO, fontSize: 9, padding: '2px 9px', cursor: 'pointer' }}>
                STOP
              </button>
              <button onClick={async () => { if (await confirmDialog(`Destroy ${c.agentId}'s computer? Home+workspace persist.`)) computerAction('destroy', c.agentId); }}
                style={{ background: 'none', color: 'var(--ss-danger)', border: '1px solid rgba(248,113,113,0.25)', borderRadius: 3, fontFamily: MONO, fontSize: 9, padding: '2px 9px', cursor: 'pointer' }}>
                DESTROY
              </button>
            </div>
            {termAgent === c.agentId && termUrl && (
              <div style={{ marginTop: 6, border: '1px solid rgba(52,211,153,0.3)', borderRadius: 3, overflow: 'hidden', background: '#000' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '3px 8px', background: 'rgba(52,211,153,0.08)' }}>
                  <span style={{ fontSize: 8.5, color: 'var(--ss-success)', fontFamily: MONO }}>TAKE CONTROL — {c.agentId} · ttyd shell in sandbox</span>
                  <button onClick={() => { setTermAgent(''); setTermUrl(''); }} style={{ background: 'none', border: 'none', color: DIM, fontFamily: MONO, fontSize: 9, cursor: 'pointer' }}>✕</button>
                </div>
                <iframe src={termUrl} title={`terminal-${c.agentId}`} style={{ width: '100%', height: 340, border: 'none', background: '#000' }} />
              </div>
            )}
            {deskAgent === c.agentId && deskUrl && (
              <div style={{ marginTop: 6, border: '1px solid rgba(96,165,250,0.35)', borderRadius: 3, overflow: 'hidden', background: '#000' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '3px 8px', background: 'rgba(96,165,250,0.08)' }}>
                  <span style={{ fontSize: 8.5, color: 'var(--ss-blue)', fontFamily: MONO }}>LIVE DESKTOP — {c.agentId} · click &amp; type to take control</span>
                  <button onClick={() => { setDeskAgent(''); setDeskUrl(''); }} style={{ background: 'none', border: 'none', color: DIM, fontFamily: MONO, fontSize: 9, cursor: 'pointer' }}>✕</button>
                </div>
                <iframe src={deskUrl} title={`desktop-${c.agentId}`} style={{ width: '100%', height: 420, border: 'none', background: '#111' }} />
              </div>
            )}
            {shotAgent === c.agentId && shotImg && (
              <div style={{ marginTop: 6, border: '1px solid rgba(251,191,36,0.3)', borderRadius: 3, overflow: 'hidden' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '3px 8px', background: 'rgba(251,191,36,0.07)' }}>
                  <span style={{ fontSize: 8.5, color: 'var(--ss-warning)', fontFamily: MONO }}>SCREEN SNAPSHOT — {c.agentId}</span>
                  <button onClick={() => { setShotAgent(''); setShotImg(''); }} style={{ background: 'none', border: 'none', color: DIM, fontFamily: MONO, fontSize: 9, cursor: 'pointer' }}>✕</button>
                </div>
                <img src={shotImg} alt={`screen-${c.agentId}`} style={{ width: '100%', display: 'block', background: '#000' }} />
              </div>
            )}
          </div>
        ))}
        {/* Start a computer for an agent that doesn't have one */}
        {uncomputered.length > 0 && (
          <div style={{ border: '1px dashed rgba(148,163,184,0.3)', borderRadius: 3, padding: '7px 10px', marginBottom: 6 }}>
            <div style={{ fontSize: 8.5, color: DIM, marginBottom: 5 }}>NO COMPUTER — PROVISION ONE:</div>
            <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
              {uncomputered.map((id: string) => (
                <button key={id} onClick={() => computerAction('ensure', id)} disabled={compBusy === `ensure:${id}`}
                  style={{ background: 'none', color: 'var(--ss-success)', border: '1px solid rgba(52,211,153,0.35)', borderRadius: 3, fontFamily: MONO, fontSize: 9, padding: '2px 8px', cursor: 'pointer' }}>
                  {compBusy === `ensure:${id}` ? '…' : `+ ${id}`}
                </button>
              ))}
            </div>
          </div>
        )}
        {/* Exec console */}
        <div style={{ border: '1px solid rgba(148,163,184,0.2)', borderRadius: 3, padding: '7px 10px', marginTop: 4 }}>
          <div style={{ fontSize: 8.5, color: DIM, marginBottom: 5 }}>ONE-SHOT EXEC (governed task · cwd=/workspace):</div>
          <div style={{ display: 'flex', gap: 6, marginBottom: 6 }}>
            <select aria-label="Execution agent" value={execAgent} onChange={(e) => setExecAgent(e.target.value)}
              style={{ background: 'rgba(0,0,0,0.4)', border: '1px solid rgba(148,163,184,0.3)', borderRadius: 3, color: INK, fontFamily: MONO, fontSize: 9.5, padding: '4px 6px' }}>
              <option value="">agent…</option>
              {fleetAgents.map((id: string) => <option key={id} value={id}>{id}</option>)}
            </select>
            <input aria-label="Command to execute" value={execCmd} onChange={(e) => setExecCmd(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') runComputerExec(); }}
              placeholder="command — e.g. uname -a"
              style={{ flex: 1, background: 'rgba(0,0,0,0.35)', border: '1px solid rgba(148,163,184,0.25)', borderRadius: 3, color: INK, fontFamily: MONO, fontSize: 10, padding: '5px 8px', outline: 'none' }}
            />
            <button onClick={runComputerExec} disabled={execBusy || !execAgent || !execCmd.trim()}
              style={{ background: 'rgba(52,211,153,0.15)', color: 'var(--ss-success)', border: '1px solid rgba(52,211,153,0.4)', borderRadius: 3, fontFamily: MONO, fontSize: 9.5, fontWeight: 700, padding: '0 12px', cursor: execBusy ? 'wait' : 'pointer' }}>
              {execBusy ? '…' : 'RUN'}
            </button>
          </div>
          {execOut && <pre style={{ fontSize: 9.5, color: '#a7f3d0', background: 'rgba(0,0,0,0.4)', borderRadius: 3, padding: '6px 8px', margin: 0, whiteSpace: 'pre-wrap', maxHeight: 180, overflow: 'auto' }}>{execOut}</pre>}
        </div>
      </div>
    );
}


// Voice engine body — shared between the standalone VOICE panel (legacy)
// and the VOICE sub-tab inside COMMS.
export function renderVoiceBody(s: any) {
  const {
    setDefaultVoice,
    setVoiceStatus,
    testVoice,
    voiceConfig,
    voiceStatus,
    voiceTest
  } = s;
  return (
    <>
      <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 6 }}>
        <button onClick={() => { setVoiceStatus(null); fetch('/api/cortex/tts/status', { cache: 'no-store' }).then((r) => r.json()).then(setVoiceStatus).catch(() => { }); }} style={{ background: 'none', border: '1px solid rgba(52,211,153,0.4)', color: 'var(--ss-success)', fontFamily: MONO, fontSize: 9.5, padding: '2px 8px', borderRadius: 2, cursor: 'pointer', letterSpacing: '0.15em' }}>RE-PROBE</button>
      </div>
      {voiceStatus === null && <div style={{ padding: '12px 0', color: DIM }}>PROBING ENGINES…</div>}
      {voiceStatus?.ok === false && <div style={{ padding: '12px 0', color: 'var(--ss-danger)' }}>STATUS ENDPOINT UNREACHABLE — VITE RESTART NEEDED?</div>}
      {voiceStatus?.engines && (
        <div style={{ marginBottom: 8 }}>
          {voiceStatus.engines.map((e: any) => (
            <Row key={e.id}>
              <Lamp status={e.healthy ? 'healthy' : 'down'} />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 10, color: INK, fontWeight: 700 }}>{e.id.toUpperCase()}</div>
                <div style={{ fontSize: 8.5, color: DIM, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{e.url} · {e.role}</div>
              </div>
              <span style={{ fontSize: 8.5, color: e.healthy ? 'var(--ss-success)' : 'var(--ss-danger)' }}>{e.healthy ? `${e.ms}ms` : 'DOWN'}</span>
            </Row>
          ))}
        </div>
      )}
      <div style={{ fontSize: 8.5, fontWeight: 800, letterSpacing: '0.22em', color: 'var(--ss-success)', margin: '6px 0 4px' }}>VOICES — CLICK TEST TO HEAR{voiceConfig?.defaultVoice ? ` · DEFAULT: ${voiceConfig.defaultVoice.toUpperCase()}` : ''}</div>
      {(voiceStatus?.voices || []).map((v: any) => {
        const eng = voiceStatus?.engines?.find((e: any) => e.id === v.engine);
        const t = voiceTest[v.id] || 'idle';
        const isDefault = voiceConfig?.defaultVoice === v.id;
        return (
          <Row key={v.id}>
            <Lamp status={eng ? (eng.healthy ? 'healthy' : 'down') : 'idle'} />
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 10, color: INK }}>{v.label}{isDefault ? <span style={{ color: 'var(--ss-success)', fontSize: 8.5 }}> ◈ DEFAULT</span> : null}</div>
              <div style={{ fontSize: 8.5, color: DIM }}>{v.id} → {v.engine}{eng && !eng.healthy ? ' (ENGINE DOWN)' : ''}</div>
            </div>
            <button
              onClick={() => setDefaultVoice(v.id)}
              title="Pin as Cortex default voice (survives restarts)"
              style={{ background: isDefault ? 'rgba(52,211,153,0.18)' : 'none', border: `1px solid ${isDefault ? 'var(--ss-success)' : 'rgba(251,191,36,0.3)'}`, color: isDefault ? 'var(--ss-success)' : 'var(--ss-warning)', fontFamily: MONO, fontSize: 8.5, fontWeight: 700, padding: '3px 6px', borderRadius: 2, cursor: 'pointer', letterSpacing: '0.1em' }}
            >{isDefault ? 'PINNED' : 'SET'}</button>
            <button
              onClick={() => testVoice(v.id)}
              disabled={t === 'testing'}
              style={{ background: t === 'ok' ? 'rgba(52,211,153,0.15)' : t === 'fail' ? 'rgba(248,113,113,0.12)' : 'rgba(52,211,153,0.06)', border: `1px solid ${t === 'fail' ? 'rgba(248,113,113,0.5)' : 'rgba(52,211,153,0.35)'}`, color: t === 'fail' ? 'var(--ss-danger)' : 'var(--ss-success)', fontFamily: MONO, fontSize: 9, fontWeight: 700, padding: '3px 8px', borderRadius: 2, cursor: t === 'testing' ? 'wait' : 'pointer', letterSpacing: '0.12em' }}
            >{t === 'testing' ? '…' : t === 'ok' ? '✓' : t === 'fail' ? 'RETRY' : 'TEST'}</button>
          </Row>
        );
      })}
      {!voiceStatus?.voices?.length && voiceStatus !== null && <div style={{ padding: '8px 0', color: DIM, fontSize: 9.5 }}>NO VOICE DATA</div>}
    </>
  );
}
