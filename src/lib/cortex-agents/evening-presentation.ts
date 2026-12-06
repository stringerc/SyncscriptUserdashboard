/**
 * evening-presentation.ts — 6:30 PM Interactive Proof-of-Work Presentation Compiler.
 *
 * When the user comes home at 6:30 PM, Cortex compiles verified evidence
 * across all local GitHub repositories, completed Daily Mission DAGs,
 * triaged email/iMessage/PDF deliverables, World Model shifts, cryptographic
 * ContextPassport chains, and pending Tier-2 approvals into:
 *   - `.cortex-runtime/presentations/YYYY-MM-DD.json` (+ `latest.json`)
 *   - `.cortex-runtime/presentations/YYYY-MM-DD.md` (+ `latest.md`)
 *   - `.cortex-runtime/presentations/YYYY-MM-DD.html` (+ `latest.html`)
 *
 * Honesty contract: every commit, task, deliverable, and file diff cited in
 * the deck is measured from real git repos and runtime logs on disk — nothing
 * is invented when counts are zero.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { readJsonlTail } from '../jsonl-tail';
import { loadDailyMission, getAutonomousShiftWindow, localDayKey, type DailyMission } from './daily-mission';
import { listPlans, type AgentPlan } from './plan';
import { listStrategyProposals, type StrategyProposal } from './strategy-proposals';
import { getPassportTelemetry } from './context-passport';
import type { TaskArchiveRecord } from './archive';
import { inspectRepoWorktree, type WorktreeStatus } from './repo-worktrees';
import { compileBragScaffold, renderBragVideo, type BragArtifacts } from './brag-presentation';

const execFileAsync = promisify(execFile);

export interface GitCommitSummary {
  hash: string;
  shortHash: string;
  author: string;
  timestamp: number;
  subject: string;
  filesChanged: number;
  insertions: number;
  deletions: number;
  files: string[];
}

export interface RepoProofOfWork {
  name: string;
  path: string;
  branch: string;
  commits: GitCommitSummary[];
  dirtyFiles: number;
  totalFilesChanged: number;
  totalInsertions: number;
  totalDeletions: number;
  worktree?: WorktreeStatus;
}

export interface DeliverableSummary {
  file: string;
  path: string;
  title: string;
  bytes: number;
  updatedAt: number;
  preview: string;
}

export interface PresentationSlide {
  id: string;
  index: number;
  kicker: string;
  title: string;
  subtitle?: string;
  highlights: string[];
  metrics?: Array<{ label: string; value: string; tone?: 'neutral' | 'positive' | 'warn' | 'accent' }>;
  repo?: RepoProofOfWork;
  deliverables?: DeliverableSummary[];
  proposals?: Array<{ id: string; title: string; agentId: string; status: string }>;
  tasks?: Array<{ id: string; agentId: string; title: string; status: string; why?: string }>;
}

export interface EveningPresentation {
  version: 1;
  dayKey: string;
  longDate: string;
  generatedAt: number;
  shiftMode: '8-18' | '24x7';
  dailyMission: DailyMission | null;
  scoreboard: {
    tasksCompleted: number;
    tasksFailed: number;
    gitCommits: number;
    filesTouched: number;
    linesAdded: number;
    linesRemoved: number;
    deliverablesCreated: number;
    subGoalsTriaged: number;
    pendingApprovals: number;
    passportsVerified: number;
  };
  repos: RepoProofOfWork[];
  deliverables: DeliverableSummary[];
  pendingProposals: Array<{ id: string; title: string; agentId: string; kind: string; status: string }>;
  slides: PresentationSlide[];
  artifacts: {
    jsonPath: string;
    mdPath: string;
    htmlPath: string;
  };
  brag?: BragArtifacts;
}

function getStateDir(): string {
  return process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime');
}

function getPresentationsDir(): string {
  return path.join(getStateDir(), 'presentations');
}

function getConfiguredRepos(override?: string[]): string[] {
  if (override && override.length) return override;
  const envRepos = (process.env.CORTEX_PRESENTATION_REPOS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (envRepos.length) return envRepos;
  return ['/Users/Apple/syncscript', '/Users/Apple/mobile-detailing'];
}

function getGitBin(): string {
  return fs.existsSync('/opt/homebrew/bin/git') ? '/opt/homebrew/bin/git' : 'git';
}

async function inspectGitRepo(repoPath: string, sinceIso: string, dayKey: string, maxCommits = 20): Promise<RepoProofOfWork | null> {
  const resolved = path.resolve(repoPath);
  if (!fs.existsSync(path.join(resolved, '.git'))) return null;
  const gitBin = getGitBin();
  const name = path.basename(resolved);

  let branch = 'main';
  try {
    const { stdout } = await execFileAsync(gitBin, ['-C', resolved, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeout: 5000 });
    branch = stdout.trim() || 'HEAD';
  } catch {}

  let dirtyFiles = 0;
  try {
    const { stdout } = await execFileAsync(gitBin, ['-C', resolved, 'status', '--short'], { timeout: 5000 });
    dirtyFiles = stdout.split('\n').filter((l) => l.trim()).length;
  } catch {}

  const commits: GitCommitSummary[] = [];
  try {
    const { stdout } = await execFileAsync(
      gitBin,
      [
        '-C',
        resolved,
        'log',
        `--since=${sinceIso}`,
        '--no-merges',
        `-n`,
        String(maxCommits),
        '--numstat',
        '--format=__COMMIT__|%H|%an|%ct|%s',
      ],
      { timeout: 10_000, maxBuffer: 4 * 1024 * 1024 },
    );

    let cur: GitCommitSummary | null = null;
    for (const line of stdout.split('\n')) {
      if (line.startsWith('__COMMIT__|')) {
        if (cur) commits.push(cur);
        const [, hash, author, tsStr, ...subjParts] = line.split('|');
        cur = {
          hash: hash || '',
          shortHash: (hash || '').slice(0, 7),
          author: author || 'unknown',
          timestamp: (Number(tsStr) || 0) * 1000,
          subject: subjParts.join('|').trim(),
          filesChanged: 0,
          insertions: 0,
          deletions: 0,
          files: [],
        };
      } else if (cur && line.trim()) {
        const m = line.match(/^(\d+|-)\t(\d+|-)\t(.+)$/);
        if (m) {
          const ins = m[1] === '-' ? 0 : Number(m[1]) || 0;
          const del = m[2] === '-' ? 0 : Number(m[2]) || 0;
          cur.filesChanged++;
          cur.insertions += ins;
          cur.deletions += del;
          if (cur.files.length < 15) cur.files.push(m[3].trim());
        }
      }
    }
    if (cur) commits.push(cur);
  } catch {}

  let worktree: WorktreeStatus | undefined;
  try {
    const wt = inspectRepoWorktree(resolved, dayKey);
    if (wt.exists) worktree = wt;
  } catch {}

  return {
    name,
    path: resolved,
    branch,
    commits,
    dirtyFiles,
    totalFilesChanged: commits.reduce((s, c) => s + c.filesChanged, 0),
    totalInsertions: commits.reduce((s, c) => s + c.insertions, 0),
    totalDeletions: commits.reduce((s, c) => s + c.deletions, 0),
    ...(worktree ? { worktree } : {}),
  };
}

function readTodayDeliverables(dayKey: string): DeliverableSummary[] {
  const dir = path.join(getStateDir(), 'deliverables');
  if (!fs.existsSync(dir)) return [];
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.md') || f.endsWith('.txt'))
      .filter((f) => f.startsWith(dayKey) || fs.statSync(path.join(dir, f)).mtimeMs >= new Date(`${dayKey}T00:00:00`).getTime())
      .map((f) => {
        const full = path.join(dir, f);
        const stat = fs.statSync(full);
        const content = fs.readFileSync(full, 'utf8');
        const heading = content.match(/^#\s+(.+)$/m)?.[1]?.trim() || f;
        return {
          file: f,
          path: full,
          title: heading,
          bytes: stat.size,
          updatedAt: stat.mtimeMs,
          preview: content.replace(/\r/g, '').split('\n').slice(0, 10).join('\n').slice(0, 600),
        };
      })
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 20);
  } catch {
    return [];
  }
}

function readTodayArchive(dayKey: string): TaskArchiveRecord[] {
  const archiveFile = path.join(getStateDir(), 'task-archive.jsonl');
  const dayStart = new Date(`${dayKey}T00:00:00`).getTime();
  const rows = readJsonlTail<TaskArchiveRecord>(archiveFile, 500);
  return rows.filter((r) => (r.finishedAt ?? r.createdAt ?? 0) >= dayStart);
}

function esc(s: string): string {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderPresentationMarkdown(pres: Omit<EveningPresentation, 'artifacts'>): string {
  const lines: string[] = [
    `# Cortex 6:30 PM Executive Presentation — ${pres.longDate}`,
    '',
    `- **Generated:** ${new Date(pres.generatedAt).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}`,
    `- **Autonomous Shift Mode:** ${pres.shiftMode}`,
    `- **Scoreboard:** ${pres.scoreboard.tasksCompleted} tasks completed · ${pres.scoreboard.gitCommits} git commit(s) across ${pres.repos.length} repo(s) · ${pres.scoreboard.deliverablesCreated} deliverable(s) · ${pres.scoreboard.pendingApprovals} pending approval(s)`,
    '',
  ];
  for (const s of pres.slides) {
    lines.push(`---`, '', `## Slide ${s.index + 1}: ${s.title}`);
    if (s.subtitle) lines.push(`_${s.subtitle}_`);
    lines.push('');
    if (s.metrics?.length) {
      lines.push(s.metrics.map((m) => `**${m.label}:** ${m.value}`).join(' · '), '');
    }
    for (const h of s.highlights) {
      lines.push(`- ${h}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

function renderPresentationHtml(pres: Omit<EveningPresentation, 'artifacts'>): string {
  const slidesHtml = pres.slides
    .map((s, idx) => {
      const metricsHtml = s.metrics?.length
        ? `<div class="metrics-grid">${s.metrics
            .map(
              (m) =>
                `<div class="metric metric-${esc(m.tone || 'neutral')}"><div class="m-val">${esc(m.value)}</div><div class="m-lbl">${esc(m.label)}</div></div>`,
            )
            .join('')}</div>`
        : '';
      const bulletsHtml = s.highlights.length
        ? `<ul class="highlights">${s.highlights.map((h) => `<li>${esc(h)}</li>`).join('')}</ul>`
        : '';
      const repoHtml = s.repo
        ? `<div class="repo-box">
            <div class="repo-meta">Branch <code>${esc(s.repo.branch)}</code> · ${s.repo.commits.length} commit(s) today · +${s.repo.totalInsertions}/-${s.repo.totalDeletions} lines · ${s.repo.dirtyFiles} dirty file(s)</div>
            ${
              s.repo.commits.length
                ? `<div class="commit-list">${s.repo.commits
                    .slice(0, 8)
                    .map(
                      (c) =>
                        `<div class="commit-row"><code>${esc(c.shortHash)}</code> <span class="c-subj">${esc(c.subject)}</span> <span class="c-stat">(${c.filesChanged}f +${c.insertions}/-${c.deletions})</span></div>`,
                    )
                    .join('')}</div>`
                : '<div class="empty-note">No new commits recorded since midnight in this repository.</div>'
            }
          </div>`
        : '';

      return `<section class="slide${idx === 0 ? ' active' : ''}" data-idx="${idx}">
        <div class="kicker">${esc(s.kicker)} · SLIDE ${idx + 1} / ${pres.slides.length}</div>
        <h2>${esc(s.title)}</h2>
        ${s.subtitle ? `<p class="subtitle">${esc(s.subtitle)}</p>` : ''}
        ${metricsHtml}
        ${bulletsHtml}
        ${repoHtml}
      </section>`;
    })
    .join('\n');

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Cortex 6:30 PM Briefing — ${esc(pres.longDate)}</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; background: #070b14; color: #e2e8f0; font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif; min-height: 100vh; display: flex; flex-direction: column; }
  header { padding: 14px 24px; border-bottom: 1px solid rgba(148,163,184,0.16); display: flex; justify-content: space-between; align-items: center; background: rgba(15,23,42,0.8); }
  header .brand { font-size: 12px; letter-spacing: 0.14em; text-transform: uppercase; color: #38bdf8; font-weight: 700; }
  header .meta { font-size: 12px; color: #94a3b8; }
  main { flex: 1; display: flex; align-items: center; justify-content: center; padding: 28px; }
  .slide { display: none; width: min(980px, 100%); background: linear-gradient(155deg, rgba(15,23,42,0.95), rgba(10,15,30,0.98)); border: 1px solid rgba(56,189,248,0.22); border-radius: 18px; padding: 36px 40px; box-shadow: 0 24px 60px rgba(0,0,0,0.55); }
  .slide.active { display: block; }
  .kicker { font-size: 11px; font-weight: 700; letter-spacing: 0.16em; text-transform: uppercase; color: #38bdf8; margin-bottom: 8px; }
  h2 { margin: 0 0 8px; font-size: 28px; line-height: 1.2; color: #f8fafc; }
  .subtitle { margin: 0 0 22px; color: #94a3b8; font-size: 15px; line-height: 1.5; }
  .metrics-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(145px, 1fr)); gap: 12px; margin-bottom: 22px; }
  .metric { background: rgba(15,23,42,0.85); border: 1px solid rgba(148,163,184,0.18); border-radius: 12px; padding: 12px 14px; }
  .metric-positive { border-color: rgba(52,211,153,0.4); }
  .metric-warn { border-color: rgba(251,191,36,0.45); }
  .metric-accent { border-color: rgba(56,189,248,0.45); }
  .m-val { font-size: 22px; font-weight: 800; color: #f8fafc; }
  .m-lbl { font-size: 11px; text-transform: uppercase; letter-spacing: 0.08em; color: #94a3b8; margin-top: 4px; }
  .highlights { margin: 0; padding-left: 20px; display: grid; gap: 10px; font-size: 15px; line-height: 1.55; color: #cbd5e1; }
  .repo-box { margin-top: 18px; background: rgba(2,6,23,0.65); border: 1px solid rgba(148,163,184,0.16); border-radius: 12px; padding: 14px 16px; }
  .repo-meta { font-size: 13px; color: #94a3b8; margin-bottom: 10px; }
  .commit-list { display: grid; gap: 6px; font-size: 13px; }
  .commit-row code { color: #38bdf8; margin-right: 6px; }
  .c-stat { color: #34d399; font-size: 12px; margin-left: 6px; }
  footer { padding: 14px 24px; border-top: 1px solid rgba(148,163,184,0.16); display: flex; justify-content: space-between; align-items: center; }
  button { background: rgba(56,189,248,0.14); color: #bae6fd; border: 1px solid rgba(56,189,248,0.35); border-radius: 8px; padding: 8px 16px; cursor: pointer; font-weight: 600; }
  button:hover { background: rgba(56,189,248,0.24); }
  .dots { display: flex; gap: 8px; }
  .dot { width: 10px; height: 10px; border-radius: 999px; background: rgba(148,163,184,0.3); cursor: pointer; }
  .dot.active { background: #38bdf8; }
  @media print { .slide { display: block !important; page-break-after: always; background: #fff; color: #0f172a; } footer { display: none; } }
</style></head><body>
<header>
  <div class="brand">Cortex 6:30 PM Proof-of-Work Briefing</div>
  <div class="meta">${esc(pres.longDate)} · ${pres.scoreboard.tasksCompleted} tasks · ${pres.scoreboard.gitCommits} commits</div>
</header>
<main>${slidesHtml}</main>
<footer>
  <button id="prev">← Previous</button>
  <div class="dots">${pres.slides.map((_, i) => `<span class="dot${i === 0 ? ' active' : ''}" data-idx="${i}"></span>`).join('')}</div>
  <button id="next">Next →</button>
</footer>
<script>
  (() => {
    const slides = Array.from(document.querySelectorAll('.slide'));
    const dots = Array.from(document.querySelectorAll('.dot'));
    let cur = 0;
    const show = (n) => {
      cur = Math.max(0, Math.min(slides.length - 1, n));
      slides.forEach((s, i) => s.classList.toggle('active', i === cur));
      dots.forEach((d, i) => d.classList.toggle('active', i === cur));
    };
    document.getElementById('prev').onclick = () => show(cur - 1);
    document.getElementById('next').onclick = () => show(cur + 1);
    dots.forEach((d) => d.onclick = () => show(Number(d.dataset.idx || 0)));
    document.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight' || e.key === ' ') { e.preventDefault(); show(cur + 1); }
      if (e.key === 'ArrowLeft') { e.preventDefault(); show(cur - 1); }
    });
  })();
</script>
</body></html>`;
}

export async function compileEveningPresentation(opts: {
  now?: number;
  dayKey?: string;
  repos?: string[];
  sinceIso?: string;
  renderVideo?: boolean;
  bragDurationSec?: number;
} = {}): Promise<EveningPresentation> {
  const now = opts.now ?? Date.now();
  const dayKey = opts.dayKey || localDayKey(now);
  const longDate = new Date(`${dayKey}T12:00:00`).toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  });
  const shift = getAutonomousShiftWindow(now);
  const dailyMission = loadDailyMission(dayKey);
  const archive = readTodayArchive(dayKey);
  const completedTasks = archive.filter((t) => t.status === 'completed');
  const failedTasks = archive.filter((t) => t.status === 'failed');
  const plans = listPlans();
  const deliverables = readTodayDeliverables(dayKey);

  let pendingProposalsRaw: StrategyProposal[] = [];
  try {
    pendingProposalsRaw = listStrategyProposals('pending' as any);
  } catch {}
  const pendingProposals = pendingProposalsRaw
    .filter((p) => p.status === 'pending')
    .slice(0, 12)
    .map((p) => ({
      id: p.id,
      title: p.title,
      agentId: p.agentId,
      kind: p.kind,
      status: p.status,
    }));

  const sinceIso = opts.sinceIso || `${dayKey}T00:00:00`;
  const repoPaths = getConfiguredRepos(opts.repos);
  const inspected = await Promise.all(repoPaths.map((p) => inspectGitRepo(p, sinceIso, dayKey)));
  const repos = inspected.filter((r): r is RepoProofOfWork => Boolean(r));

  let passportsVerified = 0;
  try {
    const tel = getPassportTelemetry();
    passportsVerified = tel.totals?.hits || tel.totals?.issued || 0;
  } catch {}

  const scoreboard = {
    tasksCompleted: completedTasks.length,
    tasksFailed: failedTasks.length,
    gitCommits: repos.reduce((s, r) => s + r.commits.length, 0),
    filesTouched: repos.reduce((s, r) => s + r.totalFilesChanged, 0),
    linesAdded: repos.reduce((s, r) => s + r.totalInsertions, 0),
    linesRemoved: repos.reduce((s, r) => s + r.totalDeletions, 0),
    deliverablesCreated: deliverables.length,
    subGoalsTriaged: dailyMission?.subGoals?.length || 0,
    pendingApprovals: pendingProposals.length,
    passportsVerified,
  };

  const slides: PresentationSlide[] = [];

  // Slide 1: Executive Overview
  slides.push({
    id: 'executive-summary',
    index: 0,
    kicker: '6:30 PM EXECUTIVE BRIEFING',
    title: dailyMission ? `Today's North-Star: ${dailyMission.dailyGoalTitle}` : `Autonomous Work Summary — ${longDate}`,
    subtitle: dailyMission?.rationale || 'Real-time proof of work compiled across GitHub repositories, agent DAG plans, and triaged inbox signals.',
    metrics: [
      { label: 'Tasks Completed', value: String(scoreboard.tasksCompleted), tone: scoreboard.tasksCompleted > 0 ? 'positive' : 'neutral' },
      { label: 'Git Commits', value: String(scoreboard.gitCommits), tone: scoreboard.gitCommits > 0 ? 'accent' : 'neutral' },
      { label: 'Deliverables', value: String(scoreboard.deliverablesCreated), tone: scoreboard.deliverablesCreated > 0 ? 'positive' : 'neutral' },
      { label: 'Pending Approvals', value: String(scoreboard.pendingApprovals), tone: scoreboard.pendingApprovals > 0 ? 'warn' : 'neutral' },
    ],
    highlights: [
      `Autonomous Shift Mode: ${shift.mode} (Phase: ${shift.phase.replace(/_/g, ' ')})`,
      `Repositories scanned: ${repos.length ? repos.map((r) => `${r.name} (${r.commits.length} commits)`).join(', ') : 'none configured'}`,
      `Triaged dynamic sub-goals today: ${scoreboard.subGoalsTriaged} · Cryptographic passports verified: ${scoreboard.passportsVerified}`,
      scoreboard.tasksFailed > 0
        ? `Honesty check: ${scoreboard.tasksFailed} task(s) failed today — inspected in archive without masking.`
        : 'Zero failed tasks recorded today.',
    ],
  });

  // Slide 2: Daily Mission DAG & Completed Fleet Work
  const primaryPlan: AgentPlan | undefined = dailyMission?.planId ? plans.find((p) => p.id === dailyMission.planId) : plans[0];
  slides.push({
    id: 'daily-dag',
    index: slides.length,
    kicker: 'DAILY GOAL & FLEET EXECUTION',
    title: primaryPlan ? `Plan Execution: ${primaryPlan.title}` : 'Daily Goal & Multi-Agent Pipeline',
    subtitle: dailyMission?.parentGoalTitle
      ? `Parent Goal: "${dailyMission.parentGoalTitle}" (${dailyMission.trackedByDrift ? 'drift-tracked' : 'untracked goal rescued'})`
      : undefined,
    metrics: [
      { label: 'Planned Steps', value: String(primaryPlan?.items.length || dailyMission?.tasks.length || 0), tone: 'accent' },
      { label: 'Completed Steps', value: String(primaryPlan ? primaryPlan.items.filter((i) => i.status === 'completed').length : 0), tone: 'positive' },
      { label: 'Running/Pending', value: String(primaryPlan ? primaryPlan.items.filter((i) => i.status === 'pending' || i.status === 'ready' || i.status === 'running').length : 0), tone: 'neutral' },
      { label: 'Sub-Goals Added', value: String(scoreboard.subGoalsTriaged), tone: scoreboard.subGoalsTriaged > 0 ? 'accent' : 'neutral' },
    ],
    highlights: (
      primaryPlan?.items.map((i) => `[${i.status.toUpperCase()}] (${i.agentId || primaryPlan.agentId}) ${i.title}${i.resultSummary ? ` — ${i.resultSummary}` : ''}`) ||
      dailyMission?.tasks.map((t) => `[${t.autonomy}] (${t.agentId}) ${t.title} — Why: ${t.why}`) ||
      completedTasks.slice(0, 6).map((t) => `[COMPLETED] (${t.agentId}) ${t.title}`)
    ).slice(0, 8),
    tasks: (primaryPlan?.items || []).map((i) => ({
      id: i.id,
      agentId: String(i.agentId || primaryPlan?.agentId || 'cortex'),
      title: i.title,
      status: i.status,
      why: i.resultSummary || i.note,
    })),
  });

  // Slide 3: Triaged Signals, Legal Motions & Deliverables Drafted
  slides.push({
    id: 'deliverables-triage',
    index: slides.length,
    kicker: 'EMAIL / SMS / PDF MOTION TRIAGE',
    title: `Drafted Deliverables & Triaged Signals (${deliverables.length})`,
    subtitle: 'All drafts are saved locally for review — external communications and filings stay behind your Tier-2 approval gate.',
    highlights: [
      ...(dailyMission?.subGoals || []).map((sg) => `Sub-Goal (${sg.source}): ${sg.title}`),
      ...deliverables.map((d) => `Deliverable "${d.title}" (${d.file}, ${d.bytes} bytes)`),
      ...(!deliverables.length && !(dailyMission?.subGoals?.length)
        ? ['No urgent external signals or legal motions required new deliverables today.']
        : []),
    ].slice(0, 8),
    deliverables,
  });

  // Slide 4..N: One Proof-of-Work Slide Per Repository
  for (const repo of repos) {
    const wtNote = repo.worktree
      ? [`Worktree branch "${repo.worktree.branch}": ${repo.worktree.aheadCommits.length} commit(s) ready, ${repo.worktree.changedFiles.length} changed file(s) isolated from main.`]
      : [];
    slides.push({
      id: `repo-${repo.name}`,
      index: slides.length,
      kicker: 'GITHUB REPOSITORY PROOF-OF-WORK',
      title: `Repository: ${repo.name}`,
      subtitle: `${repo.path} on branch "${repo.branch}"`,
      metrics: [
        { label: 'Commits Today', value: String(repo.commits.length), tone: repo.commits.length > 0 ? 'positive' : 'neutral' },
        { label: 'Files Touched', value: String(repo.totalFilesChanged), tone: 'accent' },
        { label: 'Insertions', value: `+${repo.totalInsertions}`, tone: 'positive' },
        { label: 'Worktree Commits', value: String(repo.worktree?.aheadCommits.length || 0), tone: (repo.worktree?.aheadCommits.length || 0) > 0 ? 'accent' : 'neutral' },
      ],
      highlights: [
        ...(repo.commits.length
          ? repo.commits.slice(0, 5).map((c) => `${c.shortHash} — ${c.subject} (${c.filesChanged} file(s), +${c.insertions}/-${c.deletions})`)
          : [`Zero commits pushed since ${sinceIso}; ${repo.dirtyFiles} uncommitted local change(s) currently tracked.`]),
        ...wtNote,
      ],
      repo,
    });
  }

  // Final Slide: Chief Sign-Off Queue
  slides.push({
    id: 'approvals-next',
    index: slides.length,
    kicker: 'YOUR CALL TONIGHT',
    title: `Tier-2 Approvals & Tomorrow's Overnight Queue`,
    subtitle: pendingProposals.length
      ? `${pendingProposals.length} drafted action(s) await your explicit approval before external execution.`
      : 'Approval queue is clear — Cortex can continue autonomous research overnight if 24x7 or resume at 8:00 AM.',
    highlights: pendingProposals.length
      ? pendingProposals.slice(0, 7).map((p) => `[${p.agentId}] ${p.title} (${p.kind})`)
      : ['All safe Tier-1 work completed locally without pending escalations.', 'Morning Brief + Daily Goal Compiler ready for tomorrow morning.'],
    proposals: pendingProposals,
  });

  const basePres: Omit<EveningPresentation, 'artifacts'> = {
    version: 1,
    dayKey,
    longDate,
    generatedAt: now,
    shiftMode: shift.mode,
    dailyMission,
    scoreboard,
    repos,
    deliverables,
    pendingProposals,
    slides,
  };

  const dir = getPresentationsDir();
  fs.mkdirSync(dir, { recursive: true });
  const jsonPath = path.join(dir, `${dayKey}.json`);
  const mdPath = path.join(dir, `${dayKey}.md`);
  const htmlPath = path.join(dir, `${dayKey}.html`);

  const pres: EveningPresentation = {
    ...basePres,
    artifacts: { jsonPath, mdPath, htmlPath },
  };

  try {
    pres.brag = opts.renderVideo
      ? await renderBragVideo(pres, { durationSec: opts.bragDurationSec })
      : compileBragScaffold(pres, { durationSec: opts.bragDurationSec });
  } catch (err: any) {
    try {
      const scaffold = compileBragScaffold(pres, { durationSec: opts.bragDurationSec });
      pres.brag = { ...scaffold, rendered: false, renderError: String(err?.message || err).slice(0, 200) };
    } catch {}
  }

  const markdown = renderPresentationMarkdown(basePres);
  const html = renderPresentationHtml(basePres);

  fs.writeFileSync(jsonPath, JSON.stringify(pres, null, 2));
  fs.writeFileSync(mdPath, markdown);
  fs.writeFileSync(htmlPath, html);
  fs.writeFileSync(path.join(dir, 'latest.json'), JSON.stringify(pres, null, 2));
  fs.writeFileSync(path.join(dir, 'latest.md'), markdown);
  fs.writeFileSync(path.join(dir, 'latest.html'), html);

  return pres;
}

export function loadEveningPresentation(dayKey?: string): EveningPresentation | null {
  try {
    const dir = getPresentationsDir();
    const target = dayKey ? path.join(dir, `${dayKey}.json`) : path.join(dir, 'latest.json');
    if (!fs.existsSync(target)) return null;
    return JSON.parse(fs.readFileSync(target, 'utf8')) as EveningPresentation;
  } catch {
    return null;
  }
}
