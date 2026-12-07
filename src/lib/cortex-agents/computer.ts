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
 *   - ttyd on container :7681 → host 127.0.0.1:<port>; noVNC desktop on
 *     container :6080 → host 127.0.0.1:<deskPort>. Both reach Foundry
 *     through authenticated /computer-term/ and /computer-desk/ proxies —
 *     those ARE the take-control surfaces (ttyd shell + live GUI desktop)
 *   - full desktop: Xvfb :0 (1280x800) + fluxbox + x11vnc + noVNC +
 *     chromium + xdotool + scrot — agents can see (screenshot → vision
 *     model) and drive (xdotool) their own GUI deterministically
 *   - hard caps: 512MB RAM, 0.5 CPU, cap-drop ALL, no-new-privileges,
 *     pids-limit, no host network devices
 *   - exec via `docker exec` — every command is a governed task in the
 *     archive; output is tail-truncated before it reaches the agent.
 *
 * Requires docker on the host (Oracle has it; Mac falls back honestly).
 * State: .cortex-runtime/computers/<agentId>/{home,workspace} +
 * .cortex-runtime/computers.json (port map) + docker containers named
 * cortex-comp-<agentId>.
 *
 * Provider seam: agent-facing ops go through the ComputerSandbox
 * interface (Rakazo pattern) so the substrate is pluggable — 'docker'
 * today, 'e2b'/'k8s'/'local' later via registerSandboxProvider() +
 * CORTEX_SANDBOX_PROVIDER. All exported functions below are thin
 * wrappers over getSandboxProvider().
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
const MEM = '2g';
const CPUS = '0.5';
const PIDS_LIMIT = '512';
// Run containers as the HOST uid/gid: cap-drop ALL strips CAP_DAC_OVERRIDE,
// so root inside can't write bind mounts owned by the host user (Oracle
// hit exactly this — /workspace is uid-1001, container root got EACCES).
// Files the agent creates then land host-owned by the right user too.
const RUN_UID = typeof process.getuid === 'function' ? process.getuid() : 0;
const RUN_GID = typeof process.getgid === 'function' ? process.getgid() : 0;
const EXEC_TIMEOUT_MS = 60_000;
const MAX_OUTPUT = 16_000;
const TERM_PORT_BASE = 17800;
const TERM_PORT_SPAN = 200;
const DESK_PORT_BASE = 18800;
const DESK_PORT_SPAN = 200;

export const COMPUTER_EXEC_KIND = 'computer_exec';
export const COMPUTER_SHOT_KIND = 'computer_screenshot';
export const COMPUTER_BROWSER_KIND = 'browser_exec';

interface ComputerRecord { port: number; deskPort?: number; image: string; imageId?: string; createdAt: number; hasDesktop?: boolean }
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
function deskPortFor(agentId: string): number {
  let h = 0;
  for (const c of agentId) h = (h * 37 + c.charCodeAt(0) * 7) >>> 0;
  return DESK_PORT_BASE + (h % DESK_PORT_SPAN);
}

// ── SandboxProvider seam (Rakazo pattern) ──────────────────────────────
// Agent-facing computer operations are expressed against ComputerSandbox
// so the substrate is pluggable: 'docker' today; 'e2b'/'k8s'/'local' can
// register later without touching callers. Select via
// CORTEX_SANDBOX_PROVIDER or getSandboxProvider(name).

export interface SandboxHandle {
  id: string;
  provider: string;
  endpoints?: Record<string, string>;
}

/** Richer result for ensureRunning — carries the substrate handle plus
 *  the capability/endpoint flags existing callers depend on. */
export interface SandboxEnsureResult {
  ok: boolean;
  error?: string;
  created?: boolean;
  terminal?: boolean;
  desktop?: boolean;
  id?: string;
  provider?: string;
  port?: number;
  deskPort?: number;
  endpoints?: Record<string, string>;
}

export interface SandboxExecResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  /** Process exit code; -1 when the command never ran (ensure/validation failure). */
  code: number;
  error?: string;
}

export type SandboxComputerState = 'running' | 'stopped' | 'missing';

export interface ComputerSandbox {
  readonly provider: string;
  available(): Promise<boolean>;
  /** Ensure the agent's computer exists and is running. */
  ensureRunning(agentId: string): Promise<SandboxEnsureResult>;
  /** Exec a command inside the computer (cwd=/workspace). Ensures the
   *  computer is running first unless opts.ensure === false. */
  exec(agentId: string, command: string, opts?: { timeoutMs?: number; ensure?: boolean }): Promise<SandboxExecResult>;
  status(agentId: string): Promise<SandboxComputerState>;
  /** Optional fleet-wide listing (docker ps equivalent). */
  statusAll?(): Promise<any[]>;
  stop(agentId: string): Promise<{ ok: boolean; error?: string }>;
  /** Optional teardown. State dirs are substrate-owned — implementations
   *  decide whether 'destroy' wipes them. */
  destroy?(agentId: string): Promise<{ ok: boolean; error?: string }>;
}

/** Docker substrate — every behaviour here is verbatim what computer.ts
 *  did before the seam: image build + node:22-alpine fallback, host-uid
 *  bind mounts, caps (2g/0.5cpu/512pids/cap-drop ALL/no-new-privileges),
 *  ttyd/noVNC port allocation, governed `docker exec`. */
class DockerSandboxProvider implements ComputerSandbox {
  readonly provider = 'docker';
  private resolvedImage: string | null = null;
  private resolvedImageId: string | null = null;

  private async docker(args: string[], timeoutMs = 30_000): Promise<{ ok: boolean; out: string; err: string }> {
    try {
      const r = await execFileAsync('docker', args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 });
      return { ok: true, out: String(r.stdout || ''), err: String(r.stderr || '') };
    } catch (e: any) {
      return { ok: false, out: String(e.stdout || ''), err: String(e.stderr || e.message || '').slice(0, 400) };
    }
  }

  async available(): Promise<boolean> {
    const r = await this.docker(['version', '--format', '{{.Server.Version}}'], 8000);
    return r.ok && r.out.trim().length > 0;
  }

  /** Probe for a free host port in [base, base+span), skipping ports already
   *  recorded for other computers and ports docker reports as published. */
  private async allocPort(base: number, span: number, preferred: number, ports: PortMap, selfId: string): Promise<number> {
    for (let i = 0; i < span; i++) {
      const candidate = base + ((preferred - base + i + span) % span);
      const busy = await this.docker(['ps', '--filter', `publish=${candidate}`, '--format', '{{.Names}}'], 8_000);
      const taken = busy.ok && busy.out.trim().length > 0;
      const inUse = Object.entries(ports).some(([id, r]) => id !== selfId && (r.port === candidate || r.deskPort === candidate));
      if (!taken && !inUse) return candidate;
    }
    return preferred; // exhausted — return the deterministic pick and let docker fail honestly
  }

  /** Resolve which image this host can actually run: the full cortex-computer
   *  build when possible, node:22-alpine fallback otherwise. Cached per
   *  process — image presence doesn't change mid-run. */
  private async computerImage(): Promise<{ image: string; imageId?: string; hasTerminal: boolean; error?: string }> {
    if (this.resolvedImage) return { image: this.resolvedImage, imageId: this.resolvedImageId || undefined, hasTerminal: this.resolvedImage === IMAGE };
    const have = await this.docker(['image', 'inspect', IMAGE, '--format', '{{.Id}}'], 15_000);
    if (have.ok) { this.resolvedImage = IMAGE; this.resolvedImageId = have.out.trim(); return { image: IMAGE, imageId: this.resolvedImageId || undefined, hasTerminal: true }; }
    // Try building the real image once.
    if (fs.existsSync(path.join(BUILD_DIR, 'Dockerfile'))) {
      const build = await this.docker(['build', '-t', IMAGE, BUILD_DIR], 420_000);
      if (build.ok) {
        this.resolvedImage = IMAGE;
        const id = await this.docker(['image', 'inspect', IMAGE, '--format', '{{.Id}}'], 15_000);
        this.resolvedImageId = id.ok ? id.out.trim() : null;
        return { image: IMAGE, imageId: this.resolvedImageId || undefined, hasTerminal: true };
      }
      // Fall through to base image — terminal unavailable, exec still works.
      void build;
    }
    const base = await this.docker(['image', 'inspect', FALLBACK_IMAGE, '--format', '{{.Id}}'], 15_000);
    if (!base.ok) {
      const pull = await this.docker(['pull', FALLBACK_IMAGE], 300_000);
      if (!pull.ok) return { image: '', hasTerminal: false, error: `no computer image available: ${pull.err.slice(0, 160)}` };
    }
    this.resolvedImage = FALLBACK_IMAGE;
    this.resolvedImageId = base.ok ? base.out.trim() : null;
    return { image: FALLBACK_IMAGE, imageId: this.resolvedImageId || undefined, hasTerminal: false };
  }

  /** Live image id for cortex-computer WITHOUT triggering a build — used by
   *  ensureRunning to detect "image rebuilt since container created". */
  private async liveComputerImageId(): Promise<string | null> {
    const r = await this.docker(['image', 'inspect', IMAGE, '--format', '{{.Id}}'], 10_000);
    return r.ok ? r.out.trim() : null;
  }

  /** Does a running container publish the desktop port (6080)? Older
   *  cortex-computer containers predate the desktop — they get recreated
   *  once so every computer converges on the full image. */
  private async containerHasDesktop(name: string): Promise<boolean> {
    const r = await this.docker(['inspect', '-f', '{{json .HostConfig.PortBindings}}', name], 10_000);
    // PortBindings keys look like "6080/tcp" — match the port, not a quoted string.
    return r.ok && /"6080\/tcp"/.test(r.out);
  }

  async ensureRunning(agentId: string): Promise<SandboxEnsureResult> {
    if (!AGENT_ID_RE.test(String(agentId || ''))) {
      return { ok: false, error: `invalid agentId: ${String(agentId).slice(0, 40)}` };
    }
    const name = containerName(agentId);
    const ports = loadPorts();
    const inspect = await this.docker(['inspect', '-f', '{{.State.Running}}', name]);
    if (inspect.ok) {
      if (inspect.out.trim() === 'true') {
        const rec = ports[agentId];
        // Upgrade paths (home/workspace are host bind mounts → recreation
        // is lossless):
        //  a) cortex-computer image rebuilt since this container was created
        //     → recreate so the computer converges on the current image
        //     (detected via the container's own image ID — covers records
        //     written before imageId tracking existed)
        //  b) container without the desktop port → recreate for the GUI stack
        const liveId = await this.liveComputerImageId();
        const containerImg = liveId ? await this.docker(['inspect', '-f', '{{.Image}}', name], 10_000) : null;
        const staleImage = !!(liveId && containerImg?.ok && containerImg.out.trim() && containerImg.out.trim() !== liveId);
        // Containers predating the host-uid fix run as root — with
        // cap-drop ALL they can't write the host-owned bind mounts.
        const wrongUser = RUN_UID !== 0 && await this.docker(['inspect', '-f', '{{.Config.User}}', name], 10_000)
          .then((r) => r.ok && r.out.trim() !== `${RUN_UID}:${RUN_GID}`);
        const missingDesk = rec?.image === IMAGE && rec.hasDesktop !== false && !(await this.containerHasDesktop(name));
        // c) containers created under the old 512m/128-pid budget can't run
        //    chromium (fork-bomb guard starves the browser) → recreate
        const limits = await this.docker(['inspect', '-f', '{{.HostConfig.PidsLimit}} {{.HostConfig.Memory}}', name], 10_000);
        const [pids, mem] = limits.ok ? limits.out.trim().split(/\s+/).map(Number) : [0, 0];
        const tightLimits = (pids > 0 && pids < Number(PIDS_LIMIT)) || (mem > 0 && mem < 2 * 1024 * 1024 * 1024);
        if (staleImage || wrongUser || tightLimits || (rec?.image === IMAGE && rec.hasDesktop !== false && missingDesk)) {
          await this.docker(['rm', '-f', name], 30_000);
          delete ports[agentId];
          savePorts(ports);
        } else {
          const full = rec?.image === IMAGE;
          const hasDesk = full && rec?.hasDesktop !== false;
          return {
            ok: true, id: name, provider: this.provider,
            terminal: full, desktop: hasDesk,
            port: rec?.port, deskPort: rec?.deskPort,
            endpoints: full ? {
              terminal: `/computer-term/${agentId}/`,
              ...(hasDesk && rec?.deskPort ? { desktop: `/computer-desk/${agentId}/vnc.html?autoconnect=true&resize=scale` } : {}),
            } : undefined,
          };
        }
      } else {
        const start = await this.docker(['start', name]);
        return start.ok
          ? { ok: true, id: name, provider: this.provider }
          : { ok: false, error: `container exists but won't start: ${start.err}` };
      }
    }
    const img = await this.computerImage();
    if (!img.image) return { ok: false, error: img.error };
    const ws = workspaceDir(agentId);
    const home = homeDir(agentId);
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(home, { recursive: true });

    const port = await this.allocPort(TERM_PORT_BASE, TERM_PORT_SPAN, ports[agentId]?.port ?? portFor(agentId), ports, agentId);
    const deskPort = img.hasTerminal
      ? await this.allocPort(DESK_PORT_BASE, DESK_PORT_SPAN, ports[agentId]?.deskPort ?? deskPortFor(agentId), ports, agentId)
      : undefined;

    const runArgs = [
      'run', '-d', '--name', name,
      '--memory', MEM, '--cpus', CPUS,
      '--security-opt', 'no-new-privileges',
      '--cap-drop', 'ALL',
      '--pids-limit', PIDS_LIMIT,
      '-e', 'HOME=/home/agent',
      '-e', 'DISPLAY=:0',
      '-u', `${RUN_UID}:${RUN_GID}`,
      '-v', `${home}:/home/agent`,
      '-v', `${ws}:/workspace`,
      '-w', '/home/agent',
    ];
    if (img.hasTerminal) {
      runArgs.push('-p', `127.0.0.1:${port}:7681`);
      if (deskPort) runArgs.push('-p', `127.0.0.1:${deskPort}:6080`);
    }
    runArgs.push(img.image);
    // cortex-computer's entrypoint ignores args and launches ttyd+desktop+sleep;
    // the fallback image needs the explicit command.
    const run = img.hasTerminal
      ? await this.docker(runArgs, 60_000)
      : await this.docker([...runArgs, 'sleep', 'infinity'], 60_000);
    if (!run.ok) return { ok: false, error: `docker run failed: ${run.err.slice(0, 200)}` };
    ports[agentId] = { port, deskPort, image: img.image, imageId: img.imageId, createdAt: Date.now(), hasDesktop: img.hasTerminal };
    savePorts(ports);
    return {
      ok: true, created: true, id: name, provider: this.provider,
      terminal: img.hasTerminal, desktop: img.hasTerminal,
      port, deskPort,
      endpoints: img.hasTerminal ? {
        terminal: `/computer-term/${agentId}/`,
        ...(deskPort ? { desktop: `/computer-desk/${agentId}/vnc.html?autoconnect=true&resize=scale` } : {}),
      } : undefined,
    };
  }

  async exec(agentId: string, command: string, opts?: { timeoutMs?: number; ensure?: boolean }): Promise<SandboxExecResult> {
    const timeoutMs = opts?.timeoutMs ?? EXEC_TIMEOUT_MS;
    if (opts?.ensure !== false) {
      const ensured = await this.ensureRunning(agentId);
      if (!ensured.ok) return { ok: false, stdout: '', stderr: '', code: -1, error: ensured.error };
    }
    const name = containerName(agentId);
    const cmd = String(command || '').slice(0, 4000);
    if (!cmd.trim()) return { ok: false, stdout: '', stderr: '', code: -1, error: 'empty command' };
    try {
      const r = await execFileAsync('docker', ['exec', '-u', `${RUN_UID}:${RUN_GID}`, '-w', '/workspace', '-e', 'HOME=/home/agent', '-e', 'DISPLAY=:0', name, 'sh', '-c', cmd], {
        timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024,
      });
      const out = String(r.stdout || '');
      const err = String(r.stderr || '');
      return { ok: true, stdout: out.slice(-MAX_OUTPUT), stderr: err.slice(-MAX_OUTPUT), code: 0 };
    } catch (e: any) {
      return {
        ok: false,
        stdout: String(e.stdout || '').slice(-MAX_OUTPUT),
        stderr: String(e.stderr || e.message || '').slice(-MAX_OUTPUT),
        code: typeof e.code === 'number' ? e.code : 1,
      };
    }
  }

  async status(agentId: string): Promise<SandboxComputerState> {
    const r = await this.docker(['inspect', '-f', '{{.State.Status}}', containerName(agentId)], 10_000);
    // inspect fails for missing containers AND a dead daemon — the
    // interface has no error channel, so 'missing' is the honest floor.
    if (!r.ok) return 'missing';
    return r.out.trim() === 'running' ? 'running' : 'stopped';
  }

  async statusAll(): Promise<any[]> {
    const ps = await this.docker(['ps', '-a', '--filter', `name=${NAME_PREFIX}`, '--format', '{{.Names}}\t{{.Status}}\t{{.Image}}']);
    if (!ps.ok) return [{ error: ps.err || 'docker unavailable' }];
    const ports = loadPorts();
    return ps.out.split('\n').filter(Boolean).map((line) => {
      const [name, status, image] = line.split('\t');
      const id = name.replace(NAME_PREFIX, '');
      const rec = ports[id];
      const full = rec?.image === IMAGE;
      return {
        name, status, image, agentId: id,
        terminal: full,
        desktop: full && rec?.hasDesktop !== false && !!rec?.deskPort,
        terminalUrl: full ? `/computer-term/${id}/` : undefined,
        desktopUrl: full && rec?.hasDesktop !== false ? `/computer-desk/${id}/vnc.html?autoconnect=true&resize=scale` : undefined,
        port: rec?.port,
        deskPort: rec?.deskPort,
      };
    });
  }

  async stop(agentId: string): Promise<{ ok: boolean; error?: string }> {
    const r = await this.docker(['stop', containerName(agentId)], 30_000);
    return r.ok ? { ok: true } : { ok: false, error: r.err.slice(0, 200) };
  }

  async destroy(agentId: string): Promise<{ ok: boolean; error?: string }> {
    await this.docker(['rm', '-f', containerName(agentId)], 30_000);
    // Keep home + workspace — the computer's disk persists across rebuilds
    // (Rakazo's portable-home model). Delete dirs only on explicit wipe.
    const ports = loadPorts();
    delete ports[agentId];
    savePorts(ports);
    return { ok: true };
  }
}

// Provider registry — 'docker' is the built-in default. Future substrates
// (e2b, k8s, local) slot in via registerSandboxProvider() and selection via
// CORTEX_SANDBOX_PROVIDER; no caller changes needed.
const SANDBOX_PROVIDERS = new Map<string, () => ComputerSandbox>();
const dockerProvider = new DockerSandboxProvider();
SANDBOX_PROVIDERS.set('docker', () => dockerProvider);

export function registerSandboxProvider(name: string, factory: () => ComputerSandbox): void {
  const key = String(name || '').trim();
  if (!key) throw new Error('registerSandboxProvider: name required');
  SANDBOX_PROVIDERS.set(key, factory);
}

export function getSandboxProvider(name?: string): ComputerSandbox {
  const key = String(name || process.env.CORTEX_SANDBOX_PROVIDER || 'docker').trim() || 'docker';
  const factory = SANDBOX_PROVIDERS.get(key);
  if (factory) return factory();
  throw new Error(`unknown sandbox provider '${key}' (registered: ${[...SANDBOX_PROVIDERS.keys()].join(', ') || 'none'})`);
}

/** Agent ids become docker names AND host path segments — whitelist them
 *  so '..' or separators can't escape the per-agent directory. */
const AGENT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/;

function containerName(agentId: string): string { return `${NAME_PREFIX}${agentId}`.slice(0, 60); }
function agentDir(agentId: string): string { return path.join(COMPUTERS_DIR, agentId); }
function workspaceDir(agentId: string): string { return path.join(agentDir(agentId), 'workspace'); }
function homeDir(agentId: string): string { return path.join(agentDir(agentId), 'home'); }

/** Substrate availability probe — delegates to the docker provider (the
 *  only built-in substrate); kept for callers that specifically want the
 *  docker daemon check. */
export async function dockerAvailable(): Promise<boolean> {
  return dockerProvider.available();
}

/** Ensure the agent's computer container exists and is running. */
export async function ensureComputer(agentId: string): Promise<SandboxEnsureResult & { provider: string }> {
  const prov = getSandboxProvider();
  const r = await prov.ensureRunning(agentId);
  return { ...r, provider: prov.provider };
}

/** Exec a command inside the agent's computer. cwd=/workspace. */
export async function computerExec(agentId: string, command: string, timeoutMs = EXEC_TIMEOUT_MS): Promise<{ ok: boolean; exitCode?: number; stdout?: string; stderr?: string; error?: string }> {
  const r = await getSandboxProvider().exec(agentId, command, { timeoutMs });
  return {
    ok: r.ok,
    exitCode: r.code >= 0 ? r.code : undefined,
    stdout: r.stdout,
    stderr: r.stderr,
    error: r.error,
  };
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

/** Desktop (noVNC) endpoint: proxied URL for the Foundry live-desktop UI.
 *  Unlike the terminal this is a real GUI — mouse + keyboard work
 *  natively in the iframe, so "take control" is inherent. Waits briefly
 *  for websockify so the first DESKTOP click doesn't land on a booting
 *  desktop (Xvfb→fluxbox→x11vnc→websockify chain takes a few seconds). */
export async function computerDesktop(agentId: string): Promise<{ ok: boolean; url?: string; port?: number; error?: string }> {
  const ensured = await ensureComputer(agentId);
  if (!ensured.ok) return { ok: false, error: ensured.error };
  if (!ensured.desktop) return { ok: false, error: 'computer image lacks the desktop stack — rebuild cortex-computer image' };
  const rec = loadPorts()[agentId];
  if (!rec?.deskPort) return { ok: false, error: 'no desktop port allocated' };
  await waitForHttp(`http://127.0.0.1:${rec.deskPort}/vnc.html`, 12_000);
  return { ok: true, url: `/computer-desk/${agentId}/vnc.html?autoconnect=true&resize=scale`, port: rec.deskPort };
}

/** Poll a URL until it returns <500 or the deadline passes. Used to ride
 *  out container service startup (websockify, ttyd, CDP). */
async function waitForHttp(url: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(1500) });
      if (r.status < 500) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

/** Sync desk-port lookup for the WS upgrade handler. */
export function computerDeskPort(agentId: string): number | null {
  const rec = loadPorts()[agentId];
  return rec?.image === IMAGE && rec.hasDesktop !== false ? (rec.deskPort ?? null) : null;
}

const CDP_PORT = 9223;

/** Drive the in-computer chromium over CDP. Ensures a headed chromium
 *  instance is running with remote debugging (persistent for the life of
 *  the container), then runs the bundled browser-cdp.mjs driver.
 *  spec: {action: nav|eval|text|shot|click|type|keys, ...} */
export async function computerBrowserExec(agentId: string, spec: Record<string, unknown>): Promise<{ ok: boolean; result?: any; error?: string }> {
  const ensured = await ensureComputer(agentId);
  if (!ensured.ok) return { ok: false, error: ensured.error };
  if (!ensured.desktop) return { ok: false, error: 'browser requires the cortex-computer image (chromium + CDP)' };
  const prov = getSandboxProvider();
  // Chromium launches at container boot (start-computer.sh) but takes
  // 10-30s on cold start — poll CDP first, only relaunch if truly down.
  const cdpUp = `curl -sf -m 2 http://127.0.0.1:${CDP_PORT}/json/version >/dev/null && echo up || echo down`;
  let up = false;
  for (let i = 0; i < 50 && !up; i++) {
    const probe = await prov.exec(agentId, cdpUp, { timeoutMs: 10_000, ensure: false });
    up = probe.ok && probe.stdout.includes('up');
    if (!up) await new Promise((r) => setTimeout(r, 500));
  }
  if (!up) {
    await computerExec(agentId,
      `pkill -f 'remote-debugging-port=${CDP_PORT}' 2>/dev/null; ` +
      // /home/agent is a persistent bind mount — a dead container's
      // chromium leaves Singleton* locks that block relaunch.
      `rm -f /home/agent/.chromium-profile/SingletonLock /home/agent/.chromium-profile/SingletonCookie /home/agent/.chromium-profile/SingletonSocket; ` +
      `nohup chromium --remote-debugging-port=${CDP_PORT} --remote-allow-origins='*' ` +
      `--user-data-dir=/home/agent/.chromium-profile --no-first-run --no-default-browser-check about:blank ` +
      `>/tmp/chromium-cdp.log 2>&1 & ` +
      `for i in $(seq 1 60); do curl -sf -m 1 http://127.0.0.1:${CDP_PORT}/json/version >/dev/null && exit 0; sleep 0.5; done; exit 1`,
      45_000);
  }
  // Spec travels via file, not argv — JSON can exceed shell arg limits and
  // naive quoting truncates mid-string. computerExec caps commands at 4000
  // chars, so large specs are written in base64 chunks then decoded.
  const specJson = JSON.stringify(spec).slice(0, 48_000);
  const specB64 = Buffer.from(specJson, 'utf8').toString('base64');
  const specPath = `/tmp/cortex-bspec-${agentId}.json`;
  await computerExec(agentId, `rm -f ${specPath}.b64`, 10_000);
  for (let i = 0; i < specB64.length; i += 3800) {
    const w = await computerExec(agentId, `printf '%s' '${specB64.slice(i, i + 3800)}' >> ${specPath}.b64`, 15_000);
    if (!w.ok) return { ok: false, error: `spec write failed: ${(w.stderr || w.error || '').slice(0, 120)}` };
  }
  const dec = await computerExec(agentId, `base64 -d ${specPath}.b64 > ${specPath} && rm -f ${specPath}.b64`, 15_000);
  if (!dec.ok) return { ok: false, error: `spec decode failed: ${(dec.stderr || dec.error || '').slice(0, 120)}` };
  const r = await computerExec(agentId, `node /usr/local/lib/cortex/browser-cdp.mjs ${specPath}`, 50_000);
  if (!r.ok) return { ok: false, error: `browser driver failed: ${(r.stderr || r.error || r.stdout || '').slice(0, 200)}` };
  try {
    const parsed = JSON.parse(String(r.stdout || '').trim().split('\n').pop() || '{}');
    return { ok: parsed.ok !== false, result: parsed, error: parsed.ok === false ? parsed.error : undefined };
  } catch {
    return { ok: true, result: { raw: String(r.stdout || '').slice(0, 4000) } };
  }
}

/** Screenshot the agent's desktop. scrot writes into /workspace (a host
 *  bind mount), so the PNG is read back host-side and returned as base64
 *  — agents feed it to see_image, the Foundry SCREEN button shows it. */
export async function computerScreenshot(agentId: string): Promise<{ ok: boolean; path?: string; bytes?: number; base64?: string; error?: string }> {
  const ensured = await ensureComputer(agentId);
  if (!ensured.ok) return { ok: false, error: ensured.error };
  const shot = '/workspace/.screen.png';
  const r = await computerExec(agentId, `rm -f ${shot} && DISPLAY=:0 scrot -o ${shot}`, 20_000);
  if (!r.ok) return { ok: false, error: `scrot failed: ${(r.stderr || r.error || '').slice(0, 160)}` };
  const hostPath = path.join(workspaceDir(agentId), '.screen.png');
  try {
    const buf = fs.readFileSync(hostPath);
    if (!buf.length) return { ok: false, error: 'empty screenshot' };
    return { ok: true, path: hostPath, bytes: buf.length, base64: buf.toString('base64') };
  } catch (e: any) {
    return { ok: false, error: `screenshot file unreadable: ${String(e?.message || e).slice(0, 120)}` };
  }
}

export async function computerStatus(agentId?: string): Promise<any[]> {
  // agentId is accepted for caller compatibility — the listing is fleet-wide.
  void agentId;
  const prov = getSandboxProvider();
  if (!prov.statusAll) return [{ error: `provider '${prov.provider}' cannot list computers`, provider: prov.provider }];
  const rows = await prov.statusAll();
  return rows.map((r: any) => ({ provider: prov.provider, ...r }));
}

export async function stopComputer(agentId: string): Promise<{ ok: boolean; error?: string }> {
  return getSandboxProvider().stop(agentId);
}

export async function destroyComputer(agentId: string): Promise<{ ok: boolean; error?: string }> {
  const prov = getSandboxProvider();
  if (!prov.destroy) return { ok: false, error: `provider '${prov.provider}' does not support destroy` };
  return prov.destroy(agentId);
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

// Side-effect registration: 'computer_exec' + 'computer_screenshot'
// dispatchable fleet-wide (no LLM needed to run a shell command or grab
// the screen — both are deterministic host→container operations).
DETERMINISTIC_TASKS[COMPUTER_EXEC_KIND] = makeComputerExecHandler();
DETERMINISTIC_TASKS[COMPUTER_SHOT_KIND] = async (ctx: AgentContext) => {
  const agentId = String(ctx.task.agentId);
  const r = await computerScreenshot(agentId);
  // base64 stays out of the task record — the host path is what see_image
  // and the Foundry SCREEN view consume.
  return r.ok ? { ok: true, screenshot: { path: r.path, bytes: r.bytes } } : { error: r.error };
};
DETERMINISTIC_TASKS[COMPUTER_BROWSER_KIND] = async (ctx: AgentContext) => {
  const agentId = String(ctx.task.agentId);
  const spec = (ctx.task.input.spec && typeof ctx.task.input.spec === 'object') ? ctx.task.input.spec as Record<string, unknown>
    : { action: String(ctx.task.input.action || 'text') };
  // Allow top-level task-input fields to fill the spec (action/url/expr/selector/text).
  for (const k of ['action', 'url', 'expr', 'selector', 'text', 'keys', 'timeoutMs']) {
    if (ctx.task.input[k] !== undefined && spec[k] === undefined) (spec as any)[k] = ctx.task.input[k];
  }
  const r = await computerBrowserExec(agentId, spec);
  return r.ok ? { ok: true, browser: r.result } : { error: r.error };
};

/** Compact prompt block — injected into agent planner prompts so models
 *  know their computer exists and how to see/drive it. Empty-ish honesty:
 *  the block states capabilities unconditionally; actual availability is
 *  enforced at exec time (docker may be absent on a node). */
export function computerPromptBlock(): string {
  return `

YOUR COMPUTER (per-agent sandbox — persistent across sessions):
- Shell: task kind "computer_exec" {command} runs in your container (cwd /workspace, ~60s cap, 16KB output tail). Files in /workspace and /home/agent PERSIST.
- GUI desktop: Xvfb + fluxbox + chromium on DISPLAY=:0. Drive it deterministically: xdotool (mouse/keyboard), scrot -o /workspace/shot.png, import -window root jpg:- | base64. DISPLAY is already set for exec.
- Eyes: task kind "computer_screenshot" captures the screen → returns {path} — feed that path to see_image to actually LOOK at your desktop.
- Browser: task kind "browser_exec" drives the in-computer chromium over CDP — {action:"nav",url} / {action:"eval",expr} / {action:"text"} / {action:"shot"} (→ /workspace/browser-shot.png) / {action:"click",selector} / {action:"type",selector,text} / {action:"keys",keys}. Real web browsing INSIDE your sandbox — no dependency on the user's Chrome.
- You can also reach your computer from Foundry → COMPUTERS (live terminal + live desktop view for the operator).`;
}
