/**
 * repo-worktrees.ts — Multi-Repo Git Worktree Isolation for Cortex Autonomous Shifts.
 *
 * When Cortex works across multiple local repositories (`/Users/Apple/syncscript`,
 * `/Users/Apple/mobile-detailing`, etc.), active user edits often sit uncommitted
 * in the main working directory. Every autonomous daily build branch runs inside an
 * isolated `.cortex-runtime/worktrees/<repo>-<dayKey>` checkout on branch
 * `cortex/daily-<dayKey>`, allowing clean commits, `git diff` previews inside the
 * 6:30 PM Presentation, and one-click safe Merge or Discard without colliding
 * with uncommitted user work.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export interface WorktreeStatus {
  repoName: string;
  repoPath: string;
  worktreePath: string;
  branch: string;
  baseBranch: string;
  exists: boolean;
  aheadCommits: Array<{ shortHash: string; subject: string }>;
  dirtyFiles: number;
  changedFiles: string[];
  diffStat: string;
  diffPreview: string;
}

function getStateDir(): string {
  return process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime');
}

function getGitBin(): string {
  return fs.existsSync('/opt/homebrew/bin/git') ? '/opt/homebrew/bin/git' : 'git';
}

function todayKey(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function worktreeBranchFor(dayKey = todayKey()): string {
  return `cortex/daily-${dayKey}`;
}

export function worktreePathFor(repoPath: string, dayKey = todayKey()): string {
  const name = path.basename(path.resolve(repoPath)).replace(/[^a-zA-Z0-9._-]+/g, '-');
  return path.join(getStateDir(), 'worktrees', `${name}-${dayKey}`);
}

function gitSync(cwd: string, args: string[], timeout = 20_000, keepLeading = false): string {
  const out = execFileSync(getGitBin(), ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout,
  });
  return keepLeading ? out.replace(/\r/g, '').trimEnd() : out.trim();
}

function detectBaseBranch(repoPath: string): string {
  try {
    const head = gitSync(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
    if (head && head !== 'HEAD' && !head.startsWith('cortex/daily-')) return head;
  } catch {}
  for (const cand of ['main', 'master']) {
    try {
      gitSync(repoPath, ['rev-parse', '--verify', cand]);
      return cand;
    } catch {}
  }
  return 'HEAD';
}

export function prepareRepoWorktree(
  repoPath: string,
  dayKey = todayKey(),
): {
  ok: boolean;
  repoName: string;
  repoPath: string;
  worktreePath: string;
  branch: string;
  baseBranch: string;
  created: boolean;
  error?: string;
} {
  const resolved = path.resolve(repoPath);
  const repoName = path.basename(resolved);
  const branch = worktreeBranchFor(dayKey);
  const wtPath = worktreePathFor(resolved, dayKey);
  const baseBranch = detectBaseBranch(resolved);

  if (!fs.existsSync(path.join(resolved, '.git'))) {
    return { ok: false, repoName, repoPath: resolved, worktreePath: wtPath, branch, baseBranch, created: false, error: 'Not a git repository' };
  }

  try {
    gitSync(resolved, ['rev-parse', '--verify', 'HEAD']);
  } catch {
    return { ok: false, repoName, repoPath: resolved, worktreePath: wtPath, branch, baseBranch, created: false, error: 'Repository has no commits yet' };
  }

  if (fs.existsSync(path.join(wtPath, '.git')) || fs.existsSync(wtPath)) {
    try {
      const curBranch = gitSync(wtPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
      if (curBranch === branch) {
        return { ok: true, repoName, repoPath: resolved, worktreePath: wtPath, branch, baseBranch, created: false };
      }
    } catch {}
  }

  try {
    fs.mkdirSync(path.dirname(wtPath), { recursive: true });
    try { gitSync(resolved, ['worktree', 'prune']); } catch {}

    let branchExists = false;
    try {
      gitSync(resolved, ['rev-parse', '--verify', branch]);
      branchExists = true;
    } catch {}

    if (branchExists) {
      gitSync(resolved, ['worktree', 'add', wtPath, branch]);
    } else {
      gitSync(resolved, ['worktree', 'add', '-b', branch, wtPath, baseBranch]);
    }
    return { ok: true, repoName, repoPath: resolved, worktreePath: wtPath, branch, baseBranch, created: true };
  } catch (err: any) {
    return {
      ok: false,
      repoName,
      repoPath: resolved,
      worktreePath: wtPath,
      branch,
      baseBranch,
      created: false,
      error: String(err?.stderr || err?.message || err).slice(0, 220),
    };
  }
}

export function inspectRepoWorktree(repoPath: string, dayKey = todayKey()): WorktreeStatus {
  const resolved = path.resolve(repoPath);
  const repoName = path.basename(resolved);
  const branch = worktreeBranchFor(dayKey);
  const wtPath = worktreePathFor(resolved, dayKey);
  const baseBranch = detectBaseBranch(resolved);

  const empty: WorktreeStatus = {
    repoName,
    repoPath: resolved,
    worktreePath: wtPath,
    branch,
    baseBranch,
    exists: false,
    aheadCommits: [],
    dirtyFiles: 0,
    changedFiles: [],
    diffStat: '',
    diffPreview: '',
  };

  if (!fs.existsSync(path.join(resolved, '.git')) || !fs.existsSync(wtPath)) {
    return empty;
  }

  let aheadCommits: Array<{ shortHash: string; subject: string }> = [];
  try {
    const logOut = gitSync(resolved, ['log', `${baseBranch}..${branch}`, '--oneline', '-n', '20']);
    aheadCommits = logOut
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const sp = line.indexOf(' ');
        return {
          shortHash: sp > 0 ? line.slice(0, sp) : line,
          subject: sp > 0 ? line.slice(sp + 1).trim() : '',
        };
      });
  } catch {}

  let dirtyFiles = 0;
  let dirtyNames: string[] = [];
  try {
    const st = gitSync(wtPath, ['status', '--short'], 20_000, true);
    const lines = st.split('\n').filter((l) => l.trim());
    dirtyFiles = lines.length;
    dirtyNames = lines.map((l) => l.slice(3).trim());
  } catch {}

  let committedNames: string[] = [];
  let diffStat = '';
  let diffPreview = '';
  try {
    const names = gitSync(resolved, ['diff', '--name-only', `${baseBranch}...${branch}`]);
    committedNames = names.split('\n').filter(Boolean);
    diffStat = gitSync(resolved, ['diff', '--stat', `${baseBranch}...${branch}`]);
    diffPreview = gitSync(resolved, ['diff', `${baseBranch}...${branch}`]).slice(0, 6000);
  } catch {}

  if (!diffStat && dirtyFiles > 0) {
    try {
      diffStat = gitSync(wtPath, ['diff', '--stat']);
      diffPreview = gitSync(wtPath, ['diff']).slice(0, 6000);
    } catch {}
  }

  return {
    repoName,
    repoPath: resolved,
    worktreePath: wtPath,
    branch,
    baseBranch,
    exists: true,
    aheadCommits,
    dirtyFiles,
    changedFiles: [...new Set([...committedNames, ...dirtyNames])].slice(0, 30),
    diffStat,
    diffPreview,
  };
}

export function mergeRepoWorktree(
  repoPath: string,
  dayKey = todayKey(),
): { ok: boolean; merged: boolean; commitsMerged: number; baseBranch: string; branch: string; message: string } {
  const status = inspectRepoWorktree(repoPath, dayKey);
  if (!status.exists) {
    return {
      ok: false,
      merged: false,
      commitsMerged: 0,
      baseBranch: status.baseBranch,
      branch: status.branch,
      message: 'No active daily worktree found for this repository.',
    };
  }

  // If the worktree still has uncommitted changes from autonomous edits, commit them on the branch first
  if (status.dirtyFiles > 0) {
    try {
      gitSync(status.worktreePath, ['add', '-A']);
      gitSync(status.worktreePath, [
        '-c', 'user.email=cortex@syncscript.local',
        '-c', 'user.name=Cortex Autonomous',
        'commit', '-m', `chore(cortex): snapshot worktree edits (${dayKey})`,
      ]);
    } catch (e: any) {
      return {
        ok: false,
        merged: false,
        commitsMerged: 0,
        baseBranch: status.baseBranch,
        branch: status.branch,
        message: `Failed committing worktree edits before merge: ${String(e?.stderr || e?.message || e).slice(0, 180)}`,
      };
    }
  }

  const refreshed = inspectRepoWorktree(repoPath, dayKey);
  if (!refreshed.aheadCommits.length) {
    return {
      ok: true,
      merged: false,
      commitsMerged: 0,
      baseBranch: refreshed.baseBranch,
      branch: refreshed.branch,
      message: 'Worktree branch has no ahead commits to merge.',
    };
  }

  // Protect main working tree: check for overlapping dirty files or staged index entries
  try {
    const porcelainLines = gitSync(status.repoPath, ['status', '--porcelain'], 20_000, true)
      .split('\n')
      .filter((l) => l.length >= 4);
    const mainDirty = porcelainLines.map((l) => l.slice(3).trim());
    const staged = porcelainLines.filter((l) => l[0] !== ' ' && l[0] !== '?').map((l) => l.slice(3).trim());
    const overlap = refreshed.changedFiles.filter((f) => mainDirty.includes(f));
    if (overlap.length > 0) {
      return {
        ok: false,
        merged: false,
        commitsMerged: 0,
        baseBranch: refreshed.baseBranch,
        branch: refreshed.branch,
        message: `Refusing merge: main checkout has uncommitted changes on shared file(s): ${overlap.join(', ')}`,
      };
    }
    if (staged.length > 0) {
      return {
        ok: false,
        merged: false,
        commitsMerged: 0,
        baseBranch: refreshed.baseBranch,
        branch: refreshed.branch,
        message: `Refusing merge while main checkout has staged index changes (${staged.slice(0, 5).join(', ')}). Commit or unstage first.`,
      };
    }
  } catch {}

  try {
    gitSync(status.repoPath, [
      '-c', 'user.email=cortex@syncscript.local',
      '-c', 'user.name=Cortex Autonomous',
      'merge', '--no-ff', status.branch,
      '-m', `Merge Cortex autonomous shift branch ${status.branch}`,
    ]);
    return {
      ok: true,
      merged: true,
      commitsMerged: refreshed.aheadCommits.length,
      baseBranch: refreshed.baseBranch,
      branch: refreshed.branch,
      message: `Merged ${refreshed.aheadCommits.length} commit(s) from ${status.branch} into ${refreshed.baseBranch}.`,
    };
  } catch (err: any) {
    try { gitSync(status.repoPath, ['merge', '--abort']); } catch {}
    return {
      ok: false,
      merged: false,
      commitsMerged: 0,
      baseBranch: refreshed.baseBranch,
      branch: refreshed.branch,
      message: `Merge conflict aborted cleanly: ${String(err?.stderr || err?.message || err).slice(0, 180)}`,
    };
  }
}

export function discardRepoWorktree(
  repoPath: string,
  dayKey = todayKey(),
): { ok: boolean; removed: boolean; branch: string; message: string } {
  const resolved = path.resolve(repoPath);
  const branch = worktreeBranchFor(dayKey);
  const wtPath = worktreePathFor(resolved, dayKey);
  let removed = false;

  try {
    if (fs.existsSync(wtPath)) {
      gitSync(resolved, ['worktree', 'remove', '--force', wtPath]);
      removed = true;
    }
    try { gitSync(resolved, ['worktree', 'prune']); } catch {}
    try { gitSync(resolved, ['branch', '-D', branch]); } catch {}
    return { ok: true, removed, branch, message: removed ? `Discarded worktree & branch ${branch}.` : `Cleaned branch ${branch}.` };
  } catch (err: any) {
    return { ok: false, removed, branch, message: String(err?.stderr || err?.message || err).slice(0, 180) };
  }
}
