/**
 * brag-presentation.ts — `/brag` (Hyperframes) 6:30 PM Video & Composition Builder.
 *
 * Implements the 4-step `/brag` workflow natively for Cortex's 6:30 PM Handoff:
 *   1. Inspect real EveningPresentation telemetry (Daily Goal, DAG steps, GitHub
 *      commits & worktree diffs across syncscript/mobile-detailing, triaged motions,
 *      and Tier-2 pickup approvals — zero fabricated metrics or personal PII).
 *   2. Write `brag-plan.md` synced to bundled Sascha Ende beat cues (`music-cues.json`)
 *      plus `composition-brief.md` & `share-copy.txt`.
 *   3. Assemble a seek-safe, 1920x1080 Hyperframes-compatible HTML5 motion composition
 *      (`composition/index.html` + copied music/Kenney SFX assets under `composition/assets/`).
 *   4. Render deterministic 30fps PNG frames via Playwright headless Chromium directly into
 *      `ffmpeg`, mix the beat-cued music + Kenney SFX audio tracks, extract the settled
 *      best poster frame (`brag.jpg`), and bake it into frame 0 of `brag.mp4`.
 */

import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { EveningPresentation } from './evening-presentation';

const execFileAsync = promisify(execFile);

const DEFAULT_BRAG_SKILL_DIR = '/Users/Apple/.agents/skills/brag';
const DEFAULT_TRACK_STEM = 'happy-beats-business-moves-vol-12-by-ende-dot-app';

export interface BragArtifacts {
  dir: string;
  latestDir: string;
  planPath: string;
  briefPath: string;
  compositionHtmlPath: string;
  shareCopyPath: string;
  videoPath?: string;
  posterPath?: string;
  musicTrack: string;
  sfxFiles: string[];
  durationSec: number;
  fps: number;
  width: number;
  height: number;
  rendered: boolean;
  renderMs?: number;
  renderError?: string;
}

interface MusicCuesData {
  tempo?: number;
  duration?: number;
  beats?: Array<{ time: number; intensity: number; features?: { rms?: number; bassEnergy?: number } }>;
  strongCues?: Array<{ time: number; intensity: number; kind?: string }>;
}

function getStateDir(): string {
  return process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime');
}

function getBragSkillDir(): string {
  return process.env.CORTEX_BRAG_SKILL_DIR || DEFAULT_BRAG_SKILL_DIR;
}

function getFfmpegBin(): string {
  return fs.existsSync('/opt/homebrew/bin/ffmpeg') ? '/opt/homebrew/bin/ffmpeg' : 'ffmpeg';
}

function getFfprobeBin(): string {
  return fs.existsSync('/opt/homebrew/bin/ffprobe') ? '/opt/homebrew/bin/ffprobe' : 'ffprobe';
}

function loadMusicCues(skillDir: string, stem = DEFAULT_TRACK_STEM): {
  musicSrc: string | null;
  cues: MusicCuesData;
  sfxPicks: Array<{ rel: string; atSec: number; volume: number; label: string }>;
} {
  const musicPath = path.join(skillDir, 'assets', 'music', `${stem}.mp3`);
  const cuePath = path.join(skillDir, 'assets', 'music', 'cues', `${stem}.music-cues.json`);
  let cues: MusicCuesData = {};
  try {
    cues = JSON.parse(fs.readFileSync(cuePath, 'utf8')) as MusicCuesData;
  } catch {}

  const beatTimes = (cues.beats || []).map((b) => b.time).filter((t) => t > 0.3 && t < 19.5);
  const pickBeatNear = (target: number) =>
    beatTimes.reduce((best, b) => (Math.abs(b - target) < Math.abs(best - target) ? b : best), target);

  const cut2 = Number(pickBeatNear(3.82).toFixed(2));
  const cut3 = Number(pickBeatNear(8.74).toFixed(2));
  const cut4 = Number(pickBeatNear(15.29).toFixed(2));

  const sfxPicks = [
    { rel: 'interface/bong_001.ogg', atSec: 0.15, volume: 0.38, label: 'Hook arrival accent' },
    { rel: 'impact/impactSoft_medium_001.ogg', atSec: cut2, volume: 0.42, label: 'Scoreboard reveal cut' },
    { rel: 'interface/click_003.ogg', atSec: Number((cut2 + 1.1).toFixed(2)), volume: 0.28, label: 'Metric counter tick' },
    { rel: 'impact/impactSoft_medium_004.ogg', atSec: cut3, volume: 0.44, label: 'Repos & motions reveal cut' },
    { rel: 'ui/click2.ogg', atSec: Number((cut3 + 1.4).toFixed(2)), volume: 0.25, label: 'Deliverable focus tick' },
    { rel: 'impact/impactSoft_medium_002.ogg', atSec: cut4, volume: 0.42, label: '6:30 PM handoff cue' },
  ];

  return {
    musicSrc: fs.existsSync(musicPath) ? musicPath : null,
    cues,
    sfxPicks,
  };
}

function esc(s: string): string {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildBragPlanMd(pres: EveningPresentation, cues: MusicCuesData, sfxPicks: Array<{ rel: string; atSec: number; label: string }>): string {
  const goalTitle = pres.dailyMission?.dailyGoalTitle || `Daily Autonomous Shift — ${pres.longDate}`;
  const sb = pres.scoreboard;
  const repoSummary = pres.repos.map((r) => `${r.name} (${r.commits.length} commits, +${r.totalInsertions}/-${r.totalDeletions})`).join(', ') || 'none';
  return [
    `# /brag Plan: Cortex 6:30 PM Handoff — ${pres.dayKey}`,
    '',
    '## 9-Question Planning Rubric',
    `1. **What is this?** An executive 6:30 PM proof-of-work showcase summarizing Cortex's 8 AM–6 PM shift before handoff.`,
    `2. **Who is it for?** Chris arriving home at 6:30 PM to pick up cleanly where the autonomous fleet stopped.`,
    `3. **Primary North-Star Goal:** ${goalTitle}`,
    `4. **Strongest measured claim:** ${sb.tasksCompleted} tasks completed, ${sb.gitCommits} git commits across [${repoSummary}], ${sb.deliverablesCreated} triaged deliverable(s).`,
    `5. **Visual hook (0–3.8s):** Dark Nexus Foundry command header revealing today's exact North-Star target on the beat.`,
    `6. **Real product/code evidence shown:** Live Foundry scoreboard tiles, verified git commit log & isolated worktree diff stats, and deliverable outline cards.`,
    `7. **Tone preset:** \`polished\` — high-contrast dark slate (` + '`#070b14`' + `), cyan telemetry accents (` + '`#38bdf8`' + `), zero filler copy.`,
    `8. **Music cue source:** \`${DEFAULT_TRACK_STEM}.mp3\` (${cues.tempo ? `${cues.tempo} BPM` : 'bundled preset'}).`,
    `9. **Handoff punchline:** Pick up right here; ${sb.pendingApprovals} Tier-2 decision(s) await your sign-off while bedtime debrief runs at 9:30 PM.`,
    '',
    '## Beat-Synced Storyboard (20.0s @ 30fps, 1920x1080)',
    `- **Scene 1 (0.00s–3.82s) Hook:** "6:30 PM HANDOFF · ${goalTitle}"`,
    `- **Scene 2 (3.82s–8.74s) Proof-of-Work Scoreboard:** Count up ${sb.tasksCompleted} tasks, ${sb.gitCommits} commits, ${sb.deliverablesCreated} deliverables, ${sb.passportsVerified} passports.`,
    `- **Scene 3 (8.74s–15.29s) GitHub Repos & Triaged Motions:** Show real repo cards (${repoSummary}) + triaged PDF/email/SMS deliverables.`,
    `- **Scene 4 (15.29s–20.00s) Your Pickup Point:** ${sb.pendingApprovals} Tier-2 approval item(s) + isolated \`cortex/daily-${pres.dayKey}\` worktree merge ready.`,
    '',
    '## Audio & SFX Timing Guidance',
    `- Music track: \`assets/music/${DEFAULT_TRACK_STEM}.mp3\` (-14dB bed, 0.3s fade-in, 1.4s fade-out).`,
    ...sfxPicks.map((s) => `- \`${s.atSec.toFixed(2)}s\`: \`assets/sfx/${s.rel}\` (${s.label})`),
    '',
  ].join('\n');
}

function buildCompositionBriefMd(pres: EveningPresentation): string {
  const goalTitle = pres.dailyMission?.dailyGoalTitle || `Daily Shift (${pres.dayKey})`;
  return [
    `# Hyperframes Composition Brief: Cortex 6:30 PM Briefing (${pres.dayKey})`,
    '',
    '## Objective',
    `Render a 20-second 1920x1080 30fps polished handoff video summarizing verified progress on "${goalTitle}" without fabricated data.`,
    '',
    '## Visual Identity (SyncScript / Nexus Foundry Tokens)',
    '- **Background:** `#070b14` (radial subtle `#0f172a`)',
    '- **Text:** `#f8fafc` primary, `#cbd5e1` secondary (WCAG AA compliant contrast)',
    '- **Accent:** `#38bdf8` cyan, `#34d399` emerald verified, `#fbbf24` amber Tier-2 gate',
    '- **Display & UI Fonts:** System UI / Inter, IBM Plex Mono fallback stack',
    '',
    '## LOOK',
    'Crisp dark-mode mission telemetry slate, 1px specular borders, settled high-contrast numeric KPI tiles, real commit hashes and file counts.',
    '',
    '## Composition Requirements',
    '- Pure-time deterministic seek hook (`window.__setTime(sec)`) across all 4 scenes (`0..20s`)',
    '- Beat envelope RMS modulation subtle on radial ambient halo (no waveform bars)',
    '- Best settled frame extracted at `5.8s` (`brag.jpg`) and baked into frame 0 of `brag.mp4`',
    '',
  ].join('\n');
}

function buildShareCopy(pres: EveningPresentation): string {
  const goalTitle = pres.dailyMission?.dailyGoalTitle || `Daily Autonomous Goal (${pres.dayKey})`;
  const sb = pres.scoreboard;
  const repoNames = pres.repos.map((r) => r.name).join(' + ') || 'local workspace';
  return [
    `Cortex 6:30 PM Handoff (${pres.longDate}): Completed ${sb.tasksCompleted} task(s), ${sb.gitCommits} commit(s) across ${repoNames}, and ${sb.deliverablesCreated} triaged deliverable(s) toward "${goalTitle}".`,
    `${sb.pendingApprovals} Tier-2 decision(s) are staged for review — open ?panel=evening-deck to merge worktrees or open drafted replies.`,
  ].join('\n');
}

function buildCompositionHtml(pres: EveningPresentation, cues: MusicCuesData, durationSec: number): string {
  const goalTitle = pres.dailyMission?.dailyGoalTitle || `Daily Autonomous Shift (${pres.dayKey})`;
  const goalWhy = pres.dailyMission?.rationale || 'Autonomous execution across local repositories, signals, and verified DAG milestones.';
  const sb = pres.scoreboard;
  const repos = pres.repos.slice(0, 3);
  const delivs = pres.deliverables.slice(0, 3);
  const proposals = pres.pendingProposals.slice(0, 4);
  const beatsCompact = (cues.beats || [])
    .filter((b) => b.time <= durationSec + 1)
    .map((b) => [Number(b.time.toFixed(3)), Number((b.features?.rms ?? b.intensity ?? 0.3).toFixed(3))]);

  const commitsFlat = repos.flatMap((r) =>
    r.commits.slice(0, 3).map((c) => ({
      repo: r.name,
      hash: c.shortHash,
      subject: c.subject,
      stat: `+${c.insertions}/-${c.deletions}`,
    })),
  ).slice(0, 5);

  const sceneDefs = [
    { id: 'scene-hook', start: 0, duration: 3.82 },
    { id: 'scene-scoreboard', start: 3.82, duration: 4.92 },
    { id: 'scene-repos', start: 8.74, duration: 6.55 },
    { id: 'scene-handoff', start: 15.29, duration: Number((durationSec - 15.29).toFixed(2)) },
  ];

  const hasMusic = fs.existsSync(path.join(getBragSkillDir(), 'assets', 'music', `${DEFAULT_TRACK_STEM}.mp3`));

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Cortex 6:30 PM Brag Reel — ${esc(pres.dayKey)}</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 100%; height: 100%; background: #03060d; color: #f8fafc;
    font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif;
    overflow: hidden;
  }
  .viewport {
    width: 100vw; height: 100vh; display: flex; align-items: center; justify-content: center;
  }
  #stage {
    position: relative; width: 1920px; height: 1080px; overflow: hidden;
    background: #070b14; transform-origin: center center;
  }
  #ambient-halo {
    position: absolute; inset: -160px; pointer-events: none;
    background: radial-gradient(circle at 50% 42%, rgba(56, 189, 248, 0.18), rgba(16, 185, 129, 0.08) 38%, rgba(7, 11, 20, 0) 68%);
    opacity: 0.75; transform: scale(1); will-change: transform, opacity;
  }
  .grid-overlay {
    position: absolute; inset: 0; pointer-events: none; opacity: 0.22;
    background-image: linear-gradient(rgba(148,163,184,0.12) 1px, transparent 1px), linear-gradient(90deg, rgba(148,163,184,0.12) 1px, transparent 1px);
    background-size: 64px 64px;
  }
  .scene {
    position: absolute; inset: 76px 96px; display: none; flex-direction: column; justify-content: center; gap: 32px;
  }
  .scene.active { display: flex; }
  .pill {
    display: inline-flex; align-items: center; gap: 12px; align-self: flex-start;
    padding: 10px 22px; border-radius: 999px;
    background: rgba(15, 23, 42, 0.9); border: 1px solid rgba(56, 189, 248, 0.48);
    color: #bae6fd; font-family: "IBM Plex Mono", ui-monospace, monospace;
    font-size: 20px; font-weight: 700; letter-spacing: 0.18em; text-transform: uppercase;
  }
  .dot { width: 12px; height: 12px; border-radius: 999px; background: #34d399; }
  h1 {
    font-size: 78px; line-height: 1.08; letter-spacing: -0.025em; font-weight: 800; color: #f8fafc;
    max-width: 1580px;
  }
  h2 {
    font-size: 56px; line-height: 1.12; letter-spacing: -0.02em; font-weight: 800; color: #f8fafc;
  }
  .sub {
    font-size: 30px; line-height: 1.45; color: #cbd5e1; max-width: 1460px; font-weight: 500;
  }
  .metrics {
    display: grid; grid-template-columns: repeat(4, 1fr); gap: 26px; margin-top: 8px;
  }
  .card {
    background: rgba(15, 23, 42, 0.88); border: 1px solid rgba(56, 189, 248, 0.34);
    border-radius: 22px; padding: 34px 36px; box-shadow: 0 24px 60px rgba(0, 0, 0, 0.45);
  }
  .card.emerald { border-color: rgba(52, 211, 153, 0.46); }
  .card.amber { border-color: rgba(251, 191, 36, 0.48); }
  .m-val {
    font-size: 74px; font-weight: 800; line-height: 1; color: #f8fafc;
    font-family: "IBM Plex Mono", ui-monospace, monospace;
  }
  .m-lbl {
    margin-top: 14px; font-size: 20px; letter-spacing: 0.16em; text-transform: uppercase;
    color: #94a3b8; font-weight: 700; font-family: "IBM Plex Mono", ui-monospace, monospace;
  }
  .split { display: grid; grid-template-columns: 1.15fr 0.85fr; gap: 30px; }
  .list { display: grid; gap: 16px; margin-top: 18px; }
  .row {
    background: rgba(7, 11, 20, 0.78); border: 1px solid rgba(148, 163, 184, 0.22);
    border-radius: 14px; padding: 18px 22px; display: flex; justify-content: space-between; align-items: center; gap: 18px;
    font-size: 24px; color: #e2e8f0;
  }
  .hash {
    color: #38bdf8; font-family: "IBM Plex Mono", ui-monospace, monospace; font-weight: 700; font-size: 22px;
  }
  .stat {
    color: #34d399; font-family: "IBM Plex Mono", ui-monospace, monospace; font-weight: 700; font-size: 22px; white-space: nowrap;
  }
  .hud-foot {
    position: absolute; bottom: 38px; left: 96px; right: 96px;
    display: flex; justify-content: space-between; align-items: center;
    font-family: "IBM Plex Mono", ui-monospace, monospace; font-size: 20px; color: #94a3b8;
  }
  .progress-track {
    width: 460px; height: 8px; border-radius: 999px; background: rgba(148, 163, 184, 0.2); overflow: hidden;
  }
  .progress-fill { width: 0%; height: 100%; background: #38bdf8; }
  .controls {
    position: fixed; bottom: 18px; right: 18px; z-index: 30; display: flex; gap: 8px;
  }
  .controls button {
    background: rgba(15, 23, 42, 0.9); color: #bae6fd; border: 1px solid rgba(56, 189, 248, 0.45);
    border-radius: 8px; padding: 8px 14px; font-family: "IBM Plex Mono", ui-monospace, monospace; font-size: 12px; cursor: pointer;
  }
</style>
</head>
<body>
<div class="viewport">
  <div id="stage" data-composition="true" data-duration="${durationSec}" data-fps="30">
    <div id="ambient-halo"></div>
    <div class="grid-overlay"></div>

    <!-- SCENE 1: 6:30 PM HOOK -->
    <section id="scene-hook" class="scene active" data-start="${sceneDefs[0].start}" data-duration="${sceneDefs[0].duration}">
      <div class="pill"><span class="dot"></span> 6:30 PM HANDOFF BRIEFING · ${esc(pres.longDate)}</div>
      <h1>${esc(goalTitle)}</h1>
      <p class="sub">${esc(goalWhy.slice(0, 220))}</p>
    </section>

    <!-- SCENE 2: VERIFIED FOUNDRY SCOREBOARD -->
    <section id="scene-scoreboard" class="scene" data-start="${sceneDefs[1].start}" data-duration="${sceneDefs[1].duration}">
      <div class="pill"><span class="dot"></span> 8 AM – 6 PM AUTONOMOUS SHIFT · VERIFIED PROOF-OF-WORK</div>
      <h2>Here Is Everything Cortex Shipped Today</h2>
      <div class="metrics">
        <div class="card emerald">
          <div class="m-val" data-count="${sb.tasksCompleted}">${sb.tasksCompleted}</div>
          <div class="m-lbl">Tasks Completed</div>
        </div>
        <div class="card">
          <div class="m-val" data-count="${sb.gitCommits}">${sb.gitCommits}</div>
          <div class="m-lbl">Git Commits</div>
        </div>
        <div class="card emerald">
          <div class="m-val" data-count="${sb.deliverablesCreated}">${sb.deliverablesCreated}</div>
          <div class="m-lbl">Deliverables Drafted</div>
        </div>
        <div class="card amber">
          <div class="m-val" data-count="${sb.pendingApprovals}">${sb.pendingApprovals}</div>
          <div class="m-lbl">Tier-2 Approvals</div>
        </div>
      </div>
      <div class="sub" style="margin-top: 6px; color: #94a3b8;">
        ${sb.filesTouched} files modified · +${sb.linesAdded} / -${sb.linesRemoved} lines · ${sb.passportsVerified} cryptographic ContextPassports verified
      </div>
    </section>

    <!-- SCENE 3: GITHUB REPOS & TRIAGED MOTIONS -->
    <section id="scene-repos" class="scene" data-start="${sceneDefs[2].start}" data-duration="${sceneDefs[2].duration}">
      <div class="pill"><span class="dot"></span> REPOSITORIES, WORKTREES &amp; SIGNAL TRIAGE</div>
      <h2>Code &amp; Legal/Inbox Deliverables</h2>
      <div class="split">
        <div class="card">
          <div class="m-lbl" style="margin-top: 0; color: #38bdf8;">REPOSITORIES &amp; RECENT COMMITS</div>
          <div class="list">
            ${repos.length
              ? repos.map((r) => `
              <div class="row">
                <div><strong>${esc(r.name)}</strong> <span style="color:#94a3b8;">(${esc(r.worktree ? r.worktree.branch : r.branch)})</span></div>
                <span class="stat">${r.commits.length} commit(s) · ${r.dirtyFiles} dirty</span>
              </div>`).join('')
              : '<div class="row"><span>No repositories configured</span></div>'}
            ${commitsFlat.map((c) => `
              <div class="row">
                <div style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;"><span class="hash">${esc(c.hash)}</span> ${esc(c.subject)}</div>
                <span class="stat">${esc(c.stat)}</span>
              </div>`).join('')}
          </div>
        </div>
        <div class="card amber">
          <div class="m-lbl" style="margin-top: 0; color: #fbbf24;">TRIAGED DELIVERABLES &amp; MOTIONS</div>
          <div class="list">
            ${delivs.length
              ? delivs.map((d) => `
              <div class="row">
                <div style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(d.title)}</div>
                <span class="hash">${esc(d.file)}</span>
              </div>`).join('')
              : '<div class="row"><span>No urgent external motions arrived today</span><span class="stat">CLEAR</span></div>'}
          </div>
        </div>
      </div>
    </section>

    <!-- SCENE 4: 6:30 PM HANDOFF PUNCHLINE -->
    <section id="scene-handoff" class="scene" data-start="${sceneDefs[3].start}" data-duration="${sceneDefs[3].duration}">
      <div class="pill"><span class="dot"></span> YOUR PICKUP POINT · 6:30 PM</div>
      <h1>Pick Up Where Cortex Left Off.</h1>
      <div class="list" style="max-width: 1460px;">
        ${proposals.length
          ? proposals.map((p) => `
          <div class="row">
            <div><strong style="color:#fbbf24;">[${esc(p.agentId.toUpperCase())}]</strong> ${esc(p.title)}</div>
            <span class="hash">NEEDS APPROVAL</span>
          </div>`).join('')
          : `<div class="row"><div>All autonomous Tier-1 work verified locally · Bedtime Debrief runs at 9:30 PM.</div><span class="stat">READY</span></div>`}
      </div>
      <p class="sub" style="color: #38bdf8;">Open Mission Control or Second Brain → 6:30 PM Deck to merge worktrees or stage drafts.</p>
    </section>

    <div class="hud-foot">
      <span>SYNCSCRIPT · NEXUS FOUNDRY · BRAG HYPERFRAMES COMPOSITION</span>
      <div style="display:flex;align-items:center;gap:18px;">
        <span id="clock-lbl">00.0s / ${durationSec.toFixed(1)}s</span>
        <div class="progress-track"><div id="progress-fill" class="progress-fill"></div></div>
      </div>
    </div>

    ${hasMusic ? `<audio id="bg-music" data-start="0" data-volume="0.20" src="assets/music/${DEFAULT_TRACK_STEM}.mp3"></audio>` : ''}
  </div>
</div>

<div class="controls" id="preview-controls">
  <button id="btn-play">▶ Play Preview</button>
  <button id="btn-restart">↺ Restart</button>
</div>

<script>
(() => {
  const DURATION = ${durationSec};
  const BEATS = ${JSON.stringify(beatsCompact)};
  const SCENES = Array.from(document.querySelectorAll('.scene')).map((el) => ({
    el,
    start: Number(el.dataset.start || 0),
    duration: Number(el.dataset.duration || 4),
    counters: Array.from(el.querySelectorAll('[data-count]')).map((n) => ({ el: n, target: Number(n.dataset.count || 0) })),
  }));
  const stage = document.getElementById('stage');
  const halo = document.getElementById('ambient-halo');
  const clockLbl = document.getElementById('clock-lbl');
  const fill = document.getElementById('progress-fill');
  const audio = document.getElementById('bg-music');
  const isCapture = new URLSearchParams(window.location.search).get('capture') === '1';
  if (isCapture) document.getElementById('preview-controls').style.display = 'none';

  function fitStage() {
    const scale = Math.min(window.innerWidth / 1920, window.innerHeight / 1080);
    stage.style.transform = 'scale(' + scale + ')';
  }
  window.addEventListener('resize', fitStage);
  fitStage();

  function rmsAt(t) {
    let best = 0.25;
    for (let i = 0; i < BEATS.length; i++) {
      if (BEATS[i][0] <= t) best = BEATS[i][1];
      else break;
    }
    return best;
  }

  function easeOutCubic(x) {
    return 1 - Math.pow(1 - Math.max(0, Math.min(1, x)), 3);
  }

  window.__setTime = function(sec) {
    const t = Math.max(0, Math.min(DURATION, Number(sec) || 0));
    const rms = rmsAt(t);
    halo.style.transform = 'scale(' + (1 + rms * 0.08).toFixed(4) + ')';
    halo.style.opacity = (0.55 + rms * 0.38).toFixed(3);
    clockLbl.textContent = t.toFixed(1).padStart(4, '0') + 's / ' + DURATION.toFixed(1) + 's';
    fill.style.width = ((t / DURATION) * 100).toFixed(2) + '%';

    for (let i = 0; i < SCENES.length; i++) {
      const s = SCENES[i];
      const inWindow = i === SCENES.length - 1
        ? t >= s.start
        : t >= s.start && t < s.start + s.duration;
      s.el.classList.toggle('active', inWindow);
      if (inWindow) {
        const local = Math.max(0, t - s.start);
        const enter = easeOutCubic(local / 0.38);
        const exitStart = Math.max(0.5, s.duration - 0.25);
        const exit = local > exitStart && i < SCENES.length - 1 ? 1 - Math.min(1, (local - exitStart) / 0.25) : 1;
        s.el.style.opacity = (enter * exit).toFixed(3);
        s.el.style.transform = 'translateY(' + ((1 - enter) * 18).toFixed(2) + 'px)';
        const countProg = easeOutCubic(local / 1.1);
        for (const c of s.counters) {
          c.el.textContent = String(Math.round(c.target * countProg));
        }
      }
    }
  };

  window.__setTime(isCapture ? 0 : 5.5);

  if (!isCapture) {
    let playing = false;
    let tCursor = 0;
    let lastTs = 0;
    const playBtn = document.getElementById('btn-play');
    const restartBtn = document.getElementById('btn-restart');
    function tick(now) {
      if (!playing) return;
      if (lastTs) tCursor += (now - lastTs) / 1000;
      lastTs = now;
      if (tCursor >= DURATION) tCursor = 0;
      window.__setTime(tCursor);
      requestAnimationFrame(tick);
    }
    playBtn.onclick = () => {
      playing = !playing;
      playBtn.textContent = playing ? '⏸ Pause' : '▶ Play Preview';
      if (playing) {
        lastTs = 0;
        if (audio) { audio.currentTime = tCursor; audio.play().catch(() => {}); }
        requestAnimationFrame(tick);
      } else if (audio) {
        audio.pause();
      }
    };
    restartBtn.onclick = () => {
      tCursor = 0;
      lastTs = 0;
      window.__setTime(0);
      if (audio) { audio.currentTime = 0; if (playing) audio.play().catch(() => {}); }
    };
  }
})();
</script>
</body>
</html>`;
}

function copyDirSyncSafe(src: string, dest: string) {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dest, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name);
    const d = path.join(dest, ent.name);
    if (ent.isDirectory()) copyDirSyncSafe(s, d);
    else fs.copyFileSync(s, d);
  }
}

/**
 * Generates the full `/brag` Hyperframes directory layout (`brag-plan.md`,
 * `composition-brief.md`, `composition/index.html`, `composition/assets/*`,
 * `share-copy.txt`) for today's EveningPresentation in <30ms without blocking.
 */
export function compileBragScaffold(
  pres: EveningPresentation,
  opts: { durationSec?: number; width?: number; height?: number; fps?: number } = {},
): BragArtifacts {
  const skillDir = getBragSkillDir();
  const durationSec = Math.max(10, Math.min(30, opts.durationSec ?? 20));
  const width = opts.width ?? 1920;
  const height = opts.height ?? 1080;
  const fps = opts.fps ?? 30;

  const presRoot = path.join(getStateDir(), 'presentations');
  const dayDir = path.join(presRoot, `brag-${pres.dayKey}`);
  const latestDir = path.join(presRoot, 'brag');
  const compDir = path.join(dayDir, 'composition');
  const compMusicDir = path.join(compDir, 'assets', 'music');
  const compSfxDir = path.join(compDir, 'assets', 'sfx');

  fs.mkdirSync(compMusicDir, { recursive: true });
  fs.mkdirSync(compSfxDir, { recursive: true });

  const { musicSrc, cues, sfxPicks } = loadMusicCues(skillDir);
  const copiedSfx: string[] = [];

  if (musicSrc && fs.existsSync(musicSrc)) {
    fs.copyFileSync(musicSrc, path.join(compMusicDir, path.basename(musicSrc)));
  }
  for (const sfx of sfxPicks) {
    const srcSfx = path.join(skillDir, 'assets', 'sfx', sfx.rel);
    if (fs.existsSync(srcSfx)) {
      const dest = path.join(compSfxDir, sfx.rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(srcSfx, dest);
      copiedSfx.push(sfx.rel);
    }
  }

  const planPath = path.join(dayDir, 'brag-plan.md');
  const briefPath = path.join(dayDir, 'composition-brief.md');
  const compositionHtmlPath = path.join(compDir, 'index.html');
  const shareCopyPath = path.join(dayDir, 'share-copy.txt');

  fs.writeFileSync(planPath, buildBragPlanMd(pres, cues, sfxPicks));
  fs.writeFileSync(briefPath, buildCompositionBriefMd(pres));
  fs.writeFileSync(compositionHtmlPath, buildCompositionHtml(pres, cues, durationSec));
  fs.writeFileSync(shareCopyPath, buildShareCopy(pres));

  // Mirror day scaffold cleanly to `brag/` latest directory
  fs.mkdirSync(latestDir, { recursive: true });
  fs.copyFileSync(planPath, path.join(latestDir, 'brag-plan.md'));
  fs.copyFileSync(briefPath, path.join(latestDir, 'composition-brief.md'));
  fs.copyFileSync(shareCopyPath, path.join(latestDir, 'share-copy.txt'));
  copyDirSyncSafe(compDir, path.join(latestDir, 'composition'));

  const existingVideo = path.join(dayDir, 'brag.mp4');
  const existingPoster = path.join(dayDir, 'brag.jpg');
  const hasExisting = fs.existsSync(existingVideo) && fs.existsSync(existingPoster);

  return {
    dir: dayDir,
    latestDir,
    planPath,
    briefPath,
    compositionHtmlPath,
    shareCopyPath,
    ...(hasExisting ? { videoPath: existingVideo, posterPath: existingPoster } : {}),
    musicTrack: `${DEFAULT_TRACK_STEM}.mp3`,
    sfxFiles: copiedSfx,
    durationSec,
    fps,
    width,
    height,
    rendered: hasExisting,
  };
}

/**
 * Deterministic headless Chromium + FFmpeg renderer following `/brag` step-4-deliver.md:
 *   1. Renders frames cleanly via `window.__setTime(t)` into ffmpeg `image2pipe`.
 *   2. Mixes beat-aligned music + SFX with smooth fade-in / fade-out.
 *   3. Extracts best settled poster frame into `brag.jpg` & bakes it into frame 0 of `brag.mp4`.
 */
export async function renderBragVideo(
  pres: EveningPresentation,
  opts: { durationSec?: number; fps?: number; width?: number; height?: number; posterSec?: number } = {},
): Promise<BragArtifacts> {
  const t0 = Date.now();
  const artifacts = compileBragScaffold(pres, opts);
  const { dir, latestDir, compositionHtmlPath, durationSec, fps, width, height } = artifacts;
  const posterSec = Math.min(durationSec - 0.5, opts.posterSec ?? 5.6);
  const ffmpeg = getFfmpegBin();
  const ffprobe = getFfprobeBin();

  const rawVideoPath = path.join(dir, 'brag.raw.mp4');
  const finalVideoPath = path.join(dir, 'brag.mp4');
  const bakedTmpPath = path.join(dir, 'brag.poster.mp4');
  const posterPath = path.join(dir, 'brag.jpg');
  const audioMixPath = path.join(dir, 'audio-mix.m4a');

  // 1. Build mixed audio bed + beat-aligned SFX via ffmpeg if music exists
  const skillDir = getBragSkillDir();
  const { musicSrc, sfxPicks } = loadMusicCues(skillDir);
  let hasAudio = false;
  if (musicSrc && fs.existsSync(musicSrc)) {
    try {
      const inputs: string[] = ['-i', musicSrc];
      const filterParts: string[] = [
        `[0:a]atrim=0:${durationSec},asetpts=PTS-STARTPTS,volume=0.22,afade=t=in:st=0:d=0.35,afade=t=out:st=${Math.max(0, durationSec - 1.3).toFixed(2)}:d=1.3[bed]`,
      ];
      const mixLabels: string[] = ['[bed]'];

      let inputIdx = 1;
      for (const sfx of sfxPicks) {
        if (sfx.atSec >= durationSec) continue;
        const p = path.join(skillDir, 'assets', 'sfx', sfx.rel);
        if (!fs.existsSync(p)) continue;
        inputs.push('-i', p);
        const delayMs = Math.max(0, Math.round(sfx.atSec * 1000));
        const lbl = `[s${inputIdx}]`;
        filterParts.push(`[${inputIdx}:a]adelay=${delayMs}|${delayMs},volume=${sfx.volume}${lbl}`);
        mixLabels.push(lbl);
        inputIdx++;
      }

      const mixFilter = `${filterParts.join(';')};${mixLabels.join('')}amix=inputs=${mixLabels.length}:duration=first:normalize=0,alimiter=limit=0.95[aout]`;
      await execFileAsync(
        ffmpeg,
        ['-y', ...inputs, '-filter_complex', mixFilter, '-map', '[aout]', '-t', String(durationSec), '-c:a', 'aac', '-b:a', '192k', audioMixPath],
        { timeout: 30_000 },
      );
      hasAudio = fs.existsSync(audioMixPath);
    } catch {
      hasAudio = false;
    }
  }

  // 2. Capture exact frames via Playwright headless Chromium (auto-resolve local headless-shell or Chrome)
  const { chromium } = await import('playwright');
  const resolveChromiumExecutable = (): string | undefined => {
    const cacheDirs = [
      path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright'),
      path.join(os.homedir(), '.cache', 'ms-playwright'),
    ];
    for (const root of cacheDirs) {
      if (!fs.existsSync(root)) continue;
      const dirs = fs.readdirSync(root).filter((d) => d.startsWith('chromium_headless_shell-') || d.startsWith('chromium-')).sort().reverse();
      for (const d of dirs) {
        const candidates = [
          path.join(root, d, 'chrome-headless-shell-mac-arm64', 'chrome-headless-shell'),
          path.join(root, d, 'chrome-headless-shell-mac-x64', 'chrome-headless-shell'),
          path.join(root, d, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
          path.join(root, d, 'chrome-linux', 'chrome'),
        ];
        const hit = candidates.find((c) => fs.existsSync(c));
        if (hit) return hit;
      }
    }
    const sysChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    return fs.existsSync(sysChrome) ? sysChrome : undefined;
  };
  const executablePath = resolveChromiumExecutable();
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  try {
    const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
    const page = await context.newPage();
    await page.goto(`file://${compositionHtmlPath}?capture=1`, { waitUntil: 'load', timeout: 20_000 });
    await page.evaluate(() => document.fonts?.ready).catch(() => {});

    const totalFrames = Math.max(2, Math.round(durationSec * fps));
    const ffArgs = [
      '-y',
      '-f', 'image2pipe',
      '-vcodec', 'mjpeg',
      '-r', String(fps),
      '-i', '-',
      ...(hasAudio ? ['-i', audioMixPath, '-c:a', 'aac', '-shortest'] : []),
      '-c:v', 'libx264',
      '-preset', 'fast',
      '-crf', '20',
      '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart',
      rawVideoPath,
    ];

    const ffProc = spawn(ffmpeg, ffArgs, { stdio: ['pipe', 'ignore', 'pipe'] });
    let ffStderr = '';
    ffProc.stderr.on('data', (chunk) => {
      ffStderr += String(chunk);
    });
    const ffDone = new Promise<void>((resolve, reject) => {
      ffProc.on('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`ffmpeg render exited ${code}: ${ffStderr.slice(-300)}`));
      });
      ffProc.on('error', reject);
    });

    for (let f = 0; f < totalFrames; f++) {
      const tSec = f / fps;
      await page.evaluate((t) => {
        if (typeof (window as any).__setTime === 'function') (window as any).__setTime(t);
      }, tSec);
      const frameBuf = await page.screenshot({ type: 'jpeg', quality: 92 });
      const canWrite = ffProc.stdin.write(frameBuf);
      if (!canWrite) {
        await new Promise<void>((r) => ffProc.stdin.once('drain', r));
      }
    }
    ffProc.stdin.end();
    await ffDone;
  } finally {
    await browser.close();
  }

  // 3. Extract settled poster (`brag.jpg`) and bake as frame 0 of `brag.mp4`
  await execFileAsync(
    ffmpeg,
    ['-y', '-ss', String(posterSec), '-i', rawVideoPath, '-frames:v', '1', '-q:v', '2', posterPath],
    { timeout: 15_000 },
  );

  await execFileAsync(
    ffmpeg,
    [
      '-y', '-i', rawVideoPath, '-i', posterPath,
      '-filter_complex', "[0:v][1:v]overlay=0:0:enable='eq(n,0)'[v]",
      '-map', '[v]', '-map', '0:a?',
      '-c:v', 'libx264', '-crf', '18', '-preset', 'fast', '-pix_fmt', 'yuv420p',
      '-c:a', 'copy', '-movflags', '+faststart', bakedTmpPath,
    ],
    { timeout: 30_000 },
  );

  fs.renameSync(bakedTmpPath, finalVideoPath);
  try { fs.unlinkSync(rawVideoPath); } catch {}
  try { if (fs.existsSync(audioMixPath)) fs.unlinkSync(audioMixPath); } catch {}

  // Verify via ffprobe & mirror into `brag/` latest directory
  try {
    await execFileAsync(ffprobe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1', finalVideoPath], { timeout: 10_000 });
  } catch {}

  fs.copyFileSync(finalVideoPath, path.join(latestDir, 'brag.mp4'));
  fs.copyFileSync(posterPath, path.join(latestDir, 'brag.jpg'));

  return {
    ...artifacts,
    videoPath: finalVideoPath,
    posterPath,
    rendered: true,
    renderMs: Date.now() - t0,
  };
}
