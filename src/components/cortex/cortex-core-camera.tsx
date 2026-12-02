/**
 * CortexCoreScene camera + post layer — cinematic camera rig (chrono replay,
 * agent/memory fly-to), N8AO + god-rays post stack, live ticker, ignition.
 * Extracted from CortexCoreScene.tsx.
 */

import React, { useRef, useMemo, useEffect } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import * as THREE from 'three';
import CameraControls from 'camera-controls';
import { N8AOPass } from 'n8ao';
import { Effect, BlendFunction, GodRaysEffect, DepthOfFieldEffect, SMAAEffect } from 'postprocessing';
import type { LiveSignal, Shock, CoreQualityMode, ReplayTrackEvent } from './cortex-core-scene-shared';
import { tickLive, agentScreenAnchors, agentWorldPositions, memoryScreenAnchors, memoryWorldPositions, cameraFocusPoint, chronoNow } from './cortex-core-scene-shared';
import { EffectComposer, Bloom, ChromaticAberration, Vignette, BrightnessContrast } from '@react-three/postprocessing';

// camera-controls v2 is dependency-injected — it never imports three itself.
CameraControls.install({ THREE: THREE });
const CHRONO_SEG = 1.4; // seconds each replayed event holds the camera
const GOAL_EPS = 0.015; // min goal delta before pushing a new setLookAt transition

// Zero-allocation persistent vectors for CameraRig
const _vecOrigin = new THREE.Vector3(0, 0, 0);
const _chaseRadial = new THREE.Vector3();
const _chasePos = new THREE.Vector3();
const _chaseDir = new THREE.Vector3();
const _chaseAim = new THREE.Vector3();
const _defaultScPos = new THREE.Vector3(2.2, 0.4, 1.2);
const _defaultSecPos = new THREE.Vector3(-2.2, -0.3, 1.5);

export function CameraRig({
  live,
  selectedAgentId: selectedProp,
  selectedMemoryId: selectedMemoryProp,
  chronoTime,
  replayTrack,
  holoParallax = true,
  headParallax,
}: {
  live: React.MutableRefObject<LiveSignal>;
  selectedAgentId?: string | null;
  selectedMemoryId?: string | null;
  chronoTime?: number | null;
  replayTrack?: ReplayTrackEvent[] | null;
  holoParallax?: boolean;
  headParallax?: { x: number; y: number } | null;
}) {
  const { gl, camera } = useThree();
  const [selectedAgentId, setSelectedAgentId] = React.useState<string | null>(selectedProp ?? null);
  const [selectedMemoryId, setSelectedMemoryId] = React.useState<string | null>(selectedMemoryProp ?? null);
  const targetLookAt = useRef(new THREE.Vector3(0, 0, 0));
  const targetCamPos = useRef(new THREE.Vector3(0, 0.3, 5.6));
  const intro = useRef(0);

  // 360° Spherical orbital rotation & interactive zoom state
  const orbitState = useRef({
    isDragging: false,
    hasMoved: false,
    startX: 0,
    startY: 0,
    startTheta: 0,
    startPhi: 1.517, // ~0.3 Y elevation at 5.6 radius
    curTheta: 0,
    curPhi: 1.517,
    targetTheta: 0,
    targetPhi: 1.517,
    curRadius: 5.6,
    targetRadius: 5.6,
    lastX: 0,
    lastY: 0,
  });
  // Chase-mode spherical orbit (around the locked agent/engram) + deferred
  // selection release so a click-drag onto another agent retargets the chase.
  const chaseZoom = useRef(2.6);
  const chaseTheta = useRef(0);
  const chasePhi = useRef(1.3);
  const chaseKey = useRef('');
  const chasePrev = useRef(new THREE.Vector3());
  const chaseVel = useRef(new THREE.Vector3());
  const chaseActiveRef = useRef(false);
  const pendingChaseRelease = useRef(false);
  const chaseReleaseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tmpV = useMemo(() => new THREE.Vector3(), []);
  const lastGoal = useRef({ px: Infinity, py: Infinity, pz: Infinity, lx: Infinity, ly: Infinity, lz: Infinity });

  // camera-controls supplies the cinematic damping layer (SmoothDamp inertia,
  // polar/distance clamps). Built-in pointer/touch input is disabled — the rig's
  // own orbit drag, wheel zoom, chase and chrono logic remain the goal generator;
  // every frame we feed the resolved target through setLookAt + update().
  const controls = React.useMemo(() => {
    const cc = new CameraControls(camera, gl.domElement);
    cc.mouseButtons.left = CameraControls.ACTION.NONE;
    cc.mouseButtons.middle = CameraControls.ACTION.NONE;
    cc.mouseButtons.right = CameraControls.ACTION.NONE;
    cc.mouseButtons.wheel = CameraControls.ACTION.NONE;
    cc.touches.one = CameraControls.ACTION.NONE;
    cc.touches.two = CameraControls.ACTION.NONE;
    cc.touches.three = CameraControls.ACTION.NONE;
    cc.minDistance = 0.3;
    cc.maxDistance = 18;
    cc.minPolarAngle = 0.1;
    cc.maxPolarAngle = Math.PI - 0.1;
    cc.smoothTime = 0.24;
    cc.draggingSmoothTime = 0.08;
    return cc;
  }, [camera, gl]);

  React.useEffect(() => () => controls.dispose(), [controls]);

  React.useEffect(() => {
    if (selectedProp !== undefined) {
      setSelectedAgentId(selectedProp);
    }
  }, [selectedProp]);

  React.useEffect(() => {
    if (selectedMemoryProp !== undefined) {
      setSelectedMemoryId(selectedMemoryProp);
    }
  }, [selectedMemoryProp]);

  React.useEffect(() => {
    const clearPendingRelease = () => {
      pendingChaseRelease.current = false;
      if (chaseReleaseTimer.current) { clearTimeout(chaseReleaseTimer.current); chaseReleaseTimer.current = null; }
    };
    const onSelect = (e: Event) => {
      const ce = e as CustomEvent<string | null>;
      clearPendingRelease();
      setSelectedAgentId(ce.detail ?? null);
      if (ce.detail) { setSelectedMemoryId(null); } else { chaseZoom.current = 2.6; }
    };
    const onSelectMem = (e: Event) => {
      const ce = e as CustomEvent<string | null>;
      clearPendingRelease();
      setSelectedMemoryId(ce.detail ?? null);
      if (ce.detail) { setSelectedAgentId(null); } else { chaseZoom.current = 2.6; }
    };
    window.addEventListener('cortex-agent-select', onSelect);
    window.addEventListener('cortex-memory-select', onSelectMem);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setSelectedAgentId(null);
        setSelectedMemoryId(null);
        window.dispatchEvent(new CustomEvent('cortex-agent-select', { detail: null }));
        window.dispatchEvent(new CustomEvent('cortex-memory-select', { detail: null }));
      }
    };
    window.addEventListener('keydown', onKey);

    // Bimanual 3D hand orbit & spread-to-zoom from Holo-Cam
    const onHand3D = (e: Event) => {
      const detail = (e as CustomEvent<{
        active?: boolean;
        orbitDeltaX?: number;
        orbitDeltaY?: number;
        zoomDelta?: number;
      }>).detail;
      if (!detail?.active) return;
      const orb = orbitState.current;
      if (chaseActiveRef.current) {
        if (detail.orbitDeltaX) chaseTheta.current -= detail.orbitDeltaX;
        if (detail.orbitDeltaY) {
          chasePhi.current = THREE.MathUtils.clamp(
            chasePhi.current - detail.orbitDeltaY,
            0.12,
            Math.PI - 0.12
          );
        }
        if (detail.zoomDelta) {
          chaseZoom.current = THREE.MathUtils.clamp(
            chaseZoom.current + detail.zoomDelta,
            0.35,
            10.0
          );
        }
      } else {
        if (detail.orbitDeltaX) orb.targetTheta -= detail.orbitDeltaX;
        if (detail.orbitDeltaY) {
          orb.targetPhi = THREE.MathUtils.clamp(
            orb.targetPhi - detail.orbitDeltaY,
            0.15,
            Math.PI - 0.15
          );
        }
        if (detail.zoomDelta) {
          orb.targetRadius = THREE.MathUtils.clamp(
            orb.targetRadius + detail.zoomDelta,
            1.6,
            14.0
          );
        }
      }
    };
    window.addEventListener('cortex-hand-3d', onHand3D);

    // 3D Pinch-to-Select Raycast + Deictic Hover Tracking
    let prevPinching3D = false;
    const onHandPinch3D = (e: Event) => {
      const hand = (e as CustomEvent<{
        detected: boolean;
        normX: number;
        normY: number;
        pinching: boolean;
        clutching?: boolean;
      }>).detail;
      if (!hand?.detected || hand.clutching) {
        prevPinching3D = false;
        return;
      }

      const ndcX = hand.normX * 2 - 1;
      const ndcY = -(hand.normY * 2 - 1);
      let bestId: string | null = null;
      let bestKind: 'agent' | 'memory' | null = null;
      let bestDist = 0.11;

      for (const [id, pos] of Object.entries(agentWorldPositions)) {
        tmpV.copy(pos).project(camera);
        if (tmpV.z > 1) continue;
        const d = Math.hypot(tmpV.x - ndcX, tmpV.y - ndcY);
        if (d < bestDist) {
          bestDist = d;
          bestId = id;
          bestKind = 'agent';
        }
      }
      for (const [id, pos] of Object.entries(memoryWorldPositions)) {
        tmpV.copy(pos).project(camera);
        if (tmpV.z > 1) continue;
        const d = Math.hypot(tmpV.x - ndcX, tmpV.y - ndcY);
        if (d < bestDist) {
          bestDist = d;
          bestId = id;
          bestKind = 'memory';
        }
      }

      if (bestId && bestKind) {
        (window as any).__cortexDeicticTarget = {
          id: bestId,
          kind: bestKind,
          at: Date.now(),
        };
      }

      const justPinched = hand.pinching && !prevPinching3D;
      prevPinching3D = hand.pinching;
      if (justPinched && bestId && bestKind) {
        if (bestKind === 'agent') {
          setSelectedMemoryId(null);
          setSelectedAgentId(bestId);
          window.dispatchEvent(new CustomEvent('cortex-agent-select', { detail: bestId }));
        } else {
          setSelectedAgentId(null);
          setSelectedMemoryId(bestId);
          window.dispatchEvent(new CustomEvent('cortex-memory-select', { detail: bestId }));
        }
      }
    };
    window.addEventListener('cortex-hand-pinch', onHandPinch3D);

    return () => {
      window.removeEventListener('cortex-agent-select', onSelect);
      window.removeEventListener('cortex-memory-select', onSelectMem);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('cortex-hand-3d', onHand3D);
      window.removeEventListener('cortex-hand-pinch', onHandPinch3D);
    };
  }, []);

  React.useEffect(() => {
    const el = gl.domElement;
    el.style.cursor = 'grab';

    const onPointerDown = (e: PointerEvent) => {
      if (e.button !== 0) return;
      const orb = orbitState.current;
      orb.isDragging = true;
      orb.hasMoved = false;
      orb.startX = e.clientX;
      orb.startY = e.clientY;
      orb.startTheta = orb.targetTheta;
      orb.startPhi = orb.targetPhi;
      orb.lastX = e.clientX;
      orb.lastY = e.clientY;
      el.style.cursor = 'grabbing';
    };

    const onPointerMove = (e: PointerEvent) => {
      const orb = orbitState.current;
      if (!orb.isDragging) return;
      const dx = e.clientX - orb.startX;
      const dy = e.clientY - orb.startY;
      if (!orb.hasMoved && Math.hypot(dx, dy) > 4) {
        orb.hasMoved = true;
        // Defer releasing agent/memory chase — a click landing on another agent
        // retargets directly; only a drag that ends on empty space releases.
        // While locked, drags orbit the chase camera instead of releasing.
        if (!chaseActiveRef.current) pendingChaseRelease.current = true;
      }
      if (orb.hasMoved) {
        if (chaseActiveRef.current) {
          const mdx = e.clientX - orb.lastX;
          const mdy = e.clientY - orb.lastY;
          orb.lastX = e.clientX;
          orb.lastY = e.clientY;
          chaseTheta.current -= mdx * 0.0055;
          chasePhi.current = THREE.MathUtils.clamp(
            chasePhi.current - mdy * 0.0055,
            0.12,
            Math.PI - 0.12
          );
        } else {
          orb.targetTheta = orb.startTheta - dx * 0.0055;
          orb.targetPhi = THREE.MathUtils.clamp(
            orb.startPhi - dy * 0.0055,
            0.15,
            Math.PI - 0.15
          );
        }
      }
    };

    const onPointerUp = () => {
      const orb = orbitState.current;
      orb.isDragging = false;
      el.style.cursor = 'grab';
      if (pendingChaseRelease.current) {
        pendingChaseRelease.current = false;
        if (chaseReleaseTimer.current) clearTimeout(chaseReleaseTimer.current);
        chaseReleaseTimer.current = setTimeout(() => {
          chaseReleaseTimer.current = null;
          setSelectedAgentId(null);
          setSelectedMemoryId(null);
          window.dispatchEvent(new CustomEvent('cortex-agent-select', { detail: null }));
          window.dispatchEvent(new CustomEvent('cortex-memory-select', { detail: null }));
        }, 120);
      }
    };

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const orb = orbitState.current;
      const zoomDelta = e.deltaY * 0.004;
      if (chaseActiveRef.current) {
        // Locked on an agent/engram — zoom the chase camera in/out. Floor is
        // tight enough to fill the frame with the agent's astrolabe detail.
        chaseZoom.current = THREE.MathUtils.clamp(
          chaseZoom.current + zoomDelta * 1.8,
          0.35,
          8.0
        );
        return;
      }
      orb.targetRadius = THREE.MathUtils.clamp(
        orb.targetRadius + zoomDelta,
        3.0,
        14.0
      );
    };

    const onDblClick = () => {
      const orb = orbitState.current;
      orb.targetTheta = 0;
      orb.targetPhi = 1.517;
      orb.targetRadius = 5.6;
    };

    const onReset = () => {
      onDblClick();
    };

    el.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
    el.addEventListener('wheel', onWheel, { passive: false });
    el.addEventListener('dblclick', onDblClick);
    window.addEventListener('cortex-camera-reset', onReset);

    return () => {
      el.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('dblclick', onDblClick);
      window.removeEventListener('cortex-camera-reset', onReset);
    };
  }, [gl]);

  useFrame((state, delta) => {
    const sig = live.current;
    const { camera, pointer } = state;
    const t = state.clock.elapsedTime;
    const orb = orbitState.current;

    intro.current = Math.min(1, intro.current + delta / 2.6);
    const e = 1 - Math.pow(1 - intro.current, 3); // ease-out

    // Smooth orbital coordinate interpolation (buttery 60fps damping)
    orb.curTheta += (orb.targetTheta - orb.curTheta) * Math.min(1, delta * 6.5);
    orb.curPhi += (orb.targetPhi - orb.curPhi) * Math.min(1, delta * 6.5);
    orb.curRadius += (orb.targetRadius - orb.curRadius) * Math.min(1, delta * 6.5);

    const shake = sig.level * 0.012 + sig.energy * 0.004;
    const sx = (Math.sin(t * 41.3) + Math.sin(t * 23.7) * 0.5) * shake * 0.5;
    const sy = (Math.cos(t * 37.1) + Math.sin(t * 29.3) * 0.5) * shake * 0.5;

    // Tighten damping while locked — at close zoom the agent's angular
    // velocity across the frame is high enough that the default 0.24s
    // smoothTime lets it outrun the camera.
    controls.smoothTime = chaseActiveRef.current ? 0.07 : 0.24;

    // Resolve the smoothed goal through camera-controls. setLookAt(..., true)
    // keeps the goal in _end state so update() applies real SmoothDamp inertia
    // (velocity-aware, cinematic ease). Each call registers a 'rest' listener,
    // so we only push a new goal when it moved meaningfully — idle sway stays
    // under epsilon and 'rest' drains the pending resolvers.
    const apply = () => {
      const px = targetCamPos.current.x;
      const py = targetCamPos.current.y;
      const pz = targetCamPos.current.z;
      const lx = targetLookAt.current.x;
      const ly = targetLookAt.current.y;
      const lz = targetLookAt.current.z;
      const g = lastGoal.current;
      if (
        Math.abs(px - g.px) > GOAL_EPS || Math.abs(py - g.py) > GOAL_EPS ||
        Math.abs(pz - g.pz) > GOAL_EPS || Math.abs(lx - g.lx) > GOAL_EPS ||
        Math.abs(ly - g.ly) > GOAL_EPS || Math.abs(lz - g.lz) > GOAL_EPS
      ) {
        controls.setLookAt(px, py, pz, lx, ly, lz, true);
        g.px = px; g.py = py; g.pz = pz;
        g.lx = lx; g.ly = ly; g.lz = lz;
      }
      controls.update(delta);
      cameraFocusPoint.copy(targetLookAt.current);
    };

    // ── 1. 4D CHRONO-DVR REPLAY KINEMATICS ─────────────────────────────────
    // Event-sourced replay: when a persisted-event track is supplied, the
    // cursor walks REAL runtime events and the camera attends each event's
    // agent. Otherwise falls back to the scripted demo reel.
    if (chronoTime != null && chronoTime >= 0) {
      const ct = chronoTime;
      if (replayTrack && replayTrack.length > 0) {
        const idx = Math.min(Math.floor(ct / CHRONO_SEG), replayTrack.length - 1);
        const ev = replayTrack[idx];
        chronoNow.seq = ev.seq; chronoNow.type = ev.type; chronoNow.agentId = ev.agentId;
        const pos = ev.agentId ? agentWorldPositions[ev.agentId] : null;
        if (pos) {
          targetLookAt.current.lerp(pos, Math.min(1, delta * 3.8));
          _chaseRadial.copy(pos).normalize();
          if (_chaseRadial.lengthSq() < 0.001) _chaseRadial.set(0, 0, 1);
          _chasePos.copy(pos).addScaledVector(_chaseRadial, 2.6);
          _chasePos.y += 0.65 + Math.sin(t * 1.5) * 0.04;
          targetCamPos.current.lerp(_chasePos, Math.min(1, delta * 3.2));
        } else {
          targetLookAt.current.lerp(_vecOrigin, Math.min(1, delta * 2.4));
          targetCamPos.current.lerp(tmpV.set(0, 0.3, 5.6), Math.min(1, delta * 2.6));
        }
        apply();
        return;
      }
      chronoNow.seq = 0; chronoNow.type = ''; chronoNow.agentId = null;
      if (ct < 2.5) {
        // Stage 1: Macro Swarm Orbit
        const p = ct / 2.5;
        const ep = p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2;
        const angle = 0.5 + ep * 0.8;
        const dist = 5.2 - ep * 0.8;
        targetCamPos.current.set(dist * Math.sin(angle), 1.8 - ep * 0.4, dist * Math.cos(angle));
        targetLookAt.current.set(0, 0, 0);
      } else if (ct < 5.0) {
        // Stage 2: Target Lock on GovTech Scanner
        const p = (ct - 2.5) / 2.5;
        const ep = p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2;
        const scPos = agentWorldPositions['scanner'] || agentWorldPositions['librarian'] || _defaultScPos;
        targetCamPos.current.set(scPos.x + 1.4 * (1 - ep * 0.3), scPos.y + 0.65, scPos.z + 1.4 * (1 - ep * 0.3));
        targetLookAt.current.copy(scPos);
      } else if (ct < 7.2) {
        // Stage 3: Security Audit Lock on SkillSpector / Sentinel
        const p = (ct - 5.0) / 2.2;
        const ep = p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2;
        const secPos = agentWorldPositions['sentinel'] || agentWorldPositions['reviewer'] || _defaultSecPos;
        targetCamPos.current.set(secPos.x + 1.5 * Math.cos(p * 2.0), secPos.y + 0.6, secPos.z + 1.5 * Math.sin(p * 2.0));
        targetLookAt.current.copy(secPos);
      } else {
        // Stage 4: Command Convergence
        const p = (ct - 7.2) / 0.8;
        const ep = p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2;
        targetCamPos.current.set(4.2 + ep * 0.6, 1.6 + ep * 0.4, 3.8 + ep * 0.6);
        targetLookAt.current.set(0, 0, 0);
      }
      apply();
      return;
    }

    // ── 2. LIVE REAL-TIME ORBIT CHASE MODE ──────────────────────────────────
    const targetWorldPos = selectedAgentId
      ? agentWorldPositions[selectedAgentId]
      : selectedMemoryId
      ? memoryWorldPositions[selectedMemoryId]
      : null;
    chaseActiveRef.current = !!targetWorldPos;
    if (!targetWorldPos) chaseKey.current = '';

    if (targetWorldPos) {
      // On each new lock, seed the orbit angles from the camera's current
      // offset so the transition stays continuous, then orbit freely.
      const ckey = selectedAgentId ?? selectedMemoryId ?? '';
      if (chaseKey.current !== ckey) {
        chaseKey.current = ckey;
        chasePrev.current.copy(targetWorldPos);
        chaseVel.current.set(0, 0, 0);
        _chaseDir.copy(camera.position).sub(targetWorldPos);
        const dlen = _chaseDir.length() || 1;
        chasePhi.current = Math.acos(THREE.MathUtils.clamp(_chaseDir.y / dlen, -1, 1));
        chaseTheta.current = Math.atan2(_chaseDir.x, _chaseDir.z);
      }
      // Velocity lead — fast orbiters (outer-ring scouts) outrun a pure
      // position chase, so aim a beat ahead along their smoothed velocity.
      if (delta > 0) {
        _chaseDir.copy(targetWorldPos).sub(chasePrev.current).multiplyScalar(1 / delta);
        const vlen = _chaseDir.length();
        if (vlen > 8) _chaseDir.multiplyScalar(8 / vlen); // clamp spike frames
        chaseVel.current.lerp(_chaseDir, Math.min(1, delta * 10));
      }
      chasePrev.current.copy(targetWorldPos);
      _chaseAim.copy(targetWorldPos).addScaledVector(chaseVel.current, 0.3);
      targetLookAt.current.lerp(_chaseAim, Math.min(1, delta * 6));
      // Orbit around the smoothed lookAt anchor (not the raw agent position) so
      // the camera position and gaze always share one point — the agent stays
      // dead-center even at extreme close zoom while it keeps orbiting.
      const anchor = targetLookAt.current;
      const r = chaseZoom.current;
      const sp = Math.sin(chasePhi.current);
      const cp = Math.cos(chasePhi.current);
      const st = Math.sin(chaseTheta.current);
      const ct = Math.cos(chaseTheta.current);
      _chasePos.set(
        anchor.x + r * sp * st,
        anchor.y + r * cp,
        anchor.z + r * sp * ct
      );
      _chasePos.y += Math.sin(t * 1.5) * 0.04 * Math.min(1, r / 2.6);
      targetCamPos.current.lerp(_chasePos, Math.min(1, delta * 3.2));
    } else {
      // ── 3. HOLOGRAPHIC WINDOW MACRO PARALLAX & 360° ORBIT ─────────────────
      targetLookAt.current.lerp(_vecOrigin, Math.min(1, delta * 2.4));
      const hasHead = !orb.isDragging && !!headParallax;
      const inputX = hasHead ? headParallax.x : pointer.x;
      const inputY = hasHead ? headParallax.y : pointer.y;
      const pFactor = hasHead ? 1.35 : holoParallax ? 0.92 : 0.6;
      const tx = (orb.isDragging ? 0 : inputX * pFactor) + sx;
      const ty = (orb.isDragging ? 0 : inputY * (pFactor * 0.7)) + Math.sin(t * 0.35) * 0.06 + sy;

      const introRadius = THREE.MathUtils.lerp(8.2, orb.curRadius, e);
      const rad = introRadius - sig.level * 0.22 - sig.energy * 0.15;

      const sinPhi = Math.sin(orb.curPhi);
      const cosPhi = Math.cos(orb.curPhi);
      const sinTheta = Math.sin(orb.curTheta);
      const cosTheta = Math.cos(orb.curTheta);

      const bx = rad * sinPhi * sinTheta;
      const by = rad * cosPhi;
      const bz = rad * sinPhi * cosTheta;

      // Tangent right vector for screen-space horizontal parallax/shake
      const rightX = cosTheta;
      const rightZ = -sinTheta;

      targetCamPos.current.set(
        bx + rightX * tx,
        by + ty,
        bz + rightZ * tx
      );
    }

    apply();

    // Subtle holographic perspective banking — rotateZ around the view axis
    // after camera-controls has resolved orientation (re-applied each frame).
    if (!targetWorldPos && (holoParallax || (headParallax && !orb.isDragging))) {
      const inputX = headParallax ? headParallax.x : pointer.x;
      camera.rotateZ(-inputX * (headParallax ? 0.055 : 0.035));
    }
  });

  return null;
}

// ── Post FX with level-reactive params & relativistic IIT-Φ warping ────

// ── Stylized gravitational lensing ──────────────────────────────────────
// A custom postprocessing effect that refracts the frame around the projected
// position of the Sovereign Core: a radial UV bend that magnifies toward the
// center, strongest when the core's live signal (phi/think) is high. This is
// a visualization of mass-bending-light, not a physical simulation.
const LENSING_FRAG = /* glsl */ `
  uniform vec2 uCenter;
  uniform float uStrength;
  uniform float uRadius;
  uniform float uAspect;
  void mainImage(const in vec4 inputColor, const in vec2 uv, out vec4 outputColor) {
    vec2 delta = uv - uCenter;
    delta.x *= uAspect;
    float r = length(delta);
    float influence = 1.0 - smoothstep(uRadius * 0.45, uRadius, r);
    float bend = influence * influence * uStrength;
    vec2 dir = delta / max(r, 1e-4);
    vec2 offset = dir * bend;
    offset.x /= uAspect;
    outputColor = texture(inputBuffer, uv - offset);
  }
`;

class LensingEffect extends Effect {
  readonly center = new THREE.Vector2(0.5, 0.5);
  strength = 0;
  radius = 0.22;
  aspect = 1;
  private uCenter: THREE.Uniform;
  private uStrength: THREE.Uniform;
  private uRadius: THREE.Uniform;
  private uAspect: THREE.Uniform;

  constructor() {
    const uCenter = new THREE.Uniform(new THREE.Vector2(0.5, 0.5));
    const uStrength = new THREE.Uniform(0);
    const uRadius = new THREE.Uniform(0.22);
    const uAspect = new THREE.Uniform(1);
    super('LensingEffect', LENSING_FRAG, {
      blendFunction: BlendFunction.NORMAL,
      uniforms: new Map<string, THREE.Uniform>([
        ['uCenter', uCenter],
        ['uStrength', uStrength],
        ['uRadius', uRadius],
        ['uAspect', uAspect],
      ]),
    });
    this.uCenter = uCenter;
    this.uStrength = uStrength;
    this.uRadius = uRadius;
    this.uAspect = uAspect;
  }

  updateUniforms() {
    (this.uCenter.value as THREE.Vector2).copy(this.center);
    this.uStrength.value = this.strength;
    this.uRadius.value = this.radius;
    this.uAspect.value = this.aspect;
  }
}




export function PostFX({
  live,
  qualityMode = 'cinematic',
  nightMode = false,
}: {
  live: React.MutableRefObject<LiveSignal>;
  qualityMode?: CoreQualityMode;
  nightMode?: boolean;
}) {
  if (qualityMode === 'ultra') {
    return null; // Direct native WebGL pass-through
  }

  const smooth = useRef(0);
  const smoothPhi = useRef(0);
  const smoothThink = useRef(0);
  const lensing = React.useMemo(() => new LensingEffect(), []);
  const lensCenter = useRef(new THREE.Vector3());
  const chromaOffset = React.useMemo(() => new THREE.Vector2(0.00035, 0.00035), []);
  const scene = useThree((s) => s.scene);
  const camera = useThree((s) => s.camera);

  // N8AO — only enabled in cinematic mode to save GPU bandwidth
  const ao = React.useMemo(() => {
    if (qualityMode !== 'cinematic') return null;
    const pass = new N8AOPass(scene, camera, 512, 512);
    pass.configuration.halfRes = true;
    pass.configuration.aoRadius = 2.2;
    pass.configuration.distanceFalloff = 1.0;
    pass.configuration.intensity = 2.4;
    pass.configuration.denoiseSamples = 8;
    pass.configuration.denoiseRadius = 12;
    return pass;
  }, [scene, camera, qualityMode]);

  // God rays — small impostor mesh (cinematic only)
  const sun = React.useMemo(() => {
    if (qualityMode !== 'cinematic') return null;
    const mesh = new THREE.Mesh(
      new THREE.SphereGeometry(0.32, 24, 24),
      new THREE.MeshBasicMaterial({
        color: new THREE.Color(1.35, 1.3, 1.05),
        transparent: true,
        opacity: 0.95,
        depthWrite: false,
        fog: false,
      })
    );
    mesh.position.set(-5.4, 3.8, -7.2);
    mesh.renderOrder = 50;
    scene.add(mesh);
    return mesh;
  }, [scene, qualityMode]);

  React.useEffect(() => {
    if (!sun) return;
    return () => {
      scene.remove(sun);
      sun.geometry.dispose();
      (sun.material as THREE.Material).dispose();
    };
  }, [scene, sun]);

  const godRays = React.useMemo(() => {
    if (qualityMode !== 'cinematic' || !sun) return null;
    return new GodRaysEffect(camera, sun, {
      samples: 36,
      density: 0.94,
      decay: 0.9,
      weight: 0.32,
      exposure: 0.55,
      clampMax: 1.0,
      resolutionScale: 0.5,
      blur: true,
    });
  }, [camera, sun, qualityMode]);

  // Depth of field — cinematic focus pull (cinematic only)
  const dof = React.useMemo(() => {
    if (qualityMode !== 'cinematic') return null;
    return new DepthOfFieldEffect(camera, {
      focusDistance: 5.6,
      focusRange: 2.5,
      bokehScale: 1.4,
      resolutionScale: 0.5,
    });
  }, [camera, qualityMode]);

  React.useEffect(() => {
    if (dof) dof.target = cameraFocusPoint;
  }, [dof]);

  const smaa = React.useMemo(() => {
    if (qualityMode !== 'cinematic') return null;
    return new SMAAEffect();
  }, [qualityMode]);

  useFrame((state, delta) => {
    // Decay displayed level and smooth IIT-Phi and cognitive load
    smooth.current += (live.current.rawLevel - smooth.current) * Math.min(1, delta * 6);
    smoothPhi.current += ((live.current.phiS ?? 0) - smoothPhi.current) * Math.min(1, delta * 3.5);
    smoothThink.current += ((live.current.think ?? 0) - smoothThink.current) * Math.min(1, delta * 4.0);

    // Track the Sovereign Core's projected screen position so the lens stays
    // glued to it while the camera orbits or chases agents.
    lensCenter.current.set(0, 0, 0).project(state.camera);
    lensing.center.set((lensCenter.current.x + 1) / 2, (lensCenter.current.y + 1) / 2);
    lensing.aspect = state.size.width / Math.max(1, state.size.height);
    // Mass proxy: integrated information + cognitive load bend spacetime.
    // Φ is capped for postfx — raw spikes to 2.5 used to drop the bloom
    // threshold to 0.2 and crush the scene into "neon core on black".
    const phiFx = Math.min(smoothPhi.current, nightMode ? 2.5 : 1.2);
    lensing.strength = Math.min(0.012, phiFx * 0.004 + smoothThink.current * 0.003 + smooth.current * 0.002);
    lensing.updateUniforms();

    const lvl = smooth.current;
    const phiDisp = phiFx * 0.0016 + smoothThink.current * 0.0012;
    const off = 0.00035 + lvl * 0.0008 + phiDisp;
    chromaOffset.set(off, off);
  });

  const lvl = smooth.current;
  const phiFx = Math.min(smoothPhi.current, nightMode ? 2.5 : 1.2);
  // Relativistic spacetime warping: chromatic aberration & Einstein-radius contraction
  const phiDisp = phiFx * 0.0016 + smoothThink.current * 0.0012;
  const vigDarkness = (nightMode ? 0.60 : 0.52) + lvl * 0.16 + smoothThink.current * 0.14;
  const vigOffset = Math.max(0.12, 0.28 - phiDisp * 15);

  if (qualityMode === 'smooth') {
    return (
      <EffectComposer multisampling={0}>
        {/* Night: crush mids before bloom — dark field, neon emissives only */}
        {nightMode && <BrightnessContrast brightness={-0.38} contrast={0.12} />}
        <Bloom
          mipmapBlur
          intensity={(nightMode ? 1.0 : 0.80) + lvl * 0.55 + phiFx * (nightMode ? 0.55 : 0.45)}
          luminanceThreshold={Math.max(nightMode ? 0.15 : 0.2, (nightMode ? 0.40 : 0.42) - phiFx * (nightMode ? 0.09 : 0.08))}
          luminanceSmoothing={0.25}
          radius={0.70 + smoothThink.current * 0.15}
        />
        <ChromaticAberration
          offset={chromaOffset}
          radialModulation
          modulationOffset={Math.max(nightMode ? 0.05 : 0.1, 0.35 - phiFx * (nightMode ? 0.14 : 0.12))}
        />
        <primitive object={lensing} />
        <Vignette
          eskil={false}
          offset={vigOffset}
          darkness={Math.min(0.88, vigDarkness)}
        />
      </EffectComposer>
    );
  }

  return (
    <EffectComposer multisampling={0}>
      {nightMode && <BrightnessContrast brightness={-0.38} contrast={0.12} />}
      {ao && <primitive object={ao} />}
      {godRays && <primitive object={godRays} />}
      {dof && <primitive object={dof} />}
      <Bloom
        mipmapBlur
        intensity={(nightMode ? 1.0 : 0.80) + lvl * 0.55 + phiFx * (nightMode ? 0.55 : 0.45)}
        luminanceThreshold={Math.max(nightMode ? 0.15 : 0.2, (nightMode ? 0.40 : 0.42) - phiFx * (nightMode ? 0.09 : 0.08))}
        luminanceSmoothing={0.25}
        radius={0.70 + smoothThink.current * 0.15}
      />
      <ChromaticAberration
        offset={chromaOffset}
        radialModulation
        modulationOffset={Math.max(nightMode ? 0.05 : 0.1, 0.35 - phiFx * (nightMode ? 0.14 : 0.12))}
      />
      <primitive object={lensing} />
      <Vignette
        eskil={false}
        offset={vigOffset}
        darkness={Math.min(0.88, vigDarkness)}
      />
      {smaa && <primitive object={smaa} />}
    </EffectComposer>
  );
}

/** Advances the shared smoothed signal once per frame. */
export function LiveTicker({ live }: { live: React.MutableRefObject<LiveSignal> }) {
  useFrame((state, delta) => {
    const sig = live.current;
    // Idle heartbeat — the core breathes even when Cortex is silent
    if (sig.state === 'idle' && sig.rawLevel < 0.05) {
      const t = state.clock.elapsedTime;
      sig.rawLevel = 0.09 + 0.045 * Math.sin(t * 0.9) + 0.03 * Math.sin(t * 2.3 + 1.7);
    }
    tickLive(sig, delta, state.clock.elapsedTime);
  });
  return null;
}

// ── Scene root ───────────────────────────────────────────────────────────

/** Fires the ignition shockwave once when the intro dolly completes. */
export function Ignition({ fx }: { fx: React.MutableRefObject<{ shocks: Shock[] }> }) {
  const fired = useRef(false);
  useFrame((state) => {
    if (fired.current || state.clock.elapsedTime < 2.4) return;
    fired.current = true;
    const slot = fx.current.shocks.findIndex((s) => !s);
    fx.current.shocks[slot === -1 ? 0 : slot] = { t0: state.clock.elapsedTime };
  });
  return null;
}

