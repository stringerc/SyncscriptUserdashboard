/**
 * CortexCoreScene atmosphere layer — fbm nebula shell + dual parallax
 * starfields. Extracted from CortexCoreScene.tsx.
 */

import React, { useRef, useMemo } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import * as THREE from 'three';
import type { LiveSignal } from './cortex-core-scene-shared';
import { c, NOISE_GLSL } from './cortex-core-scene-shared';

// ── State palette ────────────────────────────────────────────────────────


const nebulaVertex = /* glsl */ `
  varying vec3 vDir;
  void main() {
    vDir = normalize(position);
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * mv;
    gl_Position.z = gl_Position.w; // pin to far plane
  }
`;

const nebulaFragment = /* glsl */ `
  uniform float uEnergy;
  uniform float uLevel;
  uniform vec3 uDeep;
  uniform vec3 uRim;
  varying vec3 vDir;

  void main() {
    vec3 d = normalize(vDir);

    // Deep cosmic space base: pitch-black velvet with subtle ambient rim glow
    vec3 colSpace = uDeep;
    float centerGlow = pow(max(dot(d, vec3(0.0, 0.0, -1.0)), 0.0), 3.0);
    vec3 baseSpace = colSpace + uRim * centerGlow * (0.03 + uEnergy * 0.05);

    gl_FragColor = vec4(baseSpace, 1.0);
  }
`;

export function Nebula({ live, nightMode }: { live: React.MutableRefObject<LiveSignal>; nightMode?: boolean }) {
  const mat = useMemo(
    () =>
      new THREE.ShaderMaterial({
        side: THREE.BackSide,
        depthWrite: false,
        uniforms: {
          uTime: { value: 0 },
          uEnergy: { value: 0.2 },
          uLevel: { value: 0 },
          uDeep: { value: c('#020610') },
          uRim: { value: c('#22d3ee') },
        },
        vertexShader: nebulaVertex,
        fragmentShader: nebulaFragment,
      }),
    []
  );

  useFrame((state, delta) => {
    const sig = live.current;
    mat.uniforms.uTime.value += delta;
    mat.uniforms.uEnergy.value = sig.energy;
    mat.uniforms.uLevel.value = sig.level;
    mat.uniforms.uDeep.value.copy(sig.colorDeep).multiplyScalar(nightMode ? 0.4 : 1);
    mat.uniforms.uRim.value.copy(sig.colorRim).multiplyScalar(0.55);
  });

  return (
    <mesh material={mat} renderOrder={-10}>
      <sphereGeometry args={[30, 48, 48]} />
    </mesh>
  );
}

// ── Starfields (two parallax layers) ────────────────────────────────────

const starVertex = /* glsl */ `
  attribute float aSize;
  attribute float aSeed;
  uniform float uTime;
  uniform float uPixelRatio;
  uniform float uTwinkle;
  varying float vAlpha;
  varying vec3 vColor;
  void main() {
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    float tw = 0.55 + 0.45 * sin(uTime * (0.6 + aSeed * 1.8) + aSeed * 40.0);
    vAlpha = tw * uTwinkle;
    vColor = mix(vec3(0.65, 0.85, 1.0), vec3(1.0), aSeed * 0.7);
    gl_Position = projectionMatrix * mv;
    gl_PointSize = aSize * uPixelRatio * (160.0 / -mv.z) * (0.7 + 0.3 * tw);
  }
`;

const starFragment = /* glsl */ `
  uniform vec3 uTint;
  varying float vAlpha;
  varying vec3 vColor;
  void main() {
    vec2 uv = gl_PointCoord - 0.5;
    float d = length(uv);
    float a = smoothstep(0.5, 0.05, d) * vAlpha;
    gl_FragColor = vec4(mix(vColor, uTint, 0.35) * a, a);
  }
`;

function makeStars(count: number, rMin: number, rMax: number, sMin: number, sMax: number) {
  const geo = new THREE.BufferGeometry();
  const pos = new Float32Array(count * 3);
  const size = new Float32Array(count);
  const seed = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const r = rMin + Math.random() * (rMax - rMin);
    const theta = Math.random() * Math.PI * 2;
    const phi = Math.acos(2 * Math.random() - 1);
    pos[i * 3] = r * Math.sin(phi) * Math.cos(theta);
    pos[i * 3 + 1] = r * Math.sin(phi) * Math.sin(theta) * 0.7; // slight disc bias
    pos[i * 3 + 2] = r * Math.cos(phi);
    size[i] = sMin + Math.random() * (sMax - sMin);
    seed[i] = Math.random();
  }
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('aSize', new THREE.BufferAttribute(size, 1));
  geo.setAttribute('aSeed', new THREE.BufferAttribute(seed, 1));
  return geo;
}

export function StarLayer({
  live,
  count,
  rMin,
  rMax,
  sMin,
  sMax,
  rotSpeed,
  twinkle,
}: {
  live: React.MutableRefObject<LiveSignal>;
  count: number;
  rMin: number;
  rMax: number;
  sMin: number;
  sMax: number;
  rotSpeed: number;
  twinkle: number;
}) {
  const pointsRef = useRef<THREE.Points>(null);
  const geometry = useMemo(() => makeStars(count, rMin, rMax, sMin, sMax), [count, rMin, rMax, sMin, sMax]);
  const material = useMemo(
    () =>
      new THREE.ShaderMaterial({
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        uniforms: {
          uTime: { value: 0 },
          uPixelRatio: { value: Math.min(window.devicePixelRatio, 2) },
          uTwinkle: { value: twinkle },
          uTint: { value: c('#22d3ee') },
        },
        vertexShader: starVertex,
        fragmentShader: starFragment,
      }),
    [twinkle]
  );

  useFrame((state, delta) => {
    const sig = live.current;
    material.uniforms.uTime.value += delta;
    material.uniforms.uPixelRatio.value = state.viewport.dpr;
    material.uniforms.uTint.value.copy(sig.colorRim).lerp(c('#ffffff'), 0.4);
    if (pointsRef.current) {
      pointsRef.current.rotation.y += delta * rotSpeed * (0.4 + sig.energy * 0.6);
    }
  });

  return <points ref={pointsRef} geometry={geometry} material={material} frustumCulled={false} />;
}

// ── Hero core ────────────────────────────────────────────────────────────

