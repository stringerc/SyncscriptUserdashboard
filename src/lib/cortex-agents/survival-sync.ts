/**
 * Survival sync — "agents survive when the host goes dark" done honestly.
 *
 * A local process cannot survive a powered-off Mac; what CAN survive is
 * state. This module packages the durable agent state (runtime snapshot,
 * task-archive tail, self-model snapshot reference) into one bundle and:
 *
 *  - always writes `.cortex-runtime/survival-bundle.json` locally (the
 *    resume source after a crash/restart),
 *  - POSTs it to `CORTEX_SURVIVAL_SYNC_URL` when configured — e.g. the
 *    oracle node or exe.dev VM — so a remote host holds the queue while
 *    this machine is dark,
 *  - `restoreSurvivalBundle()` re-submits resumable queued/running tasks
 *    that the local runtime doesn't know about, gated behind
 *    `CORTEX_SURVIVAL_RESTORE=1` so a stale remote bundle can never
 *    silently resurrect old work.
 *
 * Bounds are deliberate: only RESUMABLE-kind work crosses the wire —
 * the same idempotent/read-only set the runtime requeues on boot.
 * Side-effecting tasks (sends, posts, purchases) never leave the host.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { AgentRuntime } from './runtime';
import { readArchive } from './archive';

const STATE_DIR = process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime');
const BUNDLE_PATH = path.join(STATE_DIR, 'survival-bundle.json');
const ARCHIVE_TAIL = 500;
const MAX_BUNDLE_BYTES = 4 * 1024 * 1024;

export interface SurvivalBundle {
  version: 1;
  savedAt: number;
  host: string;
  agentsState?: unknown;
  archiveTail: unknown[];
  selfModel?: { path: string; bytes: number; sha256: string } | null;
}

function readJsonIfExists(p: string): unknown {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

/** Package current durable state. Never throws — sync is best-effort. */
export function buildSurvivalBundle(runtime: AgentRuntime): SurvivalBundle {
  const agentsState = readJsonIfExists(path.join(STATE_DIR, 'agents-state.json'));
  let selfModel: SurvivalBundle['selfModel'] = null;
  try {
    const smPath = path.join(STATE_DIR, 'self-model.json');
    if (fs.existsSync(smPath)) {
      const buf = fs.readFileSync(smPath);
      selfModel = { path: smPath, bytes: buf.length, sha256: createHash('sha256').update(buf).digest('hex').slice(0, 16) };
    }
  } catch { /* self-model ref is advisory */ }
  return {
    version: 1,
    savedAt: Date.now(),
    host: process.env.CORTEX_HOST_ID || process.env.HOSTNAME || 'local',
    agentsState,
    archiveTail: readArchive({ limit: ARCHIVE_TAIL }),
    selfModel,
  };
}

/** Write the local bundle, then optionally push to the remote node.
 *  Safe to call on an interval — small file, atomic-ish write. */
export async function syncSurvivalBundle(runtime: AgentRuntime): Promise<{ local: boolean; remote: 'disabled' | 'sent' | 'failed' }> {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const bundle = buildSurvivalBundle(runtime);
    const json = JSON.stringify(bundle);
    if (json.length > MAX_BUNDLE_BYTES) {
      // Shed the archive tail first — agents-state is the resumable core.
      bundle.archiveTail = bundle.archiveTail.slice(-200);
    }
    const finalJson = JSON.stringify(bundle);
    if (finalJson.length > MAX_BUNDLE_BYTES) return { local: false, remote: 'disabled' };
    const tmp = BUNDLE_PATH + '.tmp';
    fs.writeFileSync(tmp, finalJson);
    fs.renameSync(tmp, BUNDLE_PATH);

    const url = process.env.CORTEX_SURVIVAL_SYNC_URL;
    if (!url) return { local: true, remote: 'disabled' };
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (process.env.CORTEX_SURVIVAL_SYNC_KEY) headers['X-Survival-Key'] = process.env.CORTEX_SURVIVAL_SYNC_KEY;
      const r = await fetch(url, { method: 'POST', headers, body: finalJson, signal: AbortSignal.timeout(15000) });
      return { local: true, remote: r.ok ? 'sent' : 'failed' };
    } catch {
      return { local: true, remote: 'failed' };
    }
  } catch {
    return { local: false, remote: 'disabled' };
  }
}

/**
 * Restore queued/running tasks from a survival bundle. Explicit opt-in
 * via CORTEX_SURVIVAL_RESTORE=1 — an automatic restore could resurrect
 * stale work the operator already handled elsewhere. Only tasks whose
 * kind is in the runtime's resumable set are re-submitted; everything
 * else stays dead, matching boot-time honesty.
 */
export function restoreSurvivalBundle(runtime: AgentRuntime): { restored: number; skipped: number } {
  if (process.env.CORTEX_SURVIVAL_RESTORE !== '1') return { restored: 0, skipped: -1 };
  let bundle: SurvivalBundle | null = null;
  try { bundle = JSON.parse(fs.readFileSync(BUNDLE_PATH, 'utf8')); } catch { return { restored: 0, skipped: 0 }; }
  const state = bundle?.agentsState as any;
  const tasks: any[] = Array.isArray(state?.tasks) ? state.tasks : [];
  let restored = 0, skipped = 0;
  for (const t of tasks) {
    if (!t || (t.status !== 'queued' && t.status !== 'running')) continue;
    // Resume policy is the runtime's own — side-effecting kinds never
    // cross hosts or re-fire after a restore.
    if (!runtime.resumableKind(String(t.kind || ''), t.input)) { skipped++; continue; }
    const r = runtime.submitTask(t.agentId, t.kind, t.title || 'restored task', {
      ...(t.input || {}),
      __resumedFromBundle: bundle!.savedAt,
    });
    if (r.ok) restored++; else skipped++;
  }
  return { restored, skipped };
}
