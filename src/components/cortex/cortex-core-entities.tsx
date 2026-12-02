/**
 * CortexCoreScene entity constellations — model status points, memory bank
 * orbs, neural web. Extracted from CortexCoreScene.tsx.
 */

import React, { useRef, useMemo, useState, useEffect } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import * as THREE from 'three';
import type { LiveSignal, MemoryDomain, Shock } from './cortex-core-scene-shared';
import { c, getMemoryDomain, hashMemory, getGlowTexture, textTexture, memoryScreenAnchors, memoryWorldPositions, MEMORY_DOMAIN_COLORS } from './cortex-core-scene-shared';
import { agentsClient, type ModelClient } from '../../lib/cortex-agents-client';

const MODEL_LABEL_COUNT = 6;

function modelPointColor(m: ModelClient): THREE.Color {
  switch (m.status) {
    case 'healthy': return c('#bfefff');
    case 'degraded': return c('#fbbf24');
    case 'down': return c('#7f1d1d');
    default: return c('#6d5bd0'); // probation/unknown
  }
}

export function ModelConstellation({ live }: { live: React.MutableRefObject<LiveSignal> }) {
  const groupA = useRef<THREE.Group>(null);
  const groupB = useRef<THREE.Group>(null);
  const [models, setModels] = React.useState<ModelClient[]>([]);

  React.useEffect(() => {
    const sync = () => setModels(agentsClient.snapshot.models || []);
    agentsClient.start();
    sync();
    return agentsClient.subscribe(sync);
  }, []);

  // Split models deterministically across two shells; positions are stable
  // per model id so health flicker never makes stars jump.
  const { geoA, geoB, labels } = useMemo(() => {
    const mk = (pairs: { m: ModelClient; i: number }[], ring: number) => {
      const pos = new Float32Array(pairs.length * 3);
      const col = new Float32Array(pairs.length * 3);
      const golden = Math.PI * (3 - Math.sqrt(5));
      pairs.forEach(({ m, i }, k) => {
        const a = i * golden + ring * 1.7;
        const r = 7.1 + ring * 0.9 + ((i * 37) % 10) * 0.16;
        // spherical shell — models distributed through the volume, not a flat ring
        const zz = ((i * 73 + ring * 41) % 100) / 100;
        const py = (zz * 2 - 1) * r * 0.92;
        const ringR = Math.sqrt(Math.max(0.0001, r * r - py * py));
        pos[k * 3] = Math.cos(a) * ringR;
        pos[k * 3 + 1] = py;
        pos[k * 3 + 2] = Math.sin(a) * ringR;
        const cc = modelPointColor(m);
        col[k * 3] = cc.r; col[k * 3 + 1] = cc.g; col[k * 3 + 2] = cc.b;
      });
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      g.setAttribute('color', new THREE.BufferAttribute(col, 3));
      return g;
    };
    const pairs = models.map((m, i) => ({ m, i }));
    const even = pairs.filter((p) => p.i % 2 === 0);
    const odd = pairs.filter((p) => p.i % 2 === 1);
    const flagships = models.filter((m) => m.status === 'healthy').slice(0, MODEL_LABEL_COUNT);
    // Recompute flagship positions on ring A's layout for label placement.
    const labelPts = flagships.map((m) => {
      const idx = models.indexOf(m);
      const ring = idx % 2;
      const golden = Math.PI * (3 - Math.sqrt(5));
      const a = idx * golden + ring * 1.7;
      const r = 7.1 + ring * 0.9 + ((idx * 37) % 10) * 0.16;
      const zz = ((idx * 73 + ring * 41) % 100) / 100;
      const lpy = (zz * 2 - 1) * r * 0.92;
      const lringR = Math.sqrt(Math.max(0.0001, r * r - lpy * lpy));
      return {
        ring,
        x: Math.cos(a) * lringR, y: lpy - 0.28,
        z: Math.sin(a) * lringR, name: (String(m.id).split('/').pop() || m.id).slice(0, 24),
      };
    });
    return { geoA: mk(even, 0), geoB: mk(odd, 1), labels: labelPts };
  }, [models]);

  useFrame((_, delta) => {
    if (groupA.current) groupA.current.rotation.y += delta * 0.018;
    if (groupB.current) groupB.current.rotation.y -= delta * 0.011;
  });

  if (!models.length) return null;
  const shell = (geo: THREE.BufferGeometry, ref: React.RefObject<THREE.Group | null>, ring: number) => (
    <group ref={ref}>
      <points geometry={geo}>
        <pointsMaterial vertexColors size={ring === 0 ? 0.05 : 0.04} sizeAttenuation transparent opacity={ring === 0 ? 0.85 : 0.7} depthWrite={false} />
      </points>
      {labels.filter(l => l.ring === ring).map((l, i) => (
        <sprite key={i} position={[l.x, l.y, l.z]} scale={[1.15, 0.29, 1]} renderOrder={4}>
          <spriteMaterial map={textTexture(l.name, '#9be8ff')} transparent opacity={0.75} depthWrite={false} />
        </sprite>
      ))}
    </group>
  );
  return (
    <>
      {shell(geoA, groupA, 0)}
      {shell(geoB, groupB, 1)}
    </>
  );
}

// ── Memory Bank Constellation (Hindsight Cognitive Graph) ─────────────────
// Memory engrams circle the Sovereign Core in concentric semantic shells.
// Real Hindsight graph edges form synaptic filaments with flowing photon currents.

// Zero-allocation scratch objects for MemoryBankConstellation
const _memTmpProj = new THREE.Vector3();
const _memSeenAnchors = new Set<string>();

export function MemoryBankConstellation({
  live,
  selectedMemoryId,
}: {
  live: React.MutableRefObject<LiveSignal>;
  selectedMemoryId?: string | null;
}) {
  const memPruneFrame = useRef(0);
  const memLineFrame = useRef(0);
  const groupRef = useRef<THREE.Group>(null);
  const [graphData, setGraphData] = React.useState<{ nodes: any[]; edges: any[] }>({ nodes: [], edges: [] });
  const lineGeoRef = useRef<THREE.BufferGeometry>(null);
  const nodePositions = useRef<Record<string, THREE.Vector3>>({});
  const moteRefs = useRef<(THREE.Sprite | null)[]>([]);
  const coreMeshRefs = useRef<(THREE.Mesh | null)[]>([]);
  const tagRefs = useRef<(THREE.Sprite | null)[]>([]);
  const photonRefs = useRef<(THREE.Sprite | null)[]>([]);
  const tmpV = useMemo(() => new THREE.Vector3(), []);
  const VEC_ZERO = useMemo(() => new THREE.Vector3(0, 0, 0), []);

  // Fetch memory graph from local endpoint
  React.useEffect(() => {
    let active = true;
    const fetchGraph = async () => {
      try {
        const res = await fetch('/api/cortex/memory/graph');
        if (!res.ok) return;
        const data = await res.json();
        if (active && data.ok && Array.isArray(data.nodes)) {
          setGraphData({ nodes: data.nodes, edges: data.edges || [] });
        }
      } catch {
        // fail-soft
      }
    };
    fetchGraph();
    const interval = setInterval(fetchGraph, 8000);
    return () => { active = false; clearInterval(interval); };
  }, []);

  // Parse nodes into orbital bodies (capped at 48 nodes for optimal clarity)
  const orbs = useMemo(() => {
    return (graphData.nodes || []).slice(0, 48).map((n) => {
      const data = n.data || {};
      const id = String(data.id || Math.random());
      const label = String(data.label || 'Memory Engram');
      const text = String(data.text || '');
      const context = String(data.context || 'cortex-runtime');
      const entities = String(data.entities || '');
      const domain = getMemoryDomain(context, label, entities);
      const hash = hashMemory(id);
      const domainBaseR = domain === 'runtime' ? 2.3 : domain === 'system' ? 2.85 : domain === 'venture' ? 3.4 : domain === 'working' ? 3.95 : 4.5;
      const radius = domainBaseR + ((hash % 10) * 0.05);
      const speed = (0.05 + ((hash >> 3) % 8) * 0.012) * ((hash % 2 === 0) ? 1 : -1);
      const incl = (((hash >> 6) % 100) / 50 - 1) * 1.2;
      const node = (((hash >> 14) % 1000) / 1000) * Math.PI * 2;
      const phase = ((hash >> 10) % 360) * (Math.PI / 180);
      const colorHex = MEMORY_DOMAIN_COLORS[domain];
      return {
        id, label, text, context, entities, domain,
        color: c(colorHex), colorHex,
        radius, speed, incl, node, phase,
      };
    });
  }, [graphData.nodes]);

  // Edges filtered to nodes present in orbs (capped at 120 lines)
  const edges = useMemo(() => {
    const nodeSet = new Set(orbs.map(o => o.id));
    const list: { source: string; target: string; color: string }[] = [];
    for (const e of graphData.edges || []) {
      const ed = e.data || {};
      if (ed.source && ed.target && ed.source !== ed.target && nodeSet.has(ed.source) && nodeSet.has(ed.target)) {
        list.push({ source: ed.source, target: ed.target, color: ed.color || '#38bdf8' });
        if (list.length >= 120) break;
      }
    }
    return list;
  }, [graphData.edges, orbs]);

  // Line buffer for synaptic filaments
  const linePositions = useMemo(() => {
    return new Float32Array(Math.max(120, edges.length) * 6);
  }, [edges.length]);

  // Photons traveling along synapses into core
  const PHOTON_COUNT = 8;
  const photons = useRef(Array.from({ length: PHOTON_COUNT }, (_, i) => ({
    nodeIndex: i % Math.max(1, orbs.length),
    progress: (i / PHOTON_COUNT),
    speed: 0.18 + (i % 3) * 0.08,
  })));

  useFrame((state, delta) => {
    const sig = live.current;
    const t = state.clock.elapsedTime;
    const cam = state.camera;
    const { width: vw, height: vh } = state.size;

    if (groupRef.current) {
      groupRef.current.rotation.y += delta * 0.03 * (0.5 + sig.energy);
      groupRef.current.updateWorldMatrix(true, false);
    }

    _memSeenAnchors.clear();

    orbs.forEach((orb, i) => {
      const a = t * orb.speed + orb.phase;
      // Inclined orbit plane — engrams distributed over the sphere, not a flat ring.
      const ca = Math.cos(a), sa = Math.sin(a);
      const si = Math.sin(orb.incl), ci = Math.cos(orb.incl);
      const nx = Math.cos(orb.node), nz = Math.sin(orb.node);
      const ox = ca * orb.radius;
      const oy = sa * orb.radius * si;
      const oz = sa * orb.radius * ci;
      const px = ox * nx + oz * nz;
      const py = oy;
      const pz = -ox * nz + oz * nx;

      if (!nodePositions.current[orb.id]) {
        nodePositions.current[orb.id] = new THREE.Vector3();
      }
      nodePositions.current[orb.id].set(px, py, pz);

      if (groupRef.current) {
        _memSeenAnchors.add(orb.id);
        const wp = tmpV.set(px, py, pz).applyMatrix4(groupRef.current.matrixWorld);
        if (!memoryWorldPositions[orb.id]) {
          memoryWorldPositions[orb.id] = new THREE.Vector3();
        }
        memoryWorldPositions[orb.id].copy(wp);

        _memTmpProj.copy(wp).project(cam);
        const sx = (_memTmpProj.x * 0.5 + 0.5) * vw;
        const sy = (0.5 - _memTmpProj.y * 0.5) * vh;
        const behind = _memTmpProj.z > 1;

        const anchor = memoryScreenAnchors[orb.id];
        if (anchor) {
          anchor.x = sx;
          anchor.y = sy;
          anchor.behind = behind;
        } else {
          memoryScreenAnchors[orb.id] = { x: sx, y: sy, behind };
        }
      }

      // Update mote sprite
      const isSelected = selectedMemoryId === orb.id;
      const mote = moteRefs.current[i];
      if (mote) {
        mote.position.set(px, py, pz);
        const mm = mote.material as THREE.SpriteMaterial;
        const pulse = 1 + 0.12 * Math.sin(t * 3.2 + i);
        const scale = isSelected ? 0.54 * pulse : 0.30 * pulse;
        mote.scale.setScalar(scale);
        mm.color.copy(orb.color);
        mm.opacity = isSelected ? 0.95 : 0.65;
      }

      // Update inner core
      const core = coreMeshRefs.current[i];
      if (core) {
        core.position.set(px, py, pz);
        const s = isSelected ? 1.4 : 1.0;
        core.scale.setScalar(s);
      }

      // Update label
      const tag = tagRefs.current[i];
      if (tag) {
        tag.position.set(px, py + 0.18, pz);
        const tm = tag.material as THREE.SpriteMaterial;
        tm.opacity = isSelected ? 1.0 : 0.55;
      }
    });

    // Cleanup stale anchors once every 60 frames to eliminate GC spikes
    if (++memPruneFrame.current % 60 === 0) {
      for (const k of Object.keys(memoryScreenAnchors)) {
        if (!_memSeenAnchors.has(k)) {
          delete memoryScreenAnchors[k];
          delete memoryWorldPositions[k];
        }
      }
    }

    // Update line buffer for synaptic filaments (throttled to every 2nd frame)
    if (++memLineFrame.current % 2 === 0 && lineGeoRef.current && edges.length > 0) {
      const posAttr = lineGeoRef.current.attributes.position as THREE.BufferAttribute;
      if (posAttr) {
        const arr = posAttr.array as Float32Array;
        let ptr = 0;
        for (let k = 0; k < edges.length; k++) {
          const e = edges[k];
          const p1 = nodePositions.current[e.source];
          const p2 = nodePositions.current[e.target];
          if (p1 && p2) {
            arr[ptr++] = p1.x; arr[ptr++] = p1.y; arr[ptr++] = p1.z;
            arr[ptr++] = p2.x; arr[ptr++] = p2.y; arr[ptr++] = p2.z;
          } else {
            arr[ptr++] = 0; arr[ptr++] = 0; arr[ptr++] = 0;
            arr[ptr++] = 0; arr[ptr++] = 0; arr[ptr++] = 0;
          }
        }
        posAttr.needsUpdate = true;
      }
    }

    // Update synaptic photons flowing to core
    photons.current.forEach((ph, idx) => {
      ph.progress += delta * ph.speed;
      if (ph.progress >= 1) {
        ph.progress = 0;
        ph.nodeIndex = Math.floor(Math.random() * Math.max(1, orbs.length));
        sig.ingest = Math.min(1, sig.ingest + 0.22);
        if (orbs[ph.nodeIndex]) {
          sig.ingestColor.copy(orbs[ph.nodeIndex].color);
        }
      }
      const orb = orbs[ph.nodeIndex];
      const pSprite = photonRefs.current[idx];
      if (orb && pSprite) {
        const pNode = nodePositions.current[orb.id];
        if (pNode) {
          tmpV.lerpVectors(pNode, VEC_ZERO, ph.progress);
          pSprite.position.copy(tmpV);
          pSprite.scale.setScalar(0.09 * (1 - ph.progress * 0.4));
          (pSprite.material as THREE.SpriteMaterial).color.copy(orb.color);
          (pSprite.material as THREE.SpriteMaterial).opacity = 0.85 * (1 - ph.progress * 0.3);
        }
      }
    });
  });

  return (
    <group ref={groupRef}>
      {/* ── Synaptic Filament Lines ── */}
      {edges.length > 0 && (
        <lineSegments>
          <bufferGeometry ref={lineGeoRef}>
            <bufferAttribute
              attach="attributes-position"
              count={edges.length * 2}
              array={linePositions}
              itemSize={3}
            />
          </bufferGeometry>
          <lineBasicMaterial
            color="#38bdf8"
            transparent
            opacity={0.25}
            blending={THREE.AdditiveBlending}
            depthWrite={false}
          />
        </lineSegments>
      )}

      {/* ── Memory Engram Nodes ── */}
      {orbs.map((orb, i) => (
        <group key={orb.id}>
          {/* Outer glowing halo sprite */}
          <sprite
            ref={(el) => { moteRefs.current[i] = el; }}
            renderOrder={5}
            onClick={(e) => {
              e.stopPropagation();
              window.dispatchEvent(new CustomEvent('cortex-memory-select', { detail: orb.id }));
            }}
            onPointerOver={() => { document.body.style.cursor = 'pointer'; }}
            onPointerOut={() => { document.body.style.cursor = ''; }}
          >
            <spriteMaterial
              map={getGlowTexture()}
              color={orb.colorHex}
              transparent
              opacity={0.7}
              blending={THREE.AdditiveBlending}
              depthWrite={false}
            />
          </sprite>

          {/* Inner quantum core */}
          <mesh
            ref={(el) => { coreMeshRefs.current[i] = el; }}
            onClick={(e) => {
              e.stopPropagation();
              window.dispatchEvent(new CustomEvent('cortex-memory-select', { detail: orb.id }));
            }}
          >
            <sphereGeometry args={[0.038, 12, 12]} />
            <meshStandardMaterial
              color="#ffffff"
              emissive={orb.colorHex}
              emissiveIntensity={2.5}
              roughness={0.1}
              metalness={0.9}
            />
          </mesh>

          {/* Floating text label sprite */}
          <sprite
            ref={(el) => { tagRefs.current[i] = el; }}
            scale={[0.74, 0.18, 1]}
            renderOrder={6}
          >
            <spriteMaterial
              map={textTexture(orb.label, orb.colorHex)}
              transparent
              opacity={0.55}
              depthWrite={false}
            />
          </sprite>
        </group>
      ))}

      {/* ── Synaptic Inflow Photons ── */}
      {Array.from({ length: PHOTON_COUNT }, (_, idx) => (
        <sprite
          key={`ph-${idx}`}
          ref={(el) => { photonRefs.current[idx] = el; }}
          renderOrder={7}
        >
          <spriteMaterial
            map={getGlowTexture()}
            color="#67e8f9"
            transparent
            opacity={0.8}
            blending={THREE.AdditiveBlending}
            depthWrite={false}
          />
        </sprite>
      ))}
    </group>
  );
}

// ── Neural web (nodes + synapses) ───────────────────────────────────────

const NODE_COUNT = 130;

const nodeVertex = /* glsl */ `
  attribute float aSeed;
  uniform float uTime;
  uniform float uPixelRatio;
  uniform float uLevel;
  varying float vAlpha;
  void main() {
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    float tw = 0.5 + 0.5 * sin(uTime * (0.8 + aSeed * 2.4) + aSeed * 50.0);
    vAlpha = 0.25 + tw * 0.55 + uLevel * 0.25;
    gl_Position = projectionMatrix * mv;
    gl_PointSize = (1.2 + aSeed * 2.4) * uPixelRatio * (120.0 / -mv.z);
  }
`;

const nodeFragment = /* glsl */ `
  uniform vec3 uColor;
  varying float vAlpha;
  void main() {
    vec2 uv = gl_PointCoord - 0.5;
    float d = length(uv);
    float a = smoothstep(0.5, 0.0, d) * vAlpha;
    gl_FragColor = vec4(uColor * a * 1.6, a);
  }
`;

export function NeuralWeb({ live }: { live: React.MutableRefObject<LiveSignal> }) {
  const groupRef = useRef<THREE.Group>(null);
  const nodeMat = useMemo(
    () =>
      new THREE.ShaderMaterial({
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        uniforms: {
          uTime: { value: 0 },
          uPixelRatio: { value: Math.min(window.devicePixelRatio, 2) },
          uLevel: { value: 0 },
          uColor: { value: c('#67e8f9') },
        },
        vertexShader: nodeVertex,
        fragmentShader: nodeFragment,
      }),
    []
  );

  const { nodeGeo, edgeGeo } = useMemo(() => {
    const pos: number[] = [];
    const seed = new Float32Array(NODE_COUNT);
    for (let i = 0; i < NODE_COUNT; i++) {
      const r = 1.9 + Math.random() * 1.7;
      const theta = Math.random() * Math.PI * 2;
      const phi = Math.acos(2 * Math.random() - 1);
      pos.push(r * Math.sin(phi) * Math.cos(theta), r * Math.sin(phi) * Math.sin(theta), r * Math.cos(phi));
      seed[i] = Math.random();
    }
    const nodeGeo = new THREE.BufferGeometry();
    nodeGeo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    nodeGeo.setAttribute('aSeed', new THREE.BufferAttribute(seed, 1));

    // edges: connect each node to its 2 nearest neighbours
    const verts: number[] = [];
    const p = new THREE.Vector3();
    for (let i = 0; i < NODE_COUNT; i++) {
      p.fromArray(pos, i * 3);
      const dists: { d: number; j: number }[] = [];
      for (let j = 0; j < NODE_COUNT; j++) {
        if (j === i) continue;
        const q = new THREE.Vector3().fromArray(pos, j * 3);
        dists.push({ d: p.distanceTo(q), j });
      }
      dists.sort((a, b) => a.d - b.d);
      for (let k = 0; k < 2; k++) {
        const j = dists[k].j;
        if (j > i) {
          verts.push(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2], pos[j * 3], pos[j * 3 + 1], pos[j * 3 + 2]);
        }
      }
    }
    const edgeGeo = new THREE.BufferGeometry();
    edgeGeo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
    return { nodeGeo, edgeGeo };
  }, []);

  const edgeMat = useMemo(
    () =>
      new THREE.LineBasicMaterial({
        color: '#22d3ee',
        transparent: true,
        opacity: 0.10,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    []
  );

  useFrame((state, delta) => {
    const sig = live.current;
    nodeMat.uniforms.uTime.value += delta;
    nodeMat.uniforms.uPixelRatio.value = state.viewport.dpr;
    nodeMat.uniforms.uLevel.value = sig.level;
    nodeMat.uniforms.uColor.value.copy(sig.colorRim);
    edgeMat.color.copy(sig.colorRim);
    edgeMat.opacity = 0.06 + sig.energy * 0.08 + sig.level * 0.10;
    if (groupRef.current) {
      groupRef.current.rotation.y += delta * 0.03 * (0.4 + sig.energy);
      groupRef.current.rotation.x = Math.sin(nodeMat.uniforms.uTime.value * 0.11) * 0.1;
    }
  });

  return (
    <group ref={groupRef}>
      <points geometry={nodeGeo} material={nodeMat} frustumCulled={false} />
      <lineSegments geometry={edgeGeo} material={edgeMat} frustumCulled={false} />
    </group>
  );
}

// ── Shockwaves (click pulses) ────────────────────────────────────────────

