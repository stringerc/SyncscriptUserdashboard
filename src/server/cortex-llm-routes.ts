/**
 * Matrix-routed LLM proxy — extracted verbatim from vite.config.ts
 * (ELITE_AUDIT_2026-12 Phase 3): POST /api/cortex/agents/llm.
 * agentCors deferred.
 */
import { defenseSystemPrefix } from '../lib/cortex-agents/prompt-defense';
import { instinctsBlock } from '../lib/cortex-agents/instincts';
import type { RouteTier } from '../lib/cortex-agents/types';
import { getAgentRuntime } from '../lib/cortex-agents/runtime';
import { ensureSidecar } from '../lib/cortex-agent/sidecars';
import { getUnrestrictedState } from '../lib/cortex-agent/unrestricted-mode';
import { llmTokenBudget, llmTokensToday, recordLLMTrace } from './cortex-platform';

interface Deps {
  agentCors: (req: any, res: any) => void;
  isAllowedOrigin: (origin: string | undefined, hostHeader: string | undefined) => boolean;
  llmBudget: (req: any, res: any, lane: string) => boolean;
  providerFor: (name: string) => any;
}

/**
 * Normalize worker/proxy messages so inline system instructions keep system
 * authority, Anthropic receives concatenated system prompts, and conversational
 * turns retain user/assistant alternation. Exported for direct unit testing.
 */
export function buildProxyChatMessages(
  messages: any[],
  explicitSystem?: unknown,
  defenseContent?: string,
): { chatMessages: { role: 'system' | 'user' | 'assistant'; content: string }[]; firstUserText: string; anthropicSystem: string; anthropicMessages: { role: 'user' | 'assistant'; content: string }[] } {
  const inlineSystem: { role: 'system'; content: string }[] = [];
  const turns: { role: 'user' | 'assistant'; content: string }[] = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    const content = String(m?.content || '');
    if (!content) continue;
    if (m?.role === 'system') {
      inlineSystem.push({ role: 'system', content });
    } else if (m?.role === 'assistant') {
      turns.push({ role: 'assistant', content });
    } else {
      turns.push({ role: 'user', content });
    }
  }
  const sysMsg: { role: 'system'; content: string }[] = explicitSystem
    ? [{ role: 'system', content: String(explicitSystem) }]
    : [];
  const defenseMsg: { role: 'system'; content: string }[] = defenseContent
    ? [{ role: 'system', content: defenseContent }]
    : [];
  const chatMessages = [...defenseMsg, ...sysMsg, ...inlineSystem, ...turns];
  const firstUserText = turns.find((m) => m.role === 'user')?.content || '';
  const anthropicSystem = chatMessages
    .filter((m) => m.role === 'system')
    .map((m) => m.content)
    .join('\n\n');
  const anthropicMessages = turns.length ? turns : [{ role: 'user' as const, content: 'Proceed.' }];
  return { chatMessages, firstUserText, anthropicSystem, anthropicMessages };
}

export function registerCortexLlmProxyRoutes(server: any, deps: Deps): void {
  const { agentCors, isAllowedOrigin, llmBudget, providerFor } = deps;
  const agentRuntime = getAgentRuntime();
  // POST /api/cortex/agents/llm — matrix-routed chat completion for workers.
  // {tier?, agentId?, model?, messages, maxTokens?, system?}
  // Tries ordered lane candidates with provider failover; records probe
  // health on every attempt so the sentinel's picture stays live.
  server.middlewares.use('/api/cortex/agents/llm', async (req: any, res: any, next: any) => {
    const origin = req.headers.origin;
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
      return res.end();
    }
    if (req.method !== 'POST' || !isAllowedOrigin(origin, req.headers.host)) return next();
    if (!llmBudget(req, res, 'agents-llm')) return;
    const tokenBudget = llmTokenBudget();
    if (tokenBudget > 0 && llmTokensToday() >= tokenBudget) {
      agentCors(req, res); res.writeHead(429, { 'Retry-After': '3600' });
      return res.end(JSON.stringify({ ok: false, error: 'daily_token_budget_exceeded', tokensToday: llmTokensToday(), budget: tokenBudget }));
    }
    let body = '';
    req.on('data', (c: Buffer) => { body += c.toString(); });
    req.on('end', async () => {
      let parsed: any = {};
      try { parsed = JSON.parse(body || '{}'); } catch { }
      const messages = Array.isArray(parsed.messages) ? parsed.messages.slice(-12) : [];
      if (!messages.length) {
        agentCors(req, res); res.writeHead(400);
        return res.end(JSON.stringify({ ok: false, error: 'messages required' }));
      }
      const rawTier = typeof parsed.tier === 'string' ? parsed.tier.toLowerCase() : '';
      const wantsUnrestricted = rawTier === 'unrestricted' || rawTier === 'uncensored' || parsed.unrestricted === true || String(parsed.model || '').startsWith('mlx-abliterated:');
      const tier: RouteTier = ['fast', 'reason', 'deep'].includes(rawTier) ? (rawTier as RouteTier) : 'reason';
      const pin = agentRuntime.pinFor(parsed.agentId as any) || null;
      const override = typeof parsed.model === 'string' && parsed.model.includes(':') ? parsed.model : null;
      const unrestrictedState = getUnrestrictedState();
      const mlxPortUrl = `:${unrestrictedState.port || 8933}/`;
      const resolvedMlxProv = wantsUnrestricted ? providerFor('mlx-abliterated') : null;
      if (wantsUnrestricted && resolvedMlxProv?.url?.includes(mlxPortUrl)) {
        await ensureSidecar('mlx-abliterated', 90_000).catch(() => false);
      }
      // Lane fallback: a pinned/saturated tier degrades to the next lane
      // down (deep→reason→fast) instead of 503ing. Provider failover
      // inside the endpoint still applies; this only decides which lane's
      // candidate list to draw from. The response records the actual tier
      // used so callers can see the degradation honestly.
      const TIER_FALLBACK: Record<RouteTier, RouteTier[]> = {
        deep: ['reason', 'fast'],
        reason: ['fast'],
        fast: [],
      };
      let effectiveTier = wantsUnrestricted ? 'unrestricted' : tier;
      let candidates = override
        ? [{ provider: override.split(':')[0], model: override.split(':').slice(1).join(':') }]
        : wantsUnrestricted
          ? [
            { provider: 'mlx-abliterated', model: unrestrictedState.model },
            ...(unrestrictedState.allowPollinationsFallback
              ? [{ provider: 'pollinations-unrestricted', model: 'x-ai/grok-4.6' }]
              : []),
            ...(parsed.localOnly ? [] : agentRuntime.matrix.ordered(tier, pin)),
          ]
          : agentRuntime.matrix.ordered(tier, pin);
      if (!override && candidates.length) {
        const seenCand = new Set(candidates.map((c: any) => `${c.provider}:${c.model}`));
        for (const fb of TIER_FALLBACK[tier]) {
          for (const fc of agentRuntime.matrix.ordered(fb, pin)) {
            const k = `${fc.provider}:${fc.model}`;
            if (!seenCand.has(k)) {
              candidates.push(fc);
              seenCand.add(k);
            }
          }
        }
      }
      if (!override && !candidates.length) {
        for (const fb of TIER_FALLBACK[tier]) {
          const fbCandidates = agentRuntime.matrix.ordered(fb, pin);
          if (fbCandidates.length) {
            candidates = fbCandidates;
            effectiveTier = fb;
            break;
          }
        }
      }
      if (!candidates.length) {
        agentCors(req, res); res.writeHead(503);
        return res.end(JSON.stringify({ ok: false, error: `no usable ${tier}-lane models — all candidates down or cooling` }));
      }
      const maxTokens = Math.max(1, Math.min(Number(parsed.maxTokens) || 800, 8192));
      const temperature = Number.isFinite(Number(parsed.temperature))
        ? Math.max(0, Math.min(1, Number(parsed.temperature)))
        : 0.3;
      // Bound per-attempt timeout so one stalled provider/key cannot starve
      // fallback candidates within the caller's 150s bridge budget.
      const perAttemptTimeoutMs = Number.isFinite(Number(parsed.timeoutMs))
        ? Math.max(5_000, Math.min(45_000, Number(parsed.timeoutMs)))
        : 32_000;
      const requestDeadlineMs = Date.now() + 125_000;
      const { firstUserText } = buildProxyChatMessages(messages, parsed.system);
      const scopedInstincts = instinctsBlock({
        agentId: typeof parsed.agentId === 'string' ? parsed.agentId : undefined,
        ventureId: typeof parsed.ventureId === 'string' ? parsed.ventureId : undefined,
        instruction: firstUserText.slice(0, 500),
      });
      const defenseContent = defenseSystemPrefix(scopedInstincts || undefined);
      const { chatMessages, anthropicSystem, anthropicMessages } = buildProxyChatMessages(
        messages,
        parsed.system,
        defenseContent,
      );

          let lastErr = 'no provider succeeded';
          // Reasoning models (NIM nemotron/step) can spend the whole token
          // budget on reasoning_content and return content:null. When that
          // happens, retry the same candidate once with a larger budget
          // before counting it as a failure.
          const callProvider = async (cand: any, prov: any, tokens: number) => {
            // Same key-pool failover the chat/voice chains use: a dead primary
            // key (401/402/403) or saturated one (429) must not count as a
            // model failure — try backup keys before recording a probe miss.
            const keyPool = prov.keys && prov.keys.length > 0 ? prov.keys : (prov.backupKey ? [prov.key, prov.backupKey] : [prov.key]);
            let lastStatus = 0;
            for (let keyIdx = 0; keyIdx < keyPool.length; keyIdx++) {
              const remainingMs = requestDeadlineMs - Date.now();
              if (remainingMs < 4_000) return { httpStatus: lastStatus || 504, j: null };
              const attemptTimeoutMs = Math.min(perAttemptTimeoutMs, remainingMs);
              const currentKey = keyPool[keyIdx];
              if (prov.protocol === 'anthropic') {
                const r = await fetch(prov.url, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json', 'x-api-key': currentKey, 'anthropic-version': '2023-06-01' },
                  body: JSON.stringify({ model: cand.model, system: anthropicSystem, messages: anthropicMessages, max_tokens: tokens, temperature }),
                  signal: AbortSignal.timeout(attemptTimeoutMs),
                });
                if (!r.ok) {
                  lastStatus = r.status;
                  if ([401, 402, 403, 429].includes(r.status) && keyIdx < keyPool.length - 1) continue;
                  return { httpStatus: r.status, j: null };
                }
                const j: any = await r.json();
                const content = (j?.content || []).filter((b: any) => b.type === 'text').map((b: any) => b.text).join('');
                return { httpStatus: 200, j, content };
              }
              const r = await fetch(prov.url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${currentKey}` },
                body: JSON.stringify({ model: cand.model, messages: chatMessages, max_tokens: tokens, temperature, stream: false }),
                signal: AbortSignal.timeout(attemptTimeoutMs),
              });
              if (!r.ok) {
                lastStatus = r.status;
                if ([401, 402, 403, 429].includes(r.status) && keyIdx < keyPool.length - 1) continue;
                return { httpStatus: r.status, j: null };
              }
              const j: any = await r.json();
              const content = j?.choices?.[0]?.message?.content || '';
              const reasoning = j?.choices?.[0]?.message?.reasoning_content || '';
              return { httpStatus: 200, j, content, reasoning };
            }
            return { httpStatus: lastStatus || 0, j: null };
          };
          // Trace tap: one JSONL record per candidate attempt (initial call,
          // reasoning-starvation retry, and thrown errors). Tokens come from
          // the response usage block when the provider returns one.
          const traceLLMOutcome = (cand: any, out: any, ms: number, err?: unknown) => {
            const u: any = out?.j?.usage || {};
            recordLLMTrace({
              provider: cand.provider, model: cand.model,
              tier: effectiveTier,
              agentId: typeof parsed.agentId === 'string' ? parsed.agentId : undefined,
              taskId: typeof parsed.taskId === 'string' ? parsed.taskId : undefined,
              sessionId: typeof parsed.sessionId === 'string' ? parsed.sessionId : (typeof parsed.taskId === 'string' ? parsed.taskId : undefined),
              kind: 'agents/llm',
              status: err ? 'error' : (out?.httpStatus || 'error'),
              latencyMs: ms,
              tokensIn: Number(u.prompt_tokens ?? u.input_tokens) || undefined,
              tokensOut: Number(u.completion_tokens ?? u.output_tokens) || undefined,
              error: err ? String((err as any)?.message || err).slice(0, 200) : undefined,
            });
          };
      for (const cand of candidates.slice(0, 8)) {
        const prov = providerFor(cand.provider);
        if (!prov) { agentRuntime.matrix.recordProbe(cand.provider, cand.model, false); continue; }
        const started = Date.now();
        try {
          let out = await callProvider(cand, prov, maxTokens);
          traceLLMOutcome(cand, out, Date.now() - started);
          if (out.httpStatus !== 200) {
            lastErr = `${cand.provider} http ${out.httpStatus}`;
            const permanent = [401, 402, 403].includes(out.httpStatus);
            agentRuntime.matrix.recordProbe(cand.provider, cand.model, false, undefined, permanent);
            continue;
          }
          let content = out.content || '';
          let j: any = out.j;
          // Reasoning-starvation retry: content empty but the model did
          // reason → retry once only if headroom permits; otherwise fail over quickly.
          if (!content && out.reasoning && maxTokens < 2000 && requestDeadlineMs - Date.now() > 45_000) {
            const retryTokens = Math.min(4096, Math.max(maxTokens * 2, 2048));
            const retryStart = Date.now();
            const retry = await callProvider(cand, prov, retryTokens);
            traceLLMOutcome(cand, retry, Date.now() - retryStart);
            if (retry.httpStatus === 200) { out = retry; content = retry.content || ''; j = retry.j; }
          }
          if (!content) { lastErr = `${cand.provider} empty content`; agentRuntime.matrix.recordProbe(cand.provider, cand.model, false); continue; }
          agentRuntime.matrix.recordProbe(cand.provider, cand.model, true, Date.now() - started);
          // Token usage for per-task telemetry — OpenAI shape
          // (prompt/completion) and Anthropic shape (input/output).
          const u: any = j?.usage || {};
          const tokensIn = Number(u.prompt_tokens ?? u.input_tokens ?? 0) || undefined;
          const tokensOut = Number(u.completion_tokens ?? u.output_tokens ?? 0) || undefined;
          agentCors(req, res);
          return res.end(JSON.stringify({ ok: true, content, model: cand.model, provider: cand.provider, tier: effectiveTier, requestedTier: effectiveTier === tier ? undefined : tier, usage: tokensIn || tokensOut ? { tokensIn, tokensOut } : undefined }));
        } catch (e: any) {
          lastErr = `${cand.provider}: ${e?.message || e}`;
          traceLLMOutcome(cand, null, Date.now() - started, e);
          agentRuntime.matrix.recordProbe(cand.provider, cand.model, false);
        }
      }
      agentCors(req, res); res.writeHead(502);
      res.end(JSON.stringify({ ok: false, error: lastErr }));
    });
  });
}
