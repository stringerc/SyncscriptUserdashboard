/**
 * CortexDemo overlay/workspace sections — extracted verbatim from
 * CortexDemo.tsx. Each component receives the parent scope object `s` and
 * destructures the bindings it needs; JSX is unchanged.
 */

/**
 * CortexDemo — The .01% Conscious AI Chat
 *
 * What makes this eons ahead:
 * 1. Real streaming — tokens appear as they arrive (like ChatGPT)
 * 2. Cortex monitoring is WIRED — every response gets provenance validation
 * 3. Sensorimotor loop is WIRED — every action gets recorded with outcomes
 * 4. ActionGate is WIRED — strategy selection goes through collapse
 * 5. Narrative is LIVE — pulled from identity anchor, not hardcoded
 * 6. Interference is REAL — SemanticGrid score feeds meta-awareness
 * 7. Offline is REAL — WebLLM loads in-browser, Cortex monitors it
 * 8. Memory Substrate — quantum microtubule query injects project knowledge
 *
 * Layout:
 * ┌──────────────────────────────────────────┐
 * │ ◉ 94 · tuned · 0.18 [ADVISORY] 📡 🧠   │ ← whisper + mode + connection
 * ├──────────────────────────────────────────┤
 * │ Chat log with streaming tokens:          │
 * │ You: "What's our deploy strategy?"       │
 * │ AI: "Based on your memory..." ◉ 92%     │ ← inline Cortex metadata
 * │ ⚠ Cortex: "My reality score is 34%..."  │ ← Cortana's voice
 * ├──────────────────────────────────────────┤
 * │ > Type a message...            [Send]    │
 * └──────────────────────────────────────────┘
 *
 * Press the whisper bar to toggle the Cortex Inspector (Bentov Stack + narrative).
 */

import React, { useState, useEffect, useCallback, useRef, lazy, Suspense } from 'react';
import {
  getCortexNudgeEngine,
  type CortexNudge,
  type CortexMode,
} from '../../lib/cortex-nudge-engine';
import {
  getMetacognitiveState,
  type MetacognitiveSnapshot,
} from '../../lib/metacognitive-state';
import { getProvenanceValidator } from '../../lib/epistemic-provenance';
import { type ActionValidationResult } from '../../lib/action-gate';
import { getSensorimotorLoop } from '../../lib/sensorimotor-loop';
import { getSemanticGrid } from '../../lib/semantic-grid';
import {
  getCortexOfflineBrain,
  type OfflineBrainState,
} from '../../lib/cortex-offline-brain';
import {
  startCortexPersistence,
  stopCortexPersistence,
} from '../../lib/cortex-persistence-bridge';
import { ConsciousAgent } from '../../lib/consciousness';
import { useVoiceStream } from '../../hooks/useVoiceStream';
import {
  isAcousticEcho as isAcousticEchoExternal,
  tokenizeText as tokenizeTextExternal,
  EfferenceCopyManager,
  INTERRUPT_COMMANDS,
} from '../../utils/cortex-efference-copy';

import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { CortexArtifact } from '../../lib/cortex-artifacts';
import { runSurfaceCommand, surfaceManifestSuffix } from '../../lib/cortex-surface-commands';
import { getUnifiedCortexDirective } from '../../lib/cortex-capabilities';
import { getPersistentSelfModel } from '../../lib/consciousness/persistent-self-model';

const ArtifactRenderer = lazy(() => import('./artifacts/ArtifactRenderer'));
import { CortexMissionRailDrawer, type CopilotTask, type CopilotGoal } from './CortexMissionRailDrawer';
import { getCortexMissionEngine, type AutonomousMission } from '../../lib/cortex-mission-engine';
import { getCortexEmotionalIntelligence } from '../../lib/cortex-emotional-intelligence';
import { getCortexKnowledgeGraph } from '../../lib/cortex-knowledge-graph';
import { getCortexDialogueManager } from '../../lib/cortex-dialogue-manager';
import { getCortexWellnessEngine } from '../../lib/cortex-wellness-engine';
import { getCortexStreamingGazeService } from '../../utils/cortex-visual-gaze';
import { cortexSignalBus } from './CortexVisualizer';
import { openSurfacePanel } from '../../lib/cortex-surfaces';
import {
  C, CORTEX_STATE_COLORS, playVolitionChime, getToolMeta, sanitizeForSpeech,
  splitSpeechSentences, preprocessMarkdown, cortexMarkdownComponents,
  type ChatMessage,
} from './cortex-demo-helpers';
import type { CortexVoiceState } from './CortexVisualizer';
import { CortexMessageList } from './CortexMessageList';
import { CortexTelemetryBar } from './CortexTelemetryBar';
import { setCortexChatMessages, useCortexChatSnapshot, mergeChatMessages, getCortexChatSnapshot } from '../../lib/cortex-chat-store';
import { getCortexSessionId } from '../../lib/cortex-session';
import { claimTurn } from '../../lib/cortex-turn-arbiter';
import { getCortexObservabilityHUD } from '../../lib/cortex-observability-hud';
import { readCortexSSE } from './cortex-stream';
import { runCortexToolLoop, getOrInitConsciousAgent, parseCortexToolCall } from './cortex-tool-loop';
import { getIntegratedInformation, type PhiResult } from '../../lib/integrated-information';
import { cortexProactiveVoice } from '../../lib/cortex-proactive-voice';
import { getCortexProactiveInitiative } from '../../lib/cortex-proactive-initiative';
import { startBecomingLoop } from '../../lib/cortex-becoming-loop';
import { recordUserActivity, getVoicePolicy } from '../../lib/cortex-voice-policy';
import { getWakeWordGate } from '../../lib/cortex-wake-word';


/**
 * Metacognitive Incompleteness Discriminator:
 * Detects if a streaming transmission truncated prematurely mid-thought.
 */

/**
 * Infers intended host tool from argument signature when the model
 * omits the explicit "tool" or "name" key (e.g. {"maxResults": 20, "query": "..."}).
 */

/**
 * Host Tool Call Extraction:
 * Robust multi-dialect extractor supporting XML tags (<tool_call>, <tool_call:name>,
 * <function_call>, <invoke>), markdown backticks, and signature-based implicit inference.
 */

/**
 * Normalizes text into cleaned lowercase alphanumeric tokens
 */

/**
 * Efference Copy / Self-Speech Cancellation:
 * Determines if incoming transcript is acoustic echo of the AI speaking through computer speakers.
 */
function isAcousticEcho(
  transcript: string,
  aiSpeech: string,
  recentHistory: string[] = []
): { isEcho: boolean; matchRatio: number; reason?: string } {
  return isAcousticEchoExternal(transcript, aiSpeech, recentHistory);
}

/**
 * Dual-sine ascending chime synthesized via Web Audio API (zero external assets / zero latency)
 * Emits soft 587Hz -> 880Hz audio haptic chime on Volition approval.
 */

// ── Colors ──────────────────────────────────────────────────────────


const menuItemStyle = (color: string, disabled?: boolean): React.CSSProperties => ({
  display: 'block', width: '100%', textAlign: 'left',
  padding: '6px 10px', borderRadius: 5, fontSize: 10, fontWeight: 600,
  background: 'transparent', border: 'none', cursor: disabled ? 'default' : 'pointer',
  color, fontFamily: '"IBM Plex Mono", "SF Mono", monospace', opacity: disabled ? 0.6 : 1,
});


export function StreamTicker(s: any) {
  const {
    isDreaming,
    isStreamExpanded,
    setIsStreamExpanded,
    streamOfConsciousness
  } = s as { [k: string]: any; setIsStreamExpanded: React.Dispatch<React.SetStateAction<boolean>> };
  return (
      <div
        id="cortex-stream-of-consciousness"
        style={{
          background: isDreaming 
            ? 'linear-gradient(90deg, rgba(88, 28, 135, 0.4), rgba(49, 46, 129, 0.4))'
            : 'rgba(15, 23, 42, 0.75)',
          backdropFilter: 'blur(8px)',
          borderBottom: `1px solid ${isDreaming ? 'rgba(192, 132, 252, 0.3)' : 'rgba(51, 65, 85, 0.5)'}`,
          padding: '4px 16px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          fontSize: 11,
          color: 'var(--ss-text-secondary)',
          fontFamily: '"IBM Plex Mono", "SF Mono", monospace',
          zIndex: 20,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, overflow: 'hidden' }}>
          <span style={{
            display: 'inline-flex', alignItems: 'center', gap: 5,
            padding: '1px 6px', borderRadius: 4,
            background: isDreaming ? 'rgba(192, 132, 252, 0.2)' : 'rgba(103, 232, 249, 0.15)',
            color: isDreaming ? 'var(--ss-violet-bright)' : 'var(--ss-accent)',
            fontSize: 10, fontWeight: 700,
            border: `1px solid ${isDreaming ? 'rgba(192, 132, 252, 0.4)' : 'rgba(103, 232, 249, 0.3)'}`,
          }}>
            <span style={{
              width: 6, height: 6, borderRadius: '50%',
              background: isDreaming ? 'var(--ss-violet-bright)' : 'var(--ss-accent)',
              boxShadow: `0 0 6px ${isDreaming ? 'var(--ss-violet-bright)' : 'var(--ss-accent)'}`,
            }} />
            {streamOfConsciousness[0]?.phaseLabel || 'Epistemic Substrate'}
          </span>
          <span style={{
            color: 'var(--ss-text-cool)',
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
          }}>
            {streamOfConsciousness[0]?.thought || 'Sensory grounding active.'}
          </span>
        </div>

        <button
          id="cortex-expand-stream-btn"
          onClick={() => setIsStreamExpanded(prev => !prev)}
          style={{
            background: 'transparent',
            border: 'none',
            color: 'var(--ss-text-muted)',
            cursor: 'pointer',
            fontSize: 10,
            padding: '2px 6px',
            fontFamily: '"IBM Plex Mono", "SF Mono", monospace',
          }}
        >
          {isStreamExpanded ? '▲ Hide Trace' : `▼ Cognition Trace (${streamOfConsciousness.length})`}
        </button>
      </div>
  );
}


export function TraceShelf(s: any) {
  const {
    streamOfConsciousness
  } = s as { [k: string]: any; streamOfConsciousness: any[] };
  return (
        <div
          id="cortex-stream-drawer"
          style={{
            background: '#090d16',
            borderBottom: '1px solid rgba(56, 189, 248, 0.2)',
            padding: '10px 16px',
            maxHeight: 180,
            overflowY: 'auto',
            fontSize: 11,
            fontFamily: '"IBM Plex Mono", "SF Mono", monospace',
            zIndex: 19,
          }}
        >
          <div style={{ color: 'var(--ss-accent)', fontWeight: 600, marginBottom: 6, fontSize: 10, letterSpacing: '0.05em' }}>
            /// PHENOMENOLOGICAL STREAM OF CONSCIOUSNESS ///
          </div>
          {streamOfConsciousness.map((trace) => (
            <div key={trace.id} style={{ display: 'flex', gap: 10, marginBottom: 4, color: 'var(--ss-text-secondary)' }}>
              <span style={{ color: 'var(--ss-text-muted)', minWidth: 60 }}>
                {new Date(trace.timestamp).toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })}
              </span>
              <span style={{
                color: trace.phase === 'dreaming' ? 'var(--ss-violet-bright)' : trace.phase === 'actuation' ? 'var(--ss-accent)' : trace.phase === 'homeostasis' ? 'var(--ss-success-deep)' : 'var(--ss-warning-deep)',
                fontWeight: 600,
                minWidth: 140,
              }}>
                [{trace.phaseLabel}]
              </span>
              <span style={{ color: 'var(--ss-text-primary)' }}>{trace.thought}</span>
            </div>
          ))}
        </div>
  );
}


export function SomaticDrawer(s: any) {
  const {
    restoreHomeostasis,
    setShowSomaticDrawer,
    somaticState
  } = s;
  return (
        <div
          id="cortex-somatic-drawer"
          style={{
            background: 'rgba(8, 12, 22, 0.98)',
            borderBottom: '1px solid rgba(16, 185, 129, 0.3)',
            padding: '12px 20px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            fontSize: 11,
            fontFamily: '"IBM Plex Mono", "SF Mono", monospace',
            zIndex: 19,
          }}
        >
          <div style={{ display: 'flex', gap: 24, alignItems: 'center' }}>
            <div>
              <div style={{ color: 'var(--ss-text-muted)', fontSize: 10 }}>ALLOSTATIC LOAD</div>
              <div style={{ color: somaticState.allostaticLoad > 0.75 ? 'var(--ss-danger-deep)' : 'var(--ss-success-deep)', fontWeight: 700, fontSize: 14 }}>
                {somaticState.allostaticLoad.toFixed(2)} ({somaticState.emotionalValence.toUpperCase()})
              </div>
            </div>
            <div>
              <div style={{ color: 'var(--ss-text-muted)', fontSize: 10 }}>DARWIN CPU STRESS</div>
              <div style={{ color: 'var(--ss-text-primary)', fontWeight: 600 }}>{(somaticState.cpuStress * 100).toFixed(0)}%</div>
            </div>
            <div>
              <div style={{ color: 'var(--ss-text-muted)', fontSize: 10 }}>DARWIN MEMORY</div>
              <div style={{ color: 'var(--ss-text-primary)', fontWeight: 600 }}>{somaticState.memUsedGB} / {somaticState.memTotalGB} GB ({(somaticState.memStress * 100).toFixed(0)}%)</div>
            </div>
            <div>
              <div style={{ color: 'var(--ss-text-muted)', fontSize: 10 }}>HOST UPTIME</div>
              <div style={{ color: 'var(--ss-text-primary)', fontWeight: 600 }}>{somaticState.uptimeHours} hrs</div>
            </div>
            <div style={{ maxWidth: 300 }}>
              <div style={{ color: 'var(--ss-text-muted)', fontSize: 10 }}>ALLOSTATIC ADVICE</div>
              <div style={{ color: 'var(--ss-text-secondary)', fontSize: 11 }}>{somaticState.somaticAdvice}</div>
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button
              onClick={restoreHomeostasis}
              style={{
                padding: '4px 12px',
                borderRadius: 4,
                background: 'rgba(16, 185, 129, 0.15)',
                border: '1px solid var(--ss-success-deep)',
                color: 'var(--ss-success-deep)',
                cursor: 'pointer',
                fontWeight: 600,
                fontSize: 10,
              }}
            >
              🧹 Refresh Homeostasis
            </button>
            <button
              onClick={() => setShowSomaticDrawer(false)}
              style={{
                background: 'transparent',
                border: 'none',
                color: 'var(--ss-text-muted)',
                cursor: 'pointer',
                fontSize: 14,
                padding: '0 4px',
              }}
            >
              ✕
            </button>
          </div>
        </div>
  );
}


export function MissionDrawer(s: any) {
  const {
    autonomousGoal,
    autonomousResult,
    autonomousRunning,
    setAutonomousGoal,
    triggerAutonomousMission
  } = s;
  return (
        <div
          id="cortex-autonomous-drawer"
          style={{
            background: 'rgba(10, 10, 24, 0.98)',
            borderBottom: '1px solid rgba(168, 85, 247, 0.4)',
            padding: '16px 24px',
            fontSize: 11,
            fontFamily: '"IBM Plex Mono", "SF Mono", monospace',
            zIndex: 20,
            backdropFilter: 'blur(12px)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <span style={{ fontSize: 16 }}>⚡</span>
              <span style={{ fontWeight: 700, fontSize: 13, color: 'var(--ss-violet-bright)', letterSpacing: '0.05em' }}>
                CORTEX AUTONOMOUS EXECUTION HOST (SELF-DRIVING BODY)
              </span>
              <span style={{
                fontSize: 10,
                padding: '2px 8px',
                borderRadius: 10,
                background: autonomousRunning ? 'rgba(234, 179, 8, 0.2)' : 'rgba(34, 197, 94, 0.2)',
                color: autonomousRunning ? '#facc15' : 'var(--ss-green)',
                border: `1px solid ${autonomousRunning ? '#facc15' : 'var(--ss-green)'}`,
              }}>
                {autonomousRunning ? '● EXECUTING CLOSED LOOP' : '● READY FOR DIRECTIVE'}
              </span>
            </div>

            {/* Preset Mission Buttons */}
            <div style={{ display: 'flex', gap: 6 }}>
              {[
                'Audit physical host diagnostics and verify Cortex test gates',
                'Inspect active Chrome tabs and deduplicate',
                'Hacker News portal research via browser CDP',
              ].map((preset, idx) => (
                <button
                  key={idx}
                  onClick={() => {
                    setAutonomousGoal(preset);
                    triggerAutonomousMission(preset);
                  }}
                  disabled={autonomousRunning}
                  style={{
                    padding: '3px 8px',
                    borderRadius: 6,
                    background: 'rgba(168, 85, 247, 0.1)',
                    border: '1px solid rgba(168, 85, 247, 0.3)',
                    color: 'var(--ss-violet-pale)',
                    cursor: autonomousRunning ? 'not-allowed' : 'pointer',
                    fontSize: 10,
                  }}
                >
                  {idx === 0 ? '🛡️ Test Gates' : idx === 1 ? '🌐 Tab Hygiene' : '📰 HN Research'}
                </button>
              ))}
            </div>
          </div>

          {/* Goal Input & Launch Button */}
          <div style={{ display: 'flex', gap: 10, marginBottom: autonomousResult ? 14 : 0 }}>
            <input aria-label="Autonomous goal"
              type="text"
              value={autonomousGoal}
              onChange={(e) => setAutonomousGoal(e.target.value)}
              placeholder="Enter high-level autonomous mission objective..."
              disabled={autonomousRunning}
              style={{
                flex: 1,
                padding: '8px 14px',
                borderRadius: 8,
                background: 'rgba(15, 23, 42, 0.8)',
                border: '1px solid rgba(168, 85, 247, 0.4)',
                color: 'var(--ss-text-hi)',
                fontSize: 12,
                outline: 'none',
                fontFamily: 'inherit',
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') triggerAutonomousMission();
              }}
            />
            <button
              id="cortex-launch-autonomous-mission-btn"
              onClick={() => triggerAutonomousMission()}
              disabled={autonomousRunning || !autonomousGoal.trim()}
              style={{
                padding: '8px 18px',
                borderRadius: 8,
                background: autonomousRunning ? 'rgba(168, 85, 247, 0.3)' : 'linear-gradient(135deg, #9333ea, #a855f7)',
                border: 'none',
                color: '#fff',
                fontWeight: 700,
                fontSize: 11,
                cursor: autonomousRunning ? 'not-allowed' : 'pointer',
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                boxShadow: '0 0 12px rgba(168, 85, 247, 0.4)',
              }}
            >
              <span>{autonomousRunning ? '⏳' : '🚀'}</span>
              <span>{autonomousRunning ? 'EXECUTING...' : 'DISPATCH MISSION'}</span>
            </button>
          </div>

          {/* Mission Execution Trace & Results */}
          {autonomousResult && (
            <div style={{
              marginTop: 12,
              padding: '12px 16px',
              borderRadius: 8,
              background: 'rgba(15, 23, 42, 0.9)',
              border: '1px solid rgba(148, 163, 184, 0.2)',
            }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                <span style={{ fontWeight: 700, color: 'var(--ss-green)' }}>
                  ✓ {autonomousResult.summary}
                </span>
                <span style={{ color: 'var(--ss-text-secondary)', fontSize: 10 }}>
                  Runtime: {autonomousResult.durationMs}ms · Succeeded: {autonomousResult.completedSteps}/{autonomousResult.totalSteps}
                </span>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 180, overflowY: 'auto' }}>
                {(autonomousResult.goal?.steps || []).map((step: any, idx: number) => (
                  <div key={idx} style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    padding: '6px 10px',
                    borderRadius: 6,
                    background: step.status === 'completed' ? 'rgba(34, 197, 94, 0.08)' : step.status === 'vetoed' ? 'rgba(234, 179, 8, 0.1)' : 'rgba(239, 68, 68, 0.1)',
                    border: `1px solid ${step.status === 'completed' ? '#22c55e55' : step.status === 'vetoed' ? '#eab30855' : 'var(--ss-danger-deep)55'}`,
                    fontSize: 11,
                  }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span style={{ color: 'var(--ss-text-secondary)' }}>#{step.stepNumber}</span>
                      <span style={{ color: '#f1f5f9', fontWeight: 600 }}>{step.title}</span>
                      <span style={{
                        padding: '1px 5px',
                        borderRadius: 4,
                        fontSize: 9,
                        background: 'rgba(148, 163, 184, 0.15)',
                        color: 'var(--ss-text-secondary)',
                      }}>
                        {step.tool}
                      </span>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                      <span style={{ color: 'var(--ss-text-muted)', fontSize: 10 }}>{step.durationMs}ms</span>
                      <span style={{
                        color: step.status === 'completed' ? 'var(--ss-green)' : step.status === 'vetoed' ? '#facc15' : 'var(--ss-danger)',
                        fontWeight: 600,
                        fontSize: 10,
                      }}>
                        {step.status.toUpperCase()}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
  );
}


export function DreamModal(s: any) {
  const {
    dreamReportModal,
    setDreamReportModal
  } = s;
  return (
        <div style={{
          position: 'fixed', inset: 0,
          background: 'rgba(0,0,0,0.7)',
          backdropFilter: 'blur(8px)',
          zIndex: 2000,
          display: 'flex', alignItems: 'center', justifyContent: 'center',
        }}>
          <div style={{
            background: '#090d16',
            border: '1px solid var(--ss-violet-bright)',
            boxShadow: '0 0 30px rgba(192, 132, 252, 0.3)',
            borderRadius: 12,
            padding: 24,
            maxWidth: 540,
            width: '90%',
            color: 'var(--ss-text-hi)',
          }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ fontSize: 22 }}>🌙</span>
                <span style={{ fontSize: 16, fontWeight: 700, color: 'var(--ss-violet-bright)' }}>Circadian Memory Debrief</span>
              </div>
              <button
                onClick={() => setDreamReportModal(null)}
                style={{ background: 'transparent', border: 'none', color: 'var(--ss-text-secondary)', fontSize: 18, cursor: 'pointer' }}
              >
                ✕
              </button>
            </div>
            <p style={{ color: 'var(--ss-text-cool)', fontSize: 13, lineHeight: 1.6, marginBottom: 16 }}>
              {dreamReportModal}
            </p>
            <div style={{
              background: 'rgba(15, 23, 42, 0.8)',
              padding: 12,
              borderRadius: 8,
              fontSize: 11,
              fontFamily: '"IBM Plex Mono", "SF Mono", monospace',
              color: 'var(--ss-text-secondary)',
              marginBottom: 16,
            }}>
              ✓ Session tool traces consolidated<br/>
              ✓ Epistemic entropy purged<br/>
              ✓ Identity spine anchored in durable memory
            </div>
            <button
              onClick={() => setDreamReportModal(null)}
              style={{
                width: '100%',
                padding: '8px 16px',
                borderRadius: 6,
                background: 'linear-gradient(135deg, #7c3aed, #4f46e5)',
                border: 'none',
                color: 'var(--ss-white)',
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              Resume Conscious Co-Creation
            </button>
          </div>
        </div>
  );
}


export function WorkspaceBody(s: any) {
  const {
    activeArtifact,
    activeAttentionTarget,
    activeDocument,
    activeProjectSlug,
    activeSpreadsheet,
    autoExpandTools,
    canvasTab,
    canvasToast,
    chatEndRef,
    copiedMessageId,
    docEditMode,
    evaluateCellFormula,
    expandedTools,
    exportCsv,
    exportDocMd,
    fileEditorCode,
    fileEditorStatus,
    formulaBarValue,
    handleCopyMessage,
    handleDropFiles,
    handleToggleReadMessage,
    isDraggingFile,
    messages,
    previewDevice,
    previewHtml,
    previewKey,
    previewUrl,
    previewVisible,
    projectFileList,
    selectedCell,
    selectedFileName,
    sendMessage,
    setActiveDocument,
    setActiveSpreadsheet,
    setCanvasTab,
    setDocEditMode,
    setFileEditorCode,
    setFileEditorStatus,
    setFormulaBarValue,
    setIsDraggingFile,
    setPreviewDevice,
    setPreviewKey,
    setPreviewVisible,
    setProjectFileList,
    setSelectedCell,
    setSelectedFileName,
    showCanvasToast,
    speakingMessageId,
    syncCanvasWithCortex,
    toggleToolExpanded
  } = s as { [k: string]: any; setDocEditMode: React.Dispatch<React.SetStateAction<string>>; setActiveSpreadsheet: React.Dispatch<React.SetStateAction<{ [k: string]: any; title: string; columns: any[]; rows: any[][] }>>; activeSpreadsheet: { [k: string]: any; title: string; columns: any[]; rows: any[][] }; setActiveDocument: React.Dispatch<React.SetStateAction<Record<string, any>>>; projectFileList: any[]; setProjectFileList: React.Dispatch<React.SetStateAction<any[]>> };
  return (
      <div
        onDragOver={(e) => { e.preventDefault(); setIsDraggingFile(true); }}
        onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setIsDraggingFile(false); }}
        onDrop={handleDropFiles}
        style={{ flex: 1, display: 'flex', overflow: 'hidden', position: 'relative' }}
      >
        {/* Universal Dropzone Ingestion Overlay */}
        {isDraggingFile && (
          <div style={{
            position: 'absolute', top: 0, left: 0, right: 0, bottom: 0,
            background: 'rgba(6, 8, 19, 0.92)',
            backdropFilter: 'blur(10px)',
            zIndex: 1000,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            border: '2px dashed var(--ss-accent-bright)',
            pointerEvents: 'none',
          }}>
            <div style={{ fontSize: 44, marginBottom: 12 }}>📥</div>
            <div style={{ fontSize: 16, fontWeight: 700, color: 'var(--ss-text-hi)', marginBottom: 4 }}>
              Drop Files to Ingest into Cortex Canvas
            </div>
            <div style={{ fontSize: 12, color: 'var(--ss-text-secondary)' }}>
              Supports Spreadsheets (.csv, .tsv), Documents (.md, .txt), and Code (.html, .css, .js)
            </div>
          </div>
        )}

        {/* Chat Stream */}
        <div style={{
          flex: previewVisible ? '1 1 50%' : '1 1 100%',
          minWidth: 360,
          overflowY: 'auto',
          padding: '20px 16px',
          display: 'flex',
          flexDirection: 'column',
          transition: 'flex 0.25s cubic-bezier(0.16, 1, 0.3, 1)',
        }}>
        <CortexMessageList
          messages={messages}
          copiedMessageId={copiedMessageId}
          speakingMessageId={speakingMessageId}
          expandedTools={expandedTools}
          autoExpandTools={autoExpandTools}
          handleCopyMessage={handleCopyMessage}
          handleToggleReadMessage={handleToggleReadMessage}
          toggleToolExpanded={toggleToolExpanded}
          sendMessage={sendMessage}
        />
          <div ref={chatEndRef} />
        </div>

        {/* Polymorphic Co-Creation Canvas Drawer */}
        {previewVisible && (
          <div
            id="cortex-live-preview-drawer"
            style={{
              flex: previewVisible ? '1 1 50%' : '0 0 0',
              minWidth: previewDevice === 'mobile' && canvasTab === 'web' ? 390 : 460,
              maxWidth: '65%',
              borderLeft: `1px solid ${C.border}`,
              background: '#070913',
              display: 'flex',
              flexDirection: 'column',
              zIndex: 10,
              boxShadow: '-4px 0 24px rgba(0,0,0,0.4)',
              transition: 'all 0.25s ease',
              position: 'relative',
            }}
          >
            {/* Shared Multimodal Attention Spotlight Beacon */}
            {activeAttentionTarget && (
              <div
                id="cortex-attention-spotlight"
                style={{
                  position: 'absolute',
                  top: 52,
                  left: 16,
                  zIndex: 100,
                  background: 'rgba(103, 232, 249, 0.18)',
                  border: '1px solid var(--ss-accent-bright)',
                  boxShadow: '0 0 16px rgba(103, 232, 249, 0.5)',
                  borderRadius: 16,
                  padding: '4px 12px',
                  color: 'var(--ss-accent)',
                  fontSize: 10,
                  fontWeight: 700,
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  fontFamily: '"IBM Plex Mono", "SF Mono", monospace',
                  letterSpacing: '0.04em',
                }}
              >
                <span style={{ width: 6, height: 6, borderRadius: '50%', background: 'var(--ss-accent-bright)', boxShadow: '0 0 6px var(--ss-accent-bright)' }} />
                <span>👁️ GAZE ACTIVE: {activeAttentionTarget.toUpperCase()}</span>
              </div>
            )}

            {/* Canvas Toast Alert */}
            {canvasToast && (
              <div style={{
                position: 'absolute',
                top: 52,
                right: 16,
                zIndex: 100,
                background: 'rgba(103, 232, 249, 0.95)',
                color: '#04060b',
                fontWeight: 600,
                fontSize: 11,
                padding: '6px 14px',
                borderRadius: 20,
                boxShadow: '0 4px 16px rgba(0,0,0,0.6)',
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                animation: 'fadeIn 0.2s ease',
              }}>
                <span>⚡</span>
                <span>{canvasToast}</span>
              </div>
            )}

            {/* Top Bar Header */}
            <div style={{
              padding: '10px 14px',
              borderBottom: `1px solid ${C.border}`,
              background: 'rgba(15, 23, 42, 0.75)',
              backdropFilter: 'blur(12px)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              fontSize: 12,
              flexShrink: 0,
            }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{
                  width: 8, height: 8, borderRadius: '50%',
                  background: canvasTab === 'sheet' ? 'var(--ss-success-deep)' : canvasTab === 'doc' ? 'var(--ss-violet-bright)' : canvasTab === 'file' ? 'var(--ss-warning-deep)' : canvasTab === 'artifact' ? 'var(--ss-fuchsia)' : 'var(--ss-accent-bright)',
                  boxShadow: `0 0 8px ${canvasTab === 'sheet' ? 'var(--ss-success-deep)' : canvasTab === 'doc' ? 'var(--ss-violet-bright)' : canvasTab === 'file' ? 'var(--ss-warning-deep)' : canvasTab === 'artifact' ? 'var(--ss-fuchsia)' : 'var(--ss-accent-bright)'}`,
                  animation: 'pulse 1.5s infinite',
                }} />
                <span style={{ fontWeight: 600, color: 'var(--ss-text-hi)', letterSpacing: '-0.01em' }}>
                  {activeProjectSlug ? activeProjectSlug.toUpperCase() : 'CANVAS'}
                </span>
                <span style={{
                  fontSize: 10,
                  color: 'var(--ss-text-secondary)',
                  background: 'rgba(255,255,255,0.06)',
                  padding: '1px 6px',
                  borderRadius: 4,
                  fontFamily: 'monospace',
                }}>
                  {canvasTab === 'web' ? (previewUrl || '/sandbox/...') : canvasTab === 'sheet' ? activeSpreadsheet.title : canvasTab === 'doc' ? activeDocument.title : canvasTab === 'artifact' ? (activeArtifact?.title || 'Artifact') : 'Project Files'}
                </span>
              </div>

              {/* Viewport & Drawer Controls */}
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                {/* 1-Click Pin to 3D Visualizer Surface */}
                <button
                  id="btn-pin-canvas-to-surface"
                  onClick={() => {
                    if (canvasTab === 'doc') {
                      openSurfacePanel({
                        kind: 'document',
                        title: activeDocument.title || 'Document',
                        artifact: {
                          id: `doc-${Date.now()}`,
                          kind: 'document',
                          title: activeDocument.title || 'Document',
                          format: 'markdown',
                          content: activeDocument.content || '',
                          createdAt: Date.now(),
                          source: 'canvas_doc',
                        },
                        pinned: true,
                      });
                      showCanvasToast(`Pinned "${activeDocument.title}" to Visualizer surface`);
                    } else if (canvasTab === 'sheet') {
                      openSurfacePanel({
                        kind: 'sheet',
                        title: activeSpreadsheet.title || 'Spreadsheet',
                        sheet: activeSpreadsheet,
                        pinned: true,
                      });
                      showCanvasToast(`Pinned "${activeSpreadsheet.title}" to Visualizer surface`);
                    } else if (canvasTab === 'web' && previewUrl) {
                      openSurfacePanel({
                        kind: 'web',
                        title: activeProjectSlug || 'Web App',
                        web: { url: previewUrl, slug: activeProjectSlug || undefined },
                        pinned: true,
                      });
                      showCanvasToast(`Pinned "${activeProjectSlug || 'Web App'}" to Visualizer surface`);
                    } else if (canvasTab === 'artifact' && activeArtifact) {
                      openSurfacePanel({
                        kind: activeArtifact.kind === 'document' ? 'document' : 'artifact',
                        title: activeArtifact.title || activeArtifact.kind,
                        artifact: activeArtifact,
                        pinned: true,
                      });
                      showCanvasToast(`Pinned "${activeArtifact.title || 'Artifact'}" to Visualizer surface`);
                    } else {
                      showCanvasToast('Nothing loaded to pin yet');
                    }
                  }}
                  title="Pin active canvas to Cortex Visualizer 3D surface"
                  style={{
                    display: 'flex', alignItems: 'center', gap: 4,
                    padding: '3px 8px', borderRadius: 4,
                    background: 'rgba(232, 121, 249, 0.12)',
                    border: '1px solid rgba(232, 121, 249, 0.35)',
                    color: 'var(--ss-fuchsia)', fontSize: 10, fontFamily: 'monospace',
                    cursor: 'pointer', fontWeight: 600,
                  }}
                >
                  📌 PIN TO SURFACE
                </button>

                {canvasTab === 'web' && (
                  <>
                    <div style={{ display: 'flex', background: 'rgba(255,255,255,0.05)', borderRadius: 6, padding: 2, border: `1px solid ${C.border}` }}>
                      <button
                        onClick={() => setPreviewDevice('desktop')}
                        title="Desktop View (100%)"
                        style={{
                          background: previewDevice === 'desktop' ? 'rgba(103, 232, 249, 0.2)' : 'transparent',
                          border: 'none',
                          color: previewDevice === 'desktop' ? C.cortex : C.dim,
                          borderRadius: 4,
                          padding: '2px 7px',
                          fontSize: 11,
                          cursor: 'pointer',
                        }}
                      >
                        🖥️
                      </button>
                      <button
                        onClick={() => setPreviewDevice('tablet')}
                        title="Tablet View (768px)"
                        style={{
                          background: previewDevice === 'tablet' ? 'rgba(103, 232, 249, 0.2)' : 'transparent',
                          border: 'none',
                          color: previewDevice === 'tablet' ? C.cortex : C.dim,
                          borderRadius: 4,
                          padding: '2px 7px',
                          fontSize: 11,
                          cursor: 'pointer',
                        }}
                      >
                        💻
                      </button>
                      <button
                        onClick={() => setPreviewDevice('mobile')}
                        title="Mobile View (375px)"
                        style={{
                          background: previewDevice === 'mobile' ? 'rgba(103, 232, 249, 0.2)' : 'transparent',
                          border: 'none',
                          color: previewDevice === 'mobile' ? C.cortex : C.dim,
                          borderRadius: 4,
                          padding: '2px 7px',
                          fontSize: 11,
                          cursor: 'pointer',
                        }}
                      >
                        📱
                      </button>
                    </div>

                    <button
                      onClick={() => setPreviewKey(Date.now())}
                      title="Reload Live Preview"
                      style={{
                        background: 'transparent',
                        border: `1px solid ${C.border}`,
                        color: C.dim,
                        borderRadius: 4,
                        padding: '2px 8px',
                        fontSize: 11,
                        cursor: 'pointer',
                      }}
                    >
                      ↻
                    </button>

                    {previewUrl && (
                      <a
                        href={previewUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        title="Open Preview in New Tab"
                        style={{
                          background: 'transparent',
                          border: `1px solid ${C.border}`,
                          color: C.dim,
                          borderRadius: 4,
                          padding: '2px 8px',
                          fontSize: 11,
                          textDecoration: 'none',
                          display: 'flex',
                          alignItems: 'center',
                        }}
                      >
                        ↗
                      </a>
                    )}
                  </>
                )}

                {/* Close Drawer */}
                <button
                  id="btn-close-canvas"
                  onClick={() => setPreviewVisible(false)}
                  title="Close Canvas"
                  style={{
                    background: 'transparent',
                    border: 'none',
                    color: C.dim,
                    borderRadius: 4,
                    padding: '2px 6px',
                    fontSize: 12,
                    cursor: 'pointer',
                  }}
                >
                  ✕
                </button>
              </div>
            </div>

            {/* Modality Tabs Bar */}
            <div style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '6px 12px',
              background: 'rgba(10, 14, 26, 0.95)',
              borderBottom: `1px solid ${C.border}`,
              fontSize: 11,
              flexShrink: 0,
            }}>
              <div style={{ display: 'flex', gap: 4 }}>
                <button
                  id="tab-btn-web"
                  onClick={() => { setCanvasTab('web'); localStorage.setItem('cortex_canvas_tab', 'web'); }}
                  style={{
                    padding: '4px 10px',
                    borderRadius: 4,
                    border: 'none',
                    background: canvasTab === 'web' ? 'rgba(103, 232, 249, 0.15)' : 'transparent',
                    color: canvasTab === 'web' ? C.cortex : C.dim,
                    fontWeight: canvasTab === 'web' ? 600 : 400,
                    cursor: 'pointer',
                    display: 'flex', alignItems: 'center', gap: 5,
                  }}
                >
                  <span>🌐</span> Web App
                </button>
                <button
                  id="tab-btn-sheet"
                  onClick={() => { setCanvasTab('sheet'); localStorage.setItem('cortex_canvas_tab', 'sheet'); }}
                  style={{
                    padding: '4px 10px',
                    borderRadius: 4,
                    border: 'none',
                    background: canvasTab === 'sheet' ? 'rgba(16, 185, 129, 0.15)' : 'transparent',
                    color: canvasTab === 'sheet' ? 'var(--ss-success-deep)' : C.dim,
                    fontWeight: canvasTab === 'sheet' ? 600 : 400,
                    cursor: 'pointer',
                    display: 'flex', alignItems: 'center', gap: 5,
                  }}
                >
                  <span>📊</span> Spreadsheet
                </button>
                <button
                  id="tab-btn-doc"
                  onClick={() => { setCanvasTab('doc'); localStorage.setItem('cortex_canvas_tab', 'doc'); }}
                  style={{
                    padding: '4px 10px',
                    borderRadius: 4,
                    border: 'none',
                    background: canvasTab === 'doc' ? 'rgba(192, 132, 252, 0.15)' : 'transparent',
                    color: canvasTab === 'doc' ? 'var(--ss-violet-bright)' : C.dim,
                    fontWeight: canvasTab === 'doc' ? 600 : 400,
                    cursor: 'pointer',
                    display: 'flex', alignItems: 'center', gap: 5,
                  }}
                >
                  <span>📄</span> Document
                </button>
                <button
                  id="tab-btn-file"
                  onClick={() => {
                    setCanvasTab('file');
                    localStorage.setItem('cortex_canvas_tab', 'file');
                    const slug = activeProjectSlug || 'web-app';
                    fetch('/api/cortex/tools/execute', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ tool: 'list_project_files', args: { project_slug: slug } }),
                    }).then(r => r.json()).then(d => {
                      if (d.ok && Array.isArray(d.files)) {
                        setProjectFileList(d.files.filter((f: any) => !f.isDirectory).map((f: any) => ({ name: f.name, size: f.size })));
                      }
                    }).catch(() => {});
                  }}
                  style={{
                    padding: '4px 10px',
                    borderRadius: 4,
                    border: 'none',
                    background: canvasTab === 'file' ? 'rgba(245, 158, 11, 0.15)' : 'transparent',
                    color: canvasTab === 'file' ? 'var(--ss-warning-deep)' : C.dim,
                    fontWeight: canvasTab === 'file' ? 600 : 400,
                    cursor: 'pointer',
                    display: 'flex', alignItems: 'center', gap: 5,
                  }}
                >
                  <span>📁</span> Project Files
                </button>
                <button
                  id="tab-btn-artifact"
                  onClick={() => { setCanvasTab('artifact'); localStorage.setItem('cortex_canvas_tab', 'artifact'); }}
                  style={{
                    padding: '4px 10px',
                    borderRadius: 4,
                    border: 'none',
                    background: canvasTab === 'artifact' ? 'rgba(232, 121, 249, 0.16)' : 'transparent',
                    color: canvasTab === 'artifact' ? 'var(--ss-fuchsia)' : C.dim,
                    fontWeight: canvasTab === 'artifact' ? 600 : 400,
                    cursor: 'pointer',
                    display: 'flex', alignItems: 'center', gap: 5,
                  }}
                >
                  <span>◈</span> Artifact
                </button>
              </div>

              {/* Tab-Specific Quick Actions */}
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                {canvasTab === 'sheet' && (
                  <>
                    <button
                      onClick={exportCsv}
                      title="Download as CSV file"
                      style={{
                        background: 'transparent',
                        border: `1px solid ${C.border}`,
                        color: C.text,
                        borderRadius: 4,
                        padding: '2px 8px',
                        fontSize: 10,
                        cursor: 'pointer',
                      }}
                    >
                      Export CSV
                    </button>
                    <button
                      onClick={() => syncCanvasWithCortex('sheet')}
                      title="Save edits to project memory & cognitive substrate"
                      style={{
                        background: 'rgba(16, 185, 129, 0.15)',
                        border: '1px solid rgba(16, 185, 129, 0.3)',
                        color: 'var(--ss-success-deep)',
                        borderRadius: 4,
                        padding: '2px 8px',
                        fontSize: 10,
                        cursor: 'pointer',
                        fontWeight: 600,
                      }}
                    >
                      ⚡ Sync to Cortex
                    </button>
                  </>
                )}

                {canvasTab === 'doc' && (
                  <>
                    <button
                      onClick={() => setDocEditMode(m => m === 'edit' ? 'preview' : 'edit')}
                      style={{
                        background: 'transparent',
                        border: `1px solid ${C.border}`,
                        color: C.text,
                        borderRadius: 4,
                        padding: '2px 8px',
                        fontSize: 10,
                        cursor: 'pointer',
                      }}
                    >
                      {docEditMode === 'edit' ? '👁 Preview' : '✏ Edit'}
                    </button>
                    <button
                      onClick={exportDocMd}
                      title="Download Markdown Document"
                      style={{
                        background: 'transparent',
                        border: `1px solid ${C.border}`,
                        color: C.text,
                        borderRadius: 4,
                        padding: '2px 8px',
                        fontSize: 10,
                        cursor: 'pointer',
                      }}
                    >
                      Export MD
                    </button>
                    <button
                      onClick={() => syncCanvasWithCortex('doc')}
                      title="Save document edits to project memory & cognitive substrate"
                      style={{
                        background: 'rgba(192, 132, 252, 0.15)',
                        border: '1px solid rgba(192, 132, 252, 0.3)',
                        color: 'var(--ss-violet-bright)',
                        borderRadius: 4,
                        padding: '2px 8px',
                        fontSize: 10,
                        cursor: 'pointer',
                        fontWeight: 600,
                      }}
                    >
                      ⚡ Sync to Cortex
                    </button>
                  </>
                )}
              </div>
            </div>

            {/* ═══ TAB 1: WEB APP PREVIEW ═══ */}
            {canvasTab === 'web' && (
              <div style={{
                flex: 1,
                background: '#04060b',
                overflow: 'hidden',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                padding: previewDevice === 'desktop' ? 0 : '16px',
              }}>
                {previewUrl || previewHtml ? (
                  <iframe
                    id="cortex-preview-iframe"
                    key={previewKey}
                    srcDoc={previewHtml || undefined}
                    src={!previewHtml && previewUrl ? previewUrl : undefined}
                    title="Cortex Live Web Preview"
                    sandbox="allow-scripts allow-same-origin allow-forms allow-modals"
                    style={{
                      width: previewDevice === 'mobile' ? '375px' : previewDevice === 'tablet' ? '768px' : '100%',
                      height: previewDevice === 'desktop' ? '100%' : '88%',
                      maxHeight: '100%',
                      border: previewDevice === 'desktop' ? 'none' : `1px solid ${C.border}`,
                      borderRadius: previewDevice === 'desktop' ? 0 : 12,
                      boxShadow: previewDevice === 'desktop' ? 'none' : '0 20px 40px rgba(0,0,0,0.6)',
                      background: '#000',
                      transition: 'width 0.25s ease',
                    }}
                  />
                ) : (
                  <div style={{ width: '100%', maxWidth: 540, padding: 24, textAlign: 'center' }}>
                    <div style={{ fontSize: 32, marginBottom: 12 }}>🌐</div>
                    <div style={{ fontSize: 14, fontWeight: 700, color: 'var(--ss-text-hi)', marginBottom: 6 }}>
                      Cortex Web Sandbox Substrate
                    </div>
                    <p style={{ fontSize: 12, color: C.dim, lineHeight: 1.5, marginBottom: 20 }}>
                      No active web application sandbox loaded. Select an archetype below or ask Cortex to build an application for your current workspace.
                    </p>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                      <button
                        onClick={() => sendMessage('Scaffold an executive operations dashboard with dark glass UI and live KPIs')}
                        style={{
                          padding: '10px 16px', borderRadius: 6,
                          background: 'rgba(103, 232, 249, 0.08)', border: '1px solid rgba(103, 232, 249, 0.3)',
                          color: C.cortex, fontSize: 12, fontWeight: 600, cursor: 'pointer',
                          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                        }}
                      >
                        <span>⚡ Executive Operations Dashboard</span>
                        <span style={{ fontSize: 10, opacity: 0.7 }}>Glassmorphic Dark Mode →</span>
                      </button>
                      <button
                        onClick={() => sendMessage('Scaffold an interactive SaaS financial ROI calculator')}
                        style={{
                          padding: '10px 16px', borderRadius: 6,
                          background: 'rgba(16, 185, 129, 0.08)', border: '1px solid rgba(16, 185, 129, 0.3)',
                          color: 'var(--ss-success-deep)', fontSize: 12, fontWeight: 600, cursor: 'pointer',
                          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                        }}
                      >
                        <span>📊 SaaS Financial ROI Calculator</span>
                        <span style={{ fontSize: 10, opacity: 0.7 }}>Reactive Sliders & Formulas →</span>
                      </button>
                      <button
                        onClick={() => sendMessage('Scaffold a modern landing page for an autonomous AI platform')}
                        style={{
                          padding: '10px 16px', borderRadius: 6,
                          background: 'rgba(192, 132, 252, 0.08)', border: '1px solid rgba(192, 132, 252, 0.3)',
                          color: 'var(--ss-violet-bright)', fontSize: 12, fontWeight: 600, cursor: 'pointer',
                          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                        }}
                      >
                        <span>🚀 Modern AI Platform Landing Page</span>
                        <span style={{ fontSize: 10, opacity: 0.7 }}>High-Conversion Hero Section →</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* ═══ TAB 2: INTERACTIVE EXCEL / SPREADSHEET ═══ */}
            {canvasTab === 'sheet' && (
              <div style={{
                flex: 1,
                display: 'flex',
                flexDirection: 'column',
                background: '#060813',
                overflow: 'hidden',
              }}>
                {/* Spreadsheet Formula & Toolbar */}
                <div style={{
                  padding: '8px 12px',
                  background: 'rgba(15, 23, 42, 0.6)',
                  borderBottom: `1px solid ${C.border}`,
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                }}>
                  <div style={{
                    fontSize: 11,
                    fontFamily: 'monospace',
                    fontWeight: 600,
                    color: 'var(--ss-success-deep)',
                    background: 'rgba(16, 185, 129, 0.1)',
                    padding: '3px 8px',
                    borderRadius: 4,
                    border: '1px solid rgba(16, 185, 129, 0.25)',
                    minWidth: 40,
                    textAlign: 'center',
                  }}>
                    {selectedCell ? `${String.fromCharCode(65 + selectedCell.c)}${selectedCell.r + 1}` : 'A1'}
                  </div>
                  <span style={{ fontSize: 11, color: 'var(--ss-text-muted)', fontStyle: 'italic' }}>fx</span>
                  <input
                    id="spreadsheet-formula-bar"
                    type="text"
                    value={formulaBarValue}
                    placeholder="Enter value or formula (=SUM(B1:B5), =A1*1.2)"
                    onChange={(e) => {
                      const val = e.target.value;
                      setFormulaBarValue(val);
                      if (selectedCell) {
                        const newRows = [...activeSpreadsheet.rows];
                        if (newRows[selectedCell.r]) {
                          newRows[selectedCell.r] = [...newRows[selectedCell.r]];
                          newRows[selectedCell.r][selectedCell.c] = isNaN(Number(val)) || val.startsWith('=') || val === '' ? val : Number(val);
                          setActiveSpreadsheet(prev => ({ ...prev, rows: newRows }));
                        }
                      }
                    }}
                    style={{
                      flex: 1,
                      background: 'rgba(0, 0, 0, 0.4)',
                      border: `1px solid ${C.border}`,
                      borderRadius: 4,
                      color: 'var(--ss-text-hi)',
                      fontSize: 11,
                      fontFamily: 'monospace',
                      padding: '4px 8px',
                      outline: 'none',
                    }}
                  />
                  <button
                    onClick={() => {
                      const newRow = activeSpreadsheet.columns.map((_, i) => i === 0 ? `Row ${activeSpreadsheet.rows.length + 1}` : 0);
                      setActiveSpreadsheet(prev => ({ ...prev, rows: [...prev.rows, newRow] }));
                    }}
                    style={{
                      background: 'rgba(255,255,255,0.05)',
                      border: `1px solid ${C.border}`,
                      color: C.dim,
                      borderRadius: 4,
                      padding: '3px 8px',
                      fontSize: 10,
                      cursor: 'pointer',
                    }}
                  >
                    + Row
                  </button>
                  <button
                    onClick={() => {
                      const nextColName = `Col ${activeSpreadsheet.columns.length + 1}`;
                      const newCols = [...activeSpreadsheet.columns, nextColName];
                      const newRows = activeSpreadsheet.rows.map(r => [...r, 0]);
                      setActiveSpreadsheet(prev => ({ ...prev, columns: newCols, rows: newRows }));
                    }}
                    style={{
                      background: 'rgba(255,255,255,0.05)',
                      border: `1px solid ${C.border}`,
                      color: C.dim,
                      borderRadius: 4,
                      padding: '3px 8px',
                      fontSize: 10,
                      cursor: 'pointer',
                    }}
                  >
                    + Col
                  </button>
                </div>

                {/* Grid Container */}
                <div style={{ flex: 1, overflow: 'auto', padding: 8 }}>
                  <table style={{
                    width: '100%',
                    borderCollapse: 'collapse',
                    fontSize: 11,
                    fontFamily: '"IBM Plex Mono", "SF Mono", monospace',
                    color: 'var(--ss-text-primary)',
                  }}>
                    <thead>
                      <tr>
                        <th style={{
                          width: 36,
                          padding: '6px 4px',
                          background: 'rgba(15, 23, 42, 0.9)',
                          border: '1px solid rgba(255,255,255,0.08)',
                          color: 'var(--ss-text-muted)',
                          textAlign: 'center',
                          fontSize: 9,
                        }}>
                          #
                        </th>
                        {activeSpreadsheet.columns.map((col, cIdx) => (
                          <th
                            key={cIdx}
                            style={{
                              padding: '6px 10px',
                              background: 'rgba(15, 23, 42, 0.9)',
                              border: '1px solid rgba(255,255,255,0.08)',
                              color: 'var(--ss-text-secondary)',
                              fontWeight: 600,
                              textAlign: cIdx === 0 ? 'left' : 'right',
                              minWidth: 100,
                            }}
                          >
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: cIdx === 0 ? 'flex-start' : 'flex-end', gap: 6 }}>
                              <span style={{ fontSize: 9, color: '#475569' }}>{String.fromCharCode(65 + cIdx)}</span>
                              <span>{col}</span>
                            </div>
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {activeSpreadsheet.rows.map((row, rIdx) => (
                        <tr key={rIdx}>
                          <td style={{
                            padding: '6px 4px',
                            background: 'rgba(15, 23, 42, 0.5)',
                            border: '1px solid rgba(255,255,255,0.06)',
                            color: 'var(--ss-text-muted)',
                            textAlign: 'center',
                            fontSize: 10,
                            userSelect: 'none',
                          }}>
                            {rIdx + 1}
                          </td>
                          {row.map((cell, cIdx) => {
                            const isSelected = selectedCell?.r === rIdx && selectedCell?.c === cIdx;
                            const evaluated = evaluateCellFormula(cell, activeSpreadsheet.rows);

                            return (
                              <td
                                key={cIdx}
                                onClick={() => {
                                  setSelectedCell({ r: rIdx, c: cIdx });
                                  setFormulaBarValue(String(cell ?? ''));
                                }}
                                style={{
                                  padding: '6px 10px',
                                  border: isSelected ? '1px solid var(--ss-success-deep)' : '1px solid rgba(255,255,255,0.06)',
                                  background: isSelected ? 'rgba(16, 185, 129, 0.12)' : 'rgba(10, 14, 26, 0.4)',
                                  textAlign: cIdx === 0 ? 'left' : 'right',
                                  color: typeof cell === 'string' && cell.startsWith('=') ? 'var(--ss-success)' : 'var(--ss-text-hi)',
                                  cursor: 'cell',
                                  outline: 'none',
                                  whiteSpace: 'nowrap',
                                }}
                              >
                                {String(evaluated ?? '')}
                              </td>
                            );
                          })}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {/* Spreadsheet Footer Stats */}
                <div style={{
                  padding: '6px 12px',
                  borderTop: `1px solid ${C.border}`,
                  background: 'rgba(15, 23, 42, 0.8)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  fontSize: 10,
                  color: 'var(--ss-text-muted)',
                }}>
                  <span>{activeSpreadsheet.rows.length} rows × {activeSpreadsheet.columns.length} columns</span>
                  <span>Formula support: =SUM(A1:A5), =AVG(B1:B5), =B1-C1</span>
                  <span style={{ color: 'var(--ss-success-deep)' }}>✓ Synced with Cortex</span>
                </div>
              </div>
            )}

            {/* ═══ TAB 3: INTERACTIVE DOCUMENT CANVAS ═══ */}
            {canvasTab === 'doc' && (
              <div style={{
                flex: 1,
                display: 'flex',
                flexDirection: 'column',
                background: '#060813',
                overflow: 'hidden',
              }}>
                {/* Document Title Header */}
                <div style={{
                  padding: '10px 16px',
                  background: 'rgba(15, 23, 42, 0.6)',
                  borderBottom: `1px solid ${C.border}`,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                }}>
                  <input aria-label="Document title"
                    type="text"
                    value={activeDocument.title}
                    onChange={(e) => setActiveDocument(prev => ({ ...prev, title: e.target.value }))}
                    placeholder="Document Title..."
                    style={{
                      background: 'transparent',
                      border: 'none',
                      color: 'var(--ss-text-hi)',
                      fontSize: 14,
                      fontWeight: 700,
                      outline: 'none',
                      width: '70%',
                    }}
                  />
                  <div style={{ display: 'flex', gap: 4 }}>
                    {['# H1', '## H2', '**B**', '*I*', '• List', '| Table'].map((btn, i) => (
                      <button
                        key={i}
                        onClick={() => {
                          const tag = btn === '# H1' ? '\n# Heading 1\n' :
                                      btn === '## H2' ? '\n## Heading 2\n' :
                                      btn === '**B**' ? '**Bold Text**' :
                                      btn === '*I*' ? '*Italic Text*' :
                                      btn === '• List' ? '\n- Bullet item\n' :
                                      '\n| Column 1 | Column 2 |\n|---|---|\n| Data 1 | Data 2 |\n';
                          setActiveDocument(prev => ({ ...prev, content: prev.content + tag }));
                        }}
                        style={{
                          background: 'rgba(255,255,255,0.04)',
                          border: `1px solid ${C.border}`,
                          color: C.dim,
                          borderRadius: 3,
                          padding: '2px 6px',
                          fontSize: 10,
                          cursor: 'pointer',
                        }}
                      >
                        {btn}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Document Body (Edit Mode vs Rich Markdown Preview) */}
                <div style={{ flex: 1, overflow: 'auto', padding: 16 }}>
                  {docEditMode === 'edit' ? (
                    <textarea
                      id="document-editor-textarea"
                      value={activeDocument.content}
                      onChange={(e) => setActiveDocument(prev => ({ ...prev, content: e.target.value }))}
                      placeholder="Write your document content in Markdown..."
                      style={{
                        width: '100%',
                        height: '100%',
                        minHeight: 400,
                        background: 'transparent',
                        border: 'none',
                        color: 'var(--ss-text-hi)',
                        fontSize: 12,
                        fontFamily: '"IBM Plex Mono", "SF Mono", monospace',
                        lineHeight: 1.6,
                        outline: 'none',
                        resize: 'none',
                      }}
                    />
                  ) : (
                    <div style={{ color: 'var(--ss-text-primary)', fontSize: 13, lineHeight: 1.6 }}>
                      <ReactMarkdown
                        remarkPlugins={[remarkGfm]}
                        components={cortexMarkdownComponents}
                      >
                        {activeDocument.content}
                      </ReactMarkdown>
                    </div>
                  )}
                </div>

                {/* Document Footer Stats */}
                <div style={{
                  padding: '6px 12px',
                  borderTop: `1px solid ${C.border}`,
                  background: 'rgba(15, 23, 42, 0.8)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  fontSize: 10,
                  color: 'var(--ss-text-muted)',
                }}>
                  <span>{activeDocument.content.split(/\s+/).filter(Boolean).length} words · {activeDocument.content.length} characters</span>
                  <span>~{Math.max(1, Math.round(activeDocument.content.split(/\s+/).filter(Boolean).length / 200))} min read</span>
                  <span style={{ color: 'var(--ss-violet-bright)' }}>✓ Synced with Cortex</span>
                </div>
              </div>
            )}

            {/* ═══ TAB 4: CODE & FILE MOTIONS ═══ */}
            {canvasTab === 'file' && (
              <div style={{
                flex: 1,
                display: 'flex',
                background: '#060813',
                overflow: 'hidden',
              }}>
                {/* Left File Tree */}
                <div style={{
                  width: 160,
                  borderRight: `1px solid ${C.border}`,
                  background: 'rgba(10, 14, 26, 0.5)',
                  display: 'flex',
                  flexDirection: 'column',
                }}>
                  <div style={{
                    padding: '8px 12px',
                    borderBottom: `1px solid ${C.border}`,
                    fontSize: 11,
                    fontWeight: 600,
                    color: 'var(--ss-text-secondary)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                  }}>
                    <span>Sandbox Files</span>
                    <button
                      onClick={() => {
                        const name = prompt('File name:');
                        if (name) {
                          setProjectFileList(prev => [...prev, { name, size: 0 }]);
                          setSelectedFileName(name);
                          setFileEditorCode('');
                        }
                      }}
                      style={{ background: 'none', border: 'none', color: C.cortex, cursor: 'pointer', fontSize: 12 }}
                    >
                      +
                    </button>
                  </div>
                  <div style={{ flex: 1, overflowY: 'auto', padding: 4 }}>
                    {projectFileList.map((file, i) => (
                      <div
                        key={i}
                        onClick={() => {
                          setSelectedFileName(file.name);
                          const slug = activeProjectSlug || 'web-app';
                          setFileEditorStatus('Loading...');
                          fetch('/api/cortex/tools/execute', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ tool: 'read_project_file', args: { project_slug: slug, file_path: file.name } }),
                          }).then(r => r.json()).then(d => {
                            if (d.ok) {
                              setFileEditorCode(d.content || '');
                              setFileEditorStatus('');
                            } else {
                              setFileEditorStatus('Error loading file');
                            }
                          }).catch(() => setFileEditorStatus('Error'));
                        }}
                        style={{
                          padding: '6px 8px',
                          borderRadius: 4,
                          fontSize: 11,
                          fontFamily: 'monospace',
                          cursor: 'pointer',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          background: selectedFileName === file.name ? 'rgba(103, 232, 249, 0.15)' : 'transparent',
                          color: selectedFileName === file.name ? C.cortex : 'var(--ss-text-secondary)',
                          marginBottom: 2,
                        }}
                      >
                        <span>{file.name}</span>
                        <span style={{ fontSize: 9, color: '#475569' }}>{Math.round(file.size / 100) / 10}k</span>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Right Code Editor */}
                <div style={{ flex: 1, display: 'flex', flexDirection: 'column' }}>
                  <div style={{
                    padding: '8px 12px',
                    borderBottom: `1px solid ${C.border}`,
                    background: 'rgba(15, 23, 42, 0.6)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    fontSize: 11,
                  }}>
                    <span style={{ fontFamily: 'monospace', color: 'var(--ss-text-hi)' }}>{selectedFileName}</span>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      {fileEditorStatus && <span style={{ fontSize: 10, color: 'var(--ss-success-deep)' }}>{fileEditorStatus}</span>}
                      <button
                        onClick={async () => {
                          const slug = activeProjectSlug || 'web-app';
                          setFileEditorStatus('Saving...');
                          try {
                            const res = await fetch('/api/cortex/tools/execute', {
                              method: 'POST',
                              headers: { 'Content-Type': 'application/json' },
                              body: JSON.stringify({
                                tool: 'write_project_file',
                                args: { project_slug: slug, file_path: selectedFileName, content: fileEditorCode },
                              }),
                            });
                            const data = await res.json();
                            if (data.ok) {
                              setFileEditorStatus('Saved');
                              setPreviewKey(Date.now());
                              showCanvasToast(`Saved ${selectedFileName} & reloaded preview`);
                              setTimeout(() => setFileEditorStatus(''), 2000);
                            } else {
                              setFileEditorStatus('Save failed');
                            }
                          } catch {
                            setFileEditorStatus('Error');
                          }
                        }}
                        style={{
                          background: 'rgba(103, 232, 249, 0.15)',
                          border: '1px solid rgba(103, 232, 249, 0.3)',
                          color: C.cortex,
                          borderRadius: 4,
                          padding: '3px 10px',
                          fontSize: 10,
                          fontWeight: 600,
                          cursor: 'pointer',
                        }}
                      >
                        💾 Save & Hot-Reload
                      </button>
                    </div>
                  </div>
                  <textarea
                    id="file-motions-code-editor"
                    value={fileEditorCode}
                    onChange={(e) => setFileEditorCode(e.target.value)}
                    placeholder="File content..."
                    style={{
                      flex: 1,
                      background: '#04060b',
                      color: 'var(--ss-text-hi)',
                      fontFamily: '"IBM Plex Mono", "SF Mono", monospace',
                      fontSize: 11,
                      lineHeight: 1.5,
                      border: 'none',
                      padding: 12,
                      outline: 'none',
                      resize: 'none',
                    }}
                  />
                </div>
              </div>
            )}

            {/* ═══ TAB 5: GENERATIVE ARTIFACT ═══ */}
            {canvasTab === 'artifact' && (
              <div style={{
                flex: 1, overflowY: 'auto', padding: 24,
                background: 'radial-gradient(1200px 600px at 50% -10%, rgba(103,232,249,0.06), transparent), #05060a',
                display: 'flex', flexDirection: 'column', alignItems: 'center',
              }}>
                <Suspense fallback={null}>
                  {activeArtifact ? (
                    <div style={{ width: '100%', maxWidth: 720 }}>
                      <ArtifactRenderer artifact={activeArtifact} />
                    </div>
                  ) : (
                    <div style={{ width: '100%', maxWidth: 640, display: 'flex', flexDirection: 'column', gap: 16 }}>
                      <div style={{
                        background: 'rgba(15, 23, 42, 0.7)',
                        border: `1px solid ${C.border}`,
                        borderRadius: 8,
                        padding: 24,
                        backdropFilter: 'blur(12px)',
                        textAlign: 'center',
                      }}>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, marginBottom: 8 }}>
                          <span style={{ color: 'var(--ss-fuchsia)', fontSize: 18 }}>◈</span>
                          <span style={{ fontSize: 15, fontWeight: 700, color: 'var(--ss-text-hi)' }}>Cortex Generative Artifact Substrate</span>
                        </div>
                        <p style={{ fontSize: 12, color: C.dim, lineHeight: 1.5, margin: '0 0 20px 0' }}>
                          The Artifact Canvas displays rich generative UI components, interactive charts, structured tables, and executive documents emitted during conversation or tool execution.
                        </p>
                        <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: 10 }}>
                          <button
                            onClick={() => sendMessage('Generate a financial metrics chart for SyncScript showing MRR growth and compute optimization')}
                            style={{
                              padding: '8px 14px', borderRadius: 6,
                              background: 'rgba(103, 232, 249, 0.1)', border: '1px solid rgba(103, 232, 249, 0.3)',
                              color: C.cortex, fontSize: 11, cursor: 'pointer', fontFamily: 'monospace', fontWeight: 600,
                            }}
                          >
                            📈 Generate Metrics Chart
                          </button>
                          <button
                            onClick={() => sendMessage('Show my executive resume as an artifact')}
                            style={{
                              padding: '8px 14px', borderRadius: 6,
                              background: 'rgba(192, 132, 252, 0.1)', border: '1px solid rgba(192, 132, 252, 0.3)',
                              color: 'var(--ss-violet-bright)', fontSize: 11, cursor: 'pointer', fontFamily: 'monospace', fontWeight: 600,
                            }}
                          >
                            📄 Show Executive Resume
                          </button>
                          <button
                            onClick={() => sendMessage('Emit a status feed artifact of current system health and autonomous tasks')}
                            style={{
                              padding: '8px 14px', borderRadius: 6,
                              background: 'rgba(52, 211, 153, 0.1)', border: '1px solid rgba(52, 211, 153, 0.3)',
                              color: 'var(--ss-success)', fontSize: 11, cursor: 'pointer', fontFamily: 'monospace', fontWeight: 600,
                            }}
                          >
                            ⚡ Show System Feed
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                </Suspense>
              </div>
            )}
          </div>
        )}
      </div>
  );
}
