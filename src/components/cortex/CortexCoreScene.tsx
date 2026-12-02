/**
 * CortexCoreScene — cinematic R3F presence for /cortex/visualizer
 *
 * "The Sovereign Core" — a layered neural sanctum:
 *   · fbm nebula shell (deep-space atmosphere)
 *   · dual parallax starfields with twinkle
 *   · hero core: domain-warped ridged-noise shader sphere, fresnel rim,
 *     latitudinal energy bands — displaced by live voice level
 *   · 3 gyroscopic orbit rings with flowing energy shaders + satellites
 *   · parametric satellite constellation (8 bodies)
 *   · neural web: drifting nodes + synapse edges
 *   · click shockwaves, pointer parallax, intro dolly, level-reactive bloom
 *
 * All motion/state driven by cortexSignalBus (idle|listening|thinking|
 * speaking|working + 0..1 audio level + live text).
 *
 * Scene layers live in sibling modules: cortex-core-scene-shared,
 * -atmosphere, -hero, -satellites, -entities, -fx, -camera.
 */

import React, { useRef, useMemo } from 'react';
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import { PerformanceMonitor } from '@react-three/drei';
import { cortexSignalBus, type CortexSignalBusPayload } from './CortexVisualizer';
import type { LiveSignal, Shock, CoreQualityMode, ReplayTrackEvent } from './cortex-core-scene-shared';
import { makeLive, useChronoReplayTrack } from './cortex-core-scene-shared';
import { Nebula, StarLayer } from './cortex-core-atmosphere';
import { Core, OrbitRing, RINGS } from './cortex-core-hero';
import { Satellites } from './cortex-core-satellites';
import { ModelConstellation, MemoryBankConstellation, NeuralWeb } from './cortex-core-entities';
import { Shockwaves, DetailShell, AccretionDisk, VoiceHalo, ThoughtSwarm, KineticMotes } from './cortex-core-fx';
import { CameraRig, PostFX, LiveTicker, Ignition } from './cortex-core-camera';

// Re-export the public surface CortexVisualizerPage consumes.
export {
  agentScreenAnchors, agentWorldPositions, memoryScreenAnchors, memoryWorldPositions,
  cameraFocusPoint, chronoNow, getMemoryDomain, hashMemory,
  MEMORY_DOMAIN_COLORS, MEMORY_DOMAIN_NAMES,
} from './cortex-core-scene-shared';
export type { MemoryDomain, ReplayTrackEvent, CoreQualityMode, LiveSignal } from './cortex-core-scene-shared';
export { SAT_AGENT_COLORS, SAT_AGENT_ORDER } from './cortex-core-satellites';

function CortexCoreInner({
  fx,
  selectedAgentId,
  selectedMemoryId,
  visualMode = 'fleet',
  chronoTime,
  replayTrack,
  holoParallax,
  headParallax,
  qualityMode = 'cinematic',
  nightMode,
}: {
  fx: React.MutableRefObject<{ shocks: Shock[] }>;
  selectedAgentId?: string | null;
  selectedMemoryId?: string | null;
  visualMode?: 'fleet' | 'memory' | 'both';
  chronoTime?: number | null;
  replayTrack?: ReplayTrackEvent[] | null;
  holoParallax?: boolean;
  headParallax?: { x: number; y: number } | null;
  qualityMode?: CoreQualityMode;
  nightMode?: boolean;
}) {
  const live = useRef<LiveSignal>(makeLive());

  React.useEffect(() => {
    return cortexSignalBus.subscribe((p: CortexSignalBusPayload) => {
      const prev = live.current.state;
      const prevEvent = live.current.eventSeq;
      live.current.state = p.state;
      live.current.rawLevel = p.level ?? 0;
      live.current.text = p.text ?? '';
      live.current.phi = p.phi ?? 0;
      live.current.missionProgress = p.missionProgress ?? -1;
      live.current.missionTitle = p.missionTitle ?? '';
      live.current.channel = p.channel ?? '';
      live.current.eventSeq = p.eventSeq ?? 0;
      // Her inner weather — only overwrite targets when the bus carries
      // them, so voice-turn publishes don't zero her affect.
      if (typeof p.valence === 'number') live.current.valenceT = p.valence;
      if (typeof p.arousal === 'number') live.current.arousalT = p.arousal;
      if (typeof p.dominance === 'number') live.current.dominanceT = p.dominance;
      if (typeof p.speechUrge === 'number') live.current.urgeT = p.speechUrge;
      if (typeof p.herEmotion === 'string') live.current.herEmotion = p.herEmotion;
      // Held-breath resolution: she spoke → tension releases; she chose
      // silence → the built-up urge exhales visibly instead of popping.
      if (p.event === 'inner-voice-spoke') live.current.tensionS = 0;
      if (p.event === 'inner-voice-silent') live.current.tensionS = Math.max(0, live.current.tensionS - 0.45);
      const fired = (p.state !== prev || (p.eventSeq ?? 0) !== prevEvent || p.event === 'wake')
        && p.event !== 'inner-voice-silent';
      if (fired) {
        // State transition, wake-up event, or discrete event: energy kick + shockwave
        live.current.kick = p.event === 'wake' ? 1.8 : 1;
        const slot = fx.current.shocks.findIndex((s) => !s);
        fx.current.shocks[slot === -1 ? 0 : slot] = { t0: live.current.clockT };
      }
    });
  }, [fx]);

  // Debug: ?cxhide=nebula,stars,core,rings,sats,membank,models,accretion,web,thoughts,motes,postfx
  const hide = React.useMemo(() => new Set(
    (typeof window !== 'undefined'
      ? new URLSearchParams(window.location.search).get('cxhide') || ''
      : '').split(',').filter(Boolean)
  ), []);

  return (
    <>
      <LiveTicker live={live} />
      <Ignition fx={fx} />
      <color attach="background" args={['#03040a']} />
      {!hide.has('nebula') && <Nebula live={live} nightMode={nightMode} />}
      {!hide.has('stars') && <>
        <StarLayer
          live={live}
          count={qualityMode === 'ultra' ? 400 : qualityMode === 'smooth' ? 800 : 1400}
          rMin={14} rMax={30} sMin={0.7} sMax={1.8} rotSpeed={0.008} twinkle={0.8}
        />
        <StarLayer
          live={live}
          count={qualityMode === 'ultra' ? 150 : qualityMode === 'smooth' ? 300 : 500}
          rMin={9} rMax={18} sMin={1.2} sMax={2.6} rotSpeed={-0.02} twinkle={1.0}
        />
      </>}

      {!hide.has('core') && <group scale={0.75}>
        <Core live={live} />
        <DetailShell live={live} />
      </group>}
      {!hide.has('rings') && RINGS.map((r, i) => (
        <OrbitRing key={i} spec={r} live={live} index={i} />
      ))}
      {!hide.has('sats') && visualMode !== 'memory' && <Satellites live={live} />}
      {!hide.has('membank') && visualMode !== 'fleet' && <MemoryBankConstellation live={live} selectedMemoryId={selectedMemoryId} />}
      {!hide.has('models') && <ModelConstellation live={live} />}
      {!hide.has('accretion') && <AccretionDisk live={live} />}
      {!hide.has('web') && <NeuralWeb live={live} />}
      {!hide.has('thoughts') && <ThoughtSwarm live={live} />}
      {!hide.has('motes') && <KineticMotes
        live={live}
        fx={fx}
        count={qualityMode === 'ultra' ? 250 : qualityMode === 'smooth' ? 400 : 1400}
      />}
      {!hide.has('shocks') && <Shockwaves fx={fx} />}

      <CameraRig
        live={live}
        selectedAgentId={selectedAgentId}
        selectedMemoryId={selectedMemoryId}
        chronoTime={chronoTime}
        replayTrack={replayTrack}
        holoParallax={holoParallax}
        headParallax={headParallax}
      />
      {!hide.has('postfx') && <PostFX live={live} qualityMode={qualityMode} nightMode={nightMode} />}
    </>
  );
}

function SceneWithInput({
  selectedAgentId,
  onSelectAgent,
  selectedMemoryId,
  onSelectMemory,
  visualMode = 'fleet',
  chronoTime,
  replayTrack,
  holoParallax,
  headParallax,
  qualityMode = 'cinematic',
  nightMode,
}: {
  selectedAgentId?: string | null;
  onSelectAgent?: (id: string | null) => void;
  selectedMemoryId?: string | null;
  onSelectMemory?: (id: string | null) => void;
  visualMode?: 'fleet' | 'memory' | 'both';
  chronoTime?: number | null;
  replayTrack?: ReplayTrackEvent[] | null;
  holoParallax?: boolean;
  headParallax?: { x: number; y: number } | null;
  qualityMode?: CoreQualityMode;
  nightMode?: boolean;
}) {
  const fx = useRef<{ shocks: Shock[] }>({ shocks: [] });
  const { gl, clock } = useThree();

  React.useEffect(() => {
    const el = gl.domElement;
    const onDown = () => {
      const slot = fx.current.shocks.findIndex((s) => !s);
      const idx = slot === -1 ? 0 : slot;
      // Same timebase as state.clock.elapsedTime inside useFrame
      fx.current.shocks[idx] = { t0: clock.elapsedTime };
    };
    el.addEventListener('pointerdown', onDown);
    return () => el.removeEventListener('pointerdown', onDown);
  }, [gl, clock]);

  return (
    <CortexCoreInner
      fx={fx}
      selectedAgentId={selectedAgentId}
      selectedMemoryId={selectedMemoryId}
      visualMode={visualMode}
      chronoTime={chronoTime}
      replayTrack={replayTrack}
      holoParallax={holoParallax}
      headParallax={headParallax}
      qualityMode={qualityMode}
      nightMode={nightMode}
    />
  );
}

const QUALITY_ORDER: CoreQualityMode[] = ['ultra', 'smooth', 'cinematic'];
const QUALITY_RANK: Record<CoreQualityMode, number> = { ultra: 0, smooth: 1, cinematic: 2 };

/**
 * Closed-loop render governor: measures real frame time and steps quality
 * down under sustained load, recovering slowly when the GPU has headroom.
 * The user's chosen mode acts as a ceiling — the governor can only ever
 * downgrade from it, never upgrade past it.
 */
function AutoQualityGovernor({
  level,
  onLevel,
}: {
  level: CoreQualityMode;
  onLevel: (m: CoreQualityMode) => void;
}) {
  const ema = useRef(16.7);
  const badMs = useRef(0);
  const goodMs = useRef(0);
  const lastShift = useRef(0);
  const levelRef = useRef(level);
  levelRef.current = level;

  useFrame((_, delta) => {
    const ms = Math.min(100, delta * 1000);
    ema.current = ema.current * 0.92 + ms * 0.08;
    const now = performance.now();
    if (now - lastShift.current < 5000) {
      badMs.current = 0;
      goodMs.current = 0;
      return;
    }
    if (ema.current > 20) {
      badMs.current += ms;
      goodMs.current = 0;
      if (badMs.current > 2500) {
        const idx = QUALITY_RANK[levelRef.current];
        if (idx > 0) {
          onLevel(QUALITY_ORDER[idx - 1]);
          lastShift.current = now;
          badMs.current = 0;
        }
      }
    } else if (ema.current < 13.5) {
      goodMs.current += ms;
      badMs.current = 0;
      if (goodMs.current > 9000) {
        const idx = QUALITY_RANK[levelRef.current];
        if (idx < QUALITY_ORDER.length - 1) {
          onLevel(QUALITY_ORDER[idx + 1]);
          lastShift.current = now;
          goodMs.current = 0;
        }
      }
    } else {
      badMs.current = 0;
      goodMs.current = 0;
    }
  });
  return null;
}

// Under prefers-reduced-motion the Canvas renders on demand: ambient
// animation stops, but every signal-bus publish still triggers a frame so
// state colors/labels stay truthful.
const InvalidateBridge: React.FC = () => {
  const invalidate = useThree((s) => s.invalidate);
  React.useEffect(() => {
    invalidate();
    return cortexSignalBus.subscribe(() => invalidate());
  }, [invalidate]);
  return null;
};

export interface CortexCoreSceneProps {
  selectedAgentId?: string | null;
  onSelectAgent?: (id: string | null) => void;
  selectedMemoryId?: string | null;
  onSelectMemory?: (id: string | null) => void;
  visualMode?: 'fleet' | 'memory' | 'both';
  chronoTime?: number | null;
  replayTrack?: ReplayTrackEvent[] | null;
  holoParallax?: boolean;
  headParallax?: { x: number; y: number } | null;
  perfMode?: CoreQualityMode;
  onTogglePerfMode?: (mode: CoreQualityMode) => void;
  nightMode?: boolean;
}

const CortexCoreSceneBase: React.FC<CortexCoreSceneProps> = ({
  selectedAgentId,
  onSelectAgent,
  selectedMemoryId,
  onSelectMemory,
  visualMode = 'fleet',
  chronoTime,
  replayTrack,
  holoParallax = true,
  headParallax,
  perfMode: externalPerfMode,
  nightMode,
}) => {
  const [internalQuality] = React.useState<CoreQualityMode>(() => {
    if (typeof window !== 'undefined') {
      const saved = localStorage.getItem('cortex_core_quality') as CoreQualityMode | null;
      if (saved === 'ultra' || saved === 'smooth') return saved;
    }
    return 'smooth';
  });

  const qualityMode = externalPerfMode ?? internalQuality;
  const [autoLevel, setAutoLevel] = React.useState<CoreQualityMode>('cinematic');
  const effectiveQuality: CoreQualityMode =
    QUALITY_RANK[autoLevel] < QUALITY_RANK[qualityMode] ? autoLevel : qualityMode;
  React.useEffect(() => {
    (window as unknown as { __cortexAutoLevel?: string }).__cortexAutoLevel = effectiveQuality;
  }, [effectiveQuality]);

  const [reduced, setReduced] = React.useState(() =>
    typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  const [dpr, setDpr] = React.useState<number | [number, number]>(() =>
    (effectiveQuality === 'ultra' || effectiveQuality === 'smooth' || reduced ? 1 : [1, 1.25]));
  const [contextLost, setContextLost] = React.useState(false);
  const [restoreCount, setRestoreCount] = React.useState(0);
  const [docHidden, setDocHidden] = React.useState(() =>
    typeof document !== 'undefined' ? document.hidden : false);

  // 4D Chrono-DVR: prefer the live /api/cortex/replay event-log tail; fall
  // back to the prop-supplied track (or the scripted reel) when unavailable.
  const chronoActive = chronoTime != null && chronoTime >= 0;
  const effectiveReplayTrack = useChronoReplayTrack(chronoActive, replayTrack);

  React.useEffect(() => {
    if (effectiveQuality === 'ultra' || effectiveQuality === 'smooth' || reduced) {
      setDpr(1);
    } else {
      setDpr([1, 1.25]);
    }
  }, [effectiveQuality, reduced]);

  React.useEffect(() => {
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onMq = () => {
      setReduced(mq.matches);
    };
    mq.addEventListener('change', onMq);
    return () => mq.removeEventListener('change', onMq);
  }, []);

  React.useEffect(() => {
    const onVis = () => setDocHidden(document.hidden);
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);

  return (
    <div style={{ position: 'absolute', inset: 0, overflow: 'hidden' }}>
      <Canvas
        key={restoreCount}
        frameloop={docHidden ? 'never' : (reduced || contextLost ? 'demand' : 'always')}
        dpr={dpr}
        gl={{ antialias: true, alpha: false, powerPreference: 'high-performance' }}
        camera={{ position: [0, 0.3, 8.2], fov: 42, near: 0.1, far: 120 }}
        style={{ position: 'absolute', inset: 0 }}
        onCreated={({ gl }) => {
          const domCanvas = gl.domElement;
          (window as unknown as { __cortexRenderer?: unknown }).__cortexRenderer = gl;
          const onLost = (e: Event) => {
            e.preventDefault(); // Informs browser WebGL runtime that application handles recovery
            setContextLost(true);
            console.warn('[CortexCoreScene] WebGL context lost. Standing by for GPU restoration...');
            cortexSignalBus.emit('webgl:contextlost', 'GPU context suspended');
          };
          const onRestored = () => {
            setContextLost(false);
            setRestoreCount((c) => c + 1);
            console.info('[CortexCoreScene] WebGL context restored. Re-synchronizing neural core...');
            cortexSignalBus.emit('webgl:contextrestored', 'GPU context restored');
          };
          domCanvas.addEventListener('webglcontextlost', onLost, false);
          domCanvas.addEventListener('webglcontextrestored', onRestored, false);
        }}
      >
        {!reduced && (
          <PerformanceMonitor
            ms={250}
            iterations={8}
            threshold={0.85}
            onDecline={() => {
              setDpr(1);
            }}
            onIncline={() => {
              if (effectiveQuality === 'cinematic') setDpr([1, 1.25]);
            }}
          />
        )}
        <AutoQualityGovernor level={autoLevel} onLevel={setAutoLevel} />
        <SceneWithInput
          selectedAgentId={selectedAgentId}
          onSelectAgent={onSelectAgent}
          selectedMemoryId={selectedMemoryId}
          onSelectMemory={onSelectMemory}
          visualMode={visualMode}
          chronoTime={chronoTime}
          replayTrack={effectiveReplayTrack}
          holoParallax={holoParallax}
          headParallax={headParallax}
          qualityMode={effectiveQuality}
          nightMode={nightMode}
        />
        {reduced && <InvalidateBridge />}
      </Canvas>

      {contextLost && (
        <div style={{
          position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column',
          alignItems: 'center', justifyContent: 'center', background: 'rgba(3,4,10,0.94)',
          color: 'var(--ss-accent-bright)', fontFamily: '"IBM Plex Mono", monospace', fontSize: 10,
          letterSpacing: '0.24em', zIndex: 50, pointerEvents: 'none',
        }}>
          <div>◌ GPU CONTEXT RECOVERING</div>
          <div style={{ fontSize: 8, color: 'rgba(148,233,255,0.4)', marginTop: 4 }}>
            STANDBY · RE-INITIALIZING SHADERS
          </div>
        </div>
      )}
    </div>
  );
};

// Memoized: parent pages re-render on every signal-bus publish (~10Hz) and
// agentsClient SSE event. Without this, each publish re-reconciles the entire
// ~20-component WebGL scene tree on the main thread — the primary source of
// interaction jank on the core face. Props are all stable references or
// primitives except during active chrono playback (chronoTime), where a
// re-render is required anyway.
export const CortexCoreScene = React.memo(CortexCoreSceneBase);
CortexCoreScene.displayName = 'CortexCoreScene';

