/**
 * Agent plans — ARTEX-style planner/worker intent queue with
 * prerequisite-gated todolist.
 *
 * A plan is an ordered set of items for ONE agent. Each item names a
 * task kind + input and optional dependsOn item ids. The runtime sweep
 * ticks plans every 15s:
 *
 *   pending → ready (all deps completed) → running (submitted) →
 *   completed | failed | skipped (dep failed → cascade skip)
 *
 * Every dispatched item still goes through submitTask — daily budgets,
 * concurrency caps, dedupe, and governance gates all apply unchanged.
 * The plan layer sequences INTENT; it grants no new authority.
 *
 * Persisted to .cortex-runtime/agent-plans.json so a plan survives a
 * restart mid-flight: running items reconcile against the runtime's own
 * task records (which now re-queue resumable kinds on boot).
 */

import fs from 'node:fs';
import path from 'node:path';
import type { AgentRuntime } from './runtime';
import type { AgentId, AgentTask } from './types';
import { fluxPick, fluxRank } from './flux';
import { buildAgentDependencyGraph, type ContextBundle, type ContextSource } from './context-aggregator';
import {
  attachContextPassport,
  assignPassportCredit,
  createContextPassport,
  forwardContextPassport,
  hydrateContextPassport,
  isPassportFresh,
  recoverEmergencyContextSync,
  type ContextPassport,
} from './context-passport';
import { simulateDispatches } from '../cortex-agent/simulator';

export type PlanSimGate = (candidate: { kind: string; title: string; agentId: string }) => {
  allow: boolean;
  freeEnergy?: number;
  verdict?: string;
  secondOrderReading?: string;
  reason?: string;
};

let customSimGate: PlanSimGate | null = null;
const simCache = new Map<string, { at: number; res: ReturnType<PlanSimGate> }>();
const SIM_CACHE_TTL_MS = 10_000;

export function registerPlanSimGate(fn: PlanSimGate | null): void {
  customSimGate = fn;
  simCache.clear();
}

function evaluateStepSimulation(kind: string, title: string, agentId: string) {
  if (customSimGate) return customSimGate({ kind, title, agentId });
  const cacheKey = `${agentId}:${kind}`;
  const cached = simCache.get(cacheKey);
  if (cached && Date.now() - cached.at < SIM_CACHE_TTL_MS) return cached.res;
  try {
    const { best } = simulateDispatches([{ kind, title, agentId }]);
    const res = !best
      ? { allow: true }
      : {
          allow: best.somaticGate?.allow !== false,
          freeEnergy: best.freeEnergy,
          verdict: best.verdict,
          secondOrderReading: best.secondOrder?.likelyReading,
          reason: best.somaticGate?.reason,
        };
    if (simCache.size > 64) simCache.clear();
    simCache.set(cacheKey, { at: Date.now(), res });
    return res;
  } catch {
    return { allow: true };
  }
}

function getStateDir(): string {
  return process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime');
}
function getPlansPath(): string {
  return path.join(getStateDir(), 'agent-plans.json');
}
const MAX_ITEMS = 12;
/** Items in 'running' state older than this are presumed dead — the
 *  linked task vanished without a terminal record (shouldn't happen,
 *  but a stuck plan is worse than an honest failure). */
const RUNNING_STALE_MS = 6 * 3600_000;

export type PlanItemStatus = 'pending' | 'ready' | 'running' | 'completed' | 'failed' | 'skipped';

export interface PlanItem {
  id: string;
  kind: string;
  title: string;
  input: Record<string, unknown>;
  /** Optional per-item target — plans may pipeline across agents
   *  (scout researches → librarian recalls → builder acts). Absent =
   *  the plan's owner agent. */
  agentId?: AgentId;
  /** 'auto' = slime-mold routing: dispatch to whichever live agent has
   *  the thickest learned flux edge for this kind (see flux.ts).
   *  Falls back to agentId/plan.agentId when nothing is learned —
   *  flux is advisory, never authoritative. */
  route?: 'auto';
  dependsOn: string[];
  status: PlanItemStatus;
  taskId?: string;
  note?: string;
  /** Brief output summary captured when a step completes. */
  resultSummary?: string;
  /** ContextPassport produced by this step for downstream dependants. */
  resultPassport?: ContextPassport;
}

export interface AgentPlan {
  id: string;
  agentId: AgentId;
  title: string;
  createdAt: number;
  items: PlanItem[];
}

let plans: AgentPlan[] | null = null;

export function resetPlansCacheForTests(): void {
  plans = null;
  simCache.clear();
}

function load(): AgentPlan[] {
  if (plans) return plans;
  try {
    const j = JSON.parse(fs.readFileSync(getPlansPath(), 'utf8'));
    plans = Array.isArray(j) ? j : [];
  } catch { plans = []; }
  return plans!;
}

function save(): void {
  try {
    fs.mkdirSync(getStateDir(), { recursive: true });
    const plansPath = getPlansPath();
    const tmp = plansPath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(load().slice(-100)));
    fs.renameSync(tmp, plansPath);
  } catch { /* plans are best-effort durable */ }
}

// LangGraph-style checkpoint granularity: every item status transition
// is journaled append-only, so a plan's execution history is replayable
// per-node rather than only observable as final state. The whole-plan
// save() above remains the snapshot; this is the journal.
const TRANSITIONS_FILE = () => path.join(getStateDir(), 'plan-transitions.jsonl');

function journalTransition(plan: AgentPlan, item: PlanItem, from: PlanItemStatus, to: PlanItemStatus): void {
  try {
    fs.mkdirSync(getStateDir(), { recursive: true });
    fs.appendFileSync(TRANSITIONS_FILE(), JSON.stringify({
      ts: Date.now(), planId: plan.id, itemId: item.id,
      kind: item.kind, agentId: item.agentId ?? plan.agentId,
      from, to, taskId: item.taskId, note: item.note,
    }) + '\n');
  } catch { /* journal is best-effort */ }
}

/** Assign item.status and journal the transition when it actually changes. */
function setItemStatus(plan: AgentPlan, item: PlanItem, to: PlanItemStatus): void {
  if (item.status === to) return;
  const from = item.status;
  item.status = to;
  journalTransition(plan, item, from, to);
}

export function listPlans(agentId?: string): AgentPlan[] {
  const all = load();
  return (agentId
    ? all.filter((p) => p.agentId === agentId || p.items.some((i) => i.agentId === agentId))
    : all
  ).sort((a, b) => b.createdAt - a.createdAt);
}

export function getPlan(id: string): AgentPlan | undefined {
  return load().find((p) => p.id === id);
}

/**
 * Create a plan. Items may declare dependsOn using either item ids
 * (explicit `id` field) or 0-based positions (`"#0"`, `"#1"`…).
 * Validates: known agent, ≤MAX_ITEMS, deps exist, no cycles.
 */
export function createPlan(
  agentId: AgentId,
  title: string,
  rawItems: Array<{ id?: string; agentId?: string; kind: string; title: string; input?: Record<string, unknown>; dependsOn?: string[]; route?: string }>,
): { ok: boolean; plan?: AgentPlan; error?: string } {
  const items = rawItems || [];
  if (!items.length) return { ok: false, error: 'plan requires at least one item' };
  if (items.length > MAX_ITEMS) return { ok: false, error: `plan capped at ${MAX_ITEMS} items` };
  if (items.some((i) => !i?.kind || !i?.title)) return { ok: false, error: 'every item needs kind + title' };
  if (items.some((i) => i?.agentId != null && typeof i.agentId !== 'string')) return { ok: false, error: 'item agentId must be a string' };

  const ids = items.map((i, idx) => String(i.id || `item-${idx}`));
  if (new Set(ids).size !== ids.length) return { ok: false, error: 'duplicate item ids' };

  const resolve = (ref: string): string | null => {
    if (ids.includes(ref)) return ref;
    const m = ref.match(/^#(\d+)$/);
    if (m && ids[Number(m[1])] !== undefined) return ids[Number(m[1])];
    return null;
  };

  const dependsOn: string[][] = items.map(() => []);
  for (let i = 0; i < items.length; i++) {
    for (const ref of items[i].dependsOn || []) {
      const dep = resolve(String(ref));
      if (!dep) return { ok: false, error: `item ${ids[i]}: unknown dependency "${ref}"` };
      if (dep === ids[i]) return { ok: false, error: `item ${ids[i]} cannot depend on itself` };
      dependsOn[i].push(dep);
    }
  }
  // Cycle check — DFS over dep edges.
  const state = new Array(items.length).fill(0); // 0=unvisited 1=visiting 2=done
  const visit = (i: number): boolean => {
    if (state[i] === 1) return false;
    if (state[i] === 2) return true;
    state[i] = 1;
    for (const d of dependsOn[i]) {
      const j = ids.indexOf(d);
      if (j >= 0 && !visit(j)) return false;
    }
    state[i] = 2;
    return true;
  };
  for (let i = 0; i < items.length; i++) if (!visit(i)) return { ok: false, error: 'dependency cycle detected' };

  const now = Date.now();
  const plan: AgentPlan = {
    id: `plan-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    agentId, title: String(title || 'untitled plan').slice(0, 200),
    createdAt: now,
    items: items.map((it, i) => ({
      id: ids[i],
      kind: String(it.kind),
      title: String(it.title).slice(0, 200),
      input: { ...(it.input || {}), __planItem: ids[i] },
      agentId: it.agentId ? (it.agentId as AgentId) : undefined,
      route: it.route === 'auto' ? 'auto' : undefined,
      dependsOn: dependsOn[i],
      status: dependsOn[i].length ? 'pending' : 'ready',
    })),
  };
  load().push(plan);
  save();
  return { ok: true, plan };
}

export function cancelPlan(id: string): boolean {
  const all = load();
  const i = all.findIndex((p) => p.id === id);
  if (i < 0) return false;
  all.splice(i, 1);
  save();
  return true;
}

function buildCompletedStepPassport(
  plan: AgentPlan,
  item: PlanItem,
  task: AgentTask,
  now: number,
): { summary: string; passport: ContextPassport } {
  const stepAgent = String(item.agentId ?? plan.agentId);
  const rawResult = task.result as any;
  const summary = typeof rawResult === 'string'
    ? rawResult.slice(0, 400)
    : JSON.stringify(rawResult ?? { ok: true }).slice(0, 400);

  if (rawResult && typeof rawResult === 'object' && isPassportFresh(rawResult.contextPassport, now)) {
    return { summary, passport: rawResult.contextPassport };
  }

  const src: ContextSource = {
    kind: 'plan',
    ref: `${plan.id}:${item.id}`,
    label: `${stepAgent}:${item.kind}`,
    text: summary || item.title,
  };
  const stepBundle: ContextBundle = {
    sources: [src],
    known: new Map([[`${src.kind}:${src.ref}`, src]]),
    byKind: { plan: [src] },
    errors: [],
    digest: `[plan:${src.ref}] ${src.label}: ${src.text}`,
    elapsedMs: 0,
  };

  const incomingInput = (task.input as any)?.contextPassport ? task.input : item.input;
  const incoming = hydrateContextPassport(incomingInput, now, { agent: stepAgent });
  const passport = incoming.fresh && incoming.passport
    ? forwardContextPassport({
        parent: incoming.passport,
        toAgent: stepAgent,
        contextBundle: stepBundle,
        needs: [{ kind: 'plan', query: src.ref }],
      })
    : createContextPassport({
        fromAgent: stepAgent,
        toAgent: stepAgent,
        contextBundle: stepBundle,
        needs: [{ kind: 'plan', query: src.ref }],
      });

  return { summary, passport };
}

/** Advance every plan one tick. Called from the runtime sweep. */
export function tickPlans(runtime: AgentRuntime): void {
  const all = load();
  if (!all.length) return;
  let dirty = false;
  const now = Date.now();

  for (const plan of all) {
    const byId = new Map(plan.items.map((i) => [i.id, i]));

    // 1. Reconcile running items against their linked runtime task.
    for (const item of plan.items) {
      if (item.status !== 'running' || !item.taskId) continue;
      const task: AgentTask | undefined = runtime.getTask(item.taskId);
      if (!task) {
        // Task record evicted (200-cap) — age it out honestly.
        if (now - plan.createdAt > RUNNING_STALE_MS) { setItemStatus(plan, item, 'failed'); item.note = 'linked task record lost'; dirty = true; }
        continue;
      }
      if (task.status === 'completed') {
        setItemStatus(plan, item, 'completed');
        const captured = buildCompletedStepPassport(plan, item, task, now);
        item.resultSummary = captured.summary;
        item.resultPassport = captured.passport;
        assignPassportCredit({ passport: captured.passport, reward: 1, kind: item.kind });
        item.taskId = undefined;
        dirty = true;
      } else if (['failed', 'vetoed', 'cancelled'].includes(task.status)) {
        setItemStatus(plan, item, task.status === 'failed' ? 'failed' : 'skipped');
        item.note = task.error ? String(task.error).slice(0, 160) : task.status;
        if (task.status === 'failed') {
          assignPassportCredit({
            passport: (task.input as any)?.contextPassport || item.resultPassport,
            reward: 0,
            kind: item.kind,
          });
        }
        item.taskId = undefined;
        dirty = true;
      }
    }

    // 2. Cascade: a failed/skipped item blocks its dependents honestly (both intra- and cross-plan).
    const depGraph = buildAgentDependencyGraph(all);
    const cascadedItems = new Map<string, string>();
    for (const risk of depGraph.cascadeRisks) {
      for (const imp of risk.impactedItems) {
        if (!cascadedItems.has(imp)) cascadedItems.set(imp, `${risk.upstreamAgentId}:${risk.upstreamId}`);
      }
    }
    for (const item of plan.items) {
      if (item.status !== 'pending' && item.status !== 'ready') continue;
      const deadDep = item.dependsOn.find((d) => ['failed', 'skipped'].includes(byId.get(d)?.status || ''));
      const crossCascade = cascadedItems.get(item.id);
      if (deadDep || crossCascade) {
        setItemStatus(plan, item, 'skipped');
        item.note = deadDep ? `dependency ${deadDep} did not complete` : `cascade risk from failed ${crossCascade}`;
        dirty = true;
        continue;
      }
      const allDone = item.dependsOn.every((d) => byId.get(d)?.status === 'completed');
      if (allDone && item.status === 'pending') { setItemStatus(plan, item, 'ready'); dirty = true; }
    }

    // 3. Dispatch ready items — one at a time per plan keeps intent
    //    ordered even when the agent's concurrency allows more.
    const running = plan.items.filter((i) => i.status === 'running').length;
    if (running === 0) {
      const next = plan.items.find((i) => i.status === 'ready');
      if (next) {
        // Slime-mold routing: route:'auto' asks the flux map which live
        // agent this kind flows through best. fluxPick returns null on
        // cold start → honest fallback to the explicit target below.
        let target: AgentId = next.agentId ?? plan.agentId;
        if (next.route === 'auto') {
          const candidates = runtime.listAgents()
            .filter((a) => a.status !== 'retired')
            .map((a) => String(a.id));
          const picked = fluxPick(next.kind, candidates);
          if (picked) {
            const ranked = fluxRank(next.kind, candidates);
            const top = ranked[0];
            console.log(`[flux] route ${next.kind} → ${picked} (w=${top?.weight.toFixed(2)}, updates=${top?.updates})`);
            target = picked as AgentId;
          }
        }
        // Cross-agent plans: the target must be a live registered agent —
        // a typo'd agentId fails the item honestly instead of retrying
        // 'ready' forever.
        const agent = runtime.getAgent(target);
        if (!agent || agent.status === 'retired') {
          setItemStatus(plan, next, 'failed');
          next.note = `unknown or retired agent: ${target}`;
          dirty = true;
          continue;
        }

        // Relay ContextPassport across plan steps: forward fresh upstream passport,
        // or trigger emergency eventlog recovery if upstream passports expired.
        let submitInput: Record<string, unknown> = {
          ...next.input,
          planId: plan.id,
          __planItem: next.id,
        };
        if (next.dependsOn.length > 0) {
          let relayedPassport: ContextPassport | null = null;
          let hadExpiredUpstream = false;
          const upstreamSources: ContextSource[] = [];

          for (const depId of next.dependsOn) {
            const dep = byId.get(depId);
            if (dep?.resultSummary) {
              upstreamSources.push({
                kind: 'plan',
                ref: `${plan.id}:${dep.id}`,
                label: `${String(dep.agentId ?? plan.agentId)}:${dep.kind}`,
                text: dep.resultSummary,
              });
            }
            if (dep?.resultPassport) {
              const check = hydrateContextPassport({ contextPassport: dep.resultPassport }, now, { agent: String(target) });
              if (check.fresh && check.passport) {
                relayedPassport = relayedPassport
                  ? forwardContextPassport({ parent: relayedPassport, toAgent: String(target) })
                  : forwardContextPassport({ parent: check.passport, toAgent: String(target) });
              } else {
                hadExpiredUpstream = true;
              }
            }
          }

          if (!relayedPassport && hadExpiredUpstream) {
            const recovered = recoverEmergencyContextSync({
              agent: String(target),
              query: next.title.slice(0, 120),
              limit: 6,
            });
            relayedPassport = recovered.passport;
          } else if (!relayedPassport && upstreamSources.length > 0) {
            const bundle: ContextBundle = {
              sources: upstreamSources,
              known: new Map(upstreamSources.map((s) => [`${s.kind}:${s.ref}`, s])),
              byKind: { plan: upstreamSources },
              errors: [],
              digest: upstreamSources.map((s) => `[plan:${s.ref}] ${s.label}: ${s.text}`).join('\n'),
              elapsedMs: 0,
            };
            relayedPassport = createContextPassport({
              fromAgent: String(plan.agentId),
              toAgent: String(target),
              contextBundle: bundle,
              needs: [{ kind: 'plan', query: `${plan.id}:${next.id}` }],
            });
          }

          if (relayedPassport) {
            submitInput = attachContextPassport(submitInput, relayedPassport);
          }
        }

        // Pre-dispatch Counterfactual Simulation Gate (simulator.ts)
        if (next.input?.force !== true) {
          const sim = evaluateStepSimulation(next.kind, next.title, String(target));
          if (!sim.allow) {
            next.note = `deferred by counterfactual simulation gate: ${sim.reason || 'somatic overload'}`.slice(0, 160);
            dirty = true;
            continue;
          }
          if (sim.freeEnergy !== undefined || sim.secondOrderReading) {
            submitInput.__simForesight = {
              freeEnergy: sim.freeEnergy,
              verdict: sim.verdict,
              secondOrderReading: sim.secondOrderReading,
            };
          }
        }

        const r = runtime.submitTask(target, next.kind, next.title, submitInput);
        if (r.ok && r.task) {
          setItemStatus(plan, next, 'running');
          next.taskId = r.task.id;
          dirty = true;
        }
        // submitTask rejection (budget/dedupe/retired) leaves the item
        // 'ready' — retried next tick, honest backpressure not a crash.
      }
    }
  }

  // Drop fully-terminal old plans beyond a small retained window.
  const terminal = all.filter((p) => p.items.every((i) => ['completed', 'failed', 'skipped'].includes(i.status)));
  if (terminal.length > 20) {
    const drop = new Set(terminal.slice(0, terminal.length - 20).map((p) => p.id));
    plans = all.filter((p) => !drop.has(p.id));
    dirty = true;
  }
  if (dirty) save();
}
