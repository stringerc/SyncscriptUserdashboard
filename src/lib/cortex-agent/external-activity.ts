/**
 * External work activity — observes what the user actually worked on in
 * OTHER agent tools (Devin CLI, Antigravity, Claude Code) so Cortex's
 * goal measurement doesn't read cross-tool work as drift.
 *
 * Pattern follows the agents-bridge / HiveMind approach: coding agents
 * write session transcripts to local disk; a scanner normalizes the
 * first user request per session into a compact work signal. Read-only,
 * bounded, fail-soft — a missing directory or malformed line is skipped,
 * never fatal.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface ExternalWorkSignal {
  source: 'devin-cli' | 'antigravity' | 'claude-code';
  /** Session/transcript identifier. */
  sessionId: string;
  /** Epoch ms of the session's first activity. */
  at: number;
  /** First user request, trimmed to ~160 chars — what he set out to do. */
  title: string;
}

const MAX_SIGNALS = 40;
const TITLE_CAP = 160;

function home(...p: string[]): string {
  return path.join(os.homedir(), ...p);
}

function cleanTitle(raw: string): string {
  return String(raw || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, TITLE_CAP);
}

/** Antigravity: ~/.gemini/antigravity/brain/<uuid>/.system_generated/logs/transcript.jsonl
 *  First USER_INPUT step's <USER_REQUEST> content is the task. */
function scanAntigravity(): ExternalWorkSignal[] {
  const out: ExternalWorkSignal[] = [];
  const brain = home('.gemini', 'antigravity', 'brain');
  let dirs: fs.Dirent[] = [];
  try { dirs = fs.readdirSync(brain, { withFileTypes: true }).filter((d) => d.isDirectory()); } catch { return out; }
  const scored = dirs
    .map((d) => {
      const t = path.join(brain, d.name, '.system_generated', 'logs', 'transcript.jsonl');
      try { return { id: d.name, t, mtime: fs.statSync(t).mtimeMs }; } catch { return null; }
    })
    .filter((x): x is { id: string; t: string; mtime: number } => !!x)
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, MAX_SIGNALS);
  for (const s of scored) {
    try {
      const fd = fs.openSync(s.t, 'r');
      const buf = Buffer.alloc(256 * 1024);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      fs.closeSync(fd);
      for (const line of buf.subarray(0, n).toString('utf8').split('\n')) {
        if (!line.includes('USER_INPUT')) continue;
        try {
          const j = JSON.parse(line);
          if (j?.type !== 'USER_INPUT') continue;
          const m = String(j?.content || '').match(/<USER_REQUEST>([\s\S]*?)(<\/USER_REQUEST>|$)/);
          const title = cleanTitle(m ? m[1] : j?.content);
          if (title.length >= 8) {
            out.push({ source: 'antigravity', sessionId: s.id, at: Date.parse(j.created_at) || s.mtime, title });
          }
          break;
        } catch { /* skip malformed line */ }
      }
    } catch { /* unreadable transcript */ }
  }
  return out;
}

/** Devin CLI: ~/.local/share/devin/cli/summaries/history_*.md — session
 *  summaries already written by the CLI; first user turn is the task. */
function scanDevinCli(): ExternalWorkSignal[] {
  const out: ExternalWorkSignal[] = [];
  const dir = home('.local', 'share', 'devin', 'cli', 'summaries');
  let files: string[] = [];
  try { files = fs.readdirSync(dir).filter((f) => f.startsWith('history_') && f.endsWith('.md')); } catch { return out; }
  const scored = files
    .map((f) => {
      const p = path.join(dir, f);
      try { return { id: f.replace(/\.md$/, ''), p, mtime: fs.statSync(p).mtimeMs }; } catch { return null; }
    })
    .filter((x): x is { id: string; p: string; mtime: number } => !!x)
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, MAX_SIGNALS);
  for (const s of scored) {
    try {
      const head = fs.readFileSync(s.p, 'utf8').slice(0, 64 * 1024);
      // First real user turn — skip system/skill blocks.
      const m = head.match(/=== MESSAGE \d+ - User ===\n([\s\S]*?)(?==== MESSAGE|\n\n===|$)/);
      const title = cleanTitle(m ? m[1] : '');
      if (title.length >= 8) {
        out.push({ source: 'devin-cli', sessionId: s.id, at: s.mtime, title });
      }
    } catch { /* unreadable summary */ }
  }
  return out;
}

/** Claude Code: ~/.claude/projects/<slug>/<session>.jsonl — first user
 *  message per session file. */
function scanClaudeCode(): ExternalWorkSignal[] {
  const out: ExternalWorkSignal[] = [];
  const root = home('.claude', 'projects');
  let projects: fs.Dirent[] = [];
  try { projects = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()); } catch { return out; }
  const files: { p: string; mtime: number }[] = [];
  for (const proj of projects.slice(0, 30)) {
    const dir = path.join(root, proj.name);
    try {
      for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.jsonl'))) {
        const p = path.join(dir, f);
        try { files.push({ p, mtime: fs.statSync(p).mtimeMs }); } catch { }
      }
    } catch { }
  }
  files.sort((a, b) => b.mtime - a.mtime);
  for (const s of files.slice(0, MAX_SIGNALS)) {
    try {
      const fd = fs.openSync(s.p, 'r');
      const buf = Buffer.alloc(128 * 1024);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      fs.closeSync(fd);
      for (const line of buf.subarray(0, n).toString('utf8').split('\n')) {
        if (!line.includes('"type":"user"') && !line.includes('"type": "user"')) continue;
        try {
          const j = JSON.parse(line);
          if (j?.type !== 'user') continue;
          const c = j?.message?.content;
          const text = typeof c === 'string' ? c
            : Array.isArray(c) ? c.map((b: any) => b?.text || '').join(' ') : '';
          const title = cleanTitle(text.replace(/<[^>]+>/g, ' '));
          // Skip tool-result echoes, meta turns, and subagent system prompts.
          if (title.length >= 8 && !title.startsWith('Caveat:') && !title.startsWith('<')
            && !title.startsWith('You are Claude Code') && !title.startsWith('You are a ')) {
            out.push({ source: 'claude-code', sessionId: path.basename(s.p, '.jsonl'), at: Number(j?.timestamp ? Date.parse(j.timestamp) : s.mtime) || s.mtime, title });
          }
          break;
        } catch { }
      }
    } catch { }
  }
  return out;
}

/** Scan all local agent transcript stores. Returns signals sorted newest
 *  first, deduped by source+session. */
export function scanExternalWork(): ExternalWorkSignal[] {
  const seen = new Set<string>();
  const all = [...scanAntigravity(), ...scanDevinCli(), ...scanClaudeCode()]
    .filter((s) => {
      const k = `${s.source}:${s.sessionId}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .sort((a, b) => b.at - a.at)
    .slice(0, MAX_SIGNALS);
  return all;
}
