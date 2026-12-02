/**
 * CortexCoreScene hero core — ridged-noise shader sphere + gyroscopic orbit
 * rings. Extracted from CortexCoreScene.tsx.
 */

import React, { useRef, useMemo } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import * as THREE from 'three';
import type { LiveSignal } from './cortex-core-scene-shared';
import { c, NOISE_GLSL } from './cortex-core-scene-shared';

const coreVertex = /* glsl */ `
  uniform float uTime;
  uniform float uLevel;
  uniform float uEnergy;
  uniform float uTension;
  varying vec3 vNormal;
  varying vec3 vViewPosition;
  varying vec3 vWorldPos;
  varying float vDisp;

  ${NOISE_GLSL}

  void main() {
    vec3 n = normalize(position);
    float t = uTime * 0.20;
    // domain warp: sample noise through noise for organic ridges
    vec3 q = vec3(
      fbm(n * 1.8 + vec3(0.0, t * 0.8, t * 0.5)),
      fbm(n * 1.8 + vec3(5.2, t * 0.6, -t * 0.7)),
      fbm(n * 1.8 + vec3(1.3, -t * 0.5, t * 0.9))
    );
    float ridge = 1.0 - abs(2.0 * fbm(n * 3.2 + q * 0.9 + vec3(t * 0.35)) - 1.0);
    float detail = vnoise(n * 7.0 + vec3(t, -t * 0.7, t * 0.4));
    float amp = (0.10 + uEnergy * 0.42 + uLevel * 0.85) * (0.75 + 0.25 * sin(uTime * 4.2));
    float d = (ridge - 0.45) * 0.75 + (detail - 0.5) * 0.25;
    // TouchDesigner-style harmonic standing-wave ripples driven by audio & pre-speech tension
    float harmonic = sin(n.x * 13.0 + uTime * 5.2) * sin(n.y * 13.0 - uTime * 4.1) * cos(n.z * 11.0 + uTime * 3.3);
    float ripple = harmonic * (uLevel * 0.055 + clamp(uTension, 0.0, 1.25) * 0.022);
    vDisp = clamp(d * amp + ripple, -0.5, 0.5);
    vec3 displaced = position + n * vDisp;

    vec4 wp = modelMatrix * vec4(displaced, 1.0);
    vWorldPos = wp.xyz;
    vec4 mv = viewMatrix * wp;
    vNormal = normalize(normalMatrix * n);
    vViewPosition = -mv.xyz;
    gl_Position = projectionMatrix * mv;
  }
`;

const coreFragment = /* glsl */ `
  uniform float uTime;
  uniform float uLevel;
  uniform float uEnergy;
  uniform float uPhi;
  uniform float uThink;
  uniform float uTension;
  uniform vec3 uColorCore;
  uniform vec3 uColorRim;
  uniform vec3 uColorHot;
  varying vec3 vNormal;
  varying vec3 vViewPosition;
  varying vec3 vWorldPos;
  varying float vDisp;

  void main() {
    vec3 n = normalize(vNormal);
    vec3 viewDir = normalize(vViewPosition);
    float ndv = 1.0 - abs(dot(n, viewDir));
    float fresnel = pow(ndv, 2.1);
    // Optical chromatic dispersion on grazing edge (TouchDesigner liquid-glass prism effect)
    float dispAmt = 0.08 + uLevel * 0.14 + clamp(uTension, 0.0, 1.25) * 0.10;
    vec3 prism = vec3(
      pow(ndv, 1.75),
      pow(ndv, 2.15),
      pow(ndv, 2.75)
    );
    vec3 dispersionCol = vec3(
      prism.r * (uColorRim.r * 0.9 + 0.22),
      prism.g * (uColorRim.g * 0.95 + 0.18),
      prism.b * (uColorRim.b * 1.15 + 0.32)
    );
    // Brightness responds mostly to STATE; level drives displacement/bloom instead
    float energy = 0.5 + uEnergy * 0.55 + uLevel * 0.35;

    // plasma bands flowing over the displaced surface — Φ quickens the flow.
    // Bands are locked to surface normals around a slowly-precessing axis,
    // not world-Y: no permanent equator, the banding drifts around the sphere.
    float flow = 1.4 + uPhi * 1.5;
    vec3 bandAxis = normalize(vec3(
      sin(uTime * 0.11) * 0.9,
      0.45 + 0.3 * sin(uTime * 0.07),
      cos(uTime * 0.13) * 0.9
    ));
    vec3 bandAxis2 = normalize(vec3(bandAxis.z, bandAxis.x * 0.7 + 0.3, -bandAxis.y));
    float bands = 0.5 + 0.5 * sin(dot(n, bandAxis) * 9.0 + uTime * flow + vDisp * 18.0);
    float bands2 = 0.5 + 0.5 * sin(dot(n, bandAxis2) * 6.0 - uTime * flow * 0.8 + vDisp * 12.0);
    float centerGlow = pow(max(dot(n, viewDir), 0.0), 1.4);
    // crest highlight where displacement peaks; Φ adds a consciousness shimmer
    float crest = smoothstep(0.10, 0.42, vDisp);
    float shimmer = 0.5 + 0.5 * sin(uTime * (2.0 + uPhi * 3.0) + dot(n, bandAxis) * 9.0);

    vec3 col = uColorCore * (0.6 + centerGlow * 1.25);
    col += uColorHot * crest * (0.28 + uLevel * 0.3);
    col += uColorRim * fresnel * (1.30 + uLevel * 0.5);
    col += dispersionCol * dispAmt * 1.65;
    col += uColorRim * (bands * 0.16 + bands2 * 0.10) * energy;
    col += uColorHot * shimmer * uPhi * 0.05 * (0.4 + energy);
    // Cognitive sweep — a bright meridian scans the surface while thinking
    float sweepAng = atan(vWorldPos.z, vWorldPos.x);
    float sweep = pow(0.5 + 0.5 * sin(sweepAng * 2.0 - uTime * 3.2), 18.0);
    col += uColorRim * sweep * uThink * (0.30 + uLevel * 0.2);
    col *= 0.55 + energy * 0.55;
    col = min(col, vec3(1.0)); // HDR ceiling — bloom picks up headroom, never clips to white

    gl_FragColor = vec4(col, 1.0);
  }
`;

export function Core({ live }: { live: React.MutableRefObject<LiveSignal> }) {
  const meshRef = useRef<THREE.Mesh>(null);
  const uniforms = useMemo(
    () => ({
      uTime: { value: 0 },
      uLevel: { value: 0 },
      uEnergy: { value: 0.2 },
      uPhi: { value: 0 },
      uThink: { value: 0 },
      uTension: { value: 0 },
      uColorCore: { value: c('#124a5e') },
      uColorRim: { value: c('#38d9f5') },
      uColorHot: { value: c('#e0faff') },
    }),
    []
  );

  useFrame((state, delta) => {
    const m = meshRef.current;
    if (!m) return;
    const sig = live.current;
    uniforms.uTime.value += delta;
    uniforms.uLevel.value = sig.level;
    uniforms.uPhi.value = sig.phiS;
    uniforms.uThink.value = sig.think;
    uniforms.uTension.value = sig.tensionS;
    // Ingestion flinch: agent packets arriving kick the core's energy and
    // briefly tint its rim toward the arriving agent's hue. Her arousal
    // adds a tonic shimmer; the speech accumulator's approach to
    // threshold builds pre-verbal tension — the held breath before she
    // decides to speak, visible before a single word exists.
    uniforms.uEnergy.value = sig.energy + sig.kick * 0.55 + sig.ingest * 0.9
      + sig.arousalS * 0.28 + Math.min(1, sig.tensionS) * 0.45;
    uniforms.uColorCore.value.copy(sig.colorCore);
    uniforms.uColorRim.value.copy(sig.colorRim);
    uniforms.uColorHot.value.copy(sig.colorRim).lerp(c('#ffffff'), 0.55);
    if (sig.ingest > 0.01) {
      uniforms.uColorRim.value.lerp(sig.ingestColor, sig.ingest * 0.45);
    }

    m.rotation.y += delta * 0.10 * (0.5 + sig.energy);
    m.rotation.x = Math.sin(uniforms.uTime.value * 0.19) * 0.14;
    const s = 1 + sig.level * 0.05 + sig.ingest * 0.07 + Math.sin(uniforms.uTime.value * 1.2) * 0.006;
    m.scale.setScalar(s);
  });

  return (
    <mesh ref={meshRef}>
      <sphereGeometry args={[1, 64, 64]} />
      <shaderMaterial vertexShader={coreVertex} fragmentShader={coreFragment} uniforms={uniforms} />
    </mesh>
  );
}

// ── Orbit rings (flow-energy gyroscope) ─────────────────────────────────

const ringVertex = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const ringFragment = /* glsl */ `
  uniform float uTime;
  uniform float uLevel;
  uniform float uEnergy;
  uniform vec3 uColor;
  uniform float uSpeed;
  uniform float uBeads;
  varying vec2 vUv;
  void main() {
    // vUv.x wraps once around the torus
    float flow = pow(0.5 + 0.5 * sin(vUv.x * 6.2831 * uBeads - uTime * uSpeed), 6.0);
    float base = 0.05 + uEnergy * 0.10 + uLevel * 0.22;
    float a = base + flow * (0.5 + uLevel * 0.8);
    // fade tube edges for soft ribbon look
    float edge = smoothstep(0.0, 0.35, vUv.y) * smoothstep(1.0, 0.65, vUv.y);
    gl_FragColor = vec4(uColor * a * edge * 2.2, a * edge);
  }
`;

interface RingSpec {
  radius: number;
  tube: number;
  tiltX: number; // degrees
  tiltZ: number;
  speed: number; // flow speed
  beads: number;
  spin: number; // group rotation speed
  phase: number;
}

// tiltX ≈ 90 puts a ring flat in the equatorial plane — keep all three
// well below that so the gyroscope reads as meridians/mid-latitudes
// distributed around the sphere instead of a single equator band.
export const RINGS: RingSpec[] = [
  { radius: 1.62, tube: 0.008, tiltX: 14, tiltZ: 0, speed: 2.2, beads: 3, spin: 0.16, phase: 0 },
  { radius: 2.05, tube: 0.006, tiltX: 38, tiltZ: 38, speed: -1.6, beads: 5, spin: -0.11, phase: 2.1 },
  { radius: 2.5, tube: 0.005, tiltX: 58, tiltZ: -52, speed: 1.1, beads: 2, spin: 0.07, phase: 4.2 },
];

export function OrbitRing({ spec, live, index }: { spec: RingSpec; live: React.MutableRefObject<LiveSignal>; index: number }) {
  const groupRef = useRef<THREE.Group>(null);
  const matRef = useRef<THREE.ShaderMaterial>(null);
  const satRef = useRef<THREE.Mesh>(null);

  const material = useMemo(
    () =>
      new THREE.ShaderMaterial({
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        side: THREE.DoubleSide,
        uniforms: {
          uTime: { value: spec.phase * 10 },
          uLevel: { value: 0 },
          uEnergy: { value: 0.2 },
          uColor: { value: c('#22d3ee') },
          uSpeed: { value: spec.speed },
          uBeads: { value: spec.beads },
        },
        vertexShader: ringVertex,
        fragmentShader: ringFragment,
      }),
    [spec]
  );

  useFrame((state, delta) => {
    const sig = live.current;
    material.uniforms.uTime.value += delta;
    material.uniforms.uLevel.value = sig.level;
    material.uniforms.uEnergy.value = sig.energy;
    material.uniforms.uColor.value.copy(sig.colorRim);

    const g = groupRef.current;
    if (g) {
      g.rotation.z += delta * spec.spin * (0.5 + sig.energy);
      g.rotation.x = THREE.MathUtils.degToRad(spec.tiltX) + Math.sin(material.uniforms.uTime.value * 0.3 + index) * 0.05;
      g.rotation.y = THREE.MathUtils.degToRad(spec.tiltZ);
    }
    // satellite bead riding the ring
    if (satRef.current) {
      const a = material.uniforms.uTime.value * spec.speed * 0.9 + spec.phase;
      satRef.current.position.set(Math.cos(a) * spec.radius, 0, Math.sin(a) * spec.radius);
    }
  });

  return (
    <group ref={groupRef} rotation={[THREE.MathUtils.degToRad(spec.tiltX), THREE.MathUtils.degToRad(spec.tiltZ), 0]}>
      <mesh material={material}>
        <torusGeometry args={[spec.radius, spec.tube, 8, 220]} />
      </mesh>
      <mesh ref={satRef}>
        <sphereGeometry args={[0.028, 12, 12]} />
        <meshBasicMaterial color="#dff6ff" transparent opacity={0.95} />
      </mesh>
    </group>
  );
}

// ── Satellite constellation — the fleet, embodied ────────────────────────
// The first N orbiting bodies ARE the Nexus Foundry agents: role-colored,
// pulsing while working, dimmed when idle, red on error, ghosted when
// retired. Slots beyond the agent count stay ambient motes.

/** Screen-space anchors for agent motes — written every frame by Satellites,
 *  read by the DOM inspect card so it rides the agent's orbit. */
