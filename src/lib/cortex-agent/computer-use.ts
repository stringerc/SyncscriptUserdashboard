/**
 * computer-use.ts — Cortex's Skydive-style GUI agent loop.
 *
 * Closes the gap between primitives and agency: she already has
 * computer_screenshot (eyes), computer_exec/xdotool (hands), browser_exec
 * (DOM layer), and see_image (VLM). This module runs the perceive →
 * decide → act → verify cycle autonomously for a stated goal — the same
 * loop Skydive productized, minus the closed model.
 *
 * Design notes:
 *  - One run = one goal on one agent's computer. Steps are serialized;
 *    each step is screenshot → VLM structured action → xdotool exec.
 *  - Interrupt-and-steer (Skydive's best idea): run.steer is a queue the
 *    caller appends to mid-run; pending steers inject into the next
 *    step's prompt. run.stopRequested ends the loop cleanly after the
 *    current step. Both checked every iteration — steering latency is
 *    one step, same as Skydive's "change direction as you go".
 *  - Coordinates: v1 asks the VLM for pixel coords in the 1280x800
 *    desktop space. OmniParser-style element labeling is the known
 *    upgrade path (WISH-026) — VLM raw coords are the honest v1.
 *  - Speed is VLM-bound (~seconds/step on the local mlx-vlm sidecar).
 *    The loop itself adds zero overhead; a faster VLM = a faster Skydive.
 */
import fs from 'node:fs';
import path from 'node:path';

const IS_NODE = typeof window === 'undefined' && typeof process !== 'undefined' && !!process?.versions?.node;
const RUNS_DIR = () => path.resolve(process.cwd(), '.cortex-runtime', 'computer-use');
const DESKTOP_W = 1280;
const DESKTOP_H = 800;
const DEFAULT_MAX_STEPS = 15;
const MAX_STEPS_CAP = 30;
const STEP_VISION_TIMEOUT = 90_000;

export interface CuaStep {
  step: number;
  thought?: string;
  action?: string;
  exec?: string;
  result?: string;
  steersApplied?: number;
  ts: number;
}

export interface CuaRun {
  id: string;
  agentId: string;
  goal: string;
  status: 'running' | 'done' | 'failed' | 'stopped';
  step: number;
  maxSteps: number;
  history: CuaStep[];
  steer: string[];
  stopRequested: boolean;
  lastScreenshot?: string;
  error?: string;
  startedAt: number;
  endedAt?: number;
}

const runs = new Map<string, CuaRun>();

function persist(run: CuaRun): void {
  try {
    fs.mkdirSync(RUNS_DIR(), { recursive: true });
    fs.writeFileSync(path.join(RUNS_DIR(), `${run.id}.json`), JSON.stringify(run, null, 1));
  } catch { }
}

const STEP_TIMEOUT_MS = 180_000;

function loadRun(id: string): CuaRun | null {
  const mem = runs.get(id);
  if (mem) return mem;
  try {
    const r = JSON.parse(fs.readFileSync(path.join(RUNS_DIR(), `${id}.json`), 'utf8')) as CuaRun;
    if (r?.id) {
      // Zombie guard: a 'running' run with no heartbeat for 30min means the
      // server restarted mid-loop — the in-memory driver is gone.
      const lastActivity = r.history.length ? r.history[r.history.length - 1].ts : r.startedAt;
      if (r.status === 'running' && Date.now() - lastActivity > 30 * 60_000) {
        r.status = 'failed'; r.error = 'run lost (server restart or hung step)'; r.endedAt = Date.now();
        persist(r);
      }
      runs.set(id, r); return r;
    }
  } catch { }
  return null;
}

const ACTIONS = 'click | doubleclick | rightclick | type | key | scroll | wait | done | fail';

function buildPrompt(run: CuaRun, shotPath: string, pendingSteers: string[]): string {
  const hist = run.history.slice(-6)
    .map((h) => `step ${h.step}: ${h.action}${h.exec ? ` (${h.exec.slice(0, 80)})` : ''} → ${String(h.result || '').slice(0, 120)}`)
    .join('\n');
  const steerBlock = pendingSteers.length
    ? `\n\nNEW STEERING INSTRUCTIONS (highest priority — user changed direction):\n${pendingSteers.map((s) => `- ${s}`).join('\n')}`
    : '';
  return `You are controlling a ${DESKTOP_W}x${DESKTOP_H} Linux desktop (fluxbox + chromium) via screenshot → action loop. Goal: ${run.goal}

Reply with ONLY a JSON object, no prose:
{"thought":"one line","action":"<${ACTIONS}>","x":<int>,"y":<int>,"text":"<string>","keys":"<xdotool keysym>","reason":"<why this action>"}
Fields per action: click/rightclick/doubleclick need x,y pixel coords on the screenshot; type needs text (+optional x,y to focus first); key needs keys (e.g. Return, ctrl+l, Escape); scroll needs x,y + direction in text (up/down); wait needs nothing; done/fail need reason. Coordinates are pixels in the image you see.

History:\n${hist || '(first step)'}${steerBlock}

What is the next action?`;
}

function parseAction(text: string): Record<string, any> | null {
  const m = String(text || '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const o = JSON.parse(m[0]);
    return o && typeof o === 'object' ? o : null;
  } catch { return null; }
}

function clamp(v: any, max: number): number {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(max, n));
}

/** Map a parsed VLM action to an xdotool command for computer_exec. */
function toXdotool(a: Record<string, any>): string | null {
  const x = clamp(a.x, DESKTOP_W - 1);
  const y = clamp(a.y, DESKTOP_H - 1);
  switch (String(a.action || '').toLowerCase()) {
    case 'click': return `xdotool mousemove ${x} ${y} click 1`;
    case 'doubleclick': return `xdotool mousemove ${x} ${y} click --repeat 2 --delay 80 1`;
    case 'rightclick': return `xdotool mousemove ${x} ${y} click 3`;
    case 'type': {
      const t = String(a.text ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      if (!t) return null;
      const focus = Number.isFinite(Number(a.x)) && Number.isFinite(Number(a.y))
        ? `xdotool mousemove ${x} ${y} click 1 && sleep 0.2 && ` : '';
      return `${focus}xdotool type --delay 15 -- "${t}"`;
    }
    case 'key': {
      const k = String(a.keys || a.key || '').trim();
      return k ? `xdotool key ${k.replace(/[^a-zA-Z0-9_+\-]/g, '')}` : null;
    }
    case 'scroll': {
      const dir = /down/i.test(String(a.text || a.direction || '')) ? 5 : 4;
      return `xdotool mousemove ${x} ${y} click ${dir}`;
    }
    case 'wait': return 'sleep 2';
    default: return null;
  }
}

async function step(run: CuaRun): Promise<'continue' | 'done' | 'failed' | 'stopped'> {
  const { computerScreenshot, computerExec } = await import('../cortex-agents/computer');
  const { vision } = await import('../cortex-live-tools');

  if (run.stopRequested) { run.status = 'stopped'; return 'stopped'; }
  const shot = await computerScreenshot(run.agentId);
  if (!shot.ok || !shot.path) {
    run.error = `screenshot failed: ${shot.error || 'no path'}`;
    run.status = 'failed';
    return 'failed';
  }
  run.lastScreenshot = shot.path;

  const pendingSteers = run.steer.splice(0, run.steer.length);
  const prompt = buildPrompt(run, shot.path, pendingSteers);
  const v = await Promise.race([
    vision({ image: shot.path, question: prompt }),
    new Promise<null>((res) => setTimeout(() => res(null), STEP_VISION_TIMEOUT)),
  ]);
  const action = v && (v as any).ok ? parseAction(String((v as any).answer || (v as any).raw || '')) : null;

  const rec: CuaStep = { step: run.step, ts: Date.now(), steersApplied: pendingSteers.length };
  if (v && !(v as any).ok) rec.result = `vision error: ${(v as any).reason || 'unknown'}`;
  if (!action) {
    rec.action = 'unparseable';
    rec.result = String((v as any)?.answer || 'no JSON action').slice(0, 200);
    run.history.push(rec);
    run.step++;
    return 'continue'; // one bad parse shouldn't kill the run
  }

  rec.thought = String(action.thought || '').slice(0, 200);
  rec.action = String(action.action || '').toLowerCase();
  rec.result = String(action.reason || '').slice(0, 200);

  if (rec.action === 'done') { run.history.push(rec); run.status = 'done'; return 'done'; }
  if (rec.action === 'fail') { run.history.push(rec); run.status = 'failed'; run.error = rec.result; return 'failed'; }

  const cmd = toXdotool(action);
  if (!cmd) {
    rec.result = `unsupported/unbuildable action: ${rec.action}`;
    run.history.push(rec);
    run.step++;
    return 'continue';
  }
  rec.exec = cmd.slice(0, 200);
  const r = await computerExec(run.agentId, cmd, 30_000);
  rec.result = r.ok ? `exit ${r.exitCode ?? 0} ${String(r.stdout || '').slice(0, 100)}` : `exec failed: ${r.error || r.stderr || 'unknown'}`;
  run.history.push(rec);
  run.step++;
  return 'continue';
}

/** Start a GUI-agent run. Returns immediately — the loop is async. */
export async function computerUseStart(input: {
  agentId: string; goal: string; maxSteps?: number;
}): Promise<{ ok: boolean; runId?: string; error?: string }> {
  if (!IS_NODE) return { ok: false, error: 'node-only' };
  const agentId = String(input.agentId || '').trim();
  const goal = String(input.goal || '').trim();
  if (!agentId || !goal) return { ok: false, error: 'agentId and goal required' };
  const { ensureComputer } = await import('../cortex-agents/computer');
  const c = await ensureComputer(agentId);
  if (!c.ok) return { ok: false, error: c.error || 'computer unavailable' };

  const run: CuaRun = {
    id: `cua-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    agentId, goal, status: 'running', step: 1,
    maxSteps: Math.min(Math.max(1, Number(input.maxSteps) || DEFAULT_MAX_STEPS), MAX_STEPS_CAP),
    history: [], steer: [], stopRequested: false,
    startedAt: Date.now(),
  };
  runs.set(run.id, run);
  persist(run);

  // Drive the loop in the background — the tool call returns the runId so
  // the caller (or the user via steer/stop) can interact mid-flight.
  void (async () => {
    try {
      while (run.step <= run.maxSteps && run.status === 'running') {
        // Per-step ceiling: a hung screenshot/exec/vision call must not
        // wedge the run — count it as a failed step and keep going.
        const outcome = await Promise.race([
          step(run),
          new Promise<'timeout'>((res) => setTimeout(() => res('timeout'), STEP_TIMEOUT_MS)),
        ]);
        if (outcome === 'timeout' && run.status === 'running') {
          run.history.push({ step: run.step, ts: Date.now(), action: 'step-timeout', result: `step exceeded ${STEP_TIMEOUT_MS / 1000}s`, });
          run.step++;
          persist(run);
          continue;
        }
        persist(run);
        if (outcome !== 'continue') break;
      }
      if (run.status === 'running') { run.status = 'failed'; run.error = `max steps (${run.maxSteps}) reached`; }
    } catch (e: any) {
      run.status = 'failed';
      run.error = String(e?.message || e).slice(0, 200);
    }
    run.endedAt = Date.now();
    persist(run);
  })();

  return { ok: true, runId: run.id };
}

/** Steer a running (or recently ended) run — Skydive's interrupt-and-steer. */
export function computerUseSteer(runId: string, instruction: string): { ok: boolean; error?: string } {
  const run = loadRun(runId);
  if (!run) return { ok: false, error: 'run not found' };
  if (run.status !== 'running') return { ok: false, error: `run is ${run.status}` };
  run.steer.push(String(instruction || '').slice(0, 300));
  persist(run);
  return { ok: true };
}

export function computerUseStop(runId: string): { ok: boolean; error?: string } {
  const run = loadRun(runId);
  if (!run) return { ok: false, error: 'run not found' };
  run.stopRequested = true;
  persist(run);
  return { ok: true };
}

export function computerUseStatus(runId?: string): any {
  if (runId) {
    const run = loadRun(runId);
    if (!run) return { ok: false, error: 'run not found' };
    return { ok: true, run };
  }
  const recent = [...runs.values()]
    .sort((a, b) => b.startedAt - a.startedAt)
    .slice(0, 10)
    .map((r) => ({ id: r.id, agentId: r.agentId, goal: r.goal.slice(0, 80), status: r.status, step: r.step, maxSteps: r.maxSteps, startedAt: r.startedAt }));
  return { ok: true, runs: recent };
}
