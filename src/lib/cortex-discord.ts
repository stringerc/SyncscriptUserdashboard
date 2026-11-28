/**
 * Cortex Discord surface — transport module.
 *
 * Discord is a surface, not a brain: interactions in → Cortex runtime calls →
 * messages out. No discord.js, no gateway — HTTP interactions verified by
 * Ed25519 signature + bot-token REST for outbound posts.
 *
 * Research basis: CORTEX_DISCORD_RESEARCH.md. Contract: CORTEX_DISCORD_SPEC.md.
 * Honesty contract: every message traces to a real object (snapshot, ledger
 * line, proposal, task result). No fabricated status.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// ── Types ──────────────────────────────────────────────────────────

export interface DiscordEmbed {
  title?: string;
  description?: string;
  color?: number;
  fields?: { name: string; value: string; inline?: boolean }[];
  footer?: { text: string };
  timestamp?: string;
}

export interface DiscordComponent {
  type: number;
  components?: DiscordComponent[];
  custom_id?: string;
  label?: string;
  style?: number;
  disabled?: boolean;
}

export interface InteractionResponse {
  type: number;
  data?: {
    content?: string;
    embeds?: DiscordEmbed[];
    components?: DiscordComponent[];
    flags?: number;
  };
}

export interface ProposalLike {
  id: string;
  title: string;
  summary?: string;
  urgency?: string;
  category?: string;
  confidence?: number;
  epistemicConfidence?: number;
  status?: string;
  createdAt?: number;
  why?: string;
}

export interface ForecastLike {
  id?: string;
  domain?: string;
  claim?: string;
  confidence?: number;
  urgency?: string;
  tier?: number;
  evidence?: { kind?: string; ref?: string }[];
  at?: string;
  ts?: number;
}

export interface DiscordDeps {
  ownerId: string;
  getSnapshot: () => Promise<any> | any;
  getPendingProposals: () => ProposalLike[];
  acceptProposal: (id: string) => boolean;
  dismissProposal: (id: string) => boolean;
  /** Agent-fleet strategy proposals (incident investigations, budget
   *  raises, devin_task launches) — separate ledger from initiative
   *  proposals. decideStrategyProposal performs the full approve flow
   *  server-side (budget apply / task dispatch / devin session gate). */
  listStrategyProposals?: () => any[];
  decideStrategyProposal?: (id: string, decision: 'approved' | 'dismissed') => Promise<{ ok: boolean; note?: string }> | { ok: boolean; note?: string };
  /** Counsel poll GO/NO-GO buttons — decides a counsel session. */
  decideCounsel?: (sessionId: string, decision: 'go' | 'no-go', userId: string) => Promise<{ ok: boolean; note?: string }> | { ok: boolean; note?: string };
  submitTask: (agentId: string, kind: string, title: string, input?: any) => { ok: boolean; task?: { id?: string }; error?: string };
  /** Fire-and-forget hook invoked after a successful /cortex ask — used to
   *  spawn the task thread. Receives the raw interaction payload + job info. */
  afterAsk?: (payload: any, job: { agentId: string; kind: string; title: string; taskId?: string; channelId: string }) => void;
  listForecasts: () => ForecastLike[];
  listCalendarEvents: () => { title: string; start: number }[];
  getOutputMode: () => 'low' | 'medium' | 'high';
  setOutputMode: (mode: 'low' | 'medium' | 'high') => void;
  stateDir?: string;
  now?: () => number;
}

// ── Signature verification ─────────────────────────────────────────

/** Discord interactions use Ed25519. publicKey is hex (64 chars). */
export function verifyDiscordSignature(
  rawBody: string,
  signature: string,
  timestamp: string,
  publicKeyHex: string,
): boolean {
  try {
    if (!signature || !timestamp || !publicKeyHex) return false;
    const key = crypto.createPublicKey({
      key: Buffer.concat([
        Buffer.from('302a300506032b6570032100', 'hex'),
        Buffer.from(publicKeyHex, 'hex'),
      ]),
      format: 'der',
      type: 'spki',
    });
    return crypto.verify(
      null,
      Buffer.from(timestamp + rawBody),
      { key, dsaEncoding: 'ieee-p1363' },
      Buffer.from(signature, 'hex'),
    );
  } catch {
    return false;
  }
}

// ── Bot REST client ────────────────────────────────────────────────

const DISCORD_API = 'https://discord.com/api/v10';

export async function discordApi(
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  apiPath: string,
  opts: { token?: string; body?: unknown } = {},
): Promise<any> {
  const res = await fetch(`${DISCORD_API}${apiPath}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(opts.token ? { Authorization: `Bot ${opts.token}` } : {}),
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Discord API ${method} ${apiPath} → ${res.status}: ${text.slice(0, 200)}`);
  }
  return res.status === 204 ? null : res.json();
}

// ── Slash command registration ─────────────────────────────────────

export function buildCommandSpecs(): any[] {
  const opt = (name: string, description: string, required = false) => ({
    type: 3, name, description, required,
  });
  return [
    {
      name: 'cortex',
      description: 'Cortex agent surface',
      options: [
        {
          type: 1, name: 'status', description: 'Agent fleet snapshot',
        },
        {
          type: 1, name: 'digest', description: 'Morning-brief style summary',
        },
        {
          type: 1, name: 'forecast', description: 'Recent evidence-backed forecasts',
        },
        {
          type: 1, name: 'proposals', description: 'Pending initiative proposals',
        },
        {
          type: 1, name: 'ask',
          description: 'Send a task to a Cortex agent',
          options: [opt('text', 'What should Cortex do?', true)],
        },
        {
          type: 1, name: 'outputmode',
          description: 'Reply detail level',
          options: [{
            type: 3, name: 'mode', description: 'Detail level', required: true,
            choices: [
              { name: 'low', value: 'low' },
              { name: 'medium', value: 'medium' },
              { name: 'high', value: 'high' },
            ],
          }],
        },
        {
          type: 1, name: 'approve', description: 'Approve a proposal by id',
          options: [opt('id', 'Proposal id', true)],
        },
        {
          type: 1, name: 'dismiss', description: 'Dismiss a proposal by id',
          options: [opt('id', 'Proposal id', true)],
        },
      ],
    },
  ];
}

// ── Message builders (pure, testable) ──────────────────────────────

const AGENT_LABELS: Record<string, string> = {
  sentinel: 'SENTINEL', scout: 'SCOUT', librarian: 'LIBRARIAN', builder: 'BUILDER',
  reviewer: 'REVIEWER', runner: 'RUNNER', distributor: 'DISTRIBUTOR', warden: 'WARDEN',
  forecaster: 'FORECASTER', prep: 'PREP', devin: 'DEVIN',
};

export function formatFleetStatus(snapshot: any): { content: string; embeds: DiscordEmbed[] } {
  const agents: any[] = Array.isArray(snapshot?.agents) ? snapshot.agents : [];
  const tasks: any[] = Array.isArray(snapshot?.tasks) ? snapshot.tasks : [];
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const todayTasks = tasks.filter((t) => Number(t?.createdAt || 0) >= today.getTime());
  const doneToday = todayTasks.filter((t) => t?.status === 'done' || t?.status === 'completed').length;
  const failedToday = todayTasks.filter((t) => t?.status === 'failed' || t?.status === 'error').length;
  const active = agents.filter((a) => a?.status === 'active' || a?.status === 'idle' || a?.status === 'running').length;

  const embed: DiscordEmbed = {
    title: 'Cortex Fleet',
    color: failedToday > 0 ? 0xed4245 : 0x57f287,
    timestamp: new Date().toISOString(),
    fields: [
      { name: 'Agents', value: `${active}/${agents.length || '—'} active`, inline: true },
      { name: 'Tasks today', value: `${doneToday} done · ${failedToday} failed`, inline: true },
      { name: 'Queue', value: String(tasks.filter((t) => t?.status === 'queued' || t?.status === 'pending').length), inline: true },
    ],
  };
  const lines = agents.slice(0, 12).map((a) => {
    const label = AGENT_LABELS[String(a?.id || '')] || String(a?.id || '?').toUpperCase();
    const failed = Number(a?.tasksFailed || 0);
    return `${label} — ${a?.status || 'unknown'}${failed ? ` · ${failed} failed` : ''}`;
  });
  if (lines.length) embed.fields!.push({ name: 'Roster', value: lines.join('\n').slice(0, 1000) });
  return { content: '', embeds: [embed] };
}

export function formatForecastList(forecasts: ForecastLike[], limit = 5): string {
  const recent = forecasts.slice(-limit).reverse();
  if (!recent.length) return 'No forecasts logged yet — FORECASTER has not emitted a signal.';
  return recent.map((f) => {
    const conf = typeof f.confidence === 'number' ? ` · ${Math.round(f.confidence * 100)}%` : '';
    const urg = f.urgency ? ` [${f.urgency}]` : '';
    return `• **${f.domain || 'signal'}**${urg}${conf}\n  ${String(f.claim || '').slice(0, 180)}`;
  }).join('\n');
}

export function formatProposalsList(proposals: ProposalLike[]): string {
  if (!proposals.length) return 'No pending proposals — inbox clear.';
  return proposals.slice(0, 10).map((p) => {
    const conf = typeof p.epistemicConfidence === 'number' ? ` · ${Math.round(p.epistemicConfidence * 100)}%` : '';
    return `• \`${p.id}\` **${p.title}** (${p.urgency || 'normal'}${conf})`;
  }).join('\n');
}

export function formatProposalCard(p: ProposalLike): { embeds: DiscordEmbed[]; components: DiscordComponent[] } {
  const conf = typeof p.epistemicConfidence === 'number' ? Math.round(p.epistemicConfidence * 100) : null;
  const color = p.urgency === 'high' ? 0xed4245 : p.urgency === 'medium' ? 0xfee75c : 0x5865f2;
  const embed: DiscordEmbed = {
    title: `Proposal: ${String(p.title || 'untitled').slice(0, 250)}`,
    color,
    timestamp: new Date(p.createdAt || Date.now()).toISOString(),
    fields: [
      ...(p.summary ? [{ name: 'Summary', value: String(p.summary).slice(0, 1000) }] : []),
      ...(p.category ? [{ name: 'Category', value: p.category, inline: true }] : []),
      ...(conf !== null ? [{ name: 'Confidence', value: `${conf}%`, inline: true }] : []),
      ...(p.why ? [{ name: 'Why', value: String(p.why).slice(0, 300) }] : []),
    ],
  };
  const components: DiscordComponent[] = [{
    type: 1,
    components: [
      { type: 2, style: 3, label: 'Approve', custom_id: `cxok:${p.id}` },
      { type: 2, style: 4, label: 'Dismiss', custom_id: `cxdsm:${p.id}` },
    ],
  }];
  return { embeds: [embed], components };
}

/** Card for agent-fleet strategy proposals (incident investigations,
 *  budget raises, devin_task launches). Buttons use the sx prefix so the
 *  interaction handler routes to the strategy-proposal ledger. */
export function formatStrategyProposalCard(p: any): { embeds: DiscordEmbed[]; components: DiscordComponent[] } {
  const infra = p.actionClass === 'infra' || p.kind === 'devin_task';
  const embed: DiscordEmbed = {
    title: `Agent proposal: ${String(p.title || 'untitled').slice(0, 250)}`,
    color: infra ? 0xed4245 : p.actionClass === 'config' ? 0xfee75c : 0x5865f2,
    timestamp: new Date(p.createdAt || Date.now()).toISOString(),
    fields: [
      { name: 'Routes to', value: `${p.agentId} · ${p.kind}`, inline: true },
      { name: 'Class', value: p.actionClass || 'process', inline: true },
      ...(p.instruction ? [{ name: 'Ask', value: String(p.instruction).slice(0, 900) }] : []),
      ...(Array.isArray(p.evidence) && p.evidence.length
        ? [{ name: 'Evidence', value: p.evidence.slice(0, 5).map(String).join('\n').slice(0, 400) }]
        : []),
    ],
  };
  const components: DiscordComponent[] = [{
    type: 1,
    components: [
      { type: 2, style: 3, label: 'Approve', custom_id: `sxok:${p.id}` },
      { type: 2, style: 4, label: 'Dismiss', custom_id: `sxdsm:${p.id}` },
    ],
  }];
  return { embeds: [embed], components };
}

export function formatDigest(input: {
  events: { title: string; start: number }[];
  pendingProposals: ProposalLike[];
  forecasts: ForecastLike[];
  snapshot: any;
  now?: number;
}): string {
  const now = input.now ?? Date.now();
  const dayStart = new Date(now); dayStart.setHours(0, 0, 0, 0);
  const tasks: any[] = Array.isArray(input.snapshot?.tasks) ? input.snapshot.tasks : [];
  const todayTasks = tasks.filter((t) => Number(t?.createdAt || 0) >= dayStart.getTime());
  const done = todayTasks.filter((t) => t?.status === 'done' || t?.status === 'completed').length;
  const failed = todayTasks.filter((t) => t?.status === 'failed' || t?.status === 'error').length;
  const agents: any[] = Array.isArray(input.snapshot?.agents) ? input.snapshot.agents : [];
  const silentProbes = agents.length === 0 ? 0 : agents.filter((a) => a?.status === 'idle').length;

  const todayEvents = input.events
    .filter((e) => e.start >= dayStart.getTime() && e.start < dayStart.getTime() + 86400000)
    .slice(0, 3);
  const needsYou: string[] = [];
  if (input.pendingProposals.length) needsYou.push(`${input.pendingProposals.length} proposal${input.pendingProposals.length === 1 ? '' : 's'} awaiting approval`);
  const urgentForecast = [...input.forecasts].reverse().find((f) => f.urgency === 'high' || (typeof f.confidence === 'number' && f.confidence >= 0.8));
  if (urgentForecast?.claim) needsYou.push(`forecast: ${String(urgentForecast.claim).slice(0, 100)}`);
  const fyi = [...input.forecasts].reverse().find((f) => f !== urgentForecast && f.claim);

  const lines = ['**Morning — Cortex**', ''];
  lines.push('**Today:**');
  if (todayEvents.length) {
    for (const e of todayEvents) {
      const d = new Date(e.start);
      lines.push(`• ${d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })} — ${e.title}`);
    }
  } else lines.push('• Nothing scheduled');
  lines.push('', '**Needs you:**');
  lines.push(...(needsYou.length ? needsYou.map((n) => `• ${n}`) : ['• Nothing blocking']));
  lines.push('', '**FYI:**');
  lines.push(`• ${fyi?.claim ? String(fyi.claim).slice(0, 140) : 'All probes quiet'}`);
  lines.push('', '**Handled:**');
  lines.push(`• ${done} tasks completed · ${failed} failed · ${silentProbes} agents idle`);
  return lines.join('\n').slice(0, 1900);
}

// ── Push budget (.cortex-runtime/discord-push.json) ────────────────

const PUSH_CAP_PER_DAY = 5;

interface PushState { day: string; count: number; lastDigestDay?: string; postedProposalIds?: string[]; postedForecastIds?: string[]; postedStrategyIds?: string[]; }

export function loadPushState(stateDir: string): PushState {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(stateDir, 'discord-push.json'), 'utf8'));
    return { day: '', count: 0, ...raw };
  } catch {
    return { day: '', count: 0 };
  }
}

export function savePushState(stateDir: string, state: PushState): void {
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'discord-push.json'), JSON.stringify(state, null, 2));
  } catch {}
}

function dayKey(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

/** Returns true and increments if under the daily proactive-post cap. */
export function consumePushBudget(stateDir: string, now = Date.now()): boolean {
  const s = loadPushState(stateDir);
  if (s.day !== dayKey(now)) { s.day = dayKey(now); s.count = 0; }
  if (s.count >= PUSH_CAP_PER_DAY) return false;
  s.count += 1;
  savePushState(stateDir, s);
  return true;
}

const PUSH_KIND_KEYS: Record<string, 'postedProposalIds' | 'postedForecastIds' | 'postedStrategyIds'> = {
  proposal: 'postedProposalIds',
  forecast: 'postedForecastIds',
  strategy: 'postedStrategyIds',
};

export function alreadyPosted(stateDir: string, kind: 'proposal' | 'forecast' | 'strategy', id: string): boolean {
  const s = loadPushState(stateDir);
  const key = PUSH_KIND_KEYS[kind] || 'postedProposalIds';
  return Array.isArray(s[key]) && (s[key] as string[]).includes(id);
}

export function markPosted(stateDir: string, kind: 'proposal' | 'forecast' | 'strategy', id: string): void {
  const s = loadPushState(stateDir);
  const key = PUSH_KIND_KEYS[kind] || 'postedProposalIds';
  s[key] = Array.isArray(s[key]) ? [...(s[key] as string[]), id] : [id];
  s[key] = (s[key] as string[]).slice(-200);
  savePushState(stateDir, s);
}

export function digestAlreadySent(stateDir: string, now = Date.now()): boolean {
  const s = loadPushState(stateDir);
  return s.lastDigestDay === dayKey(now);
}

export function markDigestSent(stateDir: string, now = Date.now()): void {
  const s = loadPushState(stateDir);
  s.lastDigestDay = dayKey(now);
  savePushState(stateDir, s);
}

// ── Interaction router ─────────────────────────────────────────────

const EPHEMERAL = 64;

function subcommandName(payload: any): string {
  const opt = payload?.data?.options?.[0];
  return String(opt?.name || '').toLowerCase();
}

function subcommandOpt(payload: any, name: string): string {
  const sub = payload?.data?.options?.[0];
  const opt = sub?.options?.find((o: any) => o.name === name);
  return String(opt?.value ?? '');
}

/** Route a free-text ask to an agent AND shape the input its worker expects.
 *  Each worker validates required input fields — sending the wrong shape
 *  produces an honest task failure, so the router builds them here.
 *  Distributor is intentionally unrouted: its kinds need structured payloads
 *  (pin data, reddit targets) that free text can't supply honestly. */
/** Explicit Devin routing — Discord contact defaults to the LOCAL deep-tier
 *  worker (devin_local: plans, executes governed tools, verifies — no API
 *  credits needed). Cloud sessions (devin_ask/devin_task, real ACU spend)
 *  require either DISCORD_DEVIN_MODE=cloud or an explicit "devin-cloud: …" /
 *  "!devin-cloud …" prefix. Task-shaped instructions on the cloud lane
 *  escalate to devin_task → governance proposal; local lane self-vetoes
 *  tier-2 work into the same proposal path. */
export function parseDevinRequest(text: string): { instruction: string; task: boolean; cloud: boolean } | null {
  const t = String(text || '').trim();
  if (!t) return null;
  const cloudM = t.match(/^(?:!|\/)?(?:devin-cloud|cloud\s+devin|devin\s+cloud)\b[\s:!.,-]*(.*)$/i);
  if (cloudM) {
    const instruction = String(cloudM[1] || '').trim() || t.replace(/^(?:!|\/)?(?:devin-cloud|cloud\s+devin|devin\s+cloud)\b/i, '').trim() || t;
    return { instruction: instruction.slice(0, 2000), task: /\b(task|build|fix|implement|code|refactor|deploy|pull request|\bpr\b|write|create|patch|repo|branch)\b/i.test(instruction), cloud: true };
  }
  const m = t.match(/^(?:!|\/)?@?devin\b[\s:!.,-]*(.*)$/i)
    || t.match(/^(?:ask|message|tell|contact|have|get|ping)\s+devin\b[\s:!.,-]*(.*)$/i);
  if (!m) return null;
  let instruction = String(m[1] || '').trim();
  if (!instruction) {
    instruction = t
      .replace(/^(?:!|\/)@?devin\b/i, '')
      .replace(/^(?:ask|message|tell|contact|have|get|ping)\s+/i, '')
      .replace(/^[\s:!.,-]+/, '')
      .trim();
  }
  if (!instruction) instruction = t;
  instruction = instruction.replace(/^(?:to|about|regarding|on)\s+/i, '').trim() || instruction;
  const task = /\b(task|build|fix|implement|code|refactor|deploy|pull request|\bpr\b|write|create|patch|repo|branch)\b/i.test(instruction);
  return { instruction: instruction.slice(0, 2000), task, cloud: false };
}

/** Resolve a parsed Devin request to the agent kind the runtime expects,
 *  honoring DISCORD_DEVIN_MODE ('local' default | 'cloud'). */
export function devinKindFor(req: { task: boolean; cloud: boolean }, mode?: string): string {
  const useCloud = req.cloud || (mode || process.env.DISCORD_DEVIN_MODE || 'local') === 'cloud';
  if (useCloud) return req.task ? 'devin_task' : 'devin_ask';
  return 'devin_local';
}

export function routeAskAgent(text: string): { agentId: string; kind: string; input: Record<string, unknown> } {
  const t = text.toLowerCase();
  const base = { source: 'discord', text };
  // Direct Devin address wins over every other route — explicit operator intent.
  const devinReq = parseDevinRequest(text);
  if (devinReq) {
    return { agentId: 'devin', kind: devinKindFor(devinReq), input: { ...base, instruction: devinReq.instruction } };
  }
  // Physical lights → deterministic runner tasks (no LLM, no model lane).
  // Status queries and actuation both bypass orchestrate/deep-tier routing.
  if (/govee|\blights?\b|\blamps?\b|\bled\b|backlight/.test(t)) {
    const actionVerb = /\b(turn|set|change|dim|brighten|darken|switch|power|show|mood|scene|pulse|flash)\b/.test(t);
    const statusVerb = /\b(status|check|state|report|inspect|how|what|current|level)\b/.test(t);
    const kind = actionVerb || (!statusVerb && /\b(on|off|to|at)\b/.test(t)) ? 'lights_set' : 'lights_status';
    return { agentId: 'runner', kind, input: { ...base, instruction: text } };
  }
  if (/forecast|predict|what.*(wrong|right)|risk/.test(t)) return { agentId: 'forecaster', kind: 'forecast_cycle', input: { ...base } };
  if (/prep|brief|meeting/.test(t)) return { agentId: 'prep', kind: 'prep_brief', input: { ...base, title: text.slice(0, 140) } };
  if (/build|code|implement|fix|write/.test(t)) return { agentId: 'builder', kind: 'build_task', input: { ...base, instruction: text } };
  if (/review|audit|check/.test(t)) return { agentId: 'reviewer', kind: 'review_task', input: { ...base, instruction: text } };
  // Social/platform listening → SCOUT social_scan via Agent Reach.
  const channel = /reddit/.test(t) ? 'reddit'
    : /twitter|tweet|\bx\.com\b/.test(t) ? 'twitter'
    : /youtube|video/.test(t) ? 'youtube'
    : /github|repo|issue|pull request/.test(t) ? 'github'
    : /bilibili|b站/.test(t) ? 'bilibili'
    : /instagram/.test(t) ? 'instagram'
    : /linkedin/.test(t) ? 'linkedin'
    : /xiaohongshu|小红书/.test(t) ? 'xiaohongshu'
    : /xueqiu|雪球|stock|quote|行情/.test(t) ? 'xueqiu'
    : /podcast|xiaoyuzhou|小宇宙/.test(t) ? 'xiaoyuzhou'
    : /job|hiring|boss直聘|boss zhipin/.test(t) ? 'boss'
    : /facebook/.test(t) ? 'facebook'
    : /reddit|twitter|youtube|github|bilibili|instagram|linkedin|xiaohongshu|social media|comments?|posts?|thread/.test(t) ? 'web' : '';
  if (channel) return { agentId: 'scout', kind: 'social_scan', input: { ...base, query: text, channel, action: 'search' } };
  // Memory/vault lookups → LIBRARIAN recall. Personal-assistant queries
  // ("what did we decide", "find that email") live here, not in web research.
  if (/remember|recall|what do we (know|have)|did we|have we|lookup|who is|who was|contact|email from|message from|notes? on|saved/.test(t)) {
    return { agentId: 'librarian', kind: 'recall', input: { ...base, query: text } };
  }
  // Default: scout research — the honest generic capability (web search +
  // reason-tier synthesis). Chit-chat that fits no worker lands here rather
  // than failing on a missing input field.
  return { agentId: 'scout', kind: 'research', input: { ...base, query: text } };
}

export async function handleDiscordInteraction(
  payload: any,
  deps: DiscordDeps,
): Promise<InteractionResponse> {
  const userId = String(payload?.user?.id || payload?.member?.user?.id || '');
  const isOwner = userId === deps.ownerId;

  // PING (type 1) — must respond immediately.
  if (payload?.type === 1) return { type: 1 };

  // MESSAGE_COMPONENT (type 3) — proposal approve/dismiss buttons.
  if (payload?.type === 3) {
    const customId = String(payload?.data?.custom_id || '');
    if (!isOwner) {
      return { type: 4, data: { content: 'Not authorized.', flags: EPHEMERAL } };
    }
    // Strategy-proposal buttons (sx prefix) → agent-fleet ledger.
    const sm = customId.match(/^sx(ok|dsm):(.+)$/);
    if (sm) {
      if (!deps.decideStrategyProposal) {
        return { type: 4, data: { content: 'Strategy proposals are not wired on this host.', flags: EPHEMERAL } };
      }
      const res = await deps.decideStrategyProposal(sm[2], sm[1] === 'ok' ? 'approved' : 'dismissed');
      const messageId = String(payload?.message?.id || '');
      const channelId = String(payload?.channel_id || '');
      return {
        type: 7,
        data: {
          content: res.ok
            ? `**${sm[1] === 'ok' ? 'Approved' : 'Dismissed'}** \`${sm[2]}\` by <@${userId}>${res.note ? ` — ${res.note}` : ''}`
            : `Could not resolve \`${sm[2]}\` — ${res.note || 'already decided or unknown.'}`,
          embeds: payload?.message?.embeds || [],
          components: [],
        },
      };
    }
    // Counsel poll buttons (counsel:go|nogo:<sessionId>) → Go/No-Go verdict.
    const cm = customId.match(/^counsel:(go|nogo):(.+)$/);
    if (cm) {
      if (!deps.decideCounsel) {
        return { type: 4, data: { content: 'Counsel decisions are not wired on this host.', flags: EPHEMERAL } };
      }
      const res = await deps.decideCounsel(cm[2], cm[1] === 'go' ? 'go' : 'no-go', userId);
      return {
        type: 7,
        data: {
          content: res.ok
            ? `**${cm[1] === 'go' ? 'GO' : 'NO-GO'}** on counsel poll \`${cm[2]}\` by <@${userId}>${res.note ? ` — ${res.note}` : ''}`
            : `Could not resolve counsel poll \`${cm[2]}\` — ${res.note || 'already decided or unknown.'}`,
          embeds: payload?.message?.embeds || [],
          components: [],
        },
      };
    }
    const m = customId.match(/^cx(ok|dsm):(.+)$/);
    if (!m) return { type: 4, data: { content: 'Unknown component.', flags: EPHEMERAL } };
    const [, action, proposalId] = m;
    const ok = action === 'ok'
      ? deps.acceptProposal(proposalId)
      : deps.dismissProposal(proposalId);
    const messageId = String(payload?.message?.id || '');
    const channelId = String(payload?.channel_id || '');
    return {
      type: 7, // UPDATE_MESSAGE — retire buttons, show decision in place
      data: {
        content: ok
          ? `**${action === 'ok' ? 'Approved' : 'Dismissed'}** \`${proposalId}\` by <@${userId}>`
          : `Could not ${action === 'ok' ? 'approve' : 'dismiss'} \`${proposalId}\` (already resolved or unknown).`,
        embeds: payload?.message?.embeds || [],
        components: [],
      },
    };
  }

  // APPLICATION_COMMAND (type 2) — /cortex subcommands.
  if (payload?.type !== 2) return { type: 4, data: { content: 'Unsupported interaction.', flags: EPHEMERAL } };
  if (!isOwner) {
    return { type: 4, data: { content: 'Cortex commands are owner-only.', flags: EPHEMERAL } };
  }

  const sub = subcommandName(payload);

  switch (sub) {
    case 'status': {
      const snap = await deps.getSnapshot();
      const { embeds } = formatFleetStatus(snap);
      return { type: 4, data: { embeds } };
    }
    case 'forecast': {
      const forecasts = deps.listForecasts();
      return { type: 4, data: { content: formatForecastList(forecasts).slice(0, 1900) } };
    }
    case 'proposals': {
      const proposals = deps.getPendingProposals();
      const strat = deps.listStrategyProposals?.() || [];
      const stratSection = strat.length
        ? `\n\n**Agent proposals (${strat.length}):**\n` + strat.slice(0, 6).map((p: any) => `• \`${p.id}\` **${String(p.title || '').slice(0, 80)}** → ${p.agentId} (${p.kind})`).join('\n')
        : '';
      if (!proposals.length && !strat.length) {
        return { type: 4, data: { content: formatProposalsList(proposals) + stratSection } };
      }
      // Show first initiative proposal as a card so it can be approved inline.
      const card = proposals.length ? formatProposalCard(proposals[0]) : { embeds: [] as DiscordEmbed[], components: [] as DiscordComponent[] };
      const rest = proposals.length > 1 ? `\n\n*+${proposals.length - 1} more initiative — use /cortex approve <id>*` : '';
      return {
        type: 4,
        data: {
          content: (`${proposals.length ? `Pending proposals (${proposals.length}):\n${formatProposalsList(proposals.slice(1))}${rest}` : 'No initiative proposals pending.'}${stratSection}`).slice(0, 1900),
          embeds: card.embeds,
          components: card.components,
        },
      };
    }
    case 'digest': {
      const [snap, proposals, forecasts, events] = await Promise.all([
        deps.getSnapshot(),
        Promise.resolve(deps.getPendingProposals()),
        Promise.resolve(deps.listForecasts()),
        Promise.resolve(deps.listCalendarEvents()),
      ]);
      return { type: 4, data: { content: formatDigest({ events, pendingProposals: proposals, forecasts, snapshot: snap }) } };
    }
    case 'ask': {
      const text = subcommandOpt(payload, 'text').trim();
      if (!text) return { type: 4, data: { content: 'Empty request.', flags: EPHEMERAL } };
      const { agentId, kind, input } = routeAskAgent(text);
      const res = deps.submitTask(agentId, kind, text.slice(0, 140), input);
      if (!res.ok) {
        return { type: 4, data: { content: `Task rejected: ${res.error || 'unknown'}`, flags: EPHEMERAL } };
      }
      deps.afterAsk?.(payload, {
        agentId, kind, title: text.slice(0, 140),
        taskId: res.task?.id, channelId: String(payload?.channel_id || ''),
      });
      return { type: 4, data: { content: `Queued → **${AGENT_LABELS[agentId] || agentId}** (${kind}) — thread incoming. Track on the Agents tab or \`/cortex status\`.` } };
    }
    case 'outputmode': {
      const mode = subcommandOpt(payload, 'mode') as 'low' | 'medium' | 'high';
      if (!['low', 'medium', 'high'].includes(mode)) {
        return { type: 4, data: { content: 'Invalid mode.', flags: EPHEMERAL } };
      }
      deps.setOutputMode(mode);
      return { type: 4, data: { content: `Output mode set to **${mode}**.` } };
    }
    case 'approve':
    case 'dismiss': {
      const id = subcommandOpt(payload, 'id').trim();
      if (!id) return { type: 4, data: { content: 'Missing proposal id.', flags: EPHEMERAL } };
      let ok = sub === 'approve' ? deps.acceptProposal(id) : deps.dismissProposal(id);
      let extra = '';
      if (!ok && deps.decideStrategyProposal) {
        const r = await deps.decideStrategyProposal(id, sub === 'approve' ? 'approved' : 'dismissed');
        ok = r.ok;
        extra = r.note ? ` — ${r.note}` : '';
      }
      return {
        type: 4,
        data: { content: ok ? `**${sub === 'approve' ? 'Approved' : 'Dismissed'}** \`${id}\`.${extra}` : `Could not resolve \`${id}\` — already decided or unknown.` },
      };
    }
    default:
      return { type: 4, data: { content: `Unknown subcommand \`${sub}\`. Try status, digest, forecast, proposals, ask, outputmode, approve, dismiss.`, flags: EPHEMERAL } };
  }
}

// ── Task threads (thread-per-ask) ───────────────────────────────────
// REST-only model: no gateway needed. /cortex ask spawns a thread on a bot
// message; a poller watches tracked threads for (a) task completion → posts
// the result, (b) new user messages → submits follow-up tasks. Threads
// auto-archive via Discord (24h) — no cleanup job needed.

export interface DiscordThreadRecord {
  threadId: string;
  taskId: string;
  agentId: string;
  title: string;
  channelId: string;
  createdAt: number;
  lastMessageId?: string;
  resultPosted?: boolean;
  /** Follow-up task ids submitted from thread replies — results post here too. */
  pendingTaskIds?: string[];
  postedTaskIds?: string[];
}

const THREADS_FILE = 'discord-threads.json';

export function loadDiscordThreads(stateDir: string): Record<string, DiscordThreadRecord> {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(stateDir, THREADS_FILE), 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch { return {}; }
}

export function saveDiscordThreads(stateDir: string, threads: Record<string, DiscordThreadRecord>): void {
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    const entries = Object.entries(threads).slice(-100); // cap tracked threads
    fs.writeFileSync(path.join(stateDir, THREADS_FILE), JSON.stringify(Object.fromEntries(entries), null, 2));
  } catch {}
}

export function threadNameFor(text: string): string {
  const clean = text.replace(/[#\n*`>\\|]/g, ' ').replace(/\s+/g, ' ').trim();
  return (`${clean || 'cortex task'}`).slice(0, 90) || 'cortex task';
}

/** Format an agent task's terminal state for posting into its thread. */
export function formatTaskResult(task: any): { done: boolean; content: string } {
  const status = String(task?.status || '');
  if (status === 'done' || status === 'completed') {
    const res = task?.result;
    // Prefer human-readable fields workers actually return (scout→brief,
    // prep→brief markdown, librarian→answer) over a raw JSON dump.
    let summary = '';
    if (typeof res === 'string') summary = res;
    else if (res && typeof res === 'object') {
      for (const k of ['brief', 'answer', 'summary', 'synthesis', 'report', 'note', 'content', 'message']) {
        const v = (res as any)[k];
        if (typeof v === 'string' && v.trim()) { summary = v; break; }
      }
      if (!summary) {
        // Structured results (e.g. scout sources list): show key counts + first lines.
        const parts: string[] = [];
        for (const k of ['sources', 'results', 'items', 'findings']) {
          if (Array.isArray((res as any)[k])) parts.push(`${(res as any)[k].length} ${k}`);
        }
        summary = parts.length ? parts.join(' · ') + '\n' + JSON.stringify(res).slice(0, 600) : JSON.stringify(res).slice(0, 600);
      }
    }
    return { done: true, content: `✅ **Done** — ${String(summary || 'task completed').slice(0, 1500)}` };
  }
  if (status === 'failed' || status === 'error' || status === 'cancelled') {
    return { done: true, content: `❌ **${status === 'cancelled' ? 'Cancelled' : 'Failed'}** — ${String(task?.error || 'unknown error').slice(0, 500)}` };
  }
  return { done: false, content: '' };
}

// ── Devin session links (Discord thread ↔ cloud session) ───────────
// A devin_ask/devin_task task launches a real Devin session; the agent task
// finishes at LAUNCH, but the session lives on. This map ties the Discord
// thread to the session id so (a) thread replies become session messages
// via sendDevinMessage and (b) the relay poller can post Devin's own
// messages + terminal status back into the thread.

export interface DiscordDevinLink {
  devinId: string;
  sessionUrl: string;
  taskId: string;
  channelId: string;
  threadId: string;
  createdAt: number;
  /** Devin message event_ids already relayed — dedupe for the poller. */
  relayedEventIds?: string[];
  /** Terminal status already announced in-thread (finished/failed/…). */
  statusPosted?: string;
}

const DEVIN_LINKS_FILE = 'discord-devin-links.json';

export function loadDevinLinks(stateDir: string): Record<string, DiscordDevinLink> {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(stateDir, DEVIN_LINKS_FILE), 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch { return {}; }
}

export function saveDevinLinks(stateDir: string, links: Record<string, DiscordDevinLink>): void {
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    const entries = Object.entries(links).slice(-100);
    fs.writeFileSync(path.join(stateDir, DEVIN_LINKS_FILE), JSON.stringify(Object.fromEntries(entries), null, 2));
  } catch { }
}
