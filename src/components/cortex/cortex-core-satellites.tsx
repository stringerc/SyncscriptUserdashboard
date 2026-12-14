/**
 * CortexCoreScene satellite constellation — parametric agent bodies,
 * packet-chime hooks, screen/world anchor publishing. Extracted from
 * CortexCoreScene.tsx.
 */

import React, { useRef, useMemo, useState, useEffect } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import * as THREE from 'three';
import type { LiveSignal } from './cortex-core-scene-shared';
import { c, getGlowTexture, textTexture, agentScreenAnchors, agentWorldPositions } from './cortex-core-scene-shared';
import { agentsClient, type AgentClient } from '../../lib/cortex-agents-client';
import { neuroAudio } from '../../lib/cortex-neuro-audio';

const SAT_COUNT = 24;
export const SAT_AGENT_COLORS: Record<string, string> = {
  antigravity: '#c084fc', devin: '#38bdf8', claudecode: '#f97316', openclaw: '#06b6d4', hermes: '#ef4444', curator: '#8b5cf6', sentinel: '#67e8f9', scout: '#e879f9', librarian: '#fbbf24', builder: '#34d399', reviewer: '#fb7185', runner: '#a3e635', distributor: '#fb923c', warden: '#818cf8', prep: '#f472b6', forecaster: '#2dd4bf', strategist: '#e879f9',
};
export const SAT_AGENT_ORDER = ['antigravity', 'devin', 'claudecode', 'openclaw', 'hermes', 'curator', 'sentinel', 'scout', 'librarian', 'builder', 'reviewer', 'runner', 'distributor', 'warden', 'prep', 'forecaster', 'strategist'];
const satSpawnHue = (id: string) => {
  let h = 0;
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h % 360;
};
const satAgentSort = (a: AgentClient, b: AgentClient) => {
  const ia = SAT_AGENT_ORDER.indexOf(a.id), ib = SAT_AGENT_ORDER.indexOf(b.id);
  if (ia >= 0 && ib >= 0) return ia - ib;
  if (ia >= 0) return -1;
  if (ib >= 0) return 1;
  return a.id.localeCompare(b.id);
};
const satAgentColor = (a: AgentClient) =>
  SAT_AGENT_COLORS[a.id] || (a.spawnSpec ? `hsl(${satSpawnHue(a.id)} 85% 68%)` : '#94a3b8');
/** Enterprise fleet (revenue agents + self-spawned) gets celestial halo presence. */
const satIsEnterprise = (a?: AgentClient | null) =>
  !!a && (a.tier === 'enterprise' || !!a.spawnSpec);
/** Sovereign apex cognitive nodes: Antigravity & Devin. */
const satIsApex = (a?: AgentClient | null) =>
  !!a && (a.id === 'antigravity' || a.id === 'devin');
/** Omni-syndication carrier distribution hub. */
const satIsDistributor = (a?: AgentClient | null) =>
  !!a && a.id === 'distributor';
/** Omnidirectional sensor astrolabes. */
const satIsSentinel = (a?: AgentClient | null) =>
  !!a && (a.id === 'sentinel' || a.id === 'warden');

const COLOR_WHITE = new THREE.Color('#ffffff');
const COLOR_CRIMSON = new THREE.Color('#ef4444');
const COLOR_SLATE = new THREE.Color('#94a3b8');
const COLOR_LIGHT_SLATE = new THREE.Color('#e2e8f0');

// Zero-allocation scratch objects for Satellites
const _satTmpProj = new THREE.Vector3();
const _satSeenAnchors = new Set<string>();

export function Satellites({ live }: { live: React.MutableRefObject<LiveSignal> }) {
  const { gl, scene, invalidate } = useThree();
  const satPruneFrame = useRef(0);
  const groupRef = useRef<THREE.Group>(null);
  const sats = useMemo(
    () =>
      Array.from({ length: SAT_COUNT }, (_, i) => ({
        radius: 1.85 + (i % 3) * 0.42 + Math.random() * 0.25,
        speed: (0.14 + Math.random() * 0.22) * (i % 2 === 0 ? 1 : -1),
        incl: (Math.random() - 0.5) * 2.4,
        node: Math.random() * Math.PI * 2,
        phase: Math.random() * Math.PI * 2,
        size: 0.018 + Math.random() * 0.022,
      })),
    []
  );
  // Pure-light vessels: every satellite is an additive glow mote — no hard
  // geometry. Working agents feed the core through an ember current: a swarm
  // of glowing motes flowing along a slowly-bending curved path, with bright
  // packet leaders riding the same curve. Ambient slots stay faint embers.
  const EMBER_COUNT = 9;
  const moteRefs = useRef<(THREE.Sprite | null)[]>([]);
  const emberRefs = useRef<(THREE.Sprite | null)[][]>([]);
  const packetRefs = useRef<(THREE.Sprite | null)[][]>([]);
  const trailRefs = useRef<(THREE.Sprite | null)[][]>([]);
  const impactRefs = useRef<(THREE.Sprite | null)[]>([]);
  const progRef = useRef<number[]>([]);
  const impactLife = useRef<number[]>([]);
  const surgeRef = useRef<number[]>([]);
  const lastEventAt = useRef(0);
  const agentsRef = useRef<AgentClient[]>([]);
  const agentColorsRef = useRef<THREE.Color[]>([]);
  const tagRefs = useRef<(THREE.Sprite | null)[]>([]);
  // 3D Crystalline Neural Astrolabe vessels — sacred geometric resonators
  // riding orbit slots for all active agents.
  const satMeshRefs = useRef<(THREE.Group | null)[]>([]);
  const satCoreRefs = useRef<((THREE.Group | THREE.Mesh) | null)[]>([]);
  const satCoreMatRefs = useRef<(THREE.MeshStandardMaterial | null)[]>([]);
  const satCageRefs = useRef<(THREE.Mesh | null)[]>([]);
  const satCageMatRefs = useRef<(THREE.MeshPhysicalMaterial | null)[]>([]);
  const satWireMatRefs = useRef<(THREE.MeshBasicMaterial | null)[]>([]);
  const satRing1Refs = useRef<(THREE.Mesh | null)[]>([]);
  const satRing1MatRefs = useRef<(THREE.MeshStandardMaterial | null)[]>([]);
  const satRing2Refs = useRef<(THREE.Mesh | null)[]>([]);
  const satRing2MatRefs = useRef<(THREE.MeshStandardMaterial | null)[]>([]);
  const satEnterpriseGroupRefs = useRef<(THREE.Group | null)[]>([]);
  const satRing3MatRefs = useRef<(THREE.MeshStandardMaterial | null)[]>([]);
  const satCoronaRefs = useRef<(THREE.Sprite | null)[]>([]);
  const satMitosisRefs = useRef<(THREE.Mesh | null)[]>([]);
  const satMitosisMatRefs = useRef<(THREE.MeshStandardMaterial | null)[]>([]);
  const satLatticeRefs = useRef<(THREE.Mesh | null)[][]>([]);
  const satLatticeMatRefs = useRef<(THREE.MeshBasicMaterial | null)[][]>([]);
  // Gaussian-splat vessel layer: one SparkRenderer for the whole scene,
  // one SplatMesh per satellite slot riding inside its astrolabe hull.
  const splatMeshesRef = useRef<any[]>([]);
  const splatSparkRef = useRef<any>(null);
  // Inter-agent token photons — real agent.comm traffic rendered as light
  // packets flying satellite → satellite (or → core) in world space.
  const PHOTON_COUNT = 10;
  const photonRefs = useRef<(THREE.Sprite | null)[]>([]);
  const photons = useRef<{ from: string; to: string; t0: number; slot: number; color: string }[]>([]);
  const lastCommScan = useRef(0);
  const tmpW = useMemo(() => new THREE.Vector3(), []);
  const tmpT = useMemo(() => new THREE.Vector3(), []);
  const basisMat = useMemo(() => new THREE.Matrix4(), []);
  const UP = useMemo(() => new THREE.Vector3(0, 1, 0), []);
  const tmpDir = useMemo(() => new THREE.Vector3(), []);
  const tmpCtrl = useMemo(() => new THREE.Vector3(), []);
  const tmpPerp = useMemo(() => new THREE.Vector3(), []);
  const tmpV = useMemo(() => new THREE.Vector3(), []);
  const _satPos = useMemo(() => new THREE.Vector3(), []);
  const _satLook = useMemo(() => new THREE.Vector3(), []);

  // Inclined circular orbit: circle of radius `rad` in a plane tilted
  // `incl` about X, then yawed `node` about Y — distributes satellites
  // over the whole sphere instead of a flat equatorial ring.
  const orbitPos = (
    s: (typeof sats)[number], a: number, rad: number, out: THREE.Vector3
  ) => {
    const ca = Math.cos(a), sa = Math.sin(a);
    const si = Math.sin(s.incl), ci = Math.cos(s.incl);
    const nx = Math.cos(s.node), nz = Math.sin(s.node);
    const ox = ca * rad;
    const oy = sa * rad * si;
    const oz = sa * rad * ci;
    out.set(ox * nx + oz * nz, oy, -ox * nz + oz * nx);
    return out;
  };

  const rebuildTags = () => {
    const group = groupRef.current;
    if (!group) return;
    for (const tag of tagRefs.current) {
      if (tag) {
        group.remove(tag);
        (tag.material as THREE.SpriteMaterial).map?.dispose();
        (tag.material as THREE.SpriteMaterial).dispose();
      }
    }
    tagRefs.current = agentsRef.current.map((a) => {
      const col = satAgentColor(a);
      const tag = new THREE.Sprite(new THREE.SpriteMaterial({
        map: textTexture(a.name, col), transparent: true, depthWrite: false, opacity: 0.55,
      }));
      tag.scale.set(0.62, 0.16, 1);
      tag.renderOrder = 5;
      group.add(tag);
      return tag;
    });
  };

  React.useEffect(() => {
    const sync = () => {
      const list = (agentsClient.snapshot.agents || [])
        .slice().sort(satAgentSort).slice(0, SAT_COUNT);
      agentsRef.current = list;
      agentColorsRef.current = list.map((a) => c(satAgentColor(a)));
      // Delivery surge: scan new runtime events for completed tasks and flag
      // the owning agent's satellite for a one-shot stream surge.
      for (const e of agentsClient.events) {
        const at = (e as { at?: number }).at ?? 0;
        if (at <= lastEventAt.current) continue;
        lastEventAt.current = Math.max(lastEventAt.current, at);
        const task = (e as { task?: { agentId?: string; status?: string } }).task;
        if (e.type === 'task.transition' && task?.status === 'completed' && task.agentId) {
          const idx = list.findIndex((a) => a.id === task.agentId);
          if (idx >= 0) surgeRef.current[idx] = 1;
        }
        // In-flight token photons: agent.comm events become real packets
        // traveling between the two agents' live orbital positions.
        const comm = e as { type?: string; at?: number; from?: string; to?: string };
        const commAt = comm.at ?? 0;
        if (comm.type === 'agent.comm' && commAt > lastCommScan.current) {
          lastCommScan.current = Math.max(lastCommScan.current, commAt);
          if (comm.from && comm.to && comm.to !== 'all' && photons.current.length < 64) {
            photons.current.push({
              from: comm.from,
              to: comm.to,
              t0: performance.now() / 1000,
              slot: photons.current.length % PHOTON_COUNT,
              color: SAT_AGENT_COLORS[comm.from] || '#67e8f9',
            });
          }
        }
      }
      rebuildTags();
    };
    agentsClient.start();
    sync();
    return agentsClient.subscribe(sync);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Gaussian-splat vessel layer — mounts once Spark + the orb .ply are
  // ready, then parents one SplatMesh into each astrolabe hull so the
  // splats inherit orbit position, heading and sway for free. Opt-in
  // only (?splats=1|butterfly|orb) — procedural vessels are the default;
  // failures degrade silently to them.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const splatParam = new URLSearchParams(window.location.search).get('splats');
    if (splatParam !== '1' && splatParam !== 'butterfly' && splatParam !== 'orb') return;
    // Trained morpho butterfly (.spz) is the default vessel — the orb is
    // the lightweight fallback via ?splats=orb.
    const splatUrl = splatParam === 'orb' ? '/splats/gen-orb-5im9z4.ply' : '/splats/butterfly.spz';
    let cancelled = false;
    void (async () => {
      const mod = await import('@sparkjsdev/spark');
      if (cancelled) return;
      const spark = new mod.SparkRenderer({ renderer: gl, onDirty: () => invalidate() });
      scene.add(spark as any);
      splatSparkRef.current = spark;
      const res = await fetch(splatUrl);
      if (!res.ok) throw new Error(`splat fetch ${res.status}`);
      const buf = await res.arrayBuffer();
      if (cancelled) return;
      for (let i = 0; i < SAT_COUNT; i++) {
        const hull = satMeshRefs.current[i];
        if (!hull) continue;
        // lod:'quality' — 24 vessels × a full splat each is heavy; LOD keeps
        // distant satellites cheap while nearby ones stay crisp.
        const mesh = new mod.SplatMesh({
          fileBytes: buf,
          fileType: splatUrl.endsWith('.spz') ? mod.SplatFileType.SPZ : mod.SplatFileType.PLY,
          lod: 'quality',
        });
        mesh.scale.setScalar(0.0001); // hidden until bounds normalize below
        hull.add(mesh);
        splatMeshesRef.current[i] = mesh;
        void mesh.initialized?.then(() => {
          if (cancelled) return;
          const bb: any = (mesh as any).geometry?.boundingSphere;
          if (bb && bb.radius > 0.0001) {
            mesh.scale.setScalar(0.17 / bb.radius);
            if (bb.center) mesh.position.sub(bb.center.clone().multiplyScalar(0.17 / bb.radius));
          } else {
            mesh.scale.setScalar(0.17);
          }
          invalidate();
        }).catch(() => {});
      }
      invalidate();
    })().catch(() => { /* spark/splat unavailable — procedural vessels remain */ });
    return () => {
      cancelled = true;
      try { scene.remove(splatSparkRef.current); } catch {}
      splatSparkRef.current = null;
      splatMeshesRef.current = [];
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useFrame((state, delta) => {
    const sig = live.current;
    if (groupRef.current) {
      groupRef.current.rotation.y += delta * 0.05 * (0.4 + sig.energy);
      groupRef.current.updateWorldMatrix(true, false);
    }
    const t = state.clock.elapsedTime;
    const cam = state.camera;
    const { width: vw, height: vh } = state.size;
    _satSeenAnchors.clear();
    sats.forEach((s, i) => {
      const agent = agentsRef.current[i];
      const col = agent ? agentColorsRef.current[i] : null;
      const a = t * s.speed + s.phase;
      // Spawned agents ride a wider outer orbit — core crew inner, spawn outer.
      const rad = s.radius * (agent?.spawnSpec ? 1.38 : 1);
      orbitPos(s, a, rad, _satPos);
      const px = _satPos.x;
      const py = _satPos.y;
      const pz = _satPos.z;

      // Screen anchor & 3D world position — zero-allocation scratch projections
      if (agent && groupRef.current) {
        _satSeenAnchors.add(agent.id);
        const wp = tmpV.set(px, py, pz).applyMatrix4(groupRef.current.matrixWorld);
        if (!agentWorldPositions[agent.id]) {
          agentWorldPositions[agent.id] = new THREE.Vector3();
        }
        agentWorldPositions[agent.id].copy(wp);

        _satTmpProj.copy(wp).project(cam);
        const sx = (_satTmpProj.x * 0.5 + 0.5) * vw;
        const sy = (0.5 - _satTmpProj.y * 0.5) * vh;
        const behind = _satTmpProj.z > 1;

        const anchor = agentScreenAnchors[agent.id];
        if (anchor) {
          anchor.x = sx;
          anchor.y = sy;
          anchor.behind = behind;
        } else {
          agentScreenAnchors[agent.id] = { x: sx, y: sy, behind };
        }
      }

      const mote = moteRefs.current[i];

      // Packet cycle — computed before the mote so anticipation can shape it.
      const working = !!(agent && col && agent.status === 'working');
      const rate = 0.42 + ((i * 37) % 10) * 0.03;
      const phase = ((i * 53) % 10) * 0.1;
      const prog = working ? (t * rate + phase) % 1 : 0;
      const prev = progRef.current[i] ?? 0;
      if (working && prog < prev - 0.5) {
        impactLife.current[i] = 1; // packet landed
        // The core feels the arrival: energy flinch tinted to this agent.
        sig.ingest = Math.min(1, sig.ingest + 0.55);
        sig.ingestColor.copy(col!);
        // Neuro-acoustic spatial feedback: crystal chime + sub-bass impact
        if (typeof window !== 'undefined') {
          neuroAudio.playPacketChime(SAT_AGENT_COLORS[agent.id] || '#38bdf8');
          neuroAudio.playCoreImpact();
        }
      }
      progRef.current[i] = prog;
      const eased = prog < 0.5 ? 4 * prog * prog * prog : 1 - Math.pow(-2 * prog + 2, 3) / 2;
      // Wind-up: mote inhales ~18% just before each packet launch.
      const wind = working && prog < 0.08 ? 1 - 0.18 * Math.sin((prog / 0.08) * Math.PI) : 1;

      // ── vessel mote: ambient ember when slot empty, celestial halo when agent active ──
      if (mote) {
        mote.position.set(px, py, pz);
        const mm = mote.material as THREE.SpriteMaterial;
        if (agent && col) {
          if (agent.status === 'working') {
            const pulse = (1 + 0.16 * Math.sin(t * 5.2 + i * 1.7)) * wind;
            mote.scale.setScalar(0.38 * pulse);
            mm.color.copy(col).lerp(COLOR_WHITE, 0.35 + 0.15 * Math.sin(t * 5.2 + i));
            mm.opacity = 0.65;
          } else if (agent.status === 'error') {
            mote.scale.setScalar(0.32 + 0.06 * Math.sin(t * 7 + i));
            mm.color.copy(COLOR_CRIMSON);
            mm.opacity = 0.6;
          } else if (agent.status === 'offline' || agent.status === 'retired') {
            mote.scale.setScalar(0.22);
            mm.color.copy(col).multiplyScalar(0.4);
            mm.opacity = 0.15;
          } else {
            mote.scale.setScalar(0.28 + 0.03 * Math.sin(t * 1.8 + i * 2));
            mm.color.copy(col);
            mm.opacity = 0.42;
          }
        } else {
          // ambient ember
          mote.scale.setScalar(0.16 + 0.03 * Math.sin(t * 2.4 + i * 1.3));
          mm.color.copy(sig.colorRim).lerp(COLOR_WHITE, 0.35);
          mm.opacity = 0.28 + 0.12 * Math.sin(t * 2 + i);
        }
      }

      // ── name tag: small, dim, status-gated ──
      const tag = tagRefs.current[i];
      if (tag) {
        tag.position.set(px, py - 0.3, pz);
        (tag.material as THREE.SpriteMaterial).opacity = !agent ? 0
          : agent.status === 'working' ? 0.85
            : agent.status === 'retired' ? 0.18
              : agent.status === 'offline' ? 0.3 : 0.5;
      }

      // ── Crystalline Neural Astrolabe: 3D cyber-celestial vessel ──
      const hull = satMeshRefs.current[i];
      if (hull) {
        hull.visible = !!agent;
        const splat = splatMeshesRef.current[i];
        if (splat) {
          splat.visible = hull.visible;
          if (agent && col) {
            if (splat.recolor) splat.recolor.copy(col);
            const sDim = agent.status === 'offline' || agent.status === 'retired';
            splat.opacity = sDim ? 0.12 : agent.status === 'error' ? 0.45 : agent.status === 'working' ? 0.95 : 0.6;
          }
        }
        if (agent && col) {
          hull.position.set(px, py, pz);
          // Orient: tangential alignment with orbital arc + fluid Lissajous drift
          const a2 = a + 0.09;
          const rad2 = s.radius * (agent.spawnSpec ? 1.38 : 1);
          orbitPos(s, a2, rad2, _satLook);
          tmpW.copy(_satLook).sub(_satPos).normalize();
          tmpT.set(px, py, pz).normalize(); // radial outward
          const fwd = tmpDir.copy(tmpW).transformDirection(groupRef.current!.matrixWorld).normalize();
          const up = tmpPerp.copy(tmpT).transformDirection(groupRef.current!.matrixWorld).normalize();
          tmpCtrl.crossVectors(up, fwd).normalize();
          basisMat.makeBasis(tmpCtrl, up, fwd);
          hull.quaternion.setFromRotationMatrix(basisMat);

          // Ethereal hydrodynamic attitude sway
          const swayZ = Math.sin(t * 0.45 + i * 1.7) * 0.08 + Math.cos(t * 0.22 + i) * 0.04;
          const swayX = Math.cos(t * 0.38 + i * 2.1) * 0.06;
          hull.rotateZ(swayZ);
          hull.rotateX(swayX);

          const ent = satIsEnterprise(agent);
          const apex = satIsApex(agent);
          const dist = satIsDistributor(agent);
          const sent = satIsSentinel(agent);
          const dim = agent.status === 'offline' || agent.status === 'retired';
          const err = agent.status === 'error';
          const wrk = agent.status === 'working';

          // Quantum core: faceted star tetrahedron spinning & pulsing
          const core = satCoreRefs.current[i];
          const coreMat = satCoreMatRefs.current[i];
          if (core) {
            core.rotation.x = t * (wrk ? (apex ? 3.4 : 2.8) : (apex ? 1.3 : 0.95)) + i;
            core.rotation.y = t * (wrk ? (apex ? 4.2 : 3.6) : (apex ? 1.6 : 1.25)) + i * 1.4;
            const corePulse = wrk
              ? 1 + (apex ? 0.24 : 0.18) * Math.sin(t * 8.5 + i * 2)
              : err
                ? 0.9 + 0.25 * Math.sin(t * 14 + i)
                : 1 + 0.08 * Math.sin(t * 2.2 + i);
            core.scale.setScalar(corePulse);
          }
          if (coreMat) {
            coreMat.color.copy(col).lerp(COLOR_WHITE, wrk ? (apex ? 0.6 : 0.45) : 0.25);
            coreMat.emissive.copy(err ? COLOR_CRIMSON : col);
            coreMat.emissiveIntensity = dim
              ? 0.2
              : apex
                ? (wrk ? 2.4 + 0.5 * Math.sin(t * 7) : 1.4)
                : wrk
                  ? 1.8 + 0.4 * Math.sin(t * 6)
                  : err
                    ? 1.5 * (0.5 + 0.5 * Math.sin(t * 12))
                    : 0.9;
          }

          // Crystalline dodecahedron cage: counter-rotating iridescent refraction
          const cage = satCageRefs.current[i];
          const cageMat = satCageMatRefs.current[i];
          const wireMat = satWireMatRefs.current[i];
          if (cage) {
            cage.rotation.x = -t * (wrk ? 1.05 : 0.4) + i * 0.7;
            cage.rotation.y = t * (wrk ? 1.25 : 0.5) + i;
          }
          if (cageMat) {
            cageMat.emissive.copy(err ? COLOR_CRIMSON : col);
            cageMat.emissiveIntensity = dim ? 0.04 : apex ? (wrk ? 0.6 : 0.3) : wrk ? 0.48 + 0.15 * Math.sin(t * 4) : 0.22;
            cageMat.opacity = dim ? 0.3 : 0.88;
          }
          if (wireMat) {
            wireMat.color.copy(err ? COLOR_CRIMSON : col);
            wireMat.opacity = dim ? 0.1 : wrk ? 0.8 + 0.2 * Math.sin(t * 5) : 0.42;
          }

          // Astrolabe Gimbal Ring 1: equatorial rotation
          const r1 = satRing1Refs.current[i];
          const r1Mat = satRing1MatRefs.current[i];
          if (r1) {
            r1.rotation.z = t * (wrk ? 2.4 : 0.8) + i * 0.5;
            r1.rotation.x = Math.sin(t * 0.6 + i) * 0.24;
          }
          if (r1Mat) {
            r1Mat.color.copy(col).lerp(COLOR_LIGHT_SLATE, 0.45);
            r1Mat.emissive.copy(err ? COLOR_CRIMSON : col);
            r1Mat.emissiveIntensity = dim ? 0.08 : wrk ? 1.1 : 0.5;
          }

          // Astrolabe Gimbal Ring 2: polar gyroscopic precession
          const r2 = satRing2Refs.current[i];
          const r2Mat = satRing2MatRefs.current[i];
          if (r2) {
            r2.rotation.y = -t * (wrk ? 2.1 : 0.7) + i * 0.8;
            r2.rotation.z = Math.cos(t * 0.5 + i) * 0.24;
          }
          if (r2Mat) {
            r2Mat.color.copy(col).lerp(COLOR_SLATE, 0.3);
            r2Mat.emissive.copy(err ? COLOR_CRIMSON : col);
            r2Mat.emissiveIntensity = dim ? 0.08 : wrk ? 0.95 : 0.45;
          }

          // Enterprise Celestial Halo & Diamond Shards
          const entGroup = satEnterpriseGroupRefs.current[i];
          const r3Mat = satRing3MatRefs.current[i];
          if (entGroup) {
            entGroup.visible = ent || apex;
            if (entGroup.visible) {
              entGroup.rotation.z = t * (wrk ? 1.4 : 0.45) + i;
              entGroup.rotation.x = 0.62 + Math.sin(t * 0.35 + i) * 0.08;
            }
          }
          if (r3Mat) {
            r3Mat.color.copy(col).lerp(COLOR_WHITE, 0.6);
            r3Mat.emissive.copy(err ? COLOR_CRIMSON : col);
            r3Mat.emissiveIntensity = dim ? 0.1 : apex ? (wrk ? 1.5 : 0.9) : wrk ? 1.3 : 0.65;
          }

          // Harmonic Field Corona: central additive glow
          const corona = satCoronaRefs.current[i];
          if (corona) {
            const cm = corona.material as THREE.SpriteMaterial;
            cm.color.copy(err ? COLOR_CRIMSON : col);
            corona.scale.setScalar((dim ? 0.16 : wrk ? 0.42 + 0.08 * Math.sin(t * 7 + i) : 0.28 + 0.03 * Math.sin(t * 2 + i)) * (apex ? 1.4 : ent ? 1.25 : 1));
            cm.opacity = dim ? 0.12 : wrk ? 0.88 : 0.52;
          }

          // Vessel scale: apex singularities get +38% presence, enterprise get +28%
          const baseScale = (apex ? 0.36 : ent ? 0.32 : 0.26) * (wrk && !dim ? 1 + 0.08 * Math.sin(t * 5.2 + i * 1.7) : 1);
          hull.scale.setScalar(baseScale);

          // ── Mitotic Daughter Singularity (Cellular Morphogenesis & Division) ──
          const mito = satMitosisRefs.current[i];
          const mitoMat = satMitosisMatRefs.current[i];
          if (mito && mitoMat) {
            if (wrk && !dim) {
              mito.visible = true;
              const mitoAngle = t * 4.2 + i * 1.6;
              const mitoR = 0.22 + 0.04 * Math.sin(t * 6.5);
              mito.position.set(
                Math.cos(mitoAngle) * mitoR,
                Math.sin(mitoAngle * 1.5) * 0.08,
                Math.sin(mitoAngle) * mitoR
              );
              mito.rotation.y += delta * 4.8;
              mito.rotation.x += delta * 3.2;
              mitoMat.color.copy(col);
              mitoMat.emissive.copy(err ? COLOR_CRIMSON : col);
              mitoMat.emissiveIntensity = 1.6 + 0.6 * Math.sin(t * 8.0);
            } else {
              mito.visible = false;
            }
          }
        }
      }

      // ── ember current: curved particle stream agent → core ──
      // No beam geometry — just light motes flowing along a quadratic bezier
      // whose control point sways on two slow sines. Reads as energy in
      // motion (aurora/flow-field), never a straight line. Live agents keep a
      // faint "whisper" current even while idle; only working agents get the
      // full stream + packet leaders.
      const alive = !!(agent && col && agent.status !== 'offline' && agent.status !== 'retired');
      if (agent && col && alive) {
        // Path: agent mote → core origin, control point offset perpendicular
        // to the agent→core axis and breathing up/down slowly.
        tmpDir.set(-px, -py, -pz).normalize();
        tmpPerp.crossVectors(tmpDir, UP);
        if (tmpPerp.lengthSq() < 0.001) tmpPerp.set(1, 0, 0); else tmpPerp.normalize();
        const sway = Math.sin(t * 0.55 + i * 1.9) * 0.55 + Math.sin(t * 0.21 + i * 0.7) * 0.35;
        const lift = 0.35 + 0.25 * Math.sin(t * 0.4 + i * 2.1);
        tmpCtrl.set(px * 0.5, py * 0.5 + lift, pz * 0.5).addScaledVector(tmpPerp, sway);
        const quadAt = (u: number, out: THREE.Vector3) => {
          const v = 1 - u;
          const w0 = v * v, w1 = 2 * v * u;
          return out.set(
            w0 * px + w1 * tmpCtrl.x,
            w0 * py + w1 * tmpCtrl.y + u * u * 0.15,
            w0 * pz + w1 * tmpCtrl.z,
          );
        };

        // Delivery surge — a completed task briefly accelerates + brightens
        // the stream, a "delivery" beat tied to a real runtime event.
        const surge = Math.max(0, (surgeRef.current[i] || 0) - delta * 0.45);
        surgeRef.current[i] = surge;
        const speedMul = 1 + surge * 1.8;

        // Stream body. Working: 9 bright embers. Idle: 3 faint whisper motes.
        const embers = emberRefs.current[i] || [];
        const emberN = working ? EMBER_COUNT : 3;
        for (let k = 0; k < EMBER_COUNT; k++) {
          const em = embers[k];
          if (!em) continue;
          if (k >= emberN) { em.visible = false; continue; }
          const dur = (working ? 1.7 : 7.5) + ((i * 13 + k * 7) % 10) * 0.22;
          const ph = ((i * 29 + k * 11) % 10) * 0.1;
          const u = (((t / (dur / speedMul) + ph) % 1) + 1) % 1;
          quadAt(u, tmpV);
          // Subtle wander so the stream feels turbulent, not rail-guided.
          const wob = 0.02 * Math.sin(t * 2.6 + k * 2.4 + i) * (working ? 1 : 0.4);
          tmpV.x += tmpPerp.x * wob;
          tmpV.y += wob * 0.6;
          tmpV.z += tmpPerp.z * wob;
          em.visible = true;
          em.position.copy(tmpV);
          const em2 = em.material as THREE.SpriteMaterial;
          if (working) {
            const bright = Math.sin(u * Math.PI);
            em2.color.copy(col).lerp(c('#ffffff'), 0.25 + 0.45 * u);
            em2.opacity = 0.6 * bright * (1 + surge * 0.7);
            em.scale.setScalar(0.035 + 0.055 * bright * (0.7 + 0.3 * Math.sin(t * 3 + k)));
          } else {
            em2.color.copy(col).multiplyScalar(0.55);
            em2.opacity = 0.09 + 0.04 * Math.sin(t * 1.3 + k * 2 + i);
            em.scale.setScalar(0.028);
          }
        }

        // Three staggered packet leaders riding the same curve — working only.
        const packets = packetRefs.current[i] || [];
        const trails = trailRefs.current[i] || [];
        for (let p = 0; p < 3; p++) {
          const packet = packets[p];
          const trail = trails[p];
          if (!working) {
            if (packet) packet.visible = false;
            if (trail) trail.visible = false;
            continue;
          }
          const pp = ((prog - p / 3) % 1 + 1) % 1;
          const pe = pp < 0.5 ? 4 * pp * pp * pp : 1 - Math.pow(-2 * pp + 2, 3) / 2;
          const pfade = Math.sin(pp * Math.PI);
          if (packet) {
            packet.visible = true;
            quadAt(pe, packet.position);
            const pm = packet.material as THREE.SpriteMaterial;
            pm.color.copy(col).lerp(c('#ffffff'), p === 0 ? 0.5 : 0.25);
            pm.opacity = (p === 0 ? 0.95 : 0.6) * pfade;
            packet.scale.setScalar((p === 0 ? 0.2 : 0.15) + 0.08 * pfade);
          }
          if (trail) {
            trail.visible = true;
            quadAt(Math.max(0, pe - 0.045), trail.position);
            const tm = trail.material as THREE.SpriteMaterial;
            tm.color.copy(col);
            tm.opacity = 0.3 * pfade;
            trail.scale.setScalar(0.13);
          }
          // Cryptographic Proof Lattice — rotating zero-trust geometric cage
          const lattice = (satLatticeRefs.current[i] || [])[p];
          if (lattice) {
            lattice.visible = true;
            lattice.position.copy(packet ? packet.position : tmpV);
            lattice.rotation.x = t * 3.5 + p;
            lattice.rotation.y = t * 4.2 + p * 2;
            const lscale = (p === 0 ? 0.09 : 0.065) + 0.02 * Math.sin(t * 8.0 + p);
            lattice.scale.setScalar(lscale);
            const lm = (satLatticeMatRefs.current[i] || [])[p];
            if (lm) {
              lm.opacity = (p === 0 ? 0.85 : 0.45) * pfade;
              lm.color.copy(col).lerp(c('#34d399'), 0.7);
            }
          }
        }
      } else {
        // Offline/retired/ambient — hide the whole current.
        for (const em of emberRefs.current[i] || []) if (em) em.visible = false;
        for (const pk of packetRefs.current[i] || []) if (pk) pk.visible = false;
        for (const tr of trailRefs.current[i] || []) if (tr) tr.visible = false;
        for (const lt of satLatticeRefs.current[i] || []) if (lt) lt.visible = false;
      }
      // Core impact flash — fires when the packet arrives.
      const impact = impactRefs.current[i];
      if (impact) {
        const life = impactLife.current[i] || 0;
        if (life > 0) {
          impactLife.current[i] = life - delta * 1.6;
          const k = 1 - Math.max(0, impactLife.current[i]);
          impact.visible = true;
          impact.position.set(0, 0, 0);
          impact.scale.setScalar(0.4 + k * 1.6);
          const im = impact.material as THREE.SpriteMaterial;
          im.color.copy(col!);
          im.opacity = 0.8 * (1 - k);
        } else {
          impact.visible = false;
        }
      }
    });
    // ── Inter-agent token photons: agent.comm packets in world space ──
    const nowS = performance.now() / 1000;
    photons.current = photons.current.filter((ph) => {
      const age = nowS - ph.t0;
      if (age > 1.15) return false;
      const a = agentWorldPositions[ph.from];
      const b = ph.to === 'cortex' ? tmpV.set(0, 0, 0) : agentWorldPositions[ph.to];
      const spr = photonRefs.current[ph.slot];
      if (!a || !b || !spr) return false;
      const p = age / 1.15;
      const e = p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2;
      tmpDir.copy(b).sub(a);
      const chord = tmpDir.length();
      if (chord < 0.001) return false;
      tmpDir.normalize();
      tmpPerp.crossVectors(tmpDir, UP).normalize();
      if (tmpPerp.lengthSq() < 0.001) tmpPerp.set(0, 1, 0);
      const arc = Math.sin(p * Math.PI) * Math.min(0.6, chord * 0.18);
      tmpCtrl.copy(a).lerp(b, e).addScaledVector(tmpPerp, arc);
      spr.visible = true;
      spr.position.copy(tmpCtrl);
      const m = spr.material as THREE.SpriteMaterial;
      m.color.set(ph.color);
      m.opacity = Math.sin(p * Math.PI) * 0.9;
      spr.scale.setScalar(0.13 + 0.05 * Math.sin(p * Math.PI));
      return true;
    });
    for (let k = 0; k < PHOTON_COUNT; k++) {
      const inUse = photons.current.some((ph) => ph.slot === k);
      const spr = photonRefs.current[k];
      if (spr && !inUse) spr.visible = false;
    }

    // Prune anchors and world vectors once every 60 frames to eliminate GC spikes
    if (++satPruneFrame.current % 60 === 0) {
      for (const k of Object.keys(agentScreenAnchors)) {
        if (!_satSeenAnchors.has(k)) {
          delete agentScreenAnchors[k];
          delete agentWorldPositions[k];
        }
      }
    }
  });

  return (
    <>
    <group ref={groupRef}>
      {/* Lighting for the enterprise satellite hulls (standard materials).
          Sprites/basic materials are unlit and unaffected. The cyan point
          light at the core doubles as earthshine/rim on the hulls. */}
      <ambientLight intensity={0.55} color="#9db8d8" />
      <directionalLight position={[4, 6, 3]} intensity={1.5} color="#fff1d6" />
      <pointLight position={[0, 0, 0]} intensity={2.6} color="#67e8f9" distance={5} decay={2} />
      <pointLight position={[-4, -2, -3]} intensity={0.9} color="#f59e0b" distance={6} decay={2} />
      {sats.map((s, i) => (
        <group key={i}>
          <sprite
            ref={(el) => { moteRefs.current[i] = el; }}
            renderOrder={4}
            onClick={(e) => {
              e.stopPropagation();
              const ag = agentsRef.current[i];
              if (ag) window.dispatchEvent(new CustomEvent('cortex-agent-select', { detail: ag.id }));
            }}
            onPointerOver={() => { document.body.style.cursor = 'pointer'; }}
            onPointerOut={() => { document.body.style.cursor = ''; }}
          >
            <spriteMaterial
              map={getGlowTexture()}
              color="#9be8ff"
              transparent
              opacity={0.3}
              depthWrite={false}
              blending={THREE.AdditiveBlending}
            />
          </sprite>
          {/* Crystalline Neural Astrolabe — sovereign resonance vessel.
              Celestial sacred geometry: faceted quantum core, translucent
              crystalline dodecahedron hull, and counter-rotating astrolabe rings. */}
          <group
            ref={(el) => { satMeshRefs.current[i] = el; }}
            visible={false}
            onClick={(e) => {
              e.stopPropagation();
              const ag = agentsRef.current[i];
              if (ag) window.dispatchEvent(new CustomEvent('cortex-agent-select', { detail: ag.id }));
            }}
            onPointerOver={() => { document.body.style.cursor = 'pointer'; }}
            onPointerOut={() => { document.body.style.cursor = ''; }}
          >
            {/* ── 1. Inner Quantum Singularity (Nested Star Tetrahedron) ── */}
            <group ref={(el) => { satCoreRefs.current[i] = el; }}>
              <mesh>
                <octahedronGeometry args={[0.042, 0]} />
                <meshStandardMaterial
                  ref={(el) => { satCoreMatRefs.current[i] = el; }}
                  color="#ffffff"
                  emissive="#67e8f9"
                  emissiveIntensity={1.35}
                  roughness={0.08}
                  metalness={0.92}
                />
              </mesh>
              {/* Counter-nested diamond spark forming sacred 3D merkaba */}
              <mesh rotation={[Math.PI / 4, 0, Math.PI / 4]}>
                <octahedronGeometry args={[0.024, 0]} />
                <meshBasicMaterial
                  color="#ffffff"
                  transparent
                  opacity={0.95}
                />
              </mesh>
            </group>

            {/* ── 2. Crystalline Prismatic Shard Hull (Iridescent Flint Glass) ── */}
            <mesh ref={(el) => { satCageRefs.current[i] = el; }}>
              <dodecahedronGeometry args={[0.078, 0]} />
              <meshPhysicalMaterial
                ref={(el) => { satCageMatRefs.current[i] = el; }}
                color="#f0f9ff"
                roughness={0.06}
                metalness={0.12}
                ior={1.62}
                iridescence={0.85}
                iridescenceIOR={1.33}
                clearcoat={1.0}
                clearcoatRoughness={0.04}
                transparent
                opacity={0.82}
                depthWrite={false}
              />
            </mesh>

            {/* ── 3. Geometric Laser Filament (Faceting Wireframe) ── */}
            <mesh>
              <dodecahedronGeometry args={[0.079, 0]} />
              <meshBasicMaterial
                ref={(el) => { satWireMatRefs.current[i] = el; }}
                color="#67e8f9"
                wireframe
                transparent
                opacity={0.42}
              />
            </mesh>

            {/* ── 4. Astrolabe Gimbal Rings (Nested Torus Gyroscopes) ── */}
            {/* Equatorial Ring */}
            <mesh ref={(el) => { satRing1Refs.current[i] = el; }}>
              <torusGeometry args={[0.118, 0.0032, 16, 56]} />
              <meshStandardMaterial
                ref={(el) => { satRing1MatRefs.current[i] = el; }}
                color="#e2e8f0"
                emissive="#67e8f9"
                emissiveIntensity={0.6}
                metalness={0.95}
                roughness={0.12}
              />
            </mesh>
            {/* Polar Ring */}
            <mesh
              ref={(el) => { satRing2Refs.current[i] = el; }}
              rotation={[Math.PI / 2, 0, 0]}
            >
              <torusGeometry args={[0.136, 0.0032, 16, 56]} />
              <meshStandardMaterial
                ref={(el) => { satRing2MatRefs.current[i] = el; }}
                color="#cbd5e1"
                emissive="#67e8f9"
                emissiveIntensity={0.55}
                metalness={0.95}
                roughness={0.12}
              />
            </mesh>

            {/* ── 5. Enterprise Celestial Halo & Cardinal Focus Diamonds ── */}
            <group
              ref={(el) => { satEnterpriseGroupRefs.current[i] = el; }}
              visible={false}
              rotation={[0.6, 0.2, 0]}
            >
              {/* Outer Celestial Ring */}
              <mesh>
                <torusGeometry args={[0.168, 0.0024, 16, 64]} />
                <meshStandardMaterial
                  ref={(el) => { satRing3MatRefs.current[i] = el; }}
                  color="#ffffff"
                  emissive="#67e8f9"
                  emissiveIntensity={0.7}
                  metalness={0.95}
                  roughness={0.1}
                />
              </mesh>
              {/* 4 Cardinal Diamond Micro-Focus Prisms */}
              {[
                [0.168, 0, 0],
                [-0.168, 0, 0],
                [0, 0.168, 0],
                [0, -0.168, 0],
              ].map((pos, pIdx) => (
                <mesh key={pIdx} position={pos as [number, number, number]}>
                  <octahedronGeometry args={[0.015, 0]} />
                  <meshStandardMaterial
                    color="#ffffff"
                    emissive="#67e8f9"
                    emissiveIntensity={1.0}
                    metalness={0.9}
                    roughness={0.1}
                  />
                </mesh>
              ))}
            </group>

            {/* ── 6. Additive Luminous Corona ── */}
            <sprite
              ref={(el) => { satCoronaRefs.current[i] = el; }}
              renderOrder={5}
            >
              <spriteMaterial
                map={getGlowTexture()}
                color="#67e8f9"
                transparent
                opacity={0.65}
                depthWrite={false}
                blending={THREE.AdditiveBlending}
              />
            </sprite>

            {/* ── 7. Mitotic Daughter Spark (Cellular Morphogenesis & Division) ── */}
            <mesh
              ref={(el) => { satMitosisRefs.current[i] = el; }}
              visible={false}
            >
              <octahedronGeometry args={[0.024, 0]} />
              <meshStandardMaterial
                ref={(el) => { satMitosisMatRefs.current[i] = el; }}
                color="#ffffff"
                emissive="#67e8f9"
                emissiveIntensity={1.8}
                roughness={0.06}
                metalness={0.92}
              />
            </mesh>
          </group>
          {/* Ember current — the stream body: motes flowing agent → core
              along a living curve. No geometry, pure additive light. */}
          {Array.from({ length: EMBER_COUNT }, (_, k) => (
            <sprite
              key={`em${k}`}
              ref={(el) => {
                if (!emberRefs.current[i]) emberRefs.current[i] = [];
                emberRefs.current[i][k] = el;
              }}
              visible={false}
              renderOrder={3}
            >
              <spriteMaterial
                map={getGlowTexture()}
                color="#67e8f9"
                transparent
                opacity={0}
                depthWrite={false}
                blending={THREE.AdditiveBlending}
              />
            </sprite>
          ))}
          {/* Asynchronous packet leaders riding the same curve (Relay pattern). */}
          {[0, 1, 2].map((p) => (
            <sprite
              key={`pk${p}`}
              ref={(el) => {
                if (!packetRefs.current[i]) packetRefs.current[i] = [];
                packetRefs.current[i][p] = el;
              }}
              visible={false}
              renderOrder={6}
              onPointerOver={(e) => {
                e.stopPropagation();
                const agent = agentsRef.current[i];
                if (agent && typeof window !== 'undefined') {
                  const recent = (agentsClient.snapshot.tasks || []).find(
                    (t) => t.agentId === agent.id && (t.status === 'running' || t.status === 'queued')
                  );
                  window.dispatchEvent(
                    new CustomEvent('cortex-packet-hover', {
                      detail: {
                        agentId: agent.id,
                        agentName: agent.name,
                        color: SAT_AGENT_COLORS[agent.id] || '#38bdf8',
                        title: recent?.title || 'Telemetry packet streaming',
                        x: e.clientX,
                        y: e.clientY,
                      },
                    })
                  );
                }
              }}
              onPointerOut={() => {
                if (typeof window !== 'undefined') {
                  window.dispatchEvent(new CustomEvent('cortex-packet-hover', { detail: null }));
                }
              }}
            >
              <spriteMaterial
                map={getGlowTexture()}
                color="#ffffff"
                transparent
                opacity={0}
                depthWrite={false}
                blending={THREE.AdditiveBlending}
              />
            </sprite>
          ))}
          {[0, 1, 2].map((p) => (
            <sprite
              key={`tr${p}`}
              ref={(el) => {
                if (!trailRefs.current[i]) trailRefs.current[i] = [];
                trailRefs.current[i][p] = el;
              }}
              visible={false}
              renderOrder={5}
            >
              <spriteMaterial
                map={getGlowTexture()}
                color="#67e8f9"
                transparent
                opacity={0}
                depthWrite={false}
                blending={THREE.AdditiveBlending}
              />
            </sprite>
          ))}
          {/* Cryptographic Proof Lattice Cages */}
          {[0, 1, 2].map((p) => (
            <mesh
              key={`lattice${p}`}
              ref={(el) => {
                if (!satLatticeRefs.current[i]) satLatticeRefs.current[i] = [];
                satLatticeRefs.current[i][p] = el;
              }}
              visible={false}
              renderOrder={7}
            >
              <icosahedronGeometry args={[1, 0]} />
              <meshBasicMaterial
                ref={(el) => {
                  if (!satLatticeMatRefs.current[i]) satLatticeMatRefs.current[i] = [];
                  satLatticeMatRefs.current[i][p] = el;
                }}
                wireframe
                color="#34d399"
                transparent
                opacity={0}
                depthWrite={false}
                blending={THREE.AdditiveBlending}
              />
            </mesh>
          ))}
          <sprite ref={(el) => { impactRefs.current[i] = el; }} visible={false} renderOrder={7} position={[0, 0, 0]}>
            <spriteMaterial
              map={getGlowTexture()}
              color="#67e8f9"
              transparent
              opacity={0}
              depthWrite={false}
              blending={THREE.AdditiveBlending}
            />
          </sprite>
        </group>
      ))}
    </group>
      {/* Inter-agent token photons — world-space sprites outside the rotating
          group so agentWorldPositions map 1:1 to scene coordinates. */}
      {Array.from({ length: PHOTON_COUNT }, (_, k) => (
        <sprite
          key={`photon${k}`}
          ref={(el) => { photonRefs.current[k] = el; }}
          visible={false}
          renderOrder={8}
        >
          <spriteMaterial
            map={getGlowTexture()}
            color="#67e8f9"
            transparent
            opacity={0}
            depthWrite={false}
            blending={THREE.AdditiveBlending}
          />
        </sprite>
      ))}
    </>
  );
}

// ── Model constellation — the Sentinel's sky, made physical ──────────────
// Every probed/discovered model is a point on two counter-rotating shells
// outside the satellite ring. Color encodes real probe health; only the
// flagship healthy models carry name sprites (same rule as the Foundry).

