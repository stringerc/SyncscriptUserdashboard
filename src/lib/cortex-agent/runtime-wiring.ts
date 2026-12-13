/**
 * runtime-wiring.ts — Secret-safe operational wiring layer for Cortex.
 *
 * .env / .env.local files are dotenvx-encrypted at rest and blocked from direct
 * LLM file mutations/reads to protect API secrets. This module gives Cortex
 * and Builder a governed, allowlisted, live-reloading layer for non-secret
 * service bindings (endpoints, ports, local daemon controls):
 *   - Persists non-secret bindings to .cortex-runtime/runtime-config.json
 *   - Hydrates into process.env at server boot AND applies live immediately
 *   - Inspects non-secret .env / .env.local key names (never reads secret values)
 *   - Probes live local daemons & allows safe LaunchAgent kickstart for com.syncscript.* or com.cortex.*
 */
import { recordFleetTrace } from './fleet-trace';

const IS_NODE = typeof window === 'undefined' && typeof process !== 'undefined' && !!process?.versions?.node;
const _getBuiltin = IS_NODE ? (process as any).getBuiltinModule?.bind(process) : undefined;
const fs: typeof import('node:fs') = _getBuiltin ? _getBuiltin('node:fs') : (null as any);
const os: typeof import('node:os') = _getBuiltin ? _getBuiltin('node:os') : (null as any);
const path: typeof import('node:path') = _getBuiltin ? _getBuiltin('node:path') : (null as any);
const childProcess: typeof import('node:child_process') = _getBuiltin ? _getBuiltin('node:child_process') : (null as any);
const util: typeof import('node:util') = _getBuiltin ? _getBuiltin('node:util') : (null as any);

let _execFileAsync: ((file: string, args: string[], opts?: { timeout?: number }) => Promise<{ stdout: string; stderr: string }>) | null = null;
function getExecFileAsync() {
  if (!IS_NODE || !childProcess || !util) throw new Error('execFile requires Node runtime');
  if (!_execFileAsync) _execFileAsync = util.promisify(childProcess.execFile);
  return _execFileAsync;
}
const execFileAsync = (file: string, args: string[], opts?: { timeout?: number }) =>
  getExecFileAsync()(file, args, opts);

export interface RuntimeBindingEntry {
  key: string;
  value: string;
  updatedAtIso: string;
  updatedBy: string;
  reason?: string;
}

export interface RuntimeConfigStore {
  version: 1;
  updatedAtIso: string;
  bindings: Record<string, RuntimeBindingEntry>;
}

const SECRET_KEY_RE = /(?:KEY|SECRET|TOKEN|PASSWORD|PASS|PRIVATE|AUTH|CREDENTIAL|COOKIE|SESSION|DSN|DATABASE_URL)/i;
const EXPLICIT_ALLOWED_KEYS = new Set([
  'HERMES_EXECUTOR_URL',
  'HERMES_BASE_URL_TARGET',
  'HERMES_LOCAL_PORT',
  'HERMES_EXECUTOR_PORT',
  'SYNCSCRIPT_EDGE_BASE',
  'CORTEX_LORA_SERVE_URL',
  'OLLAMA_ADAPTED_MODEL',
  'KOKORO_TTS_URL',
  'POCKET_TTS_URL',
  'CORTANA_POCKET_URL',
]);
const PATTERN_ALLOWED_RE = /^(?:CORTEX|HERMES|SYNCSCRIPT|OPENCLAW|OLLAMA|MLX)_[A-Z0-9_]*_(?:URL|PORT|HOST|ENABLED|MODE|MODEL|TIMEOUT_MS)$/;
const LAUNCH_AGENT_RE = /^(?:com\.syncscript|com\.cortex)\.[a-z0-9._-]+$/i;

export function isAllowedRuntimeKey(key: string): boolean {
  const k = String(key || '').trim();
  if (!k || !/^[A-Z][A-Z0-9_]{2,63}$/.test(k)) return false;
  if (SECRET_KEY_RE.test(k)) return false;
  return EXPLICIT_ALLOWED_KEYS.has(k) || PATTERN_ALLOWED_RE.test(k);
}

export function validateRuntimeValue(key: string, value: string): { ok: boolean; value?: string; error?: string } {
  const v = String(value ?? '').trim();
  if (!v) return { ok: false, error: 'value cannot be empty (use action="unset" to remove)' };
  if (/[\r\n\0]/.test(v)) return { ok: false, error: 'value must not contain newlines or null bytes' };
  if (v.length > 512) return { ok: false, error: 'value exceeds 512 chars' };
  if (/_(?:URL|TARGET|BASE)$/i.test(key)) {
    if (!/^https?:\/\/[^\s/$.?#].[^\s]*$/i.test(v)) {
      return { ok: false, error: `${key} must be a valid http:// or https:// URL` };
    }
  }
  if (/_PORT$/i.test(key)) {
    const port = Number(v);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { ok: false, error: `${key} must be an integer port between 1 and 65535` };
    }
  }
  return { ok: true, value: v };
}

function resolveRuntimeDir(overrideStateDir?: string): string {
  if (!IS_NODE) return '.cortex-runtime';
  if (overrideStateDir) return path.resolve(overrideStateDir);
  if (process.env.CORTEX_AGENTS_STATE_DIR) return path.resolve(process.env.CORTEX_AGENTS_STATE_DIR);
  return path.join(process.cwd(), '.cortex-runtime');
}

export function getRuntimeConfigPath(overrideStateDir?: string): string {
  return path.join(resolveRuntimeDir(overrideStateDir), 'runtime-config.json');
}

export function loadRuntimeConfig(overrideStateDir?: string): RuntimeConfigStore {
  if (!IS_NODE) return { version: 1, updatedAtIso: new Date().toISOString(), bindings: {} };
  const file = getRuntimeConfigPath(overrideStateDir);
  try {
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.bindings && typeof parsed.bindings === 'object') {
        return {
          version: 1,
          updatedAtIso: String(parsed.updatedAtIso || new Date().toISOString()),
          bindings: parsed.bindings as Record<string, RuntimeBindingEntry>,
        };
      }
    }
  } catch { /* fallback clean empty store */ }
  return { version: 1, updatedAtIso: new Date().toISOString(), bindings: {} };
}

function saveRuntimeConfig(store: RuntimeConfigStore, overrideStateDir?: string): string {
  const file = getRuntimeConfigPath(overrideStateDir);
  const dir = path.dirname(file);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
  fs.renameSync(tmp, file);
  return file;
}

/** Hydrate persisted non-secret operational bindings into process.env at boot. */
export function hydrateRuntimeWiring(overrideStateDir?: string): { loaded: number; keys: string[] } {
  if (!IS_NODE) return { loaded: 0, keys: [] };
  const store = loadRuntimeConfig(overrideStateDir);
  const loadedKeys: string[] = [];
  for (const [k, entry] of Object.entries(store.bindings || {})) {
    if (!isAllowedRuntimeKey(k) || !entry?.value) continue;
    const check = validateRuntimeValue(k, entry.value);
    if (!check.ok || !check.value) continue;
    process.env[k] = check.value;
    loadedKeys.push(k);
  }
  return { loaded: loadedKeys.length, keys: loadedKeys };
}

export function setRuntimeWiring(
  opts: { key: string; value: string; actor?: string; reason?: string },
  overrideStateDir?: string,
): { ok: boolean; binding?: RuntimeBindingEntry; configPath?: string; error?: string } {
  if (!IS_NODE) return { ok: false, error: 'runtime wiring requires Node server runtime' };
  const key = String(opts.key || '').trim();
  if (!isAllowedRuntimeKey(key)) {
    return {
      ok: false,
      error: `Blocked: "${key}" is either a protected secret key or outside the allowlisted non-secret wiring namespace. Safe keys: HERMES_EXECUTOR_URL, HERMES_BASE_URL_TARGET, HERMES_LOCAL_PORT, or *_URL/*_PORT/*_HOST/*_MODE flags.`,
    };
  }
  const vCheck = validateRuntimeValue(key, opts.value);
  if (!vCheck.ok || !vCheck.value) return { ok: false, error: vCheck.error };

  const store = loadRuntimeConfig(overrideStateDir);
  const nowIso = new Date().toISOString();
  const binding: RuntimeBindingEntry = {
    key,
    value: vCheck.value,
    updatedAtIso: nowIso,
    updatedBy: String(opts.actor || 'cortex'),
    ...(opts.reason ? { reason: String(opts.reason).slice(0, 200) } : {}),
  };
  store.bindings[key] = binding;
  store.updatedAtIso = nowIso;
  const configPath = saveRuntimeConfig(store, overrideStateDir);
  // Activate immediately in the live process without requiring server restart.
  process.env[key] = binding.value;

  recordFleetTrace({
    domain: 'tool',
    kind: 'runtime_wire.set',
    severity: 'info',
    agentId: binding.updatedBy,
    summary: `Wired ${key}=${binding.value} live & persisted to runtime-config.json`,
    detail: { key, value: binding.value, configPath },
  });
  return { ok: true, binding, configPath };
}

export function unsetRuntimeWiring(
  opts: { key: string; actor?: string; reason?: string },
  overrideStateDir?: string,
): { ok: boolean; removed: boolean; configPath?: string; error?: string } {
  if (!IS_NODE) return { ok: false, removed: false, error: 'runtime wiring requires Node server runtime' };
  const key = String(opts.key || '').trim();
  if (!isAllowedRuntimeKey(key)) {
    return { ok: false, removed: false, error: `Key "${key}" is not managed by runtime_wire` };
  }
  const store = loadRuntimeConfig(overrideStateDir);
  const existed = Boolean(store.bindings[key]);
  delete store.bindings[key];
  store.updatedAtIso = new Date().toISOString();
  const configPath = saveRuntimeConfig(store, overrideStateDir);
  delete process.env[key];
  recordFleetTrace({
    domain: 'tool',
    kind: 'runtime_wire.unset',
    severity: 'info',
    agentId: String(opts.actor || 'cortex'),
    summary: `Unset runtime binding ${key}`,
    detail: { key, existed, reason: opts.reason },
  });
  return { ok: true, removed: existed, configPath };
}

function readEnvKeyNamesOnly(filePath: string): string[] {
  try {
    if (!fs.existsSync(filePath)) return [];
    const raw = fs.readFileSync(filePath, 'utf8');
    const keys: string[] = [];
    for (const line of raw.split('\n')) {
      const m = /^([A-Z][A-Z0-9_]+)\s*=/.exec(line.trim());
      if (m) keys.push(m[1]);
    }
    return [...new Set(keys)].sort();
  } catch {
    return [];
  }
}

async function probeHttpHealth(url: string, timeoutMs = 1500): Promise<{ ok: boolean; status: number; latencyMs: number; body?: any; error?: string }> {
  const t0 = Date.now();
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    const latencyMs = Date.now() - t0;
    const text = await r.text();
    let body: any = text.slice(0, 400);
    try { body = JSON.parse(text); } catch {}
    return { ok: r.ok, status: r.status, latencyMs, body };
  } catch (e: any) {
    return { ok: false, status: 0, latencyMs: Date.now() - t0, error: String(e?.message || e).slice(0, 120) };
  }
}

export async function inspectRuntimeWiring(opts?: { repoRoot?: string; stateDir?: string }) {
  if (!IS_NODE) return { ok: true, browser: true };
  const root = path.resolve(opts?.repoRoot || process.cwd());
  const store = loadRuntimeConfig(opts?.stateDir);
  const activeAllowlisted: Record<string, string | null> = {};
  for (const k of [...EXPLICIT_ALLOWED_KEYS, ...Object.keys(store.bindings)]) {
    if (isAllowedRuntimeKey(k)) {
      activeAllowlisted[k] = process.env[k] ?? null;
    }
  }

  const hermesScriptPath = path.join(root, 'integrations', 'hermes-executor-server.mjs');
  const hermesPlistPath = path.join(os.homedir(), 'Library', 'LaunchAgents', 'com.syncscript.hermes-executor.plist');
  const localPort = Number(process.env.HERMES_LOCAL_PORT || process.env.HERMES_EXECUTOR_PORT || 18880);
  const effectiveTargetUrl = process.env.HERMES_BASE_URL_TARGET || process.env.HERMES_EXECUTOR_URL || null;

  const [hermesLocalHealth, openclawHealth, mlxHealth, directTargetHealth] = await Promise.all([
    probeHttpHealth(`http://127.0.0.1:${localPort}/health`),
    probeHttpHealth('http://127.0.0.1:18789/health'),
    probeHttpHealth('http://127.0.0.1:8933/health'),
    effectiveTargetUrl ? probeHttpHealth(`${effectiveTargetUrl.replace(/\/+$/, '')}/health`) : Promise.resolve(null),
  ]);

  let launchAgents: string[] = [];
  try {
    const { stdout } = await execFileAsync('launchctl', ['list'], { timeout: 3000 });
    launchAgents = stdout
      .split('\n')
      .filter((l) => /syncscript|cortex|hermes/i.test(l))
      .map((l) => l.trim())
      .slice(0, 20);
  } catch { /* non-mac or blocked */ }

  return {
    ok: true,
    configPath: getRuntimeConfigPath(opts?.stateDir),
    allowlistedEnv: activeAllowlisted,
    persistedBindings: store.bindings,
    envKeyNamesPresent: {
      dotEnvLocalKeys: readEnvKeyNamesOnly(path.join(root, '.env.local')),
      dotEnvKeys: readEnvKeyNamesOnly(path.join(root, '.env')),
    },
    hermesWiring: {
      executorScriptExists: fs.existsSync(hermesScriptPath),
      executorScriptPath: hermesScriptPath,
      launchAgentPlistExists: fs.existsSync(hermesPlistPath),
      launchAgentPlistPath: hermesPlistPath,
      effectiveTargetUrl: effectiveTargetUrl || 'Edge bridge fallback (HERMES_EXECUTOR_URL unset)',
      localHealthUrl: `http://127.0.0.1:${localPort}/health`,
      localHealth: hermesLocalHealth,
      ...(directTargetHealth ? { targetHealth: directTargetHealth } : {}),
    },
    siblingServices: {
      openclaw: openclawHealth,
      mlxAbliterated: mlxHealth,
    },
    launchAgents,
  };
}

export async function kickstartLaunchAgent(label: string): Promise<{ ok: boolean; label: string; output?: string; error?: string }> {
  if (!IS_NODE) return { ok: false, label, error: 'requires Node runtime' };
  const clean = String(label || '').trim();
  if (!LAUNCH_AGENT_RE.test(clean)) {
    return { ok: false, label: clean, error: 'Blocked: label must match com.syncscript.* or com.cortex.*' };
  }
  const plistPath = path.join(os.homedir(), 'Library', 'LaunchAgents', `${clean}.plist`);
  if (!fs.existsSync(plistPath)) {
    return { ok: false, label: clean, error: `LaunchAgent plist not found at ${plistPath}` };
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : 501;
  const target = `gui/${uid}/${clean}`;
  try {
    const { stdout, stderr } = await execFileAsync('launchctl', ['kickstart', '-k', target], { timeout: 8000 });
    return { ok: true, label: clean, output: (stdout || stderr || 'kickstarted').trim() };
  } catch {
    try {
      const { stdout, stderr } = await execFileAsync('launchctl', ['bootstrap', `gui/${uid}`, plistPath], { timeout: 8000 });
      return { ok: true, label: clean, output: (stdout || stderr || 'bootstrapped').trim() };
    } catch (e: any) {
      return { ok: false, label: clean, error: String(e?.message || e).slice(0, 200) };
    }
  }
}

export async function pingAndTestHermes(opts?: { targetUrl?: string; tool?: string; args?: Record<string, unknown> }) {
  const targetUrl = (opts?.targetUrl && /^https?:\/\//i.test(opts.targetUrl) ? opts.targetUrl.trim() : undefined)
    || process.env.HERMES_BASE_URL_TARGET
    || process.env.HERMES_EXECUTOR_URL
    || undefined;
  const { invokeHermesTool } = await import('../../utils/hermes-client');
  const token = process.env.HERMES_SERVICE_TOKEN || process.env.HERMES_TOKEN || 'sovereign-local-token';
  const healthUrl = targetUrl
    ? `${targetUrl.replace(/\/+$/, '')}/health`
    : `http://127.0.0.1:${Number(process.env.HERMES_LOCAL_PORT || 18880)}/health`;
  const health = await probeHttpHealth(healthUrl, 2500);
  try {
    const toolName = String(opts?.tool || 'list_tools');
    const res = await invokeHermesTool(
      token,
      { tool: toolName, arguments: opts?.args || {} },
      { targetUrl },
    );
    return {
      ok: true,
      routedVia: targetUrl ? `direct:${targetUrl}` : 'edge_bridge',
      targetUrl: targetUrl || null,
      health,
      invokeResult: res,
    };
  } catch (e: any) {
    return {
      ok: false,
      routedVia: targetUrl ? `direct:${targetUrl}` : 'edge_bridge',
      targetUrl: targetUrl || null,
      health,
      error: String(e?.message || e).slice(0, 240),
    };
  }
}

export function getActiveWiringDigest(): string {
  if (!IS_NODE) return '';
  const hermes = process.env.HERMES_BASE_URL_TARGET || process.env.HERMES_EXECUTOR_URL || 'unset(edge-fallback)';
  const lora = process.env.CORTEX_LORA_SERVE_URL || 'unset';
  return `HERMES_EXECUTOR_URL=${hermes},lora=${lora}`;
}
