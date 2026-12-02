/**
 * mcp-client.ts — MCP server registry + streamable-HTTP JSON-RPC client.
 *
 * Rakazo-style "connect any MCP server" for the fleet: operators register
 * remote MCP endpoints in .cortex-runtime/mcp-servers.json; agents (and
 * the API) can list tools and invoke them through governed task kinds —
 * every call is a real task in the archive, never a silent side channel.
 *
 * v1 scope: streamable-HTTP transport only (the common remote case).
 * stdio/local servers are intentionally out — they need per-server
 * process supervision; HTTP covers Composio/Pipedream-style gateways and
 * self-hosted MCP endpoints.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { AgentContext, WorkerHandler } from './runtime';
import { DETERMINISTIC_TASKS } from './lights';

const STATE_DIR = process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime');
const SERVERS_FILE = path.join(STATE_DIR, 'mcp-servers.json');
const TOOLS_CACHE_FILE = path.join(STATE_DIR, 'mcp-tools.json');
const CALL_TIMEOUT_MS = 30_000;

export interface McpServerConfig {
  id: string;
  name: string;
  url: string;                       // streamable-HTTP endpoint
  headers?: Record<string, string>;  // e.g. Authorization — stored plaintext in state dir (local trust boundary, same as .env)
  enabled: boolean;
  /** Operator opt-in: allow this server's write-class tools to execute.
   *  Read tools always pass; destructiveHint tools NEVER auto-execute. */
  trustWrites?: boolean;
  addedAt: number;
}

interface ToolCacheEntry {
  serverId: string;
  tools: { name: string; description?: string; inputSchema?: unknown; annotations?: Record<string, unknown> }[];
  fetchedAt: number;
}

function loadServers(): McpServerConfig[] {
  try {
    const j = JSON.parse(fs.readFileSync(SERVERS_FILE, 'utf8'));
    return Array.isArray(j) ? j : [];
  } catch { return []; }
}
function saveServers(s: McpServerConfig[]) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(SERVERS_FILE, JSON.stringify(s.slice(-50), null, 1));
  } catch {}
}
function loadToolCache(): Record<string, ToolCacheEntry> {
  try { return JSON.parse(fs.readFileSync(TOOLS_CACHE_FILE, 'utf8')) || {}; } catch { return {}; }
}
function saveToolCache(c: Record<string, ToolCacheEntry>) {
  try { fs.writeFileSync(TOOLS_CACHE_FILE, JSON.stringify(c, null, 1)); } catch {}
}

export function listMcpServers(): McpServerConfig[] {
  // Redact secret header values — the API surface never echoes credentials.
  return loadServers().map((s) => ({
    ...s,
    headers: s.headers
      ? Object.fromEntries(Object.entries(s.headers).map(([k, v]) => [k, /auth|key|token|secret/i.test(k) ? '•••' : v]))
      : undefined,
  }));
}

export function addMcpServer(raw: { name?: string; url: string; headers?: Record<string, string>; trustWrites?: boolean }): { ok: boolean; server?: McpServerConfig; error?: string } {
  const url = String(raw.url || '').trim();
  if (!/^https?:\/\//.test(url)) return { ok: false, error: 'url must be http(s)' };
  const servers = loadServers();
  if (servers.some((s) => s.url === url)) return { ok: false, error: 'server url already registered' };
  const server: McpServerConfig = {
    id: `mcp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    name: String(raw.name || new URL(url).hostname).slice(0, 60),
    url, headers: raw.headers && typeof raw.headers === 'object' ? raw.headers : undefined,
    enabled: true, trustWrites: raw.trustWrites === true, addedAt: Date.now(),
  };
  servers.push(server);
  saveServers(servers);
  return { ok: true, server: listMcpServers().find((s) => s.id === server.id) };
}

export function removeMcpServer(id: string): boolean {
  const servers = loadServers();
  const n = servers.length;
  const next = servers.filter((s) => s.id !== id);
  if (next.length === n) return false;
  saveServers(next);
  const cache = loadToolCache();
  delete cache[id];
  saveToolCache(cache);
  return true;
}

/** Toggle write-trust on an existing server (operator decision — this is
 *  the deterministic enforcement point for MCP side effects). */
export function setMcpServerTrust(id: string, trustWrites: boolean): boolean {
  const servers = loadServers();
  const s = servers.find((x) => x.id === id);
  if (!s) return false;
  s.trustWrites = trustWrites === true;
  saveServers(servers);
  return true;
}

// ── Deterministic write-governance ────────────────────────────────
// Anthropic's own guidance: annotations (readOnlyHint/destructiveHint)
// are the machine-readable contract; name heuristics are the fallback
// for servers that don't annotate. Enforcement is deterministic — no
// LLM judgment in the loop:
//   readOnlyHint === true            → always allowed
//   destructiveHint === true         → NEVER auto-executed
//   mutating-looking name, no hints  → needs server.trustWrites === true
//   anything else                    → treated as read
const MCP_MUTATING_RE = /(^|_)(send|delete|remove|publish|purchase|pay|charge|post|create|update|write|edit|deploy|execute|run|transfer|invite|revoke|ban|drop|insert|upsert|merge|archive|rename|submit|reply|forward|trash|move|set|add|register|cancel|book|schedule|notify|upload|sync|trigger|launch|start|stop|kill|restart|modify|patch|enable|disable|approve|reject|assign|comment|resolve|dispatch|alert|remind|snooze|accept|decline|confirm|verify|login|logout|join|leave|abort|terminate|suspend|resume|export|backup|save|store|index|label|tag|split|combine|extract|parse|convert|compile|build|generate|render|compose|revise|amend|fix|diagnose|recommend|suggest|advise|teach|train|instruct|guide|manage|administer|control|command|order|invoke|text|email|sms|message|dm|ping)(_|$)/i;

const GOVERNANCE_LOG = path.join(STATE_DIR, 'mcp-governance.jsonl');
function logGovernance(entry: Record<string, unknown>) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.appendFileSync(GOVERNANCE_LOG, JSON.stringify({ at: Date.now(), ...entry }) + '\n');
  } catch {}
}

type McpRisk = 'read' | 'write' | 'destructive';
function mcpToolRisk(serverId: string, toolName: string): McpRisk {
  const cached = loadToolCache()[serverId];
  const tool = (cached?.tools || []).find((t: any) => t?.name === toolName);
  const ann = (tool?.annotations || {}) as Record<string, unknown>;
  if (ann.destructiveHint === true) return 'destructive';
  if (ann.readOnlyHint === true) return 'read';
  if (MCP_MUTATING_RE.test(toolName)) return 'write';
  return 'read';
}

// ── JSON-RPC over streamable HTTP ─────────────────────────────────

interface RpcResponse { jsonrpc?: string; id?: number | string; result?: any; error?: { code: number; message: string } }

async function rpc(server: McpServerConfig, method: string, params: any, sessionId: string | null, isNotification = false): Promise<{ result?: any; sessionId?: string | null; error?: string }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'Accept': 'application/json, text/event-stream',
    ...(server.headers || {}),
  };
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;
  const body = isNotification
    ? { jsonrpc: '2.0', method, params }
    : { jsonrpc: '2.0', id: Math.floor(Math.random() * 1e9), method, params };

  const res = await fetch(server.url, {
    method: 'POST', headers, body: JSON.stringify(body),
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  });
  const sid = res.headers.get('mcp-session-id') || sessionId;
  if (isNotification) return { sessionId: sid };
  if (!res.ok) return { sessionId: sid, error: `HTTP ${res.status}` };

  const ct = res.headers.get('content-type') || '';
  let payload: any = null;
  if (ct.includes('text/event-stream')) {
    // Streamable HTTP may answer with SSE — take the last data: line's JSON.
    const text = await res.text();
    const dataLines = text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim());
    for (let i = dataLines.length - 1; i >= 0; i--) {
      try { payload = JSON.parse(dataLines[i]); break; } catch { /* keep scanning */ }
    }
  } else {
    payload = await res.json().catch(() => null);
  }
  if (!payload) return { sessionId: sid, error: 'empty or unparseable response' };
  const r = payload as RpcResponse;
  if (r.error) return { sessionId: sid, error: `rpc ${r.error.code}: ${r.error.message}` };
  return { result: r.result, sessionId: sid };
}

/** initialize + initialized handshake; returns session id or throws. */
async function openSession(server: McpServerConfig): Promise<string | null> {
  const init = await rpc(server, 'initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'cortex-fleet', version: '1.0' },
  }, null);
  if (init.error) throw new Error(`initialize: ${init.error}`);
  const sid = init.sessionId ?? null;
  await rpc(server, 'notifications/initialized', {}, sid, true);
  return sid;
}

/** List tools on a server (live call, refreshes the cache). */
export async function listServerTools(serverId: string): Promise<{ ok: boolean; tools?: any[]; error?: string }> {
  const server = loadServers().find((s) => s.id === serverId && s.enabled);
  if (!server) return { ok: false, error: 'server not found or disabled' };
  try {
    const sid = await openSession(server);
    const r = await rpc(server, 'tools/list', {}, sid);
    if (r.error) return { ok: false, error: r.error };
    const tools = Array.isArray(r.result?.tools) ? r.result.tools : [];
    const cache = loadToolCache();
    cache[serverId] = { serverId, tools, fetchedAt: Date.now() };
    saveToolCache(cache);
    return { ok: true, tools };
  } catch (e: any) {
    return { ok: false, error: String(e?.message || e).slice(0, 200) };
  }
}

/** Cached tool list across all enabled servers (no network). */
export function cachedTools(): { serverId: string; serverName: string; tool: any }[] {
  const servers = new Map(loadServers().map((s) => [s.id, s.name]));
  const cache = loadToolCache();
  const out: { serverId: string; serverName: string; tool: any }[] = [];
  for (const [sid, entry] of Object.entries(cache)) {
    if (!servers.has(sid)) continue;
    for (const tool of entry.tools || []) out.push({ serverId: sid, serverName: servers.get(sid)!, tool });
  }
  return out;
}

/** Invoke a tool — the governed path agents/API use. Deterministic
 *  write-governance runs BEFORE any network call: destructive-annotated
 *  tools are refused outright; mutating-looking tools need the server's
 *  operator-set trustWrites flag. Every decision is appended to
 *  mcp-governance.jsonl. */
export async function callMcpTool(serverId: string, toolName: string, args: Record<string, unknown> = {}): Promise<{ ok: boolean; result?: any; error?: string; governance?: string }> {
  const server = loadServers().find((s) => s.id === serverId && s.enabled);
  if (!server) return { ok: false, error: 'server not found or disabled' };
  const risk = mcpToolRisk(serverId, toolName);
  if (risk === 'destructive') {
    logGovernance({ decision: 'blocked', reason: 'destructiveHint', server: server.name, serverId, tool: toolName });
    return { ok: false, governance: 'blocked', error: `MCP-GOVERNANCE: '${toolName}' is annotated destructive — destructive MCP tools are never auto-executed` };
  }
  if (risk === 'write' && server.trustWrites !== true) {
    logGovernance({ decision: 'blocked', reason: 'write-no-trust', server: server.name, serverId, tool: toolName });
    return { ok: false, governance: 'blocked', error: `MCP-GOVERNANCE: '${toolName}' is a write-class tool and server '${server.name}' is not trusted for writes — an operator must set trustWrites on the server registration` };
  }
  logGovernance({ decision: risk === 'write' ? 'allowed-write' : 'allowed', server: server.name, serverId, tool: toolName });
  try {
    const sid = await openSession(server);
    const r = await rpc(server, 'tools/call', { name: toolName, arguments: args }, sid);
    if (r.error) return { ok: false, error: r.error };
    return { ok: true, result: r.result };
  } catch (e: any) {
    return { ok: false, error: String(e?.message || e).slice(0, 300) };
  }
}

/** Resolve "serverId.toolName" or bare tool name (unique match) → call. */
export async function callMcpToolByName(name: string, args: Record<string, unknown> = {}): Promise<{ ok: boolean; result?: any; error?: string }> {
  let serverId = '';
  let tool = name;
  if (name.includes('.')) {
    const [sid, t] = name.split('.', 2);
    tool = t;
    // Qualifier may be a server id OR a server name — resolve both so
    // "my-server.tool" reads naturally in agent plans.
    const byId = loadServers().find((s) => s.id === sid && s.enabled);
    const byName = byId ? null : loadServers().find((s) => s.name === sid && s.enabled);
    serverId = (byId || byName)?.id || '';
    if (!serverId) return { ok: false, error: `unknown MCP server '${sid}'` };
  } else {
    const matches = cachedTools().filter((x) => x.tool.name === name);
    if (matches.length === 1) serverId = matches[0].serverId;
    else if (matches.length > 1) return { ok: false, error: `ambiguous tool '${name}' — qualify as server.tool (${matches.map((m) => m.serverName).join(', ')})` };
    else return { ok: false, error: `unknown tool '${name}' — refresh tool cache first` };
  }
  return callMcpTool(serverId, tool, args);
}

/** The mcp_call worker — deterministic kind: input {tool|name, args}.
 *  Registered into DETERMINISTIC_TASKS so any agent can be tasked with an
 *  MCP invocation without burning an LLM call to run a tool call. */
export function makeMcpCallHandler(): WorkerHandler {
  return async (ctx: AgentContext) => {
    const name = String(ctx.task.input.tool || ctx.task.input.name || '');
    const args = (ctx.task.input.args && typeof ctx.task.input.args === 'object') ? ctx.task.input.args as Record<string, unknown>
      : (ctx.task.input.arguments && typeof ctx.task.input.arguments === 'object') ? ctx.task.input.arguments as Record<string, unknown>
      : {};
    if (!name) return { error: 'mcp_call requires input.tool (server.tool or bare tool name)' };
    const r = await callMcpToolByName(name, args);
    const text = JSON.stringify(r.result ?? r.error ?? null);
    return { tool: name, ok: r.ok, result: text.slice(0, 12_000), error: r.ok ? undefined : r.error };
  };
}

/** Compact prompt block listing live MCP capability — injected into agent
 *  planner prompts so models know the mcp_* tools exist and how to call
 *  them. Empty string when no enabled server has cached tools (keeps
 *  prompts clean; agents can still mcp_list{refresh:true} to discover). */
export function mcpPromptBlock(): string {
  try {
    const tools = cachedTools();
    const servers = listMcpServers().filter((s) => s.enabled);
    if (!servers.length) return '';
    const byServer = new Map<string, string[]>();
    for (const t of tools) {
      const arr = byServer.get(t.serverName) || [];
      arr.push(String(t.tool?.name || '?'));
      byServer.set(t.serverName, arr);
    }
    const lines = servers.map((s) => {
      const names = (byServer.get(s.name) || []).slice(0, 12).join(', ');
      const trust = s.trustWrites ? ' [writes trusted]' : ' [reads only — writes blocked by governance]';
      return `- ${s.name} (${s.id})${trust}: ${names || 'tools not yet discovered — call mcp_list {refresh:true} first'}`;
    });
    return `\n\nMCP INTEGRATIONS (live external tools — allowed: mcp_list, mcp_call):\n${lines.join('\n')}\nInvoke via {"tool":"mcp_call","args":{"tool":"<serverId>.<toolName>","args":{...}}}. Read tools run freely; write tools only run on servers marked [writes trusted]; destructive-annotated tools are ALWAYS refused. If a call returns MCP-GOVERNANCE, do not retry — tell the operator which server needs trustWrites.`;
  } catch { return ''; }
}

// Side-effect registration: importing this module makes 'mcp_call'
// dispatchable fleet-wide (same mechanism as lights_status/lights_set).
DETERMINISTIC_TASKS['mcp_call'] = makeMcpCallHandler();
