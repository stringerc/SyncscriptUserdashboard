/**
 * Sandbox executor — real fs + real shell, confined to a mkdtemp workspace.
 * No mocks: read_file/write_file/list_files hit the filesystem; run_command
 * executes via /bin/sh with cwd=workspace and a scrubbed env (no secrets).
 */
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import type { Sandbox } from './harness';
import { SANDBOX_TOOLS } from './harness';

const SAFE_ENV = {
  PATH: process.env.PATH || '/usr/bin:/bin',
  HOME: tmpdir(),
  LANG: 'en_US.UTF-8',
};

function resolveInWorkspace(root: string, p: string): string {
  const abs = resolve(root, String(p || '.'));
  if (abs !== root && !abs.startsWith(root + sep)) {
    throw new Error(`path escapes workspace: ${p}`);
  }
  return abs;
}

export async function createSandbox(seedFiles: Record<string, string> = {}): Promise<Sandbox> {
  const root = await mkdtemp(join(tmpdir(), 'traj-eval-'));
  const files = new Map<string, string>();
  const commands = new Map<string, string>();

  for (const [p, content] of Object.entries(seedFiles)) {
    const abs = resolveInWorkspace(root, p);
    await mkdir(join(abs, '..'), { recursive: true }).catch(() => {});
    await writeFile(abs, content);
    files.set(p, content);
  }

  const syncFile = async (rel: string) => {
    try {
      const abs = resolveInWorkspace(root, rel);
      const st = await stat(abs);
      if (st.isFile()) files.set(rel, await readFile(abs, 'utf8'));
    } catch { /* deleted or dir */ }
  };

  const executeTool = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
    try {
      switch (name) {
        case 'read_file': {
          const abs = resolveInWorkspace(root, String(args.path));
          const content = await readFile(abs, 'utf8');
          return { ok: true, path: args.path, content: content.slice(0, 20000) };
        }
        case 'write_file': {
          const rel = String(args.path);
          const abs = resolveInWorkspace(root, rel);
          await mkdir(join(abs, '..'), { recursive: true });
          await writeFile(abs, String(args.content ?? ''));
          files.set(rel, String(args.content ?? ''));
          return { ok: true, path: rel };
        }
        case 'list_files': {
          const out: string[] = [];
          const walk = async (dir: string, prefix: string) => {
            for (const e of await readdir(dir, { withFileTypes: true })) {
              const rel = prefix ? `${prefix}/${e.name}` : e.name;
              if (e.isDirectory()) await walk(join(dir, e.name), rel);
              else { out.push(rel); await syncFile(rel); }
            }
          };
          await walk(root, '');
          return { ok: true, files: out.sort() };
        }
        case 'run_command': {
          const cmd = String(args.command || '');
          if (!cmd.trim()) return { ok: false, error: 'empty command' };
          const stdout = await new Promise<string>((res, rej) => {
            execFile('/bin/sh', ['-c', cmd], {
              cwd: root, env: SAFE_ENV, timeout: 15_000, maxBuffer: 1024 * 1024,
            }, (err, so, se) => {
              if (err && !so && !se) return rej(err);
              res(`${so || ''}${se ? `\n[stderr]\n${se}` : ''}`.slice(0, 20000));
            });
          });
          commands.set(cmd, stdout);
          // Re-sync workspace files after commands (agents create files via shell too)
          const walk = async (dir: string, prefix: string) => {
            for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [] as any[])) {
              const rel = prefix ? `${prefix}/${e.name}` : e.name;
              if (e.isDirectory()) await walk(join(dir, e.name), rel);
              else await syncFile(rel);
            }
          };
          await walk(root, '');
          return { ok: true, stdout };
        }
        default:
          return { ok: false, error: `unknown tool: ${name}` };
      }
    } catch (e: any) {
      return { ok: false, error: String(e?.message || e) };
    }
  };

  return {
    files, commands, executeTool, tools: SANDBOX_TOOLS,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}
