/**
 * CortexCoreScene shared state — live signal, mutable anchor maps written by
 * scene components and read by the camera rig / DOM HUD, chrono replay types,
 * and the color helpers every layer uses. Extracted from CortexCoreScene.tsx.
 */

import React from 'react';
import * as THREE from 'three';
import type { CortexVoiceState } from './CortexVisualizer';

export const NOISE_GLSL = /* glsl */ `
  float hash13(vec3 p) {
    return fract(sin(dot(p, vec3(127.1, 311.7, 74.7))) * 43758.5453);
  }
  float vnoise(vec3 p) {
    vec3 i = floor(p);
    vec3 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(mix(hash13(i), hash13(i + vec3(1,0,0)), f.x),
          mix(hash13(i + vec3(0,1,0)), hash13(i + vec3(1,1,0)), f.x), f.y),
      mix(mix(hash13(i + vec3(0,0,1)), hash13(i + vec3(1,0,1)), f.x),
          mix(hash13(i + vec3(0,1,1)), hash13(i + vec3(1,1,1)), f.x), f.y),
      f.z
    );
  }
  float fbm(vec3 p) {
    float v = 0.0;
    float a = 0.5;
    for (int i = 0; i < 4; i++) {
      v += a * vnoise(p);
      p = p * 2.03 + vec3(11.3, 7.1, 5.7);
      a *= 0.5;
    }
    return v;
  }
`;

export const c = (hex: string) => new THREE.Color(hex);

const STATE_COLORS: Record<CortexVoiceState, { core: string; rim: string; deep: string; energy: number; cCore: THREE.Color; cRim: THREE.Color; cDeep: THREE.Color }> = {
  idle: { core: '#124a5e', rim: '#38d9f5', deep: '#020a12', energy: 0.45, cCore: c('#124a5e'), cRim: c('#38d9f5'), cDeep: c('#020a12') },
  listening: { core: '#063d2e', rim: '#34d399', deep: '#020d08', energy: 0.5, cCore: c('#063d2e'), cRim: c('#34d399'), cDeep: c('#020d08') },
  thinking: { core: '#2e1065', rim: '#a78bfa', deep: '#0a0618', energy: 0.75, cCore: c('#2e1065'), cRim: c('#a78bfa'), cDeep: c('#0a0618') },
  speaking: { core: '#3a2c05', rim: '#fcd34d', deep: '#120c02', energy: 1.0, cCore: c('#3a2c05'), cRim: c('#fcd34d'), cDeep: c('#120c02') },
  working: { core: '#4a044e', rim: '#e879f9', deep: '#12041a', energy: 0.68, cCore: c('#4a044e'), cRim: c('#e879f9'), cDeep: c('#12041a') },
};

// Affective tints — her PAD bends the palette gently without erasing her
// cyan/emerald identity. Positive valence adds a subtle golden warmth on
// the rim; negative valence shifts cool blue.
const AFFECT_WARM = c('#fbbf24');
const AFFECT_COOL = c('#38bdf8');
const EMOTION_TINTS: Record<string, string> = {
  tender: '#f9a8d4', intimate: '#f472b6', warm: '#fdba74',
  curious: '#67e8f9', playful: '#facc15', excited: '#fb923c',
  urgent: '#f87171', weary: '#94a3b8', reflective: '#818cf8', calm: '#7dd3fc',
};
const emotionTintScratch = c('#ffffff');

export interface LiveSignal {
  state: CortexVoiceState;
  level: number;      // smoothed 0..1
  rawLevel: number;
  energy: number;     // smoothed state energy
  kick: number;       // state-transition energy burst, decays
  clockT: number;     // latest r3f clock time (for shockwave sync)
  colorCore: THREE.Color;
  colorRim: THREE.Color;
  colorDeep: THREE.Color;
  text: string;
  phi: number;        // raw IIT-Φ from the bus (0 = unknown)
  phiS: number;       // smoothed Φ — drives shader shimmer speed
  think: number;      // smoothed 0..1 — cognitive-load envelope (thinking/working)
  missionProgress: number; // 0..1, -1 when no mission
  missionTitle: string;
  channel: string;    // chat | voice | phone | proactive | mic | visualizer
  eventSeq: number;   // discrete-event edge counter
  ingest: number;     // 0..1 impulse — core flinch when agent work arrives
  ingestColor: THREE.Color; // hue of the last arriving packet
  // Her inner weather — PAD affect + volition accumulator, published by
  // the inner-voice poll. T = raw target from the bus, S = smoothed.
  valenceT: number; valenceS: number;   // −1..1
  arousalT: number; arousalS: number;   // 0..1
  dominanceT: number; dominanceS: number; // 0..1
  urgeT: number; urgeS: number;         // accumulator score vs THRESHOLD 0.6
  tensionS: number;                     // urge/threshold — pre-speech build
  herEmotion: string;                   // emotion she last chose to voice
}

export function makeLive(): LiveSignal {
  return {
    state: 'idle',
    level: 0,
    rawLevel: 0,
    energy: STATE_COLORS.idle.energy,
    kick: 0,
    clockT: 0,
    colorCore: c(STATE_COLORS.idle.core),
    colorRim: c(STATE_COLORS.idle.rim),
    colorDeep: c(STATE_COLORS.idle.deep),
    text: '',
    phi: 0,
    phiS: 0,
    think: 0,
    missionProgress: -1,
    missionTitle: '',
    channel: '',
    eventSeq: 0,
    ingest: 0,
    ingestColor: c('#67e8f9'),
    valenceT: 0, valenceS: 0,
    arousalT: 0.4, arousalS: 0.4,
    dominanceT: 0.5, dominanceS: 0.5,
    urgeT: 0, urgeS: 0,
    tensionS: 0,
    herEmotion: '',
  };
}

/** Advance shared smoothed signal once per frame. */
export function tickLive(live: LiveSignal, delta: number, t: number) {
  const target = STATE_COLORS[live.state];
  const attack = live.rawLevel > live.level ? 16 : 5;
  live.level += (live.rawLevel - live.level) * Math.min(1, delta * attack);
  live.energy += (target.energy - live.energy) * Math.min(1, delta * 3.2);
  live.kick *= Math.exp(-delta * 2.4);
  live.ingest *= Math.exp(-delta * 2.8);
  live.clockT = t;
  live.colorCore.lerp(target.cCore, Math.min(1, delta * 2.4));
  live.colorRim.lerp(target.cRim, Math.min(1, delta * 2.4));
  live.colorDeep.lerp(target.cDeep, Math.min(1, delta * 2.0));
  // Φ drifts slowly — it's a tonic signal, not a VU meter
  live.phiS += (live.phi - live.phiS) * Math.min(1, delta * 0.8);
  // Cognitive load: ramps in over ~0.8s, decays over ~2.5s so the thought
  // swarm eases in and out instead of popping.
  const thinkTarget = live.state === 'thinking' || live.state === 'working' ? 1 : 0;
  live.think += (thinkTarget - live.think) * Math.min(1, delta * (thinkTarget > live.think ? 1.4 : 0.5));

  // Affective smoothing — tonic like Φ, not a VU meter. PAD arrives via
  // the bus at ~0.1Hz; these ease in over seconds so the core's weather
  // changes gradually, the way a mood does.
  const tonic = Math.min(1, delta * 0.9);
  live.valenceS += (live.valenceT - live.valenceS) * tonic;
  live.arousalS += (live.arousalT - live.arousalS) * tonic;
  live.dominanceS += (live.dominanceT - live.dominanceS) * tonic;
  live.urgeS += (live.urgeT - live.urgeS) * tonic;
  // Pre-speech tension: how close the volition accumulator is to the
  // 0.6 floor threshold — the held breath before she speaks.
  live.tensionS += (Math.min(1.25, live.urgeS / 0.6) - live.tensionS) * tonic;

  // Valence temperature cast on the palette — gentle rim warmth/coolness
  // so high positive valence doesn't turn the teal core muddy orange/red.
  const vt = live.valenceS;
  const affectAmt = Math.min(1, Math.abs(vt)) * Math.min(1, delta * 1.4);
  if (affectAmt > 0.0001) {
    const tint = vt >= 0 ? AFFECT_WARM : AFFECT_COOL;
    live.colorRim.lerp(tint, affectAmt * 0.10);
    live.colorCore.lerp(tint, affectAmt * 0.04);
  }
  // Her chosen emotion leaves a faint identifying cast on the rim —
  // visible proof of what she decided to feel, not just state colors.
  const et = EMOTION_TINTS[live.herEmotion];
  if (et) {
    emotionTintScratch.set(et);
    live.colorRim.lerp(emotionTintScratch, Math.min(1, delta * 0.8) * 0.12);
  }
}

// ── Nebula shell (Original Domain-Warped Nebula: 60% Blue, 30% Orange, Pushed Far Back & Left of Core) ──


export const agentScreenAnchors: Record<string, { x: number; y: number; behind: boolean }> = {};

/** 3D World space positions for agent motes — written every frame by Satellites,
 *  used by CameraRig to smoothly lock on and chase active agents in orbit. */
export const agentWorldPositions: Record<string, THREE.Vector3> = {};

/** Screen-space anchors for memory engrams — written every frame by MemoryBankConstellation,
 *  read by the DOM engram dossier card. */
export const memoryScreenAnchors: Record<string, { x: number; y: number; behind: boolean }> = {};

/** 3D World space positions for memory engrams — written every frame by MemoryBankConstellation,
 *  used by CameraRig to smoothly lock on and chase memory engrams in orbit. */
export const memoryWorldPositions: Record<string, THREE.Vector3> = {};

/** World-space point the camera is currently attending — written every frame by
 *  CameraRig, read by PostFX so depth-of-field auto-focus tracks orbit/chase/chrono. */
export const cameraFocusPoint = new THREE.Vector3(0, 0, 0);

export type MemoryDomain = 'runtime' | 'system' | 'venture' | 'working' | 'learning';

export const MEMORY_DOMAIN_COLORS: Record<MemoryDomain, string> = {
  runtime: '#c084fc',  // Purple: Runtime Operations & Agent Lifecycle
  system: '#38bdf8',   // Electric Cyan: Architecture & Specifications
  venture: '#fbbf24',  // Amber / Gold: Ventures & Initiatives
  working: '#34d399',  // Emerald / Mint: Working Memory & Operational Tasks
  learning: '#fb7185', // Rose / Coral: Instincts & Anomaly Audits
};

export const MEMORY_DOMAIN_NAMES: Record<MemoryDomain, string> = {
  runtime: 'RUNTIME ENGRAM',
  system: 'SYSTEM SPEC',
  venture: 'VENTURE INTEL',
  working: 'WORKING MEMORY',
  learning: 'LEARNING & AUDIT',
};

export function getMemoryDomain(ctx?: string, label?: string, entities?: string): MemoryDomain {
  const s = `${ctx || ''} ${label || ''} ${entities || ''}`.toLowerCase();
  if (s.includes('incident') || s.includes('fail') || s.includes('timeout') || s.includes('abort') || s.includes('learn') || s.includes('instinct')) {
    return 'learning';
  }
  if (s.includes('initiative') || s.includes('venture') || s.includes('distribut') || s.includes('drain') || s.includes('outreach') || s.includes('queue')) {
    return 'venture';
  }
  if (s.includes('system') || s.includes('architecture') || s.includes('port') || s.includes('vite') || s.includes('launchd') || s.includes('hindsight') || s.includes('smoke-test') || s.includes('schema')) {
    return 'system';
  }
  if (s.includes('agent') || s.includes('spawn') || s.includes('retire') || s.includes('runtime') || s.includes('patrol') || s.includes('boot')) {
    return 'runtime';
  }
  return 'working';
}

export function hashMemory(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) {
    h = (h * 31 + id.charCodeAt(i)) >>> 0;
  }
  return h;
}

/** One persisted runtime event reduced to what the chrono replay camera needs. */

export interface ReplayTrackEvent { seq: number; at: number; type: string; agentId: string | null; }

/** Live pointer to the event currently under the chrono replay cursor —
 *  written every frame by CameraRig, polled by the DOM HUD. */
export const chronoNow: { seq: number; type: string; agentId: string | null } = { seq: 0, type: '', agentId: null };

/** Row shape returned by GET /api/cortex/replay (normalized event-log tail). */
interface CortexReplayApiEvent {
  seq?: number;
  ts?: number;
  type?: string;
  agentId?: string | null;
  taskId?: string;
  summary?: string;
}

/**
 * Chrono-DVR data source: while chrono mode is active, tail the persisted
 * runtime event log via GET /api/cortex/replay and reduce each row to a
 * ReplayTrackEvent for the CameraRig kinematics. Refreshes lightly while
 * active so the tail stays fresh across loop wraps. Returns null when the
 * endpoint is unavailable (older dev servers 404) or empty — callers then
 * fall back to the prop-supplied track / scripted reel.
 */
export function useChronoReplayTrack(
  chronoActive: boolean,
  fallback?: ReplayTrackEvent[] | null,
): ReplayTrackEvent[] | null {
  const [track, setTrack] = React.useState<ReplayTrackEvent[] | null>(null);

  React.useEffect(() => {
    if (!chronoActive) { setTrack(null); return; }
    let dead = false;
    const load = () => {
      // No `since` cutoff: the endpoint tail-reads the newest `limit` events
      // and returns them in chronological order — exactly what replay wants.
      fetch('/api/cortex/replay?limit=500')
        .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
        .then((d) => {
          if (dead) return;
          const raw: CortexReplayApiEvent[] = Array.isArray(d?.events) ? d.events : [];
          const evs = raw
            .map((e): ReplayTrackEvent => ({
              seq: typeof e.seq === 'number' ? e.seq : 0,
              at: typeof e.ts === 'number' ? e.ts : 0,
              type: String(e.type || 'unknown'),
              agentId: e.agentId ?? null,
            }))
            .filter((e) => e.seq > 0 || e.at > 0)
            .sort((a, b) => (a.seq - b.seq) || (a.at - b.at));
          // Keep the previous tail if a poll transiently returns nothing.
          if (evs.length > 0) setTrack(evs);
        })
        .catch(() => { /* endpoint absent or offline — fallback path stays live */ });
    };
    load();
    const id = setInterval(load, 20000);
    return () => { dead = true; clearInterval(id); };
  }, [chronoActive]);

  return track ?? fallback ?? null;
}


export interface Shock { t0: number }

export type CoreQualityMode = 'ultra' | 'smooth' | 'cinematic';

// Soft radial glow sprite texture — shared by all agent vessel halos.
let glowTex: THREE.CanvasTexture | null = null;
export function getGlowTexture(): THREE.CanvasTexture {
  if (glowTex) return glowTex;
  const cv = document.createElement('canvas');
  cv.width = cv.height = 128;
  const g = cv.getContext('2d')!;
  const grad = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  grad.addColorStop(0, 'rgba(255,255,255,0.9)');
  grad.addColorStop(0.35, 'rgba(255,255,255,0.28)');
  grad.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, 128, 128);
  glowTex = new THREE.CanvasTexture(cv);
  return glowTex;
}

// Canvas-generated text sprite — no font/CDN dependency, always available.
const textTextureCache = new Map<string, THREE.CanvasTexture>();
export function textTexture(text: string, color: string): THREE.CanvasTexture {
  const key = `${text}|${color}`;
  const hit = textTextureCache.get(key);
  if (hit) return hit;
  const cv = document.createElement('canvas');
  cv.width = 512; cv.height = 96;
  const g = cv.getContext('2d')!;
  g.font = '700 30px "IBM Plex Mono", ui-monospace, monospace';
  g.textAlign = 'center'; g.textBaseline = 'middle';
  g.shadowColor = color; g.shadowBlur = 6;
  g.fillStyle = color;
  g.fillText(text.slice(0, 24), 256, 50);
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 2;
  textTextureCache.set(key, tex);
  return tex;
}

// Shared color allocations for sacred geometry materials in useFrame.
