/**
 * execution-coach.ts — coaching embedded in execution.
 *
 * The bridge between three existing primitives:
 *   counsel personas  → simulated RECIPIENT reception (not advice to user)
 *   forecaster shape  → every finding must carry evidence or it's dropped
 *   PREP context      → gmail/memory/calendar/brief/web interaction history
 *   recipient-graph   → persistent per-person reception model (this build)
 *
 * coachAction() runs PRE-DISPATCH on any outbound human-facing artifact
 * and returns a verdict: proceed | revise | hold, plus a predicted
 * reception score 0-100 from a panel rehearsal. Advisory by default —
 * callers decide enforcement via coachGate() (COACH_ENFORCE
 * off|log|revise|hold|strict, COACH_MIN_SCORE, COACH_DELIBERATION
 * simulated|full).
 *
 * Cost discipline: ONE nexus-guest call per coached action (tier 'fast'),
 * two when COACH_DELIBERATION=full; deterministic checks run free.
 * Deps fully injectable for tests.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  getRecipient,
  normalizeRecipientRef,
  profileDigest,
  recordOutbound,
  touchRecipient,
  type RecipientProfile,
} from './recipient-graph';
import {
  gatherContextCached as aggregateContext,
  memoryContextProvider,
  gmailContextProvider,
  eventlogContextProvider,
  type ContextBundle,
  type ContextNeed,
  type ContextSource,
} from './context-aggregator';
import {
  createContextPassport,
  filterMissingNeeds,
  hydrateContextPassport,
  type ContextPassport,
} from './context-passport';
import { readEvents } from './eventlog';
import type { EvidenceRef } from './forecaster';

const RUNTIME = process.env.CORTEX_AGENTS_STATE_DIR || path.resolve(process.cwd(), '.cortex-runtime');
const COACH_LOG = path.join(RUNTIME, 'execution-coach.jsonl');
const CALIBRATION_LOG = path.join(RUNTIME, 'execution-coach-calibration.jsonl');
/** A coached action with no observed reply after this window counts as
 *  'no-reply' in calibration — two weeks of silence is an outcome. */
const NO_REPLY_WINDOW_MS = 14 * 86400_000;

// ── Contracts (spec: 2026-12-02-cortex-execution-coach-design.md) ────────────

export type CoachActionKind = 'message' | 'email' | 'call' | 'calendar_proposal' | 'document_send';
export type CoachSeverity = 'info' | 'caution' | 'block';
export type CoachVerdictKind = 'proceed' | 'revise' | 'hold';

export interface CoachAction {
  kind: CoachActionKind;
  /** The artifact itself — draft text, call script, talking points. */
  content: string;
  recipient: { ref: string; name?: string; relationship?: string };
  goalId?: string;
  priorContext?: string;
  /** ts of the prior verdict this draft revises — closes the
   *  revise-and-recheck loop: the recheck verdict reports whether the
   *  simulated reception actually improved. */
  revisionOf?: number;
  /** Optional warm ContextPassport from an upstream agent or prior coach pass. */
  contextPassport?: ContextPassport | unknown;
}

export interface CoachFinding {
  kind: 'recipient_fit' | 'timing' | 'goal_alignment' | 'relationship_risk' | 'missing_context' | string;
  severity: CoachSeverity;
  claim: string;
  /** REQUIRED — zero-evidence findings are dropped (ForecastSignal contract). */
  evidence: EvidenceRef[];
  suggestedRevision?: string;
}

export interface CoachVerdict {
  action: CoachActionKind;
  recipient: string;
  verdict: CoachVerdictKind;
  reception: { stance: string; confidence: number; score?: number; reasoning: string; personas: string[] };
  /** Panel rehearsal transcript — the 2-3 reception lenses and their
   *  positions before the chairman synthesized the forecast. */
  deliberation?: { persona: string; position: string }[];
  findings: CoachFinding[];
  profile?: RecipientProfile | null;
  durationMs: number;
  error?: string;
  /** Present when action.revisionOf was set — stance delta vs the
   *  verdict being revised. improved=null means stances weren't
   *  comparable (e.g. prior was 'unknown'). */
  revision?: { of: number; stanceBefore: string; stanceAfter: string; improved: boolean | null };
  /** Warm ContextPassport minted from gathered/hydrated context for reuse in revision loops. */
  contextPassport?: ContextPassport;
}

// ── Injectable deps ─────────────────────────────────────────────────────────

export interface CoachDeps {
  /** Single-shot LLM completion (system+user → text). Default: nexus-guest. */
  llm?: (system: string, user: string) => Promise<string>;
  /** Memory recall for recipient context. Default: cortex_memory self-call. */
  searchMemory?: (query: string) => Promise<string>;
  /** Inbox threads for recipient matching. Default: gmail live inbox. */
  fetchInbox?: () => Promise<{ threads?: any[] } | null>;
  now?: () => number;
}

// ── Default LLM: nexus-guest SSE collect (same shape strategic-review uses) ──

function selfPort(): number {
  return process.env.PORT ? parseInt(process.env.PORT, 10) : 5173;
}

async function nexusGuestLLM(system: string, user: string): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${selfPort()}/api/ai/nexus-guest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      context: 'cortex',
      tier: 'fast',
      internal: true,
      systemPrompt: system,
      messages: [{ role: 'user', content: user }],
      maxTokens: 1600,
      stream: true,
    }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok || !res.body) throw new Error(`nexus-guest HTTP ${res.status}`);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '', out = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop() || '';
    for (const line of lines) {
      if (!line.startsWith('data: ')) continue;
      const payload = line.slice(6).trim();
      if (payload === '[DONE]') continue;
      try {
        const ev = JSON.parse(payload);
        if (ev?.type === 'TEXT_MESSAGE_CONTENT' && typeof ev.token === 'string') out += ev.token;
        else if (typeof ev?.token === 'string' && !ev.type) out += ev.token;
      } catch {}
    }
  }
  return out.trim();
}

async function defaultSearchMemory(query: string): Promise<string> {
  try {
    const r = await fetch(`http://127.0.0.1:${selfPort()}/api/cortex/tools/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-cortex-key': 'sovereign-local' },
      body: JSON.stringify({ tool: 'cortex_memory', args: { action: 'search', query, limit: 5 } }),
      signal: AbortSignal.timeout(20_000),
    });
    const j: any = await r.json();
    return JSON.stringify(j?.results || j?.memories || j || '').slice(0, 2500);
  } catch { return ''; }
}

async function defaultFetchInbox(): Promise<{ threads?: any[] } | null> {
  try {
    const { getLiveGmailInbox } = await import('../../../scripts/cortex-gmail-live.mjs');
    return await getLiveGmailInbox();
  } catch { return null; }
}

// ── Context assembly (PREP source kinds, coach-scoped) ───────────────────────

interface GatheredContext {
  digest: string;
  sources: { kind: string; ref: string; label: string }[];
  passport?: ContextPassport;
}

async function gatherRecipientContext(
  action: CoachAction,
  profile: RecipientProfile | null,
  deps: Required<Pick<CoachDeps, 'searchMemory' | 'fetchInbox'>>,
): Promise<GatheredContext> {
  const name = action.recipient.name || profile?.name || '';
  const ref = String(action.recipient.ref || '');
  // Memory recall + inbox scan run in parallel inside the aggregator —
  // memory and gmail providers fetch concurrently, and the inbox is
  // fetched ONCE for all gmail needs instead of per query.
  const needs: ContextNeed[] = [
    ...(name ? [{ kind: 'memory', query: name }] : []),
    ...(ref ? [{ kind: 'memory', query: ref }] : []),
    ...(name || ref ? [{ kind: 'gmail', query: name, ref }] : []),
    // Recent agent/task lifecycle events — grounds the reception judgment
    // in what the system actually did lately (failures, completions), and
    // gives the revise-and-recheck loop a temporal anchor: the recheck
    // sees events that landed between verdict and revision.
    { kind: 'event', query: 'task.transition,agent.status', limit: 6 },
  ];

  const hydrated = hydrateContextPassport(
    action.contextPassport ? { contextPassport: action.contextPassport } : undefined,
    Date.now(),
    { agent: 'execution-coach' },
  );

  let missingNeeds = hydrated.fresh
    ? filterMissingNeeds(needs, hydrated.passport, { agent: 'execution-coach' })
    : needs;

  // During a revise-and-recheck loop, always refresh the eventlog temporal anchor
  // so the recheck sees any events that landed between verdict and revision.
  if (typeof action.revisionOf === 'number' && !missingNeeds.some((n) => n.kind === 'event')) {
    const eventNeed = needs.find((n) => n.kind === 'event');
    if (eventNeed) missingNeeds = [...missingNeeds, eventNeed];
  }

  const bundle: ContextBundle = missingNeeds.length > 0
    ? await aggregateContext(missingNeeds, [
        memoryContextProvider((q) => deps.searchMemory(q)),
        gmailContextProvider(deps.fetchInbox),
        eventlogContextProvider((opts) => readEvents(opts)),
      ])
    : {
        digest: '',
        sources: [],
        known: new Map(),
        byKind: {},
        errors: [],
        elapsedMs: 0,
      };

  const mergedMap = new Map<string, ContextSource>();
  for (const s of hydrated.sources) {
    mergedMap.set(`${s.kind}:${s.ref}`, { kind: s.kind, ref: s.ref, label: s.label, text: s.text });
  }
  for (const s of bundle.sources) {
    mergedMap.set(`${s.kind}:${s.ref}`, s);
  }
  const mergedSources = Array.from(mergedMap.values());
  const combinedDigest = [hydrated.digest, bundle.digest].filter(Boolean).join('\n\n').slice(0, 4000);

  const passportBundle: ContextBundle = {
    digest: combinedDigest,
    sources: mergedSources,
    known: new Map(mergedSources.map((s) => [`${s.kind}:${s.ref}`, s])),
    byKind: bundle.byKind,
    errors: bundle.errors,
    elapsedMs: bundle.elapsedMs,
  };
  const passport = createContextPassport({
    fromAgent: 'execution-coach',
    toAgent: 'execution-coach',
    contextBundle: passportBundle,
    needs,
  });

  return {
    digest: combinedDigest,
    sources: mergedSources.map((s) => ({ kind: s.kind, ref: s.ref, label: s.label })),
    passport,
  };
}

// ── Reception simulation — the novel step ────────────────────────────────────
//
// Today counsel personas simulate advice TO the user. Here they simulate
// the RECIPIENT's reception of the artifact — conditioned on the
// recipient-graph profile (latency, stances, topics). One LLM call
// returns reception + findings; deterministic checks run free alongside.

const COACH_SYSTEM =
  'You are Cortex\'s execution coach. You simulate how a SPECIFIC RECIPIENT will receive a drafted outbound artifact, then file evidence-cited findings. ' +
  'You are not the recipient — you model their likely reaction from their observed history. JSON only.';

function coachPrompt(action: CoachAction, profile: RecipientProfile | null, ctx: GatheredContext, preDeliberation?: { persona: string; position: string }[]): string {
  const content = action.content.slice(0, 6000);
  const panelBlock = preDeliberation?.length
    ? [`PANEL DELIBERATION (already held — synthesize, do not re-deliberate):`,
       ...preDeliberation.map((d) => `- ${d.persona}: ${d.position}`),
       ``].join('\n')
    : '';
  const taskBlock = preDeliberation?.length
    ? `TASK: The reception panel has already deliberated (positions above, including any disagreement). As chairman, synthesize their positions into a single reception forecast, then file findings.`
    : `TASK: Rehearse this artifact before it is sent. First role-play a small reception panel — 2-3 distinct lenses on how THIS recipient will receive it (drawn from their profile: e.g. 'impatient-attorney', 'data-skeptic', 'relationship-first'). Each lens states its position in one sentence, including any disagreement between lenses. Then a chairman synthesizes the panel into a single reception forecast.`;
  const outputContract = preDeliberation?.length
    ? `{"reception":{"stance":"receptive|neutral|skeptical|hostile|unknown","confidence":0..1,"score":0-100,"reasoning":"<max 300 chars, must reflect the panel's disagreement if any>","personas":["<the lens labels used>"]},`
    : `{"deliberation":[{"persona":"<lens label>","position":"<one-sentence stance>"}],` + '\n' +
      `"reception":{"stance":"receptive|neutral|skeptical|hostile|unknown","confidence":0..1,"score":0-100,"reasoning":"<max 300 chars, must reflect the panel's disagreement if any>","personas":["<the lens labels used>"]},`;
  return [
    `ACTION TYPE: ${action.kind}`,
    `RECIPIENT: ${action.recipient.name || action.recipient.ref} (ref=${action.recipient.ref}${action.recipient.relationship ? `, relationship=${action.recipient.relationship}` : ''})`,
    profile ? `RECIPIENT PROFILE (observed interaction history):\n${profileDigest(profile)}` : 'RECIPIENT PROFILE: cold — no observed interactions yet.',
    ctx.digest ? `RECIPIENT CONTEXT (PREP-style gathered sources):\n${ctx.digest}` : 'RECIPIENT CONTEXT: none gathered.',
    action.priorContext ? `PRIOR THREAD CONTEXT:\n${action.priorContext.slice(0, 1500)}` : '',
    action.goalId ? `GOAL THIS SERVES: ${action.goalId}` : '',
    panelBlock,
    ``,
    `ARTIFACT UNDER REVIEW:\n"""\n${content}\n"""`,
    ``,
    taskBlock,
    ``,
    `Output JSON ONLY:`,
    outputContract,
    `"findings":[{"kind":"recipient_fit|timing|goal_alignment|relationship_risk|missing_context","severity":"info|caution|block","claim":"<one sentence>","evidence":[{"kind":"<source kind>","ref":"<source ref or profile field>"}],"suggestedRevision":"<optional concrete fix>"}]}`,
    ``,
    `"score" is the predicted reception quality 0-100: 80+ likely lands well, 40-79 mixed/needs work, <40 likely backfires. It is a forecast, not a guarantee — reflect low confidence in reasoning when the profile is thin.`,
    `Rules:`,
    `- evidence MUST reference a real source: profile fields (responseLatencySamples, stanceHistory, topics), gathered sources (memory:*, gmail:*), or the artifact text itself (kind:"artifact"). Never invent evidence.`,
    `- If the artifact ignores obvious recipient context (e.g. urgent framing to someone with 5-day median reply latency), that's a timing/recipient_fit finding.`,
    `- severity 'block' ONLY for genuinely harmful sends (wrong recipient facts, hostile content, legal exposure). 'caution' for suboptimal. 'info' for observations.`,
    `- Max 4 findings. Empty findings array is valid if the artifact is clean.`,
    `- suggestedRevision must be a concrete rewrite instruction, not vibes.`,
  ].filter(Boolean).join('\n');
}

// Positions-only pass for COACH_DELIBERATION=full — the panel argues
// before the chairman sees anything, so positions can't be reverse-
// engineered from a foregone synthesis.
const COACH_POSITIONS_SYSTEM =
  'You are Cortex\'s execution coach running a reception-panel rehearsal. You generate ONLY the panel positions — independent lenses on how a specific recipient will receive a drafted artifact. JSON only.';

function positionsPrompt(action: CoachAction, profile: RecipientProfile | null, ctx: GatheredContext): string {
  const content = action.content.slice(0, 6000);
  return [
    `ACTION TYPE: ${action.kind}`,
    `RECIPIENT: ${action.recipient.name || action.recipient.ref} (ref=${action.recipient.ref}${action.recipient.relationship ? `, relationship=${action.recipient.relationship}` : ''})`,
    profile ? `RECIPIENT PROFILE (observed interaction history):\n${profileDigest(profile)}` : 'RECIPIENT PROFILE: cold — no observed interactions yet.',
    ctx.digest ? `RECIPIENT CONTEXT (PREP-style gathered sources):\n${ctx.digest}` : 'RECIPIENT CONTEXT: none gathered.',
    ``,
    `ARTIFACT UNDER REVIEW:\n"""\n${content}\n"""`,
    ``,
    `TASK: Convene 2-3 reception lenses for THIS recipient (drawn from their profile: e.g. 'impatient-attorney', 'data-skeptic', 'relationship-first', 'deadline-driven'). Each lens independently states how it receives the artifact — one sentence each — including any disagreement between lenses.`,
    `Output JSON ONLY: {"deliberation":[{"persona":"<lens label>","position":"<one-sentence stance>"}]}`,
  ].filter(Boolean).join('\n');
}

function extractJson(text: string): any | null {
  const start = text.indexOf('{');
  if (start < 0) return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        try { return JSON.parse(text.slice(start, i + 1)); } catch { return null; }
      }
    }
  }
  return null;
}

// ── Deterministic checks (free — no LLM) ─────────────────────────────────────

const URGENCY_RE = /\b(urgent|asap|immediately|right away|time-sensitive|deadline|emergency|critical)\b/i;

function deterministicFindings(action: CoachAction, profile: RecipientProfile | null): CoachFinding[] {
  const findings: CoachFinding[] = [];
  const ref = normalizeRecipientRef(action.recipient.ref);

  if (!profile) {
    findings.push({
      kind: 'missing_context',
      severity: 'info',
      claim: `No interaction history for ${action.recipient.name || ref} — reception forecast is generic.`,
      evidence: [{ kind: 'recipient-graph', ref }],
    });
    return findings;
  }

  // Timing: urgency framing vs observed reply latency.
  if (URGENCY_RE.test(action.content)) {
    const samples = profile.responseLatencySamples;
    if (samples.length >= 2) {
      const sorted = [...samples].sort((a, b) => a - b);
      const median = sorted[Math.floor(sorted.length / 2)];
      if (median > 24 * 3600_000) {
        findings.push({
          kind: 'timing',
          severity: 'caution',
          claim: `Artifact uses urgency framing but ${action.recipient.name || ref} historically takes ~${Math.round(median / 3600_000)}h to reply — urgency may read as pressure.`,
          evidence: [{ kind: 'recipient-graph', ref: 'responseLatencySamples' }],
          suggestedRevision: 'Soften urgency language; lead with context and a clear ask instead of deadline pressure.',
        });
      }
    }
  }

  // Relationship risk: heavy outbound, near-zero inbound.
  if (profile.outboundCount >= 3 && profile.inboundCount === 0) {
    findings.push({
      kind: 'relationship_risk',
      severity: 'caution',
      claim: `${profile.outboundCount} outbound actions, zero observed replies — this recipient may be deprioritizing your messages.`,
      evidence: [{ kind: 'recipient-graph', ref: 'outboundCount/inboundCount' }],
      suggestedRevision: 'Acknowledge the gap directly or change channel; another same-shape message likely lands the same way.',
    });
  }

  // Stance history: recent negative/hostile stance.
  const lastStance = profile.stanceHistory[profile.stanceHistory.length - 1];
  if (lastStance && /neg|hostil|frustrat|angry/i.test(lastStance.stance)) {
    findings.push({
      kind: 'recipient_fit',
      severity: 'caution',
      claim: `Last observed stance toward you was '${lastStance.stance}'${lastStance.note ? ` (${lastStance.note})` : ''} — draft may need de-escalation.`,
      evidence: [{ kind: 'recipient-graph', ref: 'stanceHistory' }],
      suggestedRevision: 'Open with acknowledgment of the prior friction before making the ask.',
    });
  }

  return findings;
}

// ── Verdict derivation ───────────────────────────────────────────────────────

function deriveVerdict(findings: CoachFinding[]): CoachVerdictKind {
  if (findings.some((f) => f.severity === 'block')) return 'hold';
  if (findings.some((f) => f.severity === 'caution')) return 'revise';
  return 'proceed';
}

// Stance ordering for revise-and-recheck deltas — higher = better reception.
const STANCE_RANK: Record<string, number> = {
  hostile: 0, skeptical: 1, neutral: 2, unknown: -1, receptive: 3,
};

function stanceRank(stance: string): number {
  return STANCE_RANK[String(stance || 'unknown').toLowerCase()] ?? -1;
}

/** Find a logged verdict by ts — used to score a revisionOf recheck. */
function findLoggedVerdict(ts: number): any | null {
  try {
    if (!fs.existsSync(COACH_LOG)) return null;
    const lines = fs.readFileSync(COACH_LOG, 'utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const l = lines[i].trim();
      if (!l) continue;
      try {
        const j = JSON.parse(l);
        if (Number(j?.ts) === ts) return j;
      } catch {}
    }
  } catch {}
  return null;
}

// ── Audit log ────────────────────────────────────────────────────────────────

// Monotonic ts — two coached actions in the same millisecond must not
// share a verdictTs, or calibration's ref:ts dedupe collapses them.
let lastLogTs = 0;
function nextLogTs(): number {
  const t = Date.now();
  lastLogTs = t > lastLogTs ? t : lastLogTs + 1;
  return lastLogTs;
}

function appendCoachLog(entry: Record<string, unknown>): void {
  try {
    fs.mkdirSync(RUNTIME, { recursive: true });
    fs.appendFileSync(COACH_LOG, JSON.stringify({ ts: nextLogTs(), ...entry }) + '\n');
  } catch {}
}

/** Read recent verdicts for the Foundry COACH panel — newest first. */
export function recentCoachVerdicts(limit = 50): any[] {
  try {
    if (!fs.existsSync(COACH_LOG)) return [];
    const lines = fs.readFileSync(COACH_LOG, 'utf8').split('\n');
    const out: any[] = [];
    for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
      const l = lines[i].trim();
      if (!l) continue;
      try { out.push(JSON.parse(l)); } catch {}
    }
    return out;
  } catch { return []; }
}

// ── Calibration: verdict → observed outcome ─────────────────────────────────
//
// The coach predicts reception; the recipient graph observes replies.
// markCoachOutcome() resolves the newest unresolved eligible verdict for
// a recipient when an inbound reply lands. coachCalibrationReport()
// buckets predictions by stance band and scores them against outcomes —
// the same honesty contract as the forecaster's calibrationReport:
// unmeasured forecasts are labeled uncalibrated, never implied accurate.
//
// Honest caveat: the coach is advisory — we cannot prove the artifact
// actually shipped. 'hold' verdicts are excluded (never dispatched);
// proceed/revise verdicts assume the action went out. A reply arriving
// after a coached action is attributed to it — correlation, not proof.

interface CalibrationEntry {
  /** ts of the verdict being resolved. */
  verdictTs: number;
  ref: string;
  predictedStance: string;
  confidence: number;
  verdict: string;
  outcome: 'replied' | 'no-reply';
  latencyMs?: number;
  resolvedAt: number;
}

function readCalibration(): CalibrationEntry[] {
  try {
    if (!fs.existsSync(CALIBRATION_LOG)) return [];
    return fs.readFileSync(CALIBRATION_LOG, 'utf8').split('\n')
      .map((l) => { try { return l.trim() ? JSON.parse(l) : null; } catch { return null; } })
      .filter(Boolean) as CalibrationEntry[];
  } catch { return []; }
}

function appendCalibration(entry: CalibrationEntry): void {
  try {
    fs.mkdirSync(RUNTIME, { recursive: true });
    fs.appendFileSync(CALIBRATION_LOG, JSON.stringify(entry) + '\n');
    calibrationCache = null; // new outcome → next gate check re-reads
  } catch {}
}

const POSITIVE_STANCES = new Set(['receptive', 'warm', 'positive', 'engaged', 'neutral']);
const NEGATIVE_STANCES = new Set(['skeptical', 'hostile', 'cold', 'negative', 'guarded']);

/** Verdicts eligible for outcome tracking — 'hold' means the action was
 *  never dispatched, so no reply is expected and none should be scored. */
function outcomeEligible(v: any): boolean {
  return (v?.verdict === 'proceed' || v?.verdict === 'revise') && v?.reception !== 'unknown';
}

/** Resolve the newest unresolved verdict for `ref` as 'replied'.
 *  Called from the gmail-live event hook when an inbound message lands. */
export function markCoachOutcome(ref: string, meta: { latencyMs?: number } = {}): { resolved: boolean; verdictTs?: number } {
  const key = normalizeRecipientRef(ref);
  if (!key) return { resolved: false };
  const existing = new Set(readCalibration().map((c) => `${c.ref}:${c.verdictTs}`));
  const candidates = recentCoachVerdicts(200)
    .filter((v) => normalizeRecipientRef(String(v.ref || v.recipient || '')) === key && outcomeEligible(v))
    .filter((v) => !existing.has(`${key}:${v.ts}`))
    .sort((a, b) => Number(b.ts || 0) - Number(a.ts || 0));
  const target = candidates[0];
  if (!target) return { resolved: false };
  appendCalibration({
    verdictTs: Number(target.ts || 0),
    ref: key,
    predictedStance: String(target.reception || 'unknown'),
    confidence: typeof target.confidence === 'number' ? target.confidence : 0,
    verdict: String(target.verdict || ''),
    outcome: 'replied',
    latencyMs: typeof meta.latencyMs === 'number' ? meta.latencyMs : undefined,
    resolvedAt: Date.now(),
  });
  return { resolved: true, verdictTs: target.ts };
}

export interface CoachCalibrationReport {
  generatedAt: number;
  resolved: number;
  pending: number;
  /** Stance-band → observed reply rate. Only bands with n>0 appear. */
  bands: Record<string, { n: number; replies: number; replyRate: number }>;
  /** Mean predicted confidence vs observed reply rate — calibration gap. */
  meanConfidence: number | null;
  overallReplyRate: number | null;
  /** True when there are verdicts but too few resolved outcomes to score. */
  uncalibrated: boolean;
}

export function coachCalibrationReport(nowMs: number = Date.now()): CoachCalibrationReport {
  const calibration = readCalibration();
  const resolvedKeys = new Set(calibration.map((c) => `${c.ref}:${c.verdictTs}`));

  // Lazy no-reply resolution: eligible verdicts older than the window
  // with no calibration entry count as misses. Computed on read — the
  // log stays append-only truth, the report derives the rest.
  const allVerdicts = recentCoachVerdicts(500);
  const staleMisses = allVerdicts.filter((v) => {
    const ts = Number(v?.ts || 0);
    return outcomeEligible(v) && nowMs - ts > NO_REPLY_WINDOW_MS &&
      !resolvedKeys.has(`${normalizeRecipientRef(String(v.ref || v.recipient || ''))}:${ts}`);
  });

  const entries: CalibrationEntry[] = [
    ...calibration,
    ...staleMisses.map((v) => ({
      verdictTs: Number(v.ts || 0),
      ref: normalizeRecipientRef(String(v.ref || v.recipient || '')),
      predictedStance: String(v.reception || 'unknown'),
      confidence: typeof v.confidence === 'number' ? v.confidence : 0,
      verdict: String(v.verdict || ''),
      outcome: 'no-reply' as const,
      resolvedAt: nowMs,
    })),
  ];

  const pending = allVerdicts.filter((v) => {
    const ts = Number(v?.ts || 0);
    return outcomeEligible(v) && nowMs - ts <= NO_REPLY_WINDOW_MS &&
      !resolvedKeys.has(`${normalizeRecipientRef(String(v.ref || v.recipient || ''))}:${ts}`);
  }).length;

  const bands: CoachCalibrationReport['bands'] = {};
  let confSum = 0, confN = 0, replies = 0;
  for (const e of entries) {
    const stance = String(e.predictedStance || 'unknown').toLowerCase();
    const band = POSITIVE_STANCES.has(stance) ? 'positive-lean'
      : NEGATIVE_STANCES.has(stance) ? 'negative-lean'
      : null;
    if (!band) continue;
    const b = bands[band] || (bands[band] = { n: 0, replies: 0, replyRate: 0 });
    b.n += 1;
    if (e.outcome === 'replied') { b.replies += 1; replies += 1; }
    confSum += e.confidence; confN += 1;
  }
  for (const b of Object.values(bands)) b.replyRate = b.n ? b.replies / b.n : 0;
  const resolved = entries.filter((e) => POSITIVE_STANCES.has(String(e.predictedStance).toLowerCase()) || NEGATIVE_STANCES.has(String(e.predictedStance).toLowerCase())).length;

  return {
    generatedAt: nowMs,
    resolved,
    pending,
    bands,
    meanConfidence: confN ? confSum / confN : null,
    overallReplyRate: resolved ? replies / resolved : null,
    uncalibrated: resolved < 5,
  };
}

// ── Main entry ───────────────────────────────────────────────────────────────

export async function coachAction(action: CoachAction, deps: CoachDeps = {}): Promise<CoachVerdict> {
  const started = Date.now();
  const now = deps.now || Date.now;
  const ref = normalizeRecipientRef(action.recipient.ref);
  const llm = deps.llm || ((s: string, u: string) => nexusGuestLLM(s, u));
  const searchMemory = deps.searchMemory || defaultSearchMemory;
  const fetchInbox = deps.fetchInbox || defaultFetchInbox;

  const base: CoachVerdict = {
    action: action.kind,
    recipient: action.recipient.name || ref,
    verdict: 'proceed',
    reception: { stance: 'unknown', confidence: 0, reasoning: '', personas: [] },
    findings: [],
    durationMs: 0,
  };

  if (!ref || !action.content?.trim()) {
    return { ...base, verdict: 'proceed', error: 'empty recipient or content — nothing to coach', durationMs: now() - started };
  }

  const profile = getRecipient(ref);
  const findings: CoachFinding[] = deterministicFindings(action, profile);

  // LLM reception sim — degradable: failure leaves deterministic findings only.
  // COACH_DELIBERATION=full runs a real two-pass rehearsal: positions
  // first (independent lenses), then chairman synthesis. Default
  // 'simulated' keeps the single-call panel in one completion.
  const deliberationMode = String(process.env.COACH_DELIBERATION || 'simulated').toLowerCase();
  try {
    const ctx = await gatherRecipientContext(action, profile, { searchMemory, fetchInbox });
    if (ctx.passport) {
      base.contextPassport = ctx.passport;
    }
    let preDeliberation: { persona: string; position: string }[] | undefined;
    if (deliberationMode === 'full') {
      try {
        const posText = await llm(COACH_POSITIONS_SYSTEM, positionsPrompt(action, profile, ctx));
        const posParsed = extractJson(posText);
        const delib = Array.isArray(posParsed?.deliberation) ? posParsed.deliberation : [];
        const positions = delib.slice(0, 3)
          .map((d: any) => ({ persona: String(d?.persona || '').slice(0, 60), position: String(d?.position || '').slice(0, 200) }))
          .filter((d: any) => d.persona && d.position);
        if (positions.length) {
          preDeliberation = positions;
          base.deliberation = positions;
        }
      } catch {
        preDeliberation = undefined; // positions pass failed — fall back to simulated panel
      }
    }
    const text = await llm(COACH_SYSTEM, coachPrompt(action, profile, ctx, preDeliberation));
    const parsed = extractJson(text);
    if (parsed?.reception) {
      const rawScore = Number(parsed.reception.score);
      base.reception = {
        stance: String(parsed.reception.stance || 'unknown'),
        confidence: typeof parsed.reception.confidence === 'number' ? parsed.reception.confidence : 0,
        score: Number.isFinite(rawScore) ? Math.max(0, Math.min(100, Math.round(rawScore))) : undefined,
        reasoning: String(parsed.reception.reasoning || '').slice(0, 400),
        personas: Array.isArray(parsed.reception.personas) ? parsed.reception.personas.map(String).slice(0, 4) : [],
      };
    }
    if (Array.isArray(parsed?.deliberation)) {
      const delib = parsed.deliberation.slice(0, 3)
        .map((d: any) => ({ persona: String(d?.persona || '').slice(0, 60), position: String(d?.position || '').slice(0, 200) }))
        .filter((d: any) => d.persona && d.position);
      if (delib.length) base.deliberation = delib;
    }
    if (Array.isArray(parsed?.findings)) {
      for (const f of parsed.findings.slice(0, 4)) {
        const evidence = Array.isArray(f?.evidence) ? f.evidence : [];
        // Evidence contract: zero-evidence findings are DROPPED, never softened.
        if (!evidence.length) continue;
        const sev = ['info', 'caution', 'block'].includes(String(f?.severity)) ? String(f.severity) as CoachSeverity : 'info';
        findings.push({
          kind: String(f?.kind || 'recipient_fit').slice(0, 40),
          severity: sev,
          claim: String(f?.claim || '').slice(0, 300),
          evidence: evidence.slice(0, 4).map((e: any) => ({ kind: String(e?.kind || 'unknown').slice(0, 40), ref: String(e?.ref || '').slice(0, 120) })),
          suggestedRevision: f?.suggestedRevision ? String(f.suggestedRevision).slice(0, 400) : undefined,
        });
      }
    }
  } catch (e: any) {
    findings.push({
      kind: 'missing_context',
      severity: 'info',
      claim: `Reception simulation unavailable (${String(e?.message || e).slice(0, 80)}) — deterministic checks only.`,
      evidence: [{ kind: 'coach', ref: 'llm-timeout' }],
    });
  }

  // Merge: dedupe by kind+claim-prefix, deterministic first.
  const seen = new Set<string>();
  const merged = findings.filter((f) => {
    const k = `${f.kind}:${f.claim.slice(0, 40).toLowerCase()}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });

  const verdict: CoachVerdict = {
    ...base,
    verdict: deriveVerdict(merged),
    findings: merged,
    profile,
    durationMs: now() - started,
  };

  // Revise-and-recheck: when the caller supplies revisionOf, score the
  // stance delta against the verdict being revised so the agent can see
  // whether the revision actually landed before dispatching.
  if (typeof action.revisionOf === 'number' && action.revisionOf > 0) {
    const prior = findLoggedVerdict(action.revisionOf);
    const before = String(prior?.reception || 'unknown');
    const after = verdict.reception.stance || 'unknown';
    const rb = stanceRank(before);
    const ra = stanceRank(after);
    verdict.revision = {
      of: action.revisionOf,
      stanceBefore: before,
      stanceAfter: after,
      improved: rb < 0 || ra < 0 ? null : ra > rb,
    };
  }

  // Persist: audit log + recipient graph outbound record.
  appendCoachLog({
    recipient: verdict.recipient,
    ref,
    action: action.kind,
    verdict: verdict.verdict,
    reception: verdict.reception.stance,
    confidence: verdict.reception.confidence,
    score: verdict.reception.score ?? null,
    deliberation: verdict.deliberation || [],
    revisionOf: action.revisionOf,
    revisionImproved: verdict.revision?.improved ?? null,
    findings: verdict.findings.map((f) => ({ kind: f.kind, severity: f.severity, claim: f.claim.slice(0, 160) })),
    durationMs: verdict.durationMs,
    goalId: action.goalId,
  });
  try { recordOutbound(ref, { kind: action.kind }); touchRecipient(ref, { name: action.recipient.name }); } catch {}

  return verdict;
}

// ── Enforcement gate ─────────────────────────────────────────────────────────
//
// COACH_ENFORCE modes:
//   off | log | revise — advisory only, never blocks (default: log)
//   auto   — advisory until the calibration report has enough resolved
//            outcomes (COACH_AUTO_MIN_RESOLVED, default 10), then behaves
//            like 'hold'. This is the "earn trust, then enforce" path:
//            the coach proves its forecasts on real replies before it is
//            allowed to block anything.
//   hold   — blocks 'hold' verdicts AND any verdict whose predicted
//            reception score falls below COACH_MIN_SCORE (default 40)
//   strict — 'hold' behavior plus blocks 'revise' verdicts outright
//
// The score gate only fires when the panel produced a numeric score —
// a missing score is unknown, not zero, and never blocks on its own.

// Calibration reads two small JSONL files; cache briefly so a burst of
// coached actions doesn't re-parse them per call.
let calibrationCache: { at: number; report: CoachCalibrationReport } | null = null;
function cachedCalibration(): CoachCalibrationReport {
  const now = Date.now();
  if (calibrationCache && now - calibrationCache.at < 60_000) return calibrationCache.report;
  const report = coachCalibrationReport(now);
  calibrationCache = { at: now, report };
  return report;
}

export function coachGate(verdict: CoachVerdict | null | undefined): { blocked: boolean; reason?: string } {
  if (!verdict) return { blocked: false };
  let mode = String(process.env.COACH_ENFORCE || 'log').toLowerCase();
  if (mode === 'auto') {
    const minResolved = Number(process.env.COACH_AUTO_MIN_RESOLVED ?? 10);
    const cal = cachedCalibration();
    // Stay advisory until the coach has earned enforcement: enough
    // resolved outcomes AND the report no longer flags itself thin.
    mode = cal.resolved >= minResolved && !cal.uncalibrated ? 'hold' : 'log';
  }
  if (mode === 'off' || mode === 'log' || mode === 'revise') return { blocked: false };
  if (verdict.verdict === 'hold') return { blocked: true, reason: 'hold verdict' };
  if (mode === 'strict' && verdict.verdict === 'revise') {
    return { blocked: true, reason: 'revise verdict under strict enforcement' };
  }
  const minScore = Number(process.env.COACH_MIN_SCORE ?? 40);
  if (typeof verdict.reception.score === 'number' && verdict.reception.score < minScore) {
    return { blocked: true, reason: `predicted reception score ${verdict.reception.score} below minimum ${minScore}` };
  }
  return { blocked: false };
}
