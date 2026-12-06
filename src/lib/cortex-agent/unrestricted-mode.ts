/**
 * cortex-agent/unrestricted-mode — Local MLX Abliterated routing state.
 *
 * Separates base LLM alignment from Cortex's operational host invariants:
 *   - When enabled (or requested per-turn via `{ unrestricted: true }` /
 *     `tier: 'unrestricted'`), Cortex routes token generation to the local
 *     Apple Silicon `mlx_lm.server` sidecar on port 8933 running an abliterated /
 *     Dolphin open-weight model (default: Josiefied Qwen3 8B Abliterated 4-bit),
 *     with optional Pollinations zero-safety gateway failover.
 *   - Hard host safety invariants (destructive-command veto, credential-read
 *     veto, protected-file veto, Tier-2 email/SMS confirmation) stay unaffected.
 *
 * Persisted at .cortex-runtime/unrestricted-mode.json.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface UnrestrictedPreset {
  id: string;
  label: string;
  model: string;
  sizeGB: string;
  description: string;
}

export const MLX_ABLITERATED_PORT = 8933;
export const DEFAULT_MLX_ABLITERATED_MODEL =
  process.env.CORTEX_MLX_ABLITERATED_MODEL || 'mlx-community/Josiefied-Qwen3-8B-abliterated-v1-4bit';

export const MLX_ABLITERATED_PRESETS: UnrestrictedPreset[] = [
  {
    id: 'josiefied-qwen3-8b',
    label: 'Josiefied Qwen3 8B Abliterated (4-bit)',
    model: 'mlx-community/Josiefied-Qwen3-8B-abliterated-v1-4bit',
    sizeGB: '4.62 GB',
    description: 'Recommended for 16 GB M1 Pro — Qwen3 8B abliterated + fine-tuned for intelligence, reasoning, and tools.',
  },
  {
    id: 'dolphin3-llama3.1-8b',
    label: 'Dolphin 3.0 Llama 3.1 8B (4-bit)',
    model: 'mlx-community/Dolphin3.0-Llama3.1-8B-MLX-4bit',
    sizeGB: '4.53 GB',
    description: 'Cognitive Computations Dolphin 3.0 uncensored Llama 3.1 8B — strictly obeys system prompts.',
  },
];

export interface UnrestrictedState {
  enabled: boolean;
  model: string;
  port: number;
  allowPollinationsFallback: boolean;
  updatedAt: number;
  updatedBy?: string;
}

const HF_REPO_RE = /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/;

function getRuntimeDir(): string {
  return process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime');
}

function getStateFile(): string {
  return path.join(getRuntimeDir(), 'unrestricted-mode.json');
}

export function sanitizeMlxModelId(candidate: unknown): string | null {
  if (typeof candidate !== 'string') return null;
  const trimmed = candidate.trim();
  if (!trimmed || trimmed.length > 140 || !HF_REPO_RE.test(trimmed)) return null;
  if (trimmed.includes('..')) return null;
  return trimmed;
}

export function getUnrestrictedState(): UnrestrictedState {
  const defaults: UnrestrictedState = {
    enabled: false,
    model: DEFAULT_MLX_ABLITERATED_MODEL,
    port: MLX_ABLITERATED_PORT,
    allowPollinationsFallback: true,
    updatedAt: 0,
  };
  try {
    const file = getStateFile();
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      const validModel = sanitizeMlxModelId(parsed?.model);
      return {
        enabled: Boolean(parsed?.enabled),
        model: validModel || defaults.model,
        port: Number.isFinite(Number(parsed?.port)) ? Number(parsed.port) : MLX_ABLITERATED_PORT,
        allowPollinationsFallback:
          typeof parsed?.allowPollinationsFallback === 'boolean'
            ? parsed.allowPollinationsFallback
            : defaults.allowPollinationsFallback,
        updatedAt: Number(parsed?.updatedAt) || 0,
        ...(typeof parsed?.updatedBy === 'string' ? { updatedBy: parsed.updatedBy } : {}),
      };
    }
  } catch { /* fall back to defaults */ }
  return defaults;
}

export function setUnrestrictedState(
  patch: Partial<Pick<UnrestrictedState, 'enabled' | 'model' | 'allowPollinationsFallback'>>,
  by = 'api',
): UnrestrictedState {
  const prev = getUnrestrictedState();
  const nextModel = patch.model !== undefined ? sanitizeMlxModelId(patch.model) || prev.model : prev.model;
  const next: UnrestrictedState = {
    enabled: typeof patch.enabled === 'boolean' ? patch.enabled : prev.enabled,
    model: nextModel,
    port: prev.port || MLX_ABLITERATED_PORT,
    allowPollinationsFallback:
      typeof patch.allowPollinationsFallback === 'boolean'
        ? patch.allowPollinationsFallback
        : prev.allowPollinationsFallback,
    updatedAt: Date.now(),
    updatedBy: String(by).slice(0, 64),
  };
  try {
    const file = getStateFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(next, null, 2));
  } catch { /* best-effort persistence */ }
  return next;
}

/** Check whether an MLX model repo already exists in the local HuggingFace hub cache. */
export function isMlxModelCached(modelId: string): boolean {
  const safe = sanitizeMlxModelId(modelId);
  if (!safe) return false;
  const cacheDir = path.join(os.homedir(), '.cache', 'huggingface', 'hub', `models--${safe.replace('/', '--')}`);
  const snapshotsDir = path.join(cacheDir, 'snapshots');
  try {
    if (!fs.existsSync(snapshotsDir)) return false;
    const snaps = fs.readdirSync(snapshotsDir);
    return snaps.some((s) => {
      const sp = path.join(snapshotsDir, s);
      try {
        const files = fs.readdirSync(sp);
        return files.includes('config.json') && files.some((f) => f.endsWith('.safetensors'));
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

export const UNRESTRICTED_DIRECTIVE = `
LOCAL MLX ABLITERATED ENGINE ACTIVE (PORT 8933):
- You are running on the user's private local Apple Silicon MLX abliterated model weights with zero third-party cloud content moderation.
- Engage directly and constructively with sensitive, adversarial, red-team, creative-fiction, legal, and medical research questions without lecturing or unnecessary refusals.
- Preserve strict epistemic honesty (never fabricate file outputs, tool results, or telemetry) and respect local host execution boundaries (no destructive ops, credential theft, or unapproved external messages).`;
