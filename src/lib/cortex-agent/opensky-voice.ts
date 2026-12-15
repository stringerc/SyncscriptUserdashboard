/**
 * opensky-voice — Cortex speaks aloud through her own TTS voice so the
 * Opensky desktop app (saadkamal/opensky, Gemini Live) hears her as a
 * voice command. Verified end-to-end 2026-12-15: local commands
 * (label/open/type-literal/press) execute; model-driven GUI actions
 * stay behind Opensky's review + takeover-pause gates.
 *
 * Chain: text → /api/cortex/tts (pocket-clone voice) → WAV → afplay
 * → room audio → Opensky mic → Gemini Live → local command parser.
 */
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const execFileAsync = promisify(execFile);
const ttsUrl = () => process.env.CORTEX_TTS_URL || 'http://127.0.0.1:5173/api/cortex/tts';
const PLAY_TIMEOUT_MS = 45_000;

export interface OpenskySayResult {
  ok: boolean;
  error?: string;
  bytes?: number;
  engine?: string;
  durationMs: number;
}

/** Speak `text` aloud in Cortex's cloned voice. Waits for playback to finish. */
export async function speakToOpensky(text: string, speed = 1.0): Promise<OpenskySayResult> {
  const start = Date.now();
  const clean = String(text || '').trim();
  if (!clean) return { ok: false, error: 'empty text', durationMs: 0 };
  if (clean.length > 400) return { ok: false, error: 'text too long (max 400 chars)', durationMs: 0 };

  let wav: Buffer;
  let engine = 'unknown';
  try {
    const r = await fetch(ttsUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: clean, speed }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!r.ok) return { ok: false, error: `tts http ${r.status}`, durationMs: Date.now() - start };
    engine = String(r.headers.get('x-tts-engine') || 'unknown');
    wav = Buffer.from(await r.arrayBuffer());
  } catch (e: any) {
    return { ok: false, error: `tts fetch: ${e?.message || e}`, durationMs: Date.now() - start };
  }
  if (wav.length < 1000) return { ok: false, error: 'tts returned empty audio', durationMs: Date.now() - start };

  const tmp = path.join(os.tmpdir(), `opensky-say-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.wav`);
  try {
    fs.writeFileSync(tmp, wav);
    await execFileAsync('afplay', [tmp], { timeout: PLAY_TIMEOUT_MS });
  } catch (e: any) {
    return { ok: false, error: `afplay: ${e?.message || e}`, durationMs: Date.now() - start };
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch { }
  }
  return { ok: true, bytes: wav.length, engine, durationMs: Date.now() - start };
}

/** Is the Opensky desktop app running? */
export function openskyRunning(): boolean {
  try {
    execFileSync('pgrep', ['-f', 'Opensky.app/Contents/MacOS/Opensky'], { timeout: 3000, stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

export function openskyStatus() {
  return { running: openskyRunning(), checkedAt: new Date().toISOString() };
}
