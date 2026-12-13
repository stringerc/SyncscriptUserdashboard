/**
 * Shared LLM provider circuit-breaker + call-trace tap + daily token budget.
 * Extracted from vite.config.ts — used by the nexus-guest handler, provider
 * probes, ambient observers, route modules, and the /api/cortex/traces endpoint.
 * Fire-and-forget: tracing can NEVER break a request.
 */
import path from 'path';
import * as fsSync from 'fs';
import { recordFleetTrace } from '../lib/cortex-agent/fleet-trace';

// Provider circuit breaker — a provider that returns 429/5xx or errors gets a
// cooldown so every request doesn't pay a dead roundtrip before failing over.
const providerCooldown = new Map<string, number>();
function providerCooling(name: string): boolean {
  const until = providerCooldown.get(name) || 0;
  if (until > Date.now()) return true;
  if (until) providerCooldown.delete(name);
  return false;
}
function tripProvider(name: string, status?: number) {
  // Token-bucket 429s (esp. daily limits) deserve a rest; auth failures
  // (401/403) won't self-heal either; transient network/5xx errors a short one.
  // 429s cool for 90s — most provider rate limits are per-minute windows, and
  // a shorter rest recovers burst capacity without hammering a daily cap.
  const ms = status === 429 ? 90_000
    : status === 401 || status === 403 ? 10 * 60_000
      : 20_000;
  providerCooldown.set(name, Date.now() + ms);
}

// ── LLM call trace tap (read-only observability) ─────────────────────
// One JSONL record per outbound provider completion call, surfaced by
// GET /api/cortex/traces. Fire-and-forget: everything is wrapped in
// try/catch so tracing can NEVER break a request.
const LLM_TRACES_FILE = () => path.join(
  process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime'),
  'llm-traces.jsonl',
);
function recordLLMTrace(rec: {
  provider?: string; model?: string; tier?: string; agentId?: string;
  sessionId?: string; taskId?: string; kind?: string; status?: number | string;
  latencyMs?: number; tokensIn?: number; tokensOut?: number; error?: string;
  keyIndex?: number;
}) {
  try {
    const file = LLM_TRACES_FILE();
    fsSync.mkdirSync(path.dirname(file), { recursive: true });
    // Bound the file: past ~4MB keep only the newest ~4000 records.
    try {
      if (fsSync.statSync(file).size > 4 * 1024 * 1024) {
        const kept = fsSync.readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-4000);
        fsSync.writeFileSync(file, kept.join('\n') + '\n', 'utf8');
      }
    } catch { }
    fsSync.appendFileSync(file, JSON.stringify({ ts: Date.now(), ...rec }) + '\n', 'utf8');
  } catch { /* tracing is best-effort — never break the request */ }
  // Forward non-probe LLM calls onto the unified causal trace bus.
  if (rec.kind !== 'probe') {
    const numStatus = typeof rec.status === 'number' ? rec.status : Number(rec.status);
    const failed = Boolean(rec.error) || rec.status === 'error' || (Number.isFinite(numStatus) && numStatus >= 400);
    const taskId = rec.taskId || (rec.sessionId?.startsWith('task-') ? rec.sessionId : undefined);
    recordFleetTrace({
      domain: 'llm',
      kind: rec.kind ? `llm.${rec.kind.replace(/\//g, '_')}` : 'llm.call',
      severity: rec.error || (Number.isFinite(numStatus) && numStatus >= 500) ? 'error' : failed ? 'warn' : 'info',
      agentId: rec.agentId,
      sessionId: rec.sessionId,
      taskId,
      correlationId: taskId || rec.sessionId,
      provider: rec.provider,
      model: rec.model,
      resource: rec.provider && rec.model ? `${rec.provider}:${rec.model}` : rec.model,
      durationMs: rec.latencyMs,
      summary: `${rec.provider || 'llm'}:${rec.model || '?'} → ${rec.status ?? (rec.error ? 'error' : 'ok')}${rec.latencyMs != null ? ` (${rec.latencyMs}ms)` : ''}`,
      detail: { tier: rec.tier, status: rec.status, tokensIn: rec.tokensIn, tokensOut: rec.tokensOut, error: rec.error },
    });
  }
  // Daily token accumulator (ELITE_AUDIT_2026-12 Phase 2): every traced call
  // feeds the budget counter so paid-LLM burn is enforceable, not just logged.
  try {
    const today = new Date().toISOString().slice(0, 10);
    if (llmDaily.day !== today) { llmDaily.day = today; llmDaily.tokens = 0; }
    llmDaily.tokens += (rec.tokensIn || 0) + (rec.tokensOut || 0);
  } catch { }
}

const llmDaily = { day: '', tokens: 0 };
function llmTokensToday(): number {
  const today = new Date().toISOString().slice(0, 10);
  return llmDaily.day === today ? llmDaily.tokens : 0;
}
// Env-tunable daily token ceiling across all traced LLM calls. Default 20M —
// generous for local/free lanes, a hard stop before a leaked tunnel burns
// paid keys into five figures. Set CORTEX_DAILY_TOKEN_BUDGET=0 to disable.
function llmTokenBudget(): number {
  const v = Number(process.env.CORTEX_DAILY_TOKEN_BUDGET);
  return Number.isFinite(v) ? v : 20_000_000;
}

export { providerCooldown, providerCooling, tripProvider, LLM_TRACES_FILE, recordLLMTrace, llmTokensToday, llmTokenBudget };
