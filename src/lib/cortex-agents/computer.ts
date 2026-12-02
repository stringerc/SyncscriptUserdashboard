/**
 * computer.ts — per-agent sandboxed computers (Rakazo "every bot gets a
 * computer", self-hosted edition).
 *
 * Each agent gets an isolated Docker container with its own workspace:
 *   - image: node:22-alpine (shell + node; python available via apk)
 *   - workspace bind-mounted at /workspace (persists on host)
 *   - hard caps: 512MB RAM, 0.5 CPU, no host devices, no host network
 *   - exec via `docker exec` — every command is a governed task in the
 *     archive; output is tail-truncated before it reaches the agent.
 *
 * v1 scope: exec + filesystem. No live screen/desktop stream yet — that
 * needs a VNC/noVNC layer; the isolation boundary is the same either way.
 *
 * Requires docker on the host (Oracle has it; Mac falls back honestly).
 * State: .cortex-runtime/computers/<agentId>/workspace + docker containers
 * named cortex-comp-<agentId>.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { AgentContext, WorkerHandler } from './runtime';
import { DETERMINISTIC_TASKS } from './lights';

const execFileAsync = promisify(execFile);
const STATE_DIR = process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime');
const COMPUTERS_DIR = path.join(STATE_DIR, 'computers');
const IMAGE = process.env.CORTEX_COMPUTER_IMAGE || 'node:22-alpine';
const NAME_PREFIX = 'cortex-comp-';
const MEM = '512m';
const CPUS = '0.5';
const EXEC_TIMEOUT_MS = 60_000;
const MAX_OUTPUT = 16_000;

export const COMPUTER_EXEC_KIND = 'computer_exec';

async function docker(args: string[], timeoutMs = 30_000): Promise<{ ok: boolean; out: string; err: string }> {
  try {
    const r = await execFileAsync('docker', args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 });
    return { ok: true, out: String(r.stdout || ''), err: String(r.stderr || '') };
  } catch (e: any) {
    return { ok: false, out: String(e.stdout || ''), err: String(e.stderr || e.message || '').slice(0, 400) };
  }
}

export async function dockerAvailable(): Promise<boolean> {
  const r = await docker(['version', '--format', '{{.Server.Version}}'], 8000);
  return r.ok && r.out.trim().length > 0;
}

function containerName(agentId: string): string { return `${NAME_PREFIX}${agentId}`.slice(0, 60); }
function workspaceDir(agentId: string): string { return path.join(COMPUTERS_DIR, agentId, 'workspace'); }

/** Ensure the agent's computer container exists and is running. Pulls
 *  the image on first use — honest failure if docker/registry unreachable. */
export async function ensureComputer(agentId: string): Promise<{ ok: boolean; error?: string; created?: boolean }> {
  const name = containerName(agentId);
  const inspect = await docker(['inspect', '-f', '{{.State.Running}}', name]);
  if (inspect.ok) {
    if (inspect.out.trim() === 'true') return { ok: true };
    const start = await docker(['start', name]);
    return start.ok ? { ok: true } : { ok: false, error: `container exists but won't start: ${start.err}` };
  }
  // Image present?
  const img = await docker(['image', 'inspect', IMAGE, '--format', '{{.Id}}'], 15_000);
  if (!img.ok) {
    const pull = await docker(['pull', IMAGE], 300_000);
    if (!pull.ok) return { ok: false, error: `image pull failed: ${pull.err.slice(0, 200)}` };
  }
  const ws = workspaceDir(agentId);
  fs.mkdirSync(ws, { recursive: true });
  const run = await docker([
    'run', '-d', '--name', name,
    '--memory', MEM, '--cpus', CPUS,
    '--security-opt', 'no-new-privileges',
    '--cap-drop', 'ALL',
    '--pids-limit', '128',
    '-v', `${ws}:/workspace`,
    '-w', '/workspace',
    IMAGE, 'sleep', 'infinity',
  ]);
  if (!run.ok) return { ok: false, error: `docker run failed: ${run.err.slice(0, 200)}` };
  return { ok: true, created: true };
}

/** Exec a command inside the agent's computer. cwd=/workspace. */
export async function computerExec(agentId: string, command: string, timeoutMs = EXEC_TIMEOUT_MS): Promise<{ ok: boolean; exitCode?: number; stdout?: string; stderr?: string; error?: string }> {
  const ensured = await ensureComputer(agentId);
  if (!ensured.ok) return { ok: false, error: ensured.error };
  const name = containerName(agentId);
  const cmd = String(command || '').slice(0, 4000);
  if (!cmd.trim()) return { ok: false, error: 'empty command' };
  try {
    // sh -c inside the container; output tail-truncated.
    const r = await execFileAsync('docker', ['exec', name, 'sh', '-c', cmd], {
      timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024,
    });
    const out = String(r.stdout || '');
    const err = String(r.stderr || '');
    return {
      ok: true, exitCode: 0,
      stdout: out.slice(-MAX_OUTPUT),
      stderr: err.slice(-MAX_OUTPUT),
    };
  } catch (e: any) {
    return {
      ok: false,
      exitCode: typeof e.code === 'number' ? e.code : 1,
      stdout: String(e.stdout || '').slice(-MAX_OUTPUT),
      stderr: String(e.stderr || e.message || '').slice(-MAX_OUTPUT),
    };
  }
}

export async function computerStatus(agentId?: string): Promise<any[]> {
  const ps = await docker(['ps', '-a', '--filter', `name=${NAME_PREFIX}`, '--format', '{{.Names}}\t{{.Status}}\t{{.Image}}']);
  if (!ps.ok) return [{ error: ps.err || 'docker unavailable' }];
  return ps.out.split('\n').filter(Boolean).map((line) => {
    const [name, status, image] = line.split('\t');
    return { name, status, image, agentId: name.replace(NAME_PREFIX, '') };
  });
}

export async function stopComputer(agentId: string): Promise<{ ok: boolean; error?: string }> {
  const r = await docker(['stop', containerName(agentId)], 30_000);
  return r.ok ? { ok: true } : { ok: false, error: r.err.slice(0, 200) };
}

export async function destroyComputer(agentId: string): Promise<{ ok: boolean; error?: string }> {
  const name = containerName(agentId);
  await docker(['rm', '-f', name], 30_000);
  // Keep the workspace — the computer's disk persists across rebuilds
  // (Rakazo's portable-home model). Delete the dir only on explicit wipe.
  return { ok: true };
}

/** The computer_exec worker — reserved deterministic-style kind handled
 *  globally (no LLM needed to run a shell command). */
export function makeComputerExecHandler(): WorkerHandler {
  return async (ctx: AgentContext) => {
    const agentId = String(ctx.task.agentId);
    const command = String(ctx.task.input.command || ctx.task.input.instruction || '');
    const timeoutMs = Math.min(120_000, Math.max(5_000, Number(ctx.task.input.timeoutMs) || EXEC_TIMEOUT_MS));
    if (!command.trim()) return { error: 'computer_exec requires input.command' };
    const r = await computerExec(agentId, command, timeoutMs);
    return {
      computer: containerName(agentId),
      ...r,
      workspace: `/workspace (host: ${workspaceDir(agentId)})`,
    };
  };
}

// Side-effect registration: 'computer_exec' dispatchable fleet-wide.
DETERMINISTIC_TASKS[COMPUTER_EXEC_KIND] = makeComputerExecHandler();
