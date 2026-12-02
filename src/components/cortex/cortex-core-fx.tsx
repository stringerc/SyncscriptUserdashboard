/**
 * CortexCoreScene effects layer — click shockwaves, detail shell, accretion
 * disk, voice halo, thought swarm, kinetic motes. Extracted from
 * CortexCoreScene.tsx.
 */

import React, { useRef, useMemo } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import * as THREE from 'three';
import type { LiveSignal, Shock } from './cortex-core-scene-shared';
import { c } from './cortex-core-scene-shared';

export function Shockwaves({ fx }: { fx: React.MutableRefObject<{ shocks: Shock[] }> }) {
  const ringGeo = useMemo(() => new THREE.RingGeometry(0.94, 1.0, 96), []);
  const ringMat = useMemo(
    () =>
      new THREE.ShaderMaterial({
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        side: THREE.DoubleSide,
        uniforms: { uLife: { value: 1 }, uColor: { value: c('#67e8f9') } },
        vertexShader: /* glsl */ `
          varying vec2 vUv;
          void main() {
            vUv = uv;
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          }
        `,
        fragmentShader: /* glsl */ `
          uniform float uLife;
          uniform vec3 uColor;
          varying vec2 vUv;
          void main() {
            float a = (1.0 - uLife) * 0.85;
            gl_FragColor = vec4(uColor * a * 1.8, a);
          }
        `,
      }),
    []
  );
  const meshes = useRef<(THREE.Mesh | null)[]>([]);

  useFrame((state) => {
    const now = state.clock.elapsedTime;
    const shocks = fx.current.shocks;
    for (let i = 0; i < 4; i++) {
      const m = meshes.current[i];
      const s = shocks[i];
      if (!m) continue;
      if (!s) { m.visible = false; continue; }
      const life = (now - s.t0) / 1.1;
      if (life >= 1) { m.visible = false; shocks[i] = undefined as unknown as Shock; continue; }
      m.visible = true;
      const e = 1 - Math.pow(1 - life, 3); // ease-out cubic
      m.scale.setScalar(0.4 + e * 7.5);
      ringMat.uniforms.uLife.value = life;
      // orient roughly toward camera
      m.quaternion.copy(state.camera.quaternion);
    }
  });

  return (
    <group>
      {[0, 1, 2, 3].map((i) => (
        <mesh
          key={i}
          ref={(el) => { meshes.current[i] = el; }}
          geometry={ringGeo}
          material={ringMat}
          visible={false}
        />
      ))}
    </group>
  );
}

// ── Inner wire sphere (detail shell) ────────────────────────────────────

export function DetailShell({ live }: { live: React.MutableRefObject<LiveSignal> }) {
  const ref = useRef<THREE.Mesh>(null);
  const matRef = useRef<THREE.MeshBasicMaterial>(null);
  useFrame((state, delta) => {
    const sig = live.current;
    if (ref.current) {
      ref.current.rotation.y += delta * 0.22 * (0.5 + sig.energy);
      ref.current.rotation.x -= delta * 0.07;
    }
    if (matRef.current) {
      matRef.current.opacity = 0.05 + sig.energy * 0.07 + sig.level * 0.12;
      matRef.current.color.copy(sig.colorRim);
    }
  });
  return (
    <mesh ref={ref}>
      <icosahedronGeometry args={[1.22, 2]} />
      <meshBasicMaterial ref={matRef} wireframe transparent opacity={0.08} depthWrite={false} blending={THREE.AdditiveBlending} />
    </mesh>
  );
}

// ── Accretion disk (equatorial particle plane) ───────────────────────────

export function AccretionDisk({ live }: { live: React.MutableRefObject<LiveSignal> }) {
  const pointsRef = useRef<THREE.Points>(null);
  const COUNT = 3200;

  const geometry = useMemo(() => {
    const geo = new THREE.BufferGeometry();
    const pos = new Float32Array(COUNT * 3);
    const seed = new Float32Array(COUNT);
    for (let i = 0; i < COUNT; i++) {
      // filled volume: uniform random point INSIDE the ball (cbrt for
      // uniform density). A shell projects as a limb ring — the equator
      // band — while a filled volume reads as even glow throughout.
      const r = 0.3 + Math.cbrt(Math.random()) * 3.3;
      const theta = Math.random() * Math.PI * 2;
      const phi = Math.acos(2 * Math.random() - 1);
      const sy = Math.sin(phi);
      pos[i * 3] = Math.cos(theta) * sy * r;
      pos[i * 3 + 1] = Math.cos(phi) * sy * r * 0.82; // slight polar squash
      pos[i * 3 + 2] = Math.sin(theta) * sy * r;
      seed[i] = Math.random();
    }
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('aSeed', new THREE.BufferAttribute(seed, 1));
    return geo;
  }, []);

  const material = useMemo(
    () =>
      new THREE.ShaderMaterial({
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        uniforms: {
          uTime: { value: 0 },
          uLevel: { value: 0 },
          uEnergy: { value: 0.3 },
          uColor: { value: c('#38d9f5') },
        },
        vertexShader: /* glsl */ `
          attribute float aSeed;
          uniform float uTime;
          uniform float uLevel;
          varying float vAlpha;
          void main() {
            vec4 mv = modelViewMatrix * vec4(position, 1.0);
            float tw = 0.4 + 0.6 * sin(uTime * (0.5 + aSeed * 1.5) + aSeed * 60.0);
            vAlpha = tw * (0.10 + aSeed * 0.22) * (0.7 + uLevel * 0.8);
            gl_Position = projectionMatrix * mv;
            float dist = -mv.z;
            gl_PointSize = (1.0 + aSeed * 2.2 + uLevel * 2.0) * (150.0 / dist);
          }
        `,
        fragmentShader: /* glsl */ `
          uniform vec3 uColor;
          varying float vAlpha;
          void main() {
            vec2 uv = gl_PointCoord - 0.5;
            float d = length(uv);
            float a = smoothstep(0.5, 0.0, d) * vAlpha;
            gl_FragColor = vec4(uColor * a * 1.4, a);
          }
        `,
      }),
    []
  );

  useFrame((state, delta) => {
    const sig = live.current;
    material.uniforms.uTime.value += delta;
    material.uniforms.uLevel.value = sig.level;
    material.uniforms.uEnergy.value = sig.energy;
    material.uniforms.uColor.value.copy(sig.colorRim).lerp(c('#ffffff'), 0.25);
    if (pointsRef.current) {
      pointsRef.current.rotation.y += delta * 0.045 * (0.5 + sig.energy);
    }
  });

  return (
    <points ref={pointsRef} geometry={geometry} material={material} frustumCulled={false} />
  );
}

// ── Voice Halo & Gravitational Lensing Shell ─────────────────────────────
// A spherical fresnel shell wrapping the Sovereign Core — the glow now
// lives on the whole sphere instead of a camera-facing equator ring.
// Breathes organically with live voice audio level, IIT-Φ Integrated
// Information, and cognitive thinking envelope with caustic shimmer.

export function VoiceHalo({ live }: { live: React.MutableRefObject<LiveSignal> }) {
  const meshRef = useRef<THREE.Mesh>(null);
  const material = useMemo(
    () =>
      new THREE.ShaderMaterial({
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        side: THREE.FrontSide,
        uniforms: {
          uLevel: { value: 0 },
          uPhi: { value: 0 },
          uThink: { value: 0 },
          uColor: { value: c('#38d9f5') },
          uColorLens: { value: c('#c084fc') },
          uTime: { value: 0 },
        },
        vertexShader: /* glsl */ `
          varying vec3 vNormal;
          varying vec3 vViewDir;
          varying vec3 vPos;
          void main() {
            vNormal = normalize(normalMatrix * normal);
            vec4 mv = modelViewMatrix * vec4(position, 1.0);
            vViewDir = normalize(-mv.xyz);
            vPos = position;
            gl_Position = projectionMatrix * mv;
          }
        `,
        fragmentShader: /* glsl */ `
          uniform float uLevel;
          uniform float uPhi;
          uniform float uThink;
          uniform float uTime;
          uniform vec3 uColor;
          uniform vec3 uColorLens;
          varying vec3 vNormal;
          varying vec3 vViewDir;
          varying vec3 vPos;
          void main() {
            // Fresnel rim — brightest at the silhouette, wrapping the whole sphere.
            float fres = pow(1.0 - abs(dot(normalize(vNormal), normalize(vViewDir))), 2.4);
            // Faint inner sheen so the shell reads as volume, not just an edge.
            float sheen = 0.10 + 0.90 * fres;
            float pulse = 0.75 + 0.25 * sin(uTime * 4.5);
            // Caustic shimmer drifting over the shell surface.
            float wave = sin(atan(vPos.z, vPos.x) * 5.0 + asin(clamp(vPos.y, -1.0, 1.0)) * 7.0 + uTime * 2.4);
            float caustic = 0.85 + 0.15 * wave;
            float intensity = (0.04 + uLevel * 0.42 + uPhi * 0.38 + uThink * 0.30) * sheen * pulse * caustic;
            vec3 col = mix(uColor, uColorLens, clamp(uPhi * 0.75 + uThink * 0.4, 0.0, 1.0));
            gl_FragColor = vec4(col * intensity * 2.0, intensity);
          }
        `,
      }),
    []
  );

  useFrame((state, delta) => {
    const sig = live.current;
    const m = meshRef.current;
    if (!m) return;
    material.uniforms.uTime.value += delta;
    material.uniforms.uLevel.value = sig.level;
    material.uniforms.uPhi.value = sig.phiS ?? 0;
    material.uniforms.uThink.value = sig.think ?? 0;
    material.uniforms.uColor.value.copy(sig.colorRim);
    const s = 1.18 + sig.level * 0.55 + (sig.phiS ?? 0) * 0.18 + Math.sin(material.uniforms.uTime.value * 1.8) * 0.015;
    m.scale.setScalar(s);
    m.rotation.y += delta * 0.05; // slow drift so the caustic pattern evolves
  });

  return (
    <mesh ref={meshRef} material={material}>
      <sphereGeometry args={[1.02, 48, 48]} />
    </mesh>
  );
}

// ── Thought swarm (cognitive-load accretion) ─────────────────────────────
// ~900 GPU particles on tilted orbital shells. Each has a lifecycle: spawn
// at outer radius → spiral inward → absorbed by the core → respawn. The
// infall rate and brightness are driven by live.think (thinking/working),
// so the swarm visibly "thinks" only when Cortex is actually processing.

const thoughtCount = 900;

const thoughtVertex = /* glsl */ `
  attribute float aSeed;
  uniform float uTime;
  uniform float uThink;
  uniform float uPixelRatio;
  varying float vLife;   // 0 spawn → 1 absorbed
  varying float vGlow;
  void main() {
    float seed = aSeed;
    // per-particle constants derived from seed
    float orbitR   = 2.9 + seed * 2.8;                    // 2.9 .. 5.7
    float speed    = 0.10 + fract(seed * 13.7) * 0.22;    // orbit rad/s-ish
    float dir      = fract(seed * 7.31) > 0.5 ? 1.0 : -1.0;
    float incl     = (fract(seed * 17.3) - 0.5) * 1.8;    // orbit plane tilt
    float node     = fract(seed * 23.9) * 6.2831;         // ascending node
    float infall   = 0.015 + fract(seed * 5.13) * 0.05;   // base drift rate

    // lifecycle: slow ambient drift when idle, fast accretion when thinking
    float rate = infall * (0.25 + uThink * 5.5);
    float life = fract(uTime * rate + seed * 11.3);
    // ease-in spiral: slow at first, accelerates toward the core
    float r = mix(orbitR, 1.12, life * life * (3.0 - 2.0 * life));

    float ang = seed * 6.2831 * 3.0 + uTime * speed * dir * (0.5 + uThink * 1.8);
    // inclined spiral — thoughts accrete from all directions, not one disc
    float ox = cos(ang) * r;
    float oy = sin(ang) * r * sin(incl);
    float oz = sin(ang) * r * cos(incl);
    float cN = cos(node), sN = sin(node);
    vec3 pos = vec3(
      ox * cN + oz * sN,
      oy + sin(uTime * 0.7 + seed * 40.0) * 0.18,
      -ox * sN + oz * cN
    );

    vLife = life;
    vGlow = uThink * (0.25 + 0.75 * (1.0 - life)) + uThink * uThink * 0.4;

    vec4 mv = modelViewMatrix * vec4(pos, 1.0);
    gl_Position = projectionMatrix * mv;
    float size = (0.5 + fract(seed * 9.7) * 1.1) * (0.6 + life * 1.6);
    gl_PointSize = size * uPixelRatio * (46.0 / -mv.z);
  }
`;

const thoughtFragment = /* glsl */ `
  uniform vec3 uColor;
  varying float vLife;
  varying float vGlow;
  void main() {
    vec2 uv = gl_PointCoord - 0.5;
    float d = length(uv);
    float a = smoothstep(0.5, 0.08, d) * vGlow;
    // hotter (whiter) as particles near absorption
    vec3 col = mix(uColor, vec3(1.0), vLife * vLife * 0.8);
    gl_FragColor = vec4(col * a * 1.8, a);
  }
`;

export function ThoughtSwarm({ live }: { live: React.MutableRefObject<LiveSignal> }) {
  const material = useMemo(() => {
    const seeds = new Float32Array(thoughtCount);
    for (let i = 0; i < thoughtCount; i++) seeds[i] = Math.random();
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(thoughtCount * 3), 3));
    geo.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 1));
    return {
      geo,
      mat: new THREE.ShaderMaterial({
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        uniforms: {
          uTime: { value: 0 },
          uThink: { value: 0 },
          uPixelRatio: { value: Math.min(window.devicePixelRatio, 2) },
          uColor: { value: c('#a78bfa') },
        },
        vertexShader: thoughtVertex,
        fragmentShader: thoughtFragment,
      }),
    };
  }, []);

  useFrame((state, delta) => {
    const sig = live.current;
    material.mat.uniforms.uTime.value += delta;
    material.mat.uniforms.uPixelRatio.value = state.viewport.dpr;
    material.mat.uniforms.uThink.value = sig.think;
    material.mat.uniforms.uColor.value.copy(sig.colorRim).lerp(c('#ffffff'), 0.25);
  });

  return <points geometry={material.geo} material={material.mat} frustumCulled={false} />;
}

// ── Kinetic mote field — GPU-side physics: scatter, damped oscillation, snap-back ──
// ~1400 motes on eccentric shells. Position is fully analytic in the vertex
// shader: a slow differential orbit plus a damped-harmonic impulse response
// injected by fx.shocks (clicks, state transitions, agent deliveries). No CPU
// particle state — closed-form "physics", so 60fps costs nothing.

const kineticCount = 1400;

const kineticVertex = /* glsl */ `
  attribute float aSeed;
  uniform float uTime;
  uniform float uPixelRatio;
  uniform float uImpulseAge;   // seconds since last shock; <0 = idle
  uniform float uImpulseAmp;
  varying float vGlow;
  varying float vHit;

  float khash(float n) { return fract(sin(n) * 43758.5453); }

  void main() {
    float seed = aSeed;
    // base orbit: eccentric shell, differential rotation, gentle vertical bob
    float rad = 2.35 + khash(seed * 7.13) * 2.9;
    float incl = (khash(seed * 3.71) - 0.5) * 2.4;
    float node = khash(seed * 7.77) * 6.2831;
    float speed = (0.05 + khash(seed * 9.31) * 0.16) * (khash(seed * 5.77) > 0.5 ? 1.0 : -1.0);
    float ang = seed * 6.2831 * 2.0 + uTime * speed;
    // inclined orbit plane, yawed by node — motes fill the volume, not a ring
    float ecc = 0.75 + khash(seed * 11.3) * 0.3;
    float ox = cos(ang) * rad;
    float oy = sin(ang) * rad * sin(incl);
    float oz = sin(ang) * rad * cos(incl) * ecc;
    float cN = cos(node), sN = sin(node);
    vec3 base = vec3(
      ox * cN + oz * sN,
      oy + sin(uTime * 0.4 + seed * 40.0) * 0.12,
      -ox * sN + oz * cN
    );

    // impulse response: damped harmonic scatter along a per-particle axis,
    // biased outward from the core, plus a tangential swirl component
    vec3 offset = vec3(0.0);
    float hit = 0.0;
    if (uImpulseAge >= 0.0 && uImpulseAge < 3.0) {
      float age = uImpulseAge;
      vec3 radial = normalize(base + vec3(0.0001));
      vec3 dir = normalize(vec3(
        khash(seed * 13.1) - 0.5,
        (khash(seed * 17.3) - 0.5) * 0.8,
        khash(seed * 19.7) - 0.5
      ) + radial * 0.9);
      vec3 swirl = normalize(cross(dir, vec3(0.0, 1.0, 0.0)) + vec3(0.001));
      float omega = 5.0 + khash(seed * 23.9) * 6.0;
      float phase = khash(seed * 29.3) * 6.2831;
      float env = exp(-age * 2.1) * sin(age * omega + phase);
      float amp = uImpulseAmp * (0.5 + khash(seed * 31.1) * 0.9);
      offset = dir * env * amp + swirl * env * amp * 0.45;
      hit = exp(-age * 2.6) * (0.6 + 0.4 * sin(age * omega + phase));
    }

    vec3 pos = base + offset;
    vec4 mv = modelViewMatrix * vec4(pos, 1.0);
    gl_Position = projectionMatrix * mv;
    float size = (0.9 + khash(seed * 37.7) * 1.8) * (1.0 + max(hit, 0.0) * 1.6);
    gl_PointSize = size * uPixelRatio * (52.0 / -mv.z);
    vGlow = 0.35 + 0.65 * khash(seed * 41.9);
    vHit = hit;
  }
`;

const kineticFragment = /* glsl */ `
  uniform vec3 uColor;
  varying float vGlow;
  varying float vHit;
  void main() {
    vec2 uv = gl_PointCoord - 0.5;
    float d = length(uv);
    float hit = max(vHit, 0.0);
    float a = smoothstep(0.5, 0.05, d) * vGlow * (0.28 + hit * 0.95);
    vec3 col = mix(uColor, vec3(1.0), clamp(hit * 0.7, 0.0, 1.0));
    gl_FragColor = vec4(col * a * 1.6, a);
  }
`;

export function KineticMotes({
  live,
  fx,
  count = 400,
}: {
  live: React.MutableRefObject<LiveSignal>;
  fx: React.MutableRefObject<{ shocks: Shock[] }>;
  count?: number;
}) {
  const material = useMemo(() => {
    const seeds = new Float32Array(count);
    for (let i = 0; i < count; i++) seeds[i] = Math.random();
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(count * 3), 3));
    geo.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 1));
    return {
      geo,
      mat: new THREE.ShaderMaterial({
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        uniforms: {
          uTime: { value: 0 },
          uPixelRatio: { value: Math.min(window.devicePixelRatio, 2) },
          uImpulseAge: { value: -1 },
          uImpulseAmp: { value: 0 },
          uColor: { value: c('#67e8f9') },
        },
        vertexShader: kineticVertex,
        fragmentShader: kineticFragment,
      }),
    };
  }, [count]);

  const lastShockT = useRef(-1);

  useFrame((state, delta) => {
    const sig = live.current;
    const u = material.mat.uniforms;
    u.uTime.value += delta;
    u.uPixelRatio.value = state.viewport.dpr;
    u.uColor.value.copy(sig.colorRim).lerp(c('#ffffff'), 0.2);

    // Fire the GPU impulse whenever a new shockwave is registered — clicks,
    // state transitions, wake events and agent packet landings all funnel here.
    let newest = -1;
    for (const s of fx.current.shocks) {
      if (s && s.t0 > newest) newest = s.t0;
    }
    if (newest > lastShockT.current) {
      lastShockT.current = newest;
      u.uImpulseAge.value = 0;
      u.uImpulseAmp.value = 0.8 + sig.energy * 0.7 + sig.level * 0.4;
    }
    if (u.uImpulseAge.value >= 0 && u.uImpulseAge.value < 4) {
      u.uImpulseAge.value += delta;
    }
  });

  return <points geometry={material.geo} material={material.mat} frustumCulled={false} />;
}

// ── Camera rig: intro dolly + parallax + level shake + orbit chase + chrono-dvr ───────

