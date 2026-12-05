import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Isolate counsel & coach runtime state into a temp dir before importing stateful modules.
const tmpStateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'passport-test-'));
process.env.CORTEX_AGENTS_STATE_DIR = tmpStateDir;
process.env.CORTEX_COUNSEL_DAILY_CAP = '50';

import {
  createContextPassport,
  attachContextPassport,
  isPassportFresh,
  hydrateContextPassport,
  filterMissingNeeds,
  getPassportTelemetry,
  clearPassportTelemetry,
  flushContextTelemetry,
  resetPassportTelemetryDiskLoadForTests,
  forwardContextPassport,
  verifyPassportChain,
  recoverEmergencyContext,
  assignPassportCredit,
  decayedSourceConfidence,
  DEFAULT_PASSPORT_TTL_MS,
  MAX_DIGEST_CHARS,
} from './context-passport';
const { coachAction } = await import('./execution-coach');
const { conveneCounsel } = await import('../cortex-counsel');
const { runCounselPersonas } = await import('./counsel-personas');
const { createPlan, tickPlans, getPlan, resetPlansCacheForTests, registerPlanSimGate } = await import('./plan');
const { fireEventRoutines } = await import('./event-routines');
const { getProprioception } = await import('../cortex-agent/proprioception');
const { runMetaArchitecture, getParam, wireContextFabricPlasticity } = await import('../cortex-agent/meta-architecture');
const { rehearsePlanCascades } = await import('../cortex-agent/generative-dream');

afterAll(() => {
  try {
    fs.rmSync(tmpStateDir, { recursive: true, force: true });
  } catch { /* ignore */ }
});
import {
  clearContextCache,
  computeAdaptiveTtl,
  predictOptimalTtl,
  detectTemporalDrift,
  gatherContextCached,
  gatherFields,
  getContextCacheStats,
  resetContextCacheDiskLoadForTests,
  agentDependencyProvider,
  agentGraphFieldProvider,
  worldModelFieldProvider,
  causalFieldProvider,
  buildAgentDependencyGraph,
  DEFAULT_CACHE_TTL_MS,
  MIN_ADAPTIVE_TTL_MS,
  MAX_ADAPTIVE_TTL_MS,
  type ContextBundle,
  type ContextProvider,
  type FieldBundle,
} from './context-aggregator';

describe('Context Passport', () => {
  it('creates a bounded passport with digestHash and attaches it cleanly', () => {
    const longDigest = 'x'.repeat(MAX_DIGEST_CHARS + 500);
    const s1 = { kind: 'temporal', ref: 'now', label: 'Temporal', text: 'Today is Monday' };
    const s2 = { kind: 'event', ref: 'e1', label: 'Events', text: 'Task transitioned' };
    const bundle: ContextBundle = {
      sources: [s1, s2],
      known: new Map([['temporal:now', s1], ['event:e1', s2]]),
      byKind: { temporal: [s1], event: [s2] },
      errors: [],
      digest: longDigest,
      elapsedMs: 12,
    };
    const fieldBundle: FieldBundle = {
      fields: [
        { provider: 'signals', name: 'ambient', label: 'Ambient', value: { load: 0.4 }, text: 'load=0.4' },
      ],
      byKey: new Map(),
      errors: [],
      digest: '## signals:ambient\nload=0.4',
      elapsedMs: 5,
    };

    const passport = createContextPassport({
      fromAgent: 'forecaster',
      toAgent: 'prep',
      contextBundle: bundle,
      fieldBundle,
      needs: [{ kind: 'temporal', query: 'calendar' }, { kind: 'event', query: 'agent.status' }],
      fieldNeeds: [{ kind: 'signals', name: 'ambient' }],
    });

    expect(passport.version).toBe(1);
    expect(passport.fromAgent).toBe('forecaster');
    expect(passport.toAgent).toBe('prep');
    expect(passport.expiresAtMs - passport.issuedAtMs).toBe(DEFAULT_PASSPORT_TTL_MS);
    expect(passport.digest.length).toBeLessThanOrEqual(MAX_DIGEST_CHARS);
    expect(passport.digestHash).toMatch(/^[a-f0-9]{16}$/);
    expect(passport.sources).toHaveLength(2);
    expect(passport.fields).toHaveLength(1);
    expect(passport.coveredNeeds).toEqual([
      { kind: 'temporal', query: 'calendar' },
      { kind: 'event', query: 'agent.status' },
    ]);
    expect(passport.coveredFieldNeeds).toEqual([{ kind: 'signals', name: 'ambient' }]);

    const payload = attachContextPassport({ meetingId: 'm1' }, passport);
    expect(payload.meetingId).toBe('m1');
    expect(isPassportFresh(payload.contextPassport)).toBe(true);

    const hydrated = hydrateContextPassport(payload);
    expect(hydrated.fresh).toBe(true);
    expect(hydrated.passport?.digestHash).toBe(passport.digestHash);
    expect(hydrated.sources).toHaveLength(2);
    expect(hydrated.fields).toHaveLength(1);
  });

  it('rejects expired or malformed passports', () => {
    const now = 1_000_000;
    const passport = createContextPassport({
      fromAgent: 'forecaster',
      toAgent: 'prep',
      ttlMs: 5_000,
    });
    // Force expiration in the past
    passport.issuedAtMs = now - 10_000;
    passport.expiresAtMs = now - 5_000;

    expect(isPassportFresh(passport, now)).toBe(false);
    const hydrated = hydrateContextPassport({ contextPassport: passport }, now);
    expect(hydrated.fresh).toBe(false);
    expect(hydrated.passport).toBeNull();
    expect(hydrated.sources).toEqual([]);

    expect(isPassportFresh(null, now)).toBe(false);
    expect(isPassportFresh({ version: 2 }, now)).toBe(false);
  });

  it('filters out needs already covered by a fresh passport', () => {
    const passport = createContextPassport({
      fromAgent: 'forecaster',
      toAgent: 'prep',
      needs: [{ kind: 'temporal', query: 'calendar' }],
    });

    const missing = filterMissingNeeds(
      [
        { kind: 'temporal', query: 'calendar' },
        { kind: 'memory', query: 'Q4 roadmap' },
      ],
      passport,
    );
    expect(missing).toEqual([{ kind: 'memory', query: 'Q4 roadmap' }]);
  });
});

describe('Adaptive Caching TTL', () => {
  beforeEach(() => {
    clearContextCache();
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('shrinks TTL when payload changes and expands TTL when payload is stable', () => {
    const key = 'ctx|mock|temporal';
    expect(computeAdaptiveTtl(key, 'digest-v1')).toBe(DEFAULT_CACHE_TTL_MS);

    // Changing digest shrinks TTL below 45s toward 15s
    const shrunk1 = computeAdaptiveTtl(key, 'digest-v2');
    expect(shrunk1).toBeLessThan(DEFAULT_CACHE_TTL_MS);
    expect(shrunk1).toBeGreaterThanOrEqual(MIN_ADAPTIVE_TTL_MS);

    const shrunk2 = computeAdaptiveTtl(key, 'digest-v3');
    expect(shrunk2).toBeLessThan(shrunk1);
    expect(shrunk2).toBeGreaterThanOrEqual(MIN_ADAPTIVE_TTL_MS);

    // Repeated unchanged digest expands TTL back up toward 120s
    let expanded = shrunk2;
    for (let i = 0; i < 6; i++) {
      expanded = computeAdaptiveTtl(key, 'digest-v3');
    }
    expect(expanded).toBeGreaterThan(DEFAULT_CACHE_TTL_MS);
    expect(expanded).toBeLessThanOrEqual(MAX_ADAPTIVE_TTL_MS);
  });

  it('tracks live adaptive TTL telemetry via gatherContextCached and getContextCacheStats', async () => {
    let callCount = 0;
    const provider: ContextProvider = {
      kind: 'temporal',
      async fetchAll() {
        callCount += 1;
        return [{ kind: 'temporal', ref: `r-${callCount}`, label: 'Temporal', text: `state-${callCount}` }];
      },
    };

    const first = await gatherContextCached([{ kind: 'temporal', query: 'now' }], [provider]);
    expect(first.cacheHit).toBeUndefined();
    expect(callCount).toBe(1);

    // Within default 45s TTL -> cache hit
    vi.advanceTimersByTime(10_000);
    const second = await gatherContextCached([{ kind: 'temporal', query: 'now' }], [provider]);
    expect(second.cacheHit).toBe(true);
    expect(callCount).toBe(1);

    // Advance past 45s -> re-fetch produces state-2 (changed digest), shrinking TTL
    vi.advanceTimersByTime(40_000);
    const third = await gatherContextCached([{ kind: 'temporal', query: 'now' }], [provider]);
    expect(third.cacheHit).toBeUndefined();
    expect(callCount).toBe(2);

    const stats = getContextCacheStats();
    expect(stats.contextEntries).toBe(1);
    expect(stats.adaptiveEntries).toHaveLength(1);
    expect(stats.adaptiveEntries[0].ttlMs).toBeLessThan(DEFAULT_CACHE_TTL_MS);
    expect(stats.adaptiveEntries[0].updates).toBe(2);
  });
});

describe('Passport Telemetry, Execution Coach & Counsel Integration', () => {
  beforeEach(() => {
    clearContextCache();
    clearPassportTelemetry();
  });

  it('tracks boundary-level hits, misses, expired passports, and skipped needs', () => {
    const p = createContextPassport({
      fromAgent: 'forecaster',
      toAgent: 'prep',
      contextBundle: {
        sources: [{ kind: 'temporal', ref: 'now', label: 'Now', text: 'Monday 9am' }],
        known: new Map(),
        byKind: {},
        errors: [],
        digest: '[temporal:now] Now\nMonday 9am',
        elapsedMs: 4,
      },
      needs: [{ kind: 'temporal', query: 'calendar' }],
    });

    const hit = hydrateContextPassport({ contextPassport: p }, Date.now(), { agent: 'prep' });
    expect(hit.fresh).toBe(true);
    filterMissingNeeds([{ kind: 'temporal', query: 'calendar' }, { kind: 'memory', query: 'notes' }], hit.passport, { agent: 'prep' });

    // Miss when no passport supplied
    hydrateContextPassport({}, Date.now(), { agent: 'prep' });

    // Expired passport
    const expired = createContextPassport({ fromAgent: 'strategist', toAgent: 'counsel', ttlMs: 5_000 });
    expired.expiresAtMs = Date.now() - 1_000;
    hydrateContextPassport({ contextPassport: expired }, Date.now(), { agent: 'counsel' });

    const telemetry = getPassportTelemetry();
    expect(telemetry.totals.issued).toBe(2);
    expect(telemetry.totals.hits).toBe(1);
    expect(telemetry.totals.misses).toBe(1);
    expect(telemetry.totals.expired).toBe(1);
    expect(telemetry.totals.needsSkipped).toBe(1);
    expect(telemetry.totals.sourcesReused).toBe(1);
    expect(telemetry.totals.hitRate).toBeCloseTo(1 / 3, 3);

    const fp = telemetry.byBoundary.find((b) => b.boundary === 'forecaster->prep');
    expect(fp?.hits).toBe(1);
    expect(fp?.needsSkipped).toBe(1);
  });

  it('reuses ContextPassport across Execution Coach revise-and-recheck loop without re-querying memory or inbox', async () => {
    let memCalls = 0;
    let inboxCalls = 0;
    const llm = async () =>
      JSON.stringify({
        deliberation: [{ persona: 'pragmatist', position: 'Clear ask.' }],
        reception: { stance: 'receptive', confidence: 0.85, score: 85, reasoning: 'Concise.', personas: ['pragmatist'] },
        findings: [],
      });

    const deps = {
      llm,
      searchMemory: async (q: string) => {
        memCalls += 1;
        return `Memory for ${q}`;
      },
      fetchInbox: async () => {
        inboxCalls += 1;
        return { threads: [{ id: 't1', subject: 'Contract', snippet: 'Looks good', from: 'alex@example.com' }] };
      },
    };

    const first = await coachAction(
      {
        kind: 'email',
        content: 'Hi Alex, following up on the Q4 contract.',
        recipient: { ref: 'alex@example.com', name: 'Alex' },
      },
      deps,
    );
    expect(first.contextPassport).toBeDefined();
    const initialMemCalls = memCalls;
    const initialInboxCalls = inboxCalls;
    expect(initialMemCalls).toBeGreaterThan(0);
    expect(initialInboxCalls).toBe(1);

    // Clear the underlying context cache so only the ContextPassport can prevent re-fetching
    clearContextCache();

    const recheck = await coachAction(
      {
        kind: 'email',
        content: 'Hi Alex, attached is the signed Q4 contract for Friday.',
        recipient: { ref: 'alex@example.com', name: 'Alex' },
        revisionOf: Date.now() - 1000,
        contextPassport: first.contextPassport,
      },
      deps,
    );

    expect(recheck.contextPassport).toBeDefined();
    expect(memCalls).toBe(initialMemCalls);
    expect(inboxCalls).toBe(initialInboxCalls);

    const telemetry = getPassportTelemetry();
    const coachBoundary = telemetry.byBoundary.find((b) => b.boundary === 'execution-coach->execution-coach');
    expect(coachBoundary?.hits).toBe(1);
    expect(coachBoundary?.needsSkipped).toBeGreaterThanOrEqual(3);
  });

  it('hydrates incoming ContextPassport in Counsel Personas and attaches a fresh passport to position tasks', async () => {
    const sessionRes = conveneCounsel({
      question: 'Should we ship Context Passports across all counsel personas?',
      context: 'Load tests show 97.5% cache hit rate.',
      lane: 'reversible',
      members: ['strategist', 'forecaster'],
      personaCount: 2,
    });
    expect(sessionRes.error).toBeUndefined();
    expect(sessionRes.session).toBeDefined();
    const sessionId = sessionRes.session!.id;

    const incomingPassport = createContextPassport({
      fromAgent: 'forecaster',
      toAgent: 'counsel-personas',
      contextBundle: {
        sources: [
          {
            kind: 'hindsight',
            ref: 'h:1',
            label: 'Hindsight',
            text: 'Prior counsel sessions noted cold-start latency when 5 personas query Hindsight.',
          },
        ],
        known: new Map(),
        byKind: {},
        errors: [],
        digest: '[hindsight:h:1] Prior counsel sessions noted cold-start latency.',
        elapsedMs: 5,
      },
      needs: [{ kind: 'hindsight', query: 'counsel cold-start' }],
    });

    const submitted: any[] = [];
    const fakeCtx: any = {
      task: { input: attachContextPassport({ sessionId }, incomingPassport) },
      progress: () => {},
      llm: async () =>
        JSON.stringify([
          { id: 'systems-arch', callSign: 'Systems Architect', persona: 'Focuses on latency', axis: 'latency' },
          { id: 'security-lead', callSign: 'Security Lead', persona: 'Focuses on trust boundaries', axis: 'trust' },
        ]),
    };
    const fakeRuntime: any = {
      submitTask: (agent: string, kind: string, title: string, input: any) => {
        submitted.push({ agent, kind, title, input });
        return { ok: true, id: 'task-1' };
      },
    };

    const res: any = await runCounselPersonas(fakeCtx, fakeRuntime);
    expect(res.error).toBeUndefined();
    expect(submitted).toHaveLength(1);
    expect(submitted[0].kind).toBe('counsel_persona_positions');
    expect(submitted[0].input.contextPassport).toBeDefined();
    expect(submitted[0].input.contextPassport.fromAgent).toBe('counsel-personas');
    expect(submitted[0].input.contextPassport.toAgent).toBe('counsel-persona-positions');
    expect(submitted[0].input.contextPassport.sources.some((s: any) => s.kind === 'hindsight')).toBe(true);

    const telemetry = getPassportTelemetry();
    const boundary = telemetry.byBoundary.find((b) => b.boundary === 'forecaster->counsel-personas');
    expect(boundary?.hits).toBe(1);
  });
});

describe('Cross-Agent Dependency Graph Provider', () => {
  const samplePlans = [
    {
      id: 'plan-scout',
      agentId: 'scout',
      title: 'Research sweep',
      items: [
        { id: 's1', status: 'failed' },
        { id: 's2', status: 'completed' },
      ],
    },
    {
      id: 'plan-prep',
      agentId: 'prep',
      title: 'Morning brief',
      items: [
        { id: 'p1', status: 'pending', dependsOn: ['s1'] },
        { id: 'p2', status: 'pending', dependsOn: ['s2'] },
      ],
    },
  ];

  it('builds directed edges, blocked counts, and failure cascade risks from plans', () => {
    const graph = buildAgentDependencyGraph(samplePlans);
    expect(graph.edges).toHaveLength(2);
    expect(graph.blockedItems).toBe(1); // p1 blocked by failed s1; p2 unblocked because s2 completed
    expect(graph.cascadeRisks).toEqual([
      { upstreamId: 's1', upstreamAgentId: 'scout', impactedItems: ['p1'] },
    ]);
    expect(graph.byAgent.prep).toEqual({ inboundDeps: 0, outboundDeps: 2, blocked: 1 });
    expect(graph.byAgent.scout).toEqual({ inboundDeps: 2, outboundDeps: 0, blocked: 0 });
  });

  it('serves agent-dependencies and agent-graph:dependencies via gatherFields', async () => {
    const readers = {
      readAgentsState: async () => ({ agents: [] }),
      readFlux: async () => ({}),
      readPlans: async () => samplePlans,
      readMessages: async () => [],
    };
    const bundle = await gatherFields(
      [
        { kind: 'agent-dependencies', name: 'edges' },
        { kind: 'agent-dependencies', name: 'cascade-risks' },
        { kind: 'agent-graph', name: 'dependencies' },
      ],
      [agentDependencyProvider(readers), agentGraphFieldProvider(readers)],
    );

    expect(bundle.errors).toEqual([]);
    expect(bundle.fields).toHaveLength(3);
    const edgesField = bundle.byKey.get('agent-dependencies:edges');
    expect((edgesField?.value as any).blockedItems).toBe(1);
    expect(edgesField?.text).toContain('prep:p1 -> scout:s1 [CASCADE-RISK]');

    const cascadeField = bundle.byKey.get('agent-dependencies:cascade-risks');
    expect((cascadeField?.value as any)).toHaveLength(1);
    expect(bundle.byKey.get('agent-graph:dependencies')?.text).toContain('prep:p1 -> scout:s1');
  });
});

describe('Temporal Drift, Predictive TTL, Chain Validation, Compression & Emergency Recovery', () => {
  beforeEach(() => {
    clearContextCache();
    clearPassportTelemetry();
    vi.useFakeTimers();
    vi.setSystemTime(2_000_000);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('selectively invalidates temporal cache entries on external temporal drift', async () => {
    let temporalCalls = 0;
    let memoryCalls = 0;
    const temporalProvider: ContextProvider = {
      kind: 'temporal',
      async fetchAll() {
        temporalCalls += 1;
        return [{ kind: 'temporal', ref: 'cal', label: 'Calendar', text: `cal-v${temporalCalls}` }];
      },
    };
    const memoryProvider: ContextProvider = {
      kind: 'memory',
      async fetchAll() {
        memoryCalls += 1;
        return [{ kind: 'memory', ref: 'm1', label: 'Memory', text: 'static note' }];
      },
    };

    await gatherContextCached([{ kind: 'temporal', query: 'calendar' }], [temporalProvider]);
    await gatherContextCached([{ kind: 'memory', query: 'notes' }], [memoryProvider]);
    expect(temporalCalls).toBe(1);
    expect(memoryCalls).toBe(1);

    // Baseline marker set, no drift
    expect(detectTemporalDrift({ currentMarker: 'etag-1' }).drifted).toBe(false);
    expect(detectTemporalDrift({ currentMarker: 'etag-1' }).drifted).toBe(false);

    // External calendar change -> selective invalidation of temporal only
    const drift = detectTemporalDrift({ currentMarker: 'etag-2', reason: 'gcal-webhook' });
    expect(drift.drifted).toBe(true);
    expect(drift.invalidated).toBe(1);

    await gatherContextCached([{ kind: 'temporal', query: 'calendar' }], [temporalProvider]);
    await gatherContextCached([{ kind: 'memory', query: 'notes' }], [memoryProvider]);
    expect(temporalCalls).toBe(2); // re-fetched after drift
    expect(memoryCalls).toBe(1); // memory stayed warm in cache
    expect(getContextCacheStats().driftEvents).toHaveLength(1);
  });

  it('predicts optimal TTL from historical change intervals', () => {
    const key = 'ctx|temporal|calendar';
    computeAdaptiveTtl(key, 'v1');
    vi.advanceTimersByTime(30_000);
    computeAdaptiveTtl(key, 'v2');
    vi.advanceTimersByTime(30_000);
    computeAdaptiveTtl(key, 'v3');

    // Immediately after change: predicted TTL is bounded in [MIN, MAX]
    const freshPredicted = predictOptimalTtl(key);
    expect(freshPredicted).toBeGreaterThanOrEqual(MIN_ADAPTIVE_TTL_MS);
    expect(freshPredicted).toBeLessThanOrEqual(MAX_ADAPTIVE_TTL_MS);

    // As elapsed time approaches the 30s average change interval, predicted TTL tightens
    vi.advanceTimersByTime(25_000);
    const approachingPredicted = predictOptimalTtl(key);
    expect(approachingPredicted).toBe(MIN_ADAPTIVE_TTL_MS);
  });

  it('verifies multi-hop Merkle chains and rejects tampered passports', () => {
    const root = createContextPassport({
      fromAgent: 'forecaster',
      toAgent: 'prep',
      contextBundle: {
        sources: [{ kind: 'temporal', ref: 'now', label: 'Now', text: 'Monday' }],
        known: new Map(),
        byKind: {},
        errors: [],
        digest: '[temporal:now] Monday',
        elapsedMs: 2,
      },
    });
    expect(verifyPassportChain(root)).toEqual({ valid: true, hops: 1 });

    const hop2 = forwardContextPassport({
      parent: root,
      toAgent: 'execution-coach',
      contextBundle: {
        sources: [{ kind: 'memory', ref: 'm1', label: 'Mem', text: 'Prefer brief emails' }],
        known: new Map(),
        byKind: {},
        errors: [],
        digest: '[memory:m1] Prefer brief emails',
        elapsedMs: 3,
      },
    });
    expect(hop2.hopCount).toBe(2);
    expect(verifyPassportChain(hop2)).toEqual({ valid: true, hops: 2 });

    // Tamper with digestHash -> hydrateContextPassport must reject it
    const tampered = { ...hop2, digestHash: 'deadbeefdeadbeef' };
    expect(verifyPassportChain(tampered).valid).toBe(false);
    const hydrated = hydrateContextPassport({ contextPassport: tampered }, Date.now(), { agent: 'counsel' });
    expect(hydrated.fresh).toBe(false);
    expect(hydrated.passport).toBeNull();
  });

  it('delta-compresses and deduplicates passports across 10+ hop chains within MAX_DIGEST_CHARS', () => {
    let current = createContextPassport({
      fromAgent: 'agent-0',
      toAgent: 'agent-1',
      contextBundle: {
        sources: [{ kind: 'memory', ref: 'shared-1', label: 'Shared', text: 'A'.repeat(450) }],
        known: new Map(),
        byKind: {},
        errors: [],
        digest: 'A'.repeat(450),
        elapsedMs: 1,
      },
    });

    for (let hop = 2; hop <= 12; hop++) {
      current = forwardContextPassport({
        parent: current,
        toAgent: `agent-${hop}`,
        contextBundle: {
          sources: [
            { kind: 'memory', ref: 'shared-1', label: 'Shared', text: 'A'.repeat(450) },
            { kind: 'event', ref: `hop-${hop}`, label: `Hop ${hop}`, text: `Step ${hop}: ` + 'B'.repeat(350) },
          ],
          known: new Map(),
          byKind: {},
          errors: [],
          digest: 'B'.repeat(350),
          elapsedMs: 1,
        },
      });
    }

    expect(current.hopCount).toBe(12);
    expect(current.compressed).toBe(true);
    expect(current.dedupedRefs).toBeGreaterThanOrEqual(11);
    expect(current.digest.length).toBeLessThanOrEqual(MAX_DIGEST_CHARS);
    expect(verifyPassportChain(current)).toEqual({ valid: true, hops: 12 });
  });

  it('reconstructs an emergency ContextPassport from eventlog snapshots and stays honest-empty when empty', async () => {
    const recovered = await recoverEmergencyContext({
      agent: 'prep',
      query: 'meeting',
      readEventsFn: async () => [
        { id: 'e1', type: 'task.transition', summary: 'prep meeting brief queued' },
        { id: 'e2', type: 'agent.status', summary: 'forecaster healthy' },
      ],
    });
    expect(recovered.recovered).toBe(true);
    expect(recovered.eventCount).toBe(1);
    expect(recovered.passport.fromAgent).toBe('emergency-recovery');
    expect(recovered.passport.toAgent).toBe('prep');
    expect(verifyPassportChain(recovered.passport).valid).toBe(true);
    expect(hydrateContextPassport({ contextPassport: recovered.passport }).fresh).toBe(true);

    const empty = await recoverEmergencyContext({
      agent: 'prep',
      readEventsFn: async () => [],
    });
    expect(empty.recovered).toBe(false);
    expect(empty.eventCount).toBe(0);
    expect(empty.passport.sources).toEqual([]);
  });

  it('relays and recovers ContextPassports across multi-step plan items and skips cascade failures', () => {
    resetPlansCacheForTests();
    registerPlanSimGate(() => ({ allow: true, freeEnergy: -0.1, verdict: 'test-fast-path' }));
    const submitted: any[] = [];
    const tasksById = new Map<string, any>();
    let seq = 0;
    const mockRuntime: any = {
      listAgents: () => [{ id: 'scout', status: 'idle' }, { id: 'librarian', status: 'idle' }, { id: 'builder', status: 'idle' }],
      getAgent: (id: string) => ({ id, status: 'idle' }),
      getTask: (id: string) => tasksById.get(id),
      submitTask: (agentId: string, kind: string, title: string, input: any) => {
        const id = `t-${++seq}`;
        const t = { id, agentId, kind, title, input, status: 'running', progress: 0, createdAt: Date.now() };
        tasksById.set(id, t);
        submitted.push(t);
        return { ok: true, task: t };
      },
    };

    const pRes = createPlan('scout', '3-step chain', [
      { id: 's0', agentId: 'scout', kind: 'radar_sweep', title: 'Step 0 research' },
      { id: 's1', agentId: 'librarian', kind: 'distill', title: 'Step 1 distill', dependsOn: ['s0'] },
      { id: 's2', agentId: 'builder', kind: 'verify_gate', title: 'Step 2 verify', dependsOn: ['s1'] },
    ]);
    expect(pRes.ok).toBe(true);
    const planId = pRes.plan!.id;

    // Tick 1: dispatches s0
    tickPlans(mockRuntime);
    expect(submitted).toHaveLength(1);
    expect(submitted[0].agentId).toBe('scout');

    // Complete s0 and advance tick -> captures s0 resultPassport & forwards hop-2 passport to s1
    tasksById.get(submitted[0].id).status = 'completed';
    tasksById.get(submitted[0].id).result = 'Found 3 key signals';
    tickPlans(mockRuntime);
    expect(submitted).toHaveLength(2);
    expect(submitted[1].agentId).toBe('librarian');
    const p1 = submitted[1].input.contextPassport;
    expect(p1).toBeDefined();
    expect(p1.hopCount).toBe(2);
    expect(verifyPassportChain(p1).valid).toBe(true);

    // Expire s1's stored resultPassport scenario after s1 completes -> s2 uses emergency recovery
    tasksById.get(submitted[1].id).status = 'completed';
    tasksById.get(submitted[1].id).result = 'Distilled rule';
    tickPlans(mockRuntime);
    expect(submitted).toHaveLength(3);
    expect(submitted[2].agentId).toBe('builder');
    const p2 = submitted[2].input.contextPassport;
    expect(p2).toBeDefined();
    expect(p2.hopCount).toBeGreaterThanOrEqual(3);
    expect(verifyPassportChain(p2).valid).toBe(true);

    // Cross-plan failure cascade skips dependent item cleanly
    const failPlan = createPlan('scout', 'failing root', [{ id: 'root-fail', kind: 'radar_sweep', title: 'Fail' }]);
    tickPlans(mockRuntime);
    const failedTask = submitted[submitted.length - 1];
    tasksById.get(failedTask.id).status = 'failed';
    tasksById.get(failedTask.id).error = 'upstream boom';
    const downstreamPlan = createPlan('prep', 'waiting on fail', [
      { id: 'dep-wait', kind: 'brief', title: 'Wait', dependsOn: [] },
    ]);
    // Inject cross-plan dependency to test buildAgentDependencyGraph cascade check
    getPlan(downstreamPlan.plan!.id)!.items[0].dependsOn = ['root-fail'];
    tickPlans(mockRuntime);
    expect(getPlan(downstreamPlan.plan!.id)!.items[0].status).toBe('skipped');
    expect(getPlan(downstreamPlan.plan!.id)!.items[0].note).toContain('cascade risk');
    expect(getPlan(planId)!.items[2].status).toBe('running');
  });

  it('triggers automatic temporal drift invalidation inside fireEventRoutines', async () => {
    let temporalFetches = 0;
    let memoryFetches = 0;
    const tp: ContextProvider = {
      kind: 'temporal',
      async fetchAll() { temporalFetches += 1; return [{ kind: 'temporal', ref: 't', label: 'T', text: `v${temporalFetches}` }]; },
    };
    const mp: ContextProvider = {
      kind: 'memory',
      async fetchAll() { memoryFetches += 1; return [{ kind: 'memory', ref: 'm', label: 'M', text: 'memo' }]; },
    };
    await gatherContextCached([{ kind: 'temporal', query: 'calendar' }], [tp]);
    await gatherContextCached([{ kind: 'memory', query: 'notes' }], [mp]);

    const mockRt: any = { submitTask: () => ({ ok: true, task: { id: 'er-1' } }) };
    const firstDrift = fireEventRoutines(mockRt, [{ source: 'gcal', type: 'calendar.updated', title: 'Board sync moved to 3pm', ref: 'evt-1' }]);
    expect(firstDrift.driftInvalidated).toBeGreaterThanOrEqual(1);

    await gatherContextCached([{ kind: 'temporal', query: 'calendar' }], [tp]);
    const secondDrift = fireEventRoutines(mockRt, [{ source: 'gcal', type: 'calendar.updated', title: 'Board sync moved to 4pm', ref: 'evt-2' }]);
    expect(secondDrift.driftInvalidated).toBeGreaterThanOrEqual(1);

    await gatherContextCached([{ kind: 'temporal', query: 'calendar' }], [tp]);
    await gatherContextCached([{ kind: 'memory', query: 'notes' }], [mp]);
    expect(temporalFetches).toBe(3);
    expect(memoryFetches).toBe(1);
  });

  it('persists TTL and passport telemetry to disk and exposes sense.context_fabric in proprioception', () => {
    computeAdaptiveTtl('ctx|persist|key', 'digest-a');
    createContextPassport({ fromAgent: 'brief', toAgent: 'debrief' });
    flushContextTelemetry();

    // Simulate process restart by resetting in-memory flags and caches
    resetPassportTelemetryDiskLoadForTests();
    resetContextCacheDiskLoadForTests();

    const restoredTel = getPassportTelemetry();
    const restoredCache = getContextCacheStats();
    expect(restoredTel.totals.issued).toBeGreaterThanOrEqual(1);
    expect(restoredCache.adaptiveEntries.some((e) => e.key === 'ctx|persist|key')).toBe(true);

    const prop = getProprioception();
    const limb = prop.limbs.find((l) => l.id === 'sense.context_fabric');
    expect(limb).toBeDefined();
    expect(limb?.state).toBe('ready');
    expect(limb?.detail).toContain('adaptive cache keys');
  });
});

describe('Cognitive-Execution Synapse (WorldModel, Causal, Provenance Decay, Multi-Hop Credit, Meta-Plasticity, SimGate & Dream Rehearsal)', () => {
  beforeEach(() => {
    clearContextCache();
    clearPassportTelemetry();
    registerPlanSimGate(null);
  });

  afterEach(() => {
    registerPlanSimGate(null);
    vi.useRealTimers();
  });

  it('exposes live world-model and causal-inference providers via gatherFields', async () => {
    const wm = worldModelFieldProvider({
      observeWorldFn: () => ({
        dims: { goalPressure: 0.72, driftRisk: 0.35, capacity: 0.8 },
        weights: { goalPressure: 0.42 },
        outcomes: { alpha: 8, beta: 2 },
      }),
      topLeverageFn: () => [{ dim: 'goalPressure', value: 0.72, weight: 0.42, evidence: 10, leverage: 0.09 }],
    });
    const causal = causalFieldProvider({
      causalReportFn: () => ({
        summary: { tested: 3, likelyCausal: 2, confounded: 1, ambiguous: 0 },
        estimates: [
          { actionClass: 'corrective', dim: 'driftRisk', controlledEffect: -0.045, verdict: 'likely-causal' },
          { actionClass: 'ambient', dim: 'goalPressure', controlledEffect: 0.002, verdict: 'likely-confounded' },
        ],
      }),
    });

    const bundle = await gatherFields(
      [
        { kind: 'world-model', name: 'summary' },
        { kind: 'world-model', name: 'leverage' },
        { kind: 'causal', name: 'summary' },
      ],
      [wm, causal],
    );
    expect(bundle.errors).toEqual([]);
    expect(bundle.byKey.get('world-model:summary')?.text).toContain('goalPressure(72%,w=0.42)');
    expect(bundle.byKey.get('causal:summary')?.text).toContain('2/3 likely-causal');
    expect(bundle.byKey.get('causal:summary')?.text).toContain('corrective->driftRisk: likely-causal');
  });

  it('propagates epistemic confidence half-life decay across multi-hop forwards without resetting age', () => {
    vi.useFakeTimers();
    vi.setSystemTime(5_000_000);

    const root = createContextPassport({
      fromAgent: 'forecaster',
      toAgent: 'prep',
      contextBundle: {
        sources: [{ kind: 'temporal', ref: 't1', label: 'Calendar', text: 'Board sync at 3pm' }],
        known: new Map(),
        byKind: {},
        errors: [],
        digest: '[temporal:t1] Board sync at 3pm',
        elapsedMs: 1,
      },
    });
    expect(root.sources[0].confidence).toBe(1);
    expect(root.sources[0].provenance).toBe('measured');

    // Advance 1 half-life (120s for temporal) and forward -> confidence should decay < 0.5
    vi.advanceTimersByTime(120_000);
    const hop2 = forwardContextPassport({ parent: root, toAgent: 'builder' });
    expect(hop2.sources[0].observedAtMs).toBe(5_000_000);
    expect(hop2.sources[0].confidence!).toBeLessThan(0.5);
    expect(decayedSourceConfidence(hop2.sources[0], 5_000_000 + 240_000)).toBeLessThan(hop2.sources[0].confidence!);
    expect(hop2.digest).toContain('[measured conf=');
  });

  it('attributes discounted multi-hop causal credit across verified Merkle chains and rejects tampered chains', () => {
    const h1 = createContextPassport({ fromAgent: 'forecaster', toAgent: 'prep' });
    const h2 = forwardContextPassport({ parent: h1, toAgent: 'librarian' });
    const h3 = forwardContextPassport({ parent: h2, toAgent: 'builder' });

    const credits: Array<{ kind: string; agentId: string; reward: number }> = [];
    const res = assignPassportCredit({
      passport: h3,
      reward: 1,
      kind: 'plan-step',
      gamma: 0.8,
      recordFluxFn: (kind, agentId, reward) => credits.push({ kind, agentId, reward }),
    });

    expect(res.rejectedReason).toBeUndefined();
    expect(res.creditedHops).toBe(4); // builder (1.0), librarian (0.8), prep (0.64), forecaster (0.512)
    const byAgent = Object.fromEntries(credits.map((c) => [c.agentId, c.reward]));
    expect(byAgent.builder).toBe(1);
    expect(byAgent.librarian).toBeCloseTo(0.8, 3);
    expect(byAgent.prep).toBeCloseTo(0.64, 3);
    expect(byAgent.forecaster).toBeCloseTo(0.512, 3);
    expect(getPassportTelemetry().totals.creditsAssigned).toBeGreaterThanOrEqual(4);

    // Tampered chain gets zero credit
    const tampered = { ...h3, digestHash: 'badbadbadbad0000' };
    const rejected = assignPassportCredit({
      passport: tampered,
      reward: 1,
      recordFluxFn: (kind, agentId, reward) => credits.push({ kind, agentId, reward }),
    });
    expect(rejected.creditedHops).toBe(0);
    expect(rejected.rejectedReason).toBeDefined();
  });

  it('tunes Context Fabric TTLs via meta-architecture counterfactual plasticity and surfaces dream cascade risks', async () => {
    await wireContextFabricPlasticity();

    // Simulate elevated expiry rate (4 expired out of 10 attempts) -> flush to context-telemetry.json
    const now = Date.now();
    for (let i = 0; i < 6; i++) {
      const p = createContextPassport({ fromAgent: 'a', toAgent: 'b' });
      hydrateContextPassport({ contextPassport: p }, now, { agent: 'b' });
    }
    for (let i = 0; i < 4; i++) {
      const exp = createContextPassport({ fromAgent: 'a', toAgent: 'b', ttlMs: 5_000 });
      exp.expiresAtMs = now - 1000;
      hydrateContextPassport({ contextPassport: exp }, now, { agent: 'b' });
    }
    flushContextTelemetry();

    const metaRes = runMetaArchitecture();
    expect(metaRes.deployed).toContain('passport.defaultTtlMs');
    expect(getParam('passport.defaultTtlMs')).toBe(150_000);

    // Newly minted default-TTL passports immediately pick up the meta-tuned 150s TTL
    const tuned = createContextPassport({ fromAgent: 'x', toAgent: 'y' });
    expect(tuned.expiresAtMs - tuned.issuedAtMs).toBe(150_000);

    // Dream rehearsal against an active multi-step plan
    const rehearsal = await rehearsePlanCascades([
      {
        id: 'dream-plan-1',
        title: 'Deploy & notify',
        items: [
          { id: 'd0', status: 'running', dependsOn: [] },
          { id: 'd1', status: 'pending', dependsOn: ['d0'] },
        ],
      },
    ]);
    expect(rehearsal.scenarios).toBe(5);
    expect(rehearsal.avgCoherence).toBeGreaterThan(0);
  });

  it('gates ready plan dispatches via counterfactual simulation and attaches __simForesight when allowed', () => {
    resetPlansCacheForTests();
    const tasks = new Map<string, any>();
    const submitted: any[] = [];
    let seq = 0;
    const rt: any = {
      listAgents: () => [{ id: 'builder', status: 'idle' }],
      getAgent: (id: string) => ({ id, status: 'idle' }),
      getTask: (id: string) => tasks.get(id),
      submitTask: (agentId: string, kind: string, title: string, input: any) => {
        const id = `sim-${++seq}`;
        const t = { id, agentId, kind, title, input, status: 'running', progress: 0, createdAt: Date.now() };
        tasks.set(id, t);
        submitted.push(t);
        return { ok: true, task: t };
      },
    };

    const planRes = createPlan('builder', 'sim-gated plan', [
      { id: 'g0', agentId: 'builder', kind: 'verify_gate', title: 'Run release verification' },
    ]);
    expect(planRes.ok).toBe(true);

    // 1. Somatic strain blocks non-forced dispatch cleanly
    registerPlanSimGate(() => ({ allow: false, reason: 'hostLoad=0.95 critical', freeEnergy: 1.4 }));
    tickPlans(rt);
    expect(submitted).toHaveLength(0);
    expect(getPlan(planRes.plan!.id)!.items[0].note).toContain('counterfactual simulation gate');

    // 2. When somatic gate clears, dispatch proceeds with __simForesight attached
    registerPlanSimGate(() => ({
      allow: true,
      freeEnergy: -0.24,
      verdict: 'best predicted path',
      secondOrderReading: 'cooperative-execution',
    }));
    tickPlans(rt);
    expect(submitted).toHaveLength(1);
    expect(submitted[0].input.__simForesight).toEqual({
      freeEnergy: -0.24,
      verdict: 'best predicted path',
      secondOrderReading: 'cooperative-execution',
    });
  });
});
