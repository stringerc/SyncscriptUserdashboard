/**
 * fleet-ledger.ts — unified cross-session changelog, task ledger, and
 * workspace artifact verifier for Cortex's own situational awareness.
 *
 * Solves the blind spot where Devin commits, Antigravity edits, builder/doc
 * task completions, Initiative Inbox approvals, and on-disk deliverables
 * live in separate files so Cortex sees only fragments.
 *
 * Pure deterministic local inspection (bounded git + fs + tail-read on
 * task-archive.jsonl); sub-100ms, zero LLM calls.
 */
import fs from 'node:fs';
import path from 'node:path';
import childProcess from 'node:child_process';
import { listProposals, type LedgerProposal } from '../cortex-initiative-ledger';
import { evaluateRuleFreshness } from './opportunity-sensor';
import { getWishlistSummary, type WishlistSummary } from './wishlist-ledger';

const IS_NODE = typeof process !== 'undefined' && !!process?.versions?.node;
const runtimeDir = (): string =>
  IS_NODE
    ? (process.env.CORTEX_AGENTS_STATE_DIR || path.resolve(process.cwd(), '.cortex-runtime'))
    : '.cortex-runtime';

export interface CommitLedgerEntry {
  hash: string;
  author: string;
  authorTag: 'devin' | 'local';
  dateIso: string;
  subject: string;
}

export interface GitChangelogSummary {
  branch: string;
  dirtyFiles: number;
  stagedFiles: string[];
  unstagedFiles: string[];
  untrackedFiles: string[];
  recentCommits: CommitLedgerEntry[];
  diffStatSummary: string;
  error?: string;
}

export interface FleetTaskLedgerEntry {
  id: string;
  agentId: string;
  kind: string;
  title: string;
  status: string;
  createdAtIso: string | null;
  finishedAtIso: string | null;
  outputPath?: string;
  fileExistsOnDisk?: boolean;
  fileBytes?: number;
  fileMtimeIso?: string | null;
  verified?: boolean;
  artifactSummary?: string;
  error?: string;
}

export interface DevinSessionEntry {
  taskId?: string;
  kind?: string;
  devinId?: string;
  title: string;
  status: string;
  terminal?: string;
  url?: string;
  updatedIso: string | null;
}

export interface WorkspaceArtifactStatus {
  workspace: string;
  ruleId: string;
  title: string;
  outputPath?: string;
  exists: boolean;
  bytes: number;
  mtimeIso: string | null;
  stale: boolean;
  missingSpecs: string[];
  staleSpecs: string[];
  reviewEveryDays: number;
}

export interface FleetLedgerSnapshot {
  ts: number;
  git: GitChangelogSummary;
  recentTasks: FleetTaskLedgerEntry[];
  devinSessions: DevinSessionEntry[];
  initiatives: Pick<LedgerProposal, 'id' | 'title' | 'status' | 'acceptedVia' | 'approvedBy' | 'updatedAtMs' | 'executionResult'>[];
  workspaceArtifacts: WorkspaceArtifactStatus[];
  wishlist: WishlistSummary;
}

function safeExecGit(args: string[], timeoutMs = 4000): string {
  return childProcess.execFileSync('git', args, {
    cwd: process.cwd(),
    encoding: 'utf8',
    timeout: timeoutMs,
  });
}

/** Summarize git branch, dirty/staged/untracked files, diffstat, and recent Devin/local commits. */
export function getCrossSessionChangelog(opts?: { commitLimit?: number; fileLimit?: number }): GitChangelogSummary {
  if (!IS_NODE) {
    return { branch: 'browser', dirtyFiles: 0, stagedFiles: [], unstagedFiles: [], untrackedFiles: [], recentCommits: [], diffStatSummary: '' };
  }
  const commitLimit = Math.max(1, Math.min(opts?.commitLimit ?? 12, 30));
  const fileLimit = Math.max(5, Math.min(opts?.fileLimit ?? 25, 60));
  try {
    const statusRaw = safeExecGit(['status', '--porcelain']);
    const branch = safeExecGit(['rev-parse', '--abbrev-ref', 'HEAD'], 3000).trim();
    const lines = statusRaw.split('\n').filter((l) => l.length >= 4);
    const stagedFiles: string[] = [];
    const unstagedFiles: string[] = [];
    const untrackedFiles: string[] = [];

    for (const line of lines) {
      const idx = line[0];
      const wt = line[1];
      const file = line.slice(3).trim();
      if (idx === '?' && wt === '?') {
        if (untrackedFiles.length < fileLimit) untrackedFiles.push(file);
      } else {
        if (idx !== ' ' && idx !== '?' && stagedFiles.length < fileLimit) stagedFiles.push(file);
        if (wt !== ' ' && wt !== '?' && unstagedFiles.length < fileLimit) unstagedFiles.push(file);
      }
    }

    let diffStatSummary = '';
    try {
      const statOut = safeExecGit(['diff', '--stat', 'HEAD']).trim();
      const tail = statOut.split('\n').pop()?.trim() || '';
      diffStatSummary = tail;
    } catch { /* ignore */ }

    const logRaw = safeExecGit([
      'log',
      `-n${commitLimit}`,
      '--format=%h%x09%an%x09%aI%x09%s%x09%b%x1e',
    ]);
    const recentCommits: CommitLedgerEntry[] = logRaw
      .split('\x1e')
      .map((rec) => rec.trim())
      .filter(Boolean)
      .map((rec) => {
        const [hash = '', author = '', dateIso = '', subject = '', body = ''] = rec.split('\t');
        const isDevin = /devin/i.test(`${author}\n${subject}\n${body}`);
        return {
          hash,
          author,
          authorTag: isDevin ? 'devin' : 'local',
          dateIso,
          subject: subject.slice(0, 140),
        };
      });

    return {
      branch,
      dirtyFiles: lines.length,
      stagedFiles,
      unstagedFiles,
      untrackedFiles,
      recentCommits,
      diffStatSummary,
    };
  } catch (e: any) {
    return {
      branch: 'unknown',
      dirtyFiles: 0,
      stagedFiles: [],
      unstagedFiles: [],
      untrackedFiles: [],
      recentCommits: [],
      diffStatSummary: '',
      error: String(e?.message || e).slice(0, 140),
    };
  }
}

function readTailLines(filePath: string, maxBytes = 256 * 1024): string[] {
  if (!fs.existsSync(filePath)) return [];
  const stat = fs.statSync(filePath);
  const readSize = Math.min(stat.size, maxBytes);
  if (readSize <= 0) return [];
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(readSize);
    fs.readSync(fd, buf, 0, readSize, stat.size - readSize);
    const text = buf.toString('utf8');
    const firstNewline = stat.size > readSize ? text.indexOf('\n') : -1;
    const clean = firstNewline >= 0 ? text.slice(firstNewline + 1) : text;
    return clean.split('\n').filter((l) => l.trim().startsWith('{'));
  } finally {
    fs.closeSync(fd);
  }
}

function inspectArtifactOnDisk(outputPath?: string): { exists?: boolean; bytes?: number; mtimeIso?: string | null } {
  if (!outputPath || !path.isAbsolute(outputPath)) return {};
  try {
    const st = fs.statSync(outputPath);
    if (!st.isFile()) return { exists: false, bytes: 0, mtimeIso: null };
    return { exists: true, bytes: st.size, mtimeIso: new Date(st.mtimeMs).toISOString() };
  } catch {
    return { exists: false, bytes: 0, mtimeIso: null };
  }
}

function summarizeTaskEntry(t: any): FleetTaskLedgerEntry {
  const outputPath = typeof (t?.input?.outputPath || t?.result?.outputPath) === 'string'
    ? String(t.input?.outputPath || t.result?.outputPath)
    : (Array.isArray(t?.input?.expectedArtifacts) && typeof t.input.expectedArtifacts[0] === 'string'
      ? String(t.input.expectedArtifacts[0])
      : undefined);
  const disk = inspectArtifactOnDisk(outputPath);
  const av = t?.result?.artifactVerification;
  const avPassed = av?.verified ?? av?.passed;
  const avFailArr = Array.isArray(av?.failures) ? av.failures : (Array.isArray(av?.failed) ? av.failed : []);
  const artifactSummary = av && typeof av === 'object'
    ? `verified=${av.allVerified === true}, passed=${avPassed ?? '?'}, failed=${avFailArr.length}`
    : (t?.result?.note ? String(t.result.note).slice(0, 120) : undefined);

  return {
    id: String(t?.id || ''),
    agentId: String(t?.agentId || ''),
    kind: String(t?.kind || ''),
    title: String(t?.title || '').slice(0, 120),
    status: String(t?.status || 'unknown'),
    createdAtIso: typeof t?.createdAt === 'number' ? new Date(t.createdAt).toISOString() : null,
    finishedAtIso: typeof t?.finishedAt === 'number' ? new Date(t.finishedAt).toISOString() : null,
    ...(outputPath ? {
      outputPath,
      fileExistsOnDisk: disk.exists,
      fileBytes: disk.bytes,
      fileMtimeIso: disk.mtimeIso,
    } : {}),
    ...(typeof t?.result?.verified === 'boolean' ? { verified: t.result.verified } : {}),
    ...(artifactSummary ? { artifactSummary } : {}),
    ...(t?.error ? { error: String(t.error).slice(0, 160) } : {}),
  };
}

/** Cross-agent non-idle task ledger (states + archive + on-disk deliverable check). */
export function getCrossAgentTaskLedger(opts?: { taskLimit?: number }): {
  recentTasks: FleetTaskLedgerEntry[];
  devinSessions: DevinSessionEntry[];
} {
  if (!IS_NODE) return { recentTasks: [], devinSessions: [] };
  const taskLimit = Math.max(1, Math.min(opts?.taskLimit ?? 20, 50));
  const dir = runtimeDir();
  const byId = new Map<string, any>();

  try {
    const statePath = path.join(dir, 'agents-state.json');
    if (fs.existsSync(statePath)) {
      const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      for (const t of Array.isArray(state?.tasks) ? state.tasks : []) {
        if (t?.id) byId.set(String(t.id), t);
      }
    }
  } catch { /* ignore */ }

  try {
    const archiveLines = readTailLines(path.join(dir, 'task-archive.jsonl'));
    for (const line of archiveLines) {
      try {
        const t = JSON.parse(line);
        if (t?.id) byId.set(String(t.id), t);
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }

  const NOISE_KINDS = new Set(['idle_reflect', 'heartbeat']);
  const recentTasks = [...byId.values()]
    .filter((t) => !NOISE_KINDS.has(String(t?.kind || '')))
    .sort((a, b) => Number(b?.createdAt || 0) - Number(a?.createdAt || 0))
    .slice(0, taskLimit)
    .map(summarizeTaskEntry);

  const devinSessions: DevinSessionEntry[] = [];
  try {
    const dp = path.join(dir, 'devin-sessions.json');
    if (fs.existsSync(dp)) {
      const dj = JSON.parse(fs.readFileSync(dp, 'utf8'));
      for (const s of (Array.isArray(dj?.sessions) ? dj.sessions : []).slice(-8).reverse()) {
        devinSessions.push({
          taskId: s?.taskId,
          kind: s?.kind,
          devinId: s?.devinId,
          title: String(s?.title || '').slice(0, 100),
          status: String(s?.status || 'unknown'),
          terminal: s?.terminal,
          url: s?.url,
          updatedIso: typeof s?.updatedAt === 'number' ? new Date(s.updatedAt).toISOString() : null,
        });
      }
    }
  } catch { /* ignore */ }

  return { recentTasks, devinSessions };
}

/** Check OPPORTUNITIES.json declared artifacts across known workspace roots on disk. */
export function getWorkspaceArtifactReport(extraRoots: string[] = []): WorkspaceArtifactStatus[] {
  if (!IS_NODE) return [];
  const roots = [
    process.cwd(),
    '/Users/Apple/Legal/Custody',
    '/Users/Apple/cortex-repos',
    ...extraRoots,
  ];
  const seen = new Set<string>();
  const out: WorkspaceArtifactStatus[] = [];

  for (const r of roots) {
    const absRoot = path.resolve(r);
    if (seen.has(absRoot)) continue;
    seen.add(absRoot);
    const oppPath = path.join(absRoot, 'OPPORTUNITIES.json');
    if (!fs.existsSync(oppPath)) continue;
    try {
      const manifest = JSON.parse(fs.readFileSync(oppPath, 'utf8'));
      const rules = Array.isArray(manifest?.rules) ? manifest.rules : [];
      for (const rule of rules) {
        if (!rule?.id || !Array.isArray(rule.artifacts) || !rule.artifacts.length) continue;
        const fresh = evaluateRuleFreshness(absRoot, rule);
        const outputPath = rule.output ? path.resolve(absRoot, String(rule.output)) : undefined;
        const disk = inspectArtifactOnDisk(outputPath);
        out.push({
          workspace: absRoot,
          ruleId: String(rule.id),
          title: String(rule.title || rule.id),
          ...(outputPath ? { outputPath } : {}),
          exists: outputPath ? disk.exists === true : fresh.missing.length === 0,
          bytes: disk.bytes ?? 0,
          mtimeIso: disk.mtimeIso ?? (fresh.effectiveMtime ? new Date(fresh.effectiveMtime).toISOString() : null),
          stale: fresh.stale,
          missingSpecs: fresh.missing,
          staleSpecs: fresh.staleSpecs,
          reviewEveryDays: fresh.reviewDays,
        });
      }
    } catch { /* corrupt manifest skipped cleanly */ }
  }
  return out;
}

/** Complete cross-session snapshot across git, fleet tasks, Devin, initiatives, and custody/repo deliverables. */
export function getFleetLedgerSnapshot(opts?: {
  commitLimit?: number;
  fileLimit?: number;
  taskLimit?: number;
  initiativeLimit?: number;
}): FleetLedgerSnapshot {
  if (!IS_NODE) {
    return {
      ts: Date.now(),
      git: { branch: 'browser', dirtyFiles: 0, stagedFiles: [], unstagedFiles: [], untrackedFiles: [], recentCommits: [], diffStatSummary: '' },
      recentTasks: [],
      devinSessions: [],
      initiatives: [],
      workspaceArtifacts: [],
      wishlist: getWishlistSummary(),
    };
  }
  const git = getCrossSessionChangelog({ commitLimit: opts?.commitLimit ?? 12, fileLimit: opts?.fileLimit ?? 25 });
  const { recentTasks, devinSessions } = getCrossAgentTaskLedger({ taskLimit: opts?.taskLimit ?? 20 });
  const initiatives = listProposals({ limit: opts?.initiativeLimit ?? 12 }).map((p) => ({
    id: p.id,
    title: p.title,
    status: p.status,
    acceptedVia: p.acceptedVia,
    approvedBy: p.approvedBy,
    updatedAtMs: p.updatedAtMs,
    executionResult: p.executionResult,
  }));
  const workspaceArtifacts = getWorkspaceArtifactReport();
  const wishlist = getWishlistSummary();
  return {
    ts: Date.now(),
    git,
    recentTasks,
    devinSessions,
    initiatives,
    workspaceArtifacts,
    wishlist,
  };
}
