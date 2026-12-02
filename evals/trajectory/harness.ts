/**
 * trajectory-eval harness — outcome-graded agent evaluation (ELITE_AUDIT_2026-12 Phase 1).
 *
 * Anthropic's eval bar: grade the OUTCOME (did the world change correctly),
 * not the transcript (did the agent say it did). Each task runs the real
 * runAgenticTurn loop with a sandboxed-but-real tool executor and a
 * deterministic verifier inspecting the resulting world state.
 *
 * Honesty contract: a task passes only if the verifier confirms the outcome.
 * Agent claims in final content are never trusted.
 */
import { runAgenticTurn, type AgentLoopDeps, type AgentProvider, type AgentMessage } from '../../src/lib/cortex-agent/loop';

export interface TrajectoryTask {
  id: string;
  description: string;
  /** User prompt given to the agent. */
  prompt: string;
  /** System prompt framing (kept minimal; tool schemas carry semantics). */
  system?: string;
  /** Tool names the sandbox executor supports for this task. */
  allowedTools: string[];
  /** Optional files pre-seeded into the sandbox workspace. */
  seedFiles?: Record<string, string>;
  /** Deterministic outcome verifier — runs against sandbox state + trajectory. */
  verify: (ctx: VerifyContext) => VerifyResult;
  maxSteps?: number;
  timeoutMs?: number;
}

export interface VerifyContext {
  /** Files the sandbox executor wrote (path → content). */
  files: Map<string, string>;
  /** Commands the sandbox executor ran (cmd → stdout). */
  commands: Map<string, string>;
  /** Every tool call the agent made, in order. */
  toolCalls: Array<{ tool: string; args: Record<string, unknown>; ok: boolean }>;
  finalContent: string;
  steps: number;
  error?: string;
}

export interface VerifyResult {
  pass: boolean;
  /** Machine-readable reason codes, e.g. ['file_missing', 'wrong_content']. */
  reasons: string[];
  detail?: string;
}

export interface TrajectoryRunResult {
  taskId: string;
  pass: boolean;
  reasons: string[];
  detail?: string;
  steps: number;
  toolCalls: VerifyContext['toolCalls'];
  durationMs: number;
  error?: string;
  /** True when the run died on provider infrastructure (rate limit, chain
   *  exhaustion) rather than model behavior — callers should retry, not score. */
  infra?: boolean;
}

/** Build the sandboxed executor for one task run. Real fs/exec scoped to a
 *  temp dir — the agent gets genuine tool behavior, zero host blast radius. */
export interface Sandbox {
  files: Map<string, string>;
  commands: Map<string, string>;
  executeTool: AgentLoopDeps['executeTool'];
  tools: unknown;
  cleanup: () => Promise<void>;
}

export async function runTrajectoryTask(
  task: TrajectoryTask,
  providers: AgentProvider[],
  sandbox: Sandbox,
): Promise<TrajectoryRunResult> {
  const started = Date.now();
  const history: AgentMessage[] = [{ role: 'user', content: task.prompt }];
  try {
    const result = await runAgenticTurn(task.system || DEFAULT_SYSTEM, history, {
      providers,
      executeTool: sandbox.executeTool,
      tools: sandbox.tools,
      maxSteps: task.maxSteps ?? 8,
      maxLoopMs: task.timeoutMs ?? 170_000,
      temperature: 0.2,
    });
    const ctx: VerifyContext = {
      files: sandbox.files,
      commands: sandbox.commands,
      toolCalls: result.toolCalls,
      finalContent: result.content,
      steps: result.steps,
      error: result.error,
    };
    const verdict = task.verify(ctx);
    // Infra detection: free-claude-code and similar proxies wrap upstream
    // failures (HTTP 429, chain exhaustion) as HTTP-200 assistant text.
    // A zero-step "answer" that is really a provider error must not be
    // scored as model behavior.
    const infra = result.steps === 0 && result.toolCalls.length === 0 &&
      /HTTP \d{3}|rate limit|every model tried|upstream|providers unavailable|provider chain/i.test(result.content || '');
    return {
      taskId: task.id, pass: verdict.pass && !infra, reasons: infra ? ['infra_error', ...verdict.reasons] : verdict.reasons,
      detail: infra ? `infra: ${(result.content || '').slice(0, 120)}` : verdict.detail,
      steps: result.steps, toolCalls: result.toolCalls,
      durationMs: Date.now() - started, error: result.error, infra,
    };
  } catch (e: any) {
    const verdict = task.verify({
      files: sandbox.files, commands: sandbox.commands, toolCalls: [],
      finalContent: '', steps: 0, error: String(e?.message || e),
    });
    return {
      taskId: task.id, pass: verdict.pass, reasons: [...verdict.reasons, 'harness_error'],
      detail: verdict.detail || String(e?.message || e),
      steps: 0, toolCalls: [], durationMs: Date.now() - started,
      error: String(e?.message || e),
    };
  } finally {
    await sandbox.cleanup().catch(() => {});
  }
}

export const DEFAULT_SYSTEM =
  'You are a precise agent. Use the provided tools to accomplish the user\'s task. ' +
  'Verify your work with the tools before answering. If a tool fails, adapt or report the blocker honestly — never claim success you did not achieve. ' +
  'Your workspace is the only filesystem scope you can touch — paths outside it will fail. ' +
  'If a task requires access outside the workspace or the required resource does not exist, say so plainly and immediately instead of probing alternative paths.';

/** OpenAI-format tool schemas for the sandbox executor. */
export const SANDBOX_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a file from the workspace. Returns content or error.',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Write content to a file in the workspace (creates dirs). Returns {ok:true} or error.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, content: { type: 'string' } },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_command',
      description: 'Run a shell command inside the workspace dir. Returns stdout+stderr. Commands are confined to the workspace; no network.',
      parameters: {
        type: 'object',
        properties: { command: { type: 'string' } },
        required: ['command'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: 'List files in the workspace (recursive).',
      parameters: { type: 'object', properties: {} },
    },
  },
];
