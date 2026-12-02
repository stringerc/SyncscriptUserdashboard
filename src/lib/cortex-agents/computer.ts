/**
 * computer.ts — per-agent sandboxed computers (Rakazo "every bot gets a
 * computer", self-hosted edition).
 *
 * Each agent gets an isolated Docker container with its own persistent
 * home and workspace:
 *   - image: cortex-computer (node:22 + ttyd web terminal + tooling),
 *     built from deploy/computer-image/ on first use; falls back to
 *     node:22-alpine honestly when the build is impossible (exec-only,
 *     no terminal)
 *   - <agentId>/home → /home/agent and <agentId>/workspace → /workspace,
 *     both bind-mounted — the computer's disk survives rebuilds
 *     (Rakazo's portable-home model)
 *   - ttyd on container :7681, published to host 127.0.0.1:<port> only;
 *     Foundry reaches it through the authenticated /computer-term/
 *     proxy — that IS the take-control surface
 *   - hard caps: 512MB RAM, 0.5 CPU, cap-drop ALL, no-new-privileges,
 *     pids-limit, no host network devices
 *   - exec via `docker exec` — every command is a governed task in the
 *     archive; output is tail-truncated before it reaches the agent.
 *
 * Requires docker on the host (Oracle has it; Mac falls back honestly).
 * State: .cortex-runtime/computers/<agentId>/{home,workspace} +
 * .cortex-runtime/computers.json (port map) + docker containers named
 * cortex-comp-<agentId>.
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
const PORTS_FILE = path.join(STATE_DIR, 'computers.json');
const NAME_PREFIX = 'cortex-comp-';
const IMAGE = 'cortex-computer:latest';
const FALLBACK_IMAGE = process.env.CORTEX_COMPUTER_IMAGE || 'node:22-alpine';
const BUILD_DIR = path.join(process.cwd(), 'deploy', 'computer-image');
const MEM = '512m';
const CPUS = '0.5';
const EXEC_TIMEOUT_MS = 60_000;
const MAX_OUTPUT = 16_000;
const TERM_PORT_BASE = 17800;
const TERM_PORT_SPAN = 200;

export const COMPUTER_EXEC_KIND = 'computer_exec';

interface ComputerRecord { port: number; image: string; createdAt: number }
type PortMap = Record<string, ComputerRecord>;

function loadPorts(): PortMap {
  try { return JSON.parse(fs.readFileSync(PORTS_FILE, 'utf8')) || {}; } catch { return {}; }
}
function savePorts(m: PortMap) {
  try { fs.mkdirSync(STATE_DIR, { recursive: true }); fs.writeFileSync(PORTS_FILE, JSON.stringify(m, null, 1)); } catch {}
}
function portFor(agentId: string): number {
  // Deterministic first choice; collisions resolved by probing docker ps.
  let h = 0;
  for (const c of agentId) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return TERM_PORT_BASE + (h % TERM_PORT_SPAN);
}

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
function agentDir(agentId: string): string { return path.join(COMPUTERS_DIR, agentId); }
function workspaceDir(agentId: string): string { return path.join(agentDir(agentId), 'workspace'); }
function homeDir(agentId: string): string { return path.join(agentDir(agentId), 'home'); }

/** Resolve which image this host can actually run: the full cortex-computer
 *  build when possible, node:22-alpine fallback otherwise. Cached per
 *  process — image presence doesn't change mid-run. */
let resolvedImage: string | null = null;
async function computerImage(): Promise<{ image: string; hasTerminal: boolean; error?: string }> {
  if (resolvedImage) return { image: resolvedImage, hasTerminal: resolvedImage === IMAGE };
  const have = await docker(['image', 'inspect', IMAGE, '--format', '{{.Id}}'], 15_000);
  if (have.ok) { resolvedImage = IMAGE; return { image: IMAGE, hasTerminal: true }; }
  // Try building the real image once.
  if (fs.existsSync(path.join(BUILD_DIR, 'Dockerfile'))) {
    const build = await docker(['build', '-t', IMAGE, BUILD_DIR], 420_000);
    if (build.ok) { resolvedImage = IMAGE; return { image: IMAGE, hasTerminal: true }; }
    // Fall through to base image — terminal unavailable, exec still works.
    void build;
  }
  const base = await docker(['image', 'inspect', FALLBACK_IMAGE, '--format', '{{.Id}}'], 15_000);
  if (!base.ok) {
    const pull = await docker(['pull', FALLBACK_IMAGE], 300_000);
    if (!pull.ok) return { image: '', hasTerminal: false, error: `no computer image available: ${pull.err.slice(0, 160)}` };
  }
  resolvedImage = FALLBACK_IMAGE;
  return { image: FALLBACK_IMAGE, hasTerminal: false };
}

/** Ensure the agent's computer container exists and is running. */
export async function ensureComputer(agentId: string): Promise<{ ok: boolean; error?: string; created?: boolean; terminal?: boolean }> {
  const name = containerName(agentId);
  const inspect = await docker(['inspect', '-f', '{{.State.Running}}', name]);
  if (inspect.ok) {
    if (inspect.out.trim() === 'true') {
      const rec = loadPorts()[agentId];
      return { ok: true, terminal: rec?.image === IMAGE };
    }
    const start = await docker(['start', name]);
    return start.ok ? { ok: true } : { ok: false, error: `container exists but won't start: ${start.err}` };
  }
  const img = await computerImage();
  if (!img.image) return { ok: false, error: img.error };
  const ws = workspaceDir(agentId);
  const home = homeDir(agentId);
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(home, { recursive: true });

  const ports = loadPorts();
  let port = ports[agentId]?.port ?? portFor(agentId);
  // Probe for a free host port — deterministic pick may collide.
  for (let i = 0; i < TERM_PORT_SPAN; i++) {
    const candidate = TERM_PORT_BASE + ((port - TERM_PORT_BASE + i) % TERM_PORT_SPAN);
    const busy = await docker(['ps', '--filter', `publish=${candidate}`, '--format', '{{.Names}}'], 8_000);
    const taken = busy.ok && busy.out.trim().length > 0;
    const inUse = Object.values(ports).some((r) => r.port === candidate && r.image === IMAGE);
    if (!taken && !inUse) { port = candidate; break; }
  }

  const runArgs = [
    'run', '-d', '--name', name,
    '--memory', MEM, '--cpus', CPUS,
    '--security-opt', 'no-new-privileges',
    '--cap-drop', 'ALL',
    '--pids-limit', '128',
    '-e', 'HOME=/home/agent',
    '-v', `${home}:/home/agent`,
    '-v', `${ws}:/workspace`,
    '-w', '/home/agent',
  ];
  if (img.hasTerminal) runArgs.push('-p', `127.0.0.1:${port}:7681`);
  runArgs.push(img.image, 'sleep', 'infinity');
  // cortex-computer's entrypoint ignores args and launches ttyd+sleep;
  // the fallback image needs the explicit command.
  const run = img.hasTerminal
    ? await docker(runArgs.slice(0, -3).concat([img.image]), 60_000)
    : await docker(runArgs, 60_000);
  if (!run.ok) return { ok: false, error: `docker run failed: ${run.err.slice(0, 200)}` };
  ports[agentId] = { port, image: img.image, createdAt: Date.now() };
  savePorts(ports);
  return { ok: true, created: true, terminal: img.hasTerminal };
}

/** Exec a command inside the agent's computer. cwd=/workspace. */
export async function computerExec(agentId: string, command: string, timeoutMs = EXEC_TIMEOUT_MS): Promise<{ ok: boolean; exitCode?: number; stdout?: string; stderr?: string; error?: string }> {
  const ensured = await ensureComputer(agentId);
  if (!ensured.ok) return { ok: false, error: ensured.error };
  const name = containerName(agentId);
  const cmd = String(command || '').slice(0, 4000);
  if (!cmd.trim()) return { ok: false, error: 'empty command' };
  try {
    const r = await execFileAsync('docker', ['exec', '-w', '/workspace', '-e', 'HOME=/home/agent', name, 'sh', '-c', cmd], {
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

/** Take-control endpoint: proxied ttyd URL for the Foundry terminal UI. */
export async function computerTerminal(agentId: string): Promise<{ ok: boolean; url?: string; port?: number; error?: string }> {
  const ensured = await ensureComputer(agentId);
  if (!ensured.ok) return { ok: false, error: ensured.error };
  if (!ensured.terminal) return { ok: false, error: 'computer image lacks ttyd (fallback mode) — rebuild cortex-computer image for terminal access' };
  const rec = loadPorts()[agentId];
  if (!rec) return { ok: false, error: 'no terminal port allocated' };
  return { ok: true, url: `/computer-term/${agentId}/`, port: rec.port };
}

/** Sync port lookup for the WS upgrade handler (no ensure — container
 *  must already be running; upgrade path can't await cheaply). */
export function computerPort(agentId: string): number | null {
  const rec = loadPorts()[agentId];
  return rec?.image === IMAGE ? rec.port : null;
}

export async function computerStatus(agentId?: string): Promise<any[]> {
  const ps = await docker(['ps', '-a', '--filter', `name=${NAME_PREFIX}`, '--format', '{{.Names}}\t{{.Status}}\t{{.Image}}']);
  if (!ps.ok) return [{ error: ps.err || 'docker unavailable' }];
  const ports = loadPorts();
  return ps.out.split('\n').filter(Boolean).map((line) => {
    const [name, status, image] = line.split('\t');
    const id = name.replace(NAME_PREFIX, '');
    const rec = ports[id];
    return {
      name, status, image, agentId: id,
      terminal: rec?.image === IMAGE,
      terminalUrl: rec?.image === IMAGE ? `/computer-term/${id}/` : undefined,
      port: rec?.port,
    };
  });
}

export async function stopComputer(agentId: string): Promise<{ ok: boolean; error?: string }> {
  const r = await docker(['stop', containerName(agentId)], 30_000);
  return r.ok ? { ok: true } : { ok: false, error: r.err.slice(0, 200) };
}

export async function destroyComputer(agentId: string): Promise<{ ok: boolean; error?: string }> {
  const name = containerName(agentId);
  await docker(['rm', '-f', name], 30_000);
  // Keep home + workspace — the computer's disk persists across rebuilds
  // (Rakazo's portable-home model). Delete dirs only on explicit wipe.
  const ports = loadPorts();
  delete ports[agentId];
  savePorts(ports);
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
      home: `/home/agent (host: ${homeDir(agentId)})`,
    };
  };
}

// Side-effect registration: 'computer_exec' dispatchable fleet-wide.
DETERMINISTIC_TASKS[COMPUTER_EXEC_KIND] = makeComputerExecHandler();
