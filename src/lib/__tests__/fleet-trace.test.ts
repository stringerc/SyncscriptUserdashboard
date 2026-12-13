import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { recordFleetTrace, queryFleetTraces, getFleetTraceSummary } from '../cortex-agent/fleet-trace';
import { recordLockEvent } from '../cortex-agents/resource-locks';
import { AgentRuntime } from '../cortex-agents/runtime';

describe('Unified Fleet Causal Trace & Event Backbone', () => {
  let tmpState: string;
  const origState = process.env.CORTEX_AGENTS_STATE_DIR;

  beforeEach(() => {
    tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-fleet-trace-'));
    process.env.CORTEX_AGENTS_STATE_DIR = tmpState;
  });

  afterEach(() => {
    if (origState === undefined) delete process.env.CORTEX_AGENTS_STATE_DIR;
    else process.env.CORTEX_AGENTS_STATE_DIR = origState;
    fs.rmSync(tmpState, { recursive: true, force: true });
  });

  it('correlates task lifecycle, lock contention, predictive schedule, LLM call, and SLO burn in causalChains & sloCorrelations', async () => {
    const base = Date.now() - 5000;
    const taskId = 'task-causal-1';

    recordFleetTrace({ ts: base + 10, domain: 'task', kind: 'task.queued', agentId: 'builder', taskId, summary: '[builder] code_patch queued' });
    recordLockEvent({ ts: base + 20, type: 'waitfail', resource: 'file:/Users/Apple/syncscript/src/x.ts', taskId, durationMs: 420 });
    recordFleetTrace({ ts: base + 30, domain: 'scheduler', kind: 'task.schedule', severity: 'warn', taskId, durationMs: 1200, summary: 'Predictive reschedule +1200ms (lock contention)' });
    recordFleetTrace({ ts: base + 40, domain: 'llm', kind: 'llm.agents_llm', agentId: 'builder', taskId, provider: 'nvidia-nim-550b', model: 'nvidia/nemotron-3-ultra-550b-a55b', durationMs: 850, summary: 'nvidia-nim-550b → 200 (850ms)' });
    recordFleetTrace({ ts: base + 50, domain: 'slo', kind: 'slo.burn', severity: 'error', component: 'builder-latency', resource: 'task latency', summary: 'task latency [latency]: exceeded threshold' });
    recordFleetTrace({ ts: base + 60, domain: 'task', kind: 'task.failed', severity: 'error', agentId: 'builder', taskId, summary: '[builder] code_patch failed (lock contention timeout)' });

    const q = queryFleetTraces({ taskId, windowMinutes: 60 });
    expect(q.totalMatched).toBe(5); // slo.burn has no taskId
    expect(q.causalChains).toHaveLength(1);
    const chain = q.causalChains[0];
    expect(chain.taskId).toBe(taskId);
    expect(chain.finalStatus).toBe('failed');
    expect(chain.lockContentionCount).toBe(1);
    expect(chain.llmCallCount).toBe(1);
    expect(chain.modelsUsed).toContain('nvidia/nemotron-3-ultra-550b-a55b');
    expect(chain.sloBurnsNearby).toBe(1);
    expect(chain.steps.map((s) => s.kind)).toEqual([
      'task.queued',
      'lock.waitfail',
      'task.schedule',
      'llm.agents_llm',
      'task.failed',
    ]);

    const sloView = queryFleetTraces({ windowMinutes: 60 });
    expect(sloView.sloCorrelations).toHaveLength(1);
    expect(sloView.sloCorrelations[0].concurrentIssues.some((e) => e.kind === 'lock.waitfail')).toBe(true);
    expect(sloView.sloCorrelations[0].concurrentIssues.some((e) => e.kind === 'task.failed')).toBe(true);
    expect(sloView.hotResources[0].resource).toBe('file:/Users/Apple/syncscript/src/x.ts');
    expect(sloView.hotResources[0].contention).toBe(1);

    const summary = getFleetTraceSummary(60 * 60_000);
    expect(summary.lockContentions).toBe(1);
    expect(summary.sloBurns).toBe(1);
    expect(summary.totalEvents).toBeGreaterThanOrEqual(6);
  });

  it('captures real AgentRuntime task transitions and model health changes onto fleet-traces', async () => {
    const rt = new AgentRuntime();
    rt.registerWorker('scout', async (ctx) => {
      ctx.progress(1);
      return { ok: true };
    });
    const { task } = rt.submitTask('scout', 'research', 'traceable research job', { query: 'test' });
    await new Promise((r) => setTimeout(r, 150));

    const res = queryFleetTraces({ taskId: task!.id, windowMinutes: 10 });
    expect(res.events.some((e) => e.domain === 'task' && e.taskId === task!.id)).toBe(true);
    expect(res.causalChains[0]?.finalStatus).toBe('completed');
  });
});
