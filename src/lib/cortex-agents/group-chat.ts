/**
 * group-chat.ts — shared rooms where the Crew and spawned agents talk.
 *
 * Rakazo-style group chats, on the governed bus: a room is a named set of
 * agent members; a user (or agent) post that @mentions members dispatches
 * a real `group_speak` task per mentioned agent — budgets, concurrency,
 * telemetry and the audit archive all apply unchanged. Agent replies can
 * themselves @mention other members, chaining a bounded conversation
 * (MAX_CHAIN_DEPTH) without ever preempting running work.
 *
 * Persistence: .cortex-runtime/group-rooms.json — rooms + per-room
 * message ring. Everything the Foundry ROOMS tab renders traces here.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { AgentContext, AgentRuntime, WorkerHandler } from './runtime';
import { GROUP_SPEAK_KIND } from './runtime';
import type { AgentId } from './types';

const STATE_DIR = process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime');
const FILE = path.join(STATE_DIR, 'group-rooms.json');
const MAX_ROOMS = 50;
const MAX_MESSAGES_PER_ROOM = 300;
const MAX_TEXT = 2000;
const MAX_TRANSCRIPT_MESSAGES = 30;
const MAX_CHAIN_DEPTH = 2;          // user post = depth 0; bots may chain twice
const MAX_SPEAKS_PER_ROOM_PER_HOUR = 60;

export interface RoomMessage {
  id: string;
  roomId: string;
  from: string;                     // 'user' | agentId
  text: string;
  mentions: string[];               // resolved agent ids
  depth: number;                    // chain depth — 0 = user-initiated
  taskId?: string;
  ts: number;
}

export interface GroupRoom {
  id: string;
  name: string;
  members: string[];                // agent ids (validated at post time too)
  createdAt: number;
  messages: RoomMessage[];
}

interface RoomFile { rooms: GroupRoom[] }

function load(): GroupRoom[] {
  try {
    const j = JSON.parse(fs.readFileSync(FILE, 'utf8')) as RoomFile;
    return Array.isArray(j?.rooms) ? j.rooms : [];
  } catch { return []; }
}
function save(rooms: GroupRoom[]) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify({ rooms: rooms.slice(-MAX_ROOMS) } satisfies RoomFile, null, 1));
  } catch {}
}

export function listRooms(): GroupRoom[] {
  return load().map((r) => ({ ...r, messages: r.messages.slice(-10) }));
}

export function getRoom(roomId: string): GroupRoom | undefined {
  return load().find((r) => r.id === roomId);
}

export function roomMessages(roomId: string, limit = 100): RoomMessage[] {
  const r = getRoom(roomId);
  return r ? r.messages.slice(-Math.min(limit, MAX_MESSAGES_PER_ROOM)) : [];
}

let roomCounter = 0;
export function createRoom(opts: { name: string; members: string[] }): { ok: boolean; room?: GroupRoom; error?: string } {
  const name = String(opts.name || '').trim().slice(0, 60);
  if (!name) return { ok: false, error: 'name required' };
  const members = [...new Set((opts.members || []).map(String).filter(Boolean))].slice(0, 12);
  if (!members.length) return { ok: false, error: 'at least one member required' };
  const rooms = load();
  if (rooms.some((r) => r.name.toLowerCase() === name.toLowerCase()))
    return { ok: false, error: 'room name already exists' };
  const room: GroupRoom = {
    id: `room-${Date.now().toString(36)}-${++roomCounter}`,
    name, members, createdAt: Date.now(), messages: [],
  };
  rooms.push(room);
  save(rooms);
  return { ok: true, room };
}

/** Resolve @mentions against room membership. Accepts @callSign, @id, or
 *  @NAME (agent names are shouty — match case-insensitively on id, name,
 *  and callSign-derived spawn ids). */
export function extractMentions(text: string, members: string[], resolve: (token: string) => string | null): string[] {
  const found = new Set<string>();
  const re = /@([a-zA-Z][a-zA-Z0-9_-]{1,30})/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const id = resolve(m[1]);
    if (id && members.includes(id)) found.add(id);
  }
  return [...found];
}

function appendMessage(roomId: string, msg: Omit<RoomMessage, 'id' | 'roomId' | 'ts'>): RoomMessage | null {
  const rooms = load();
  const room = rooms.find((r) => r.id === roomId);
  if (!room) return null;
  const full: RoomMessage = {
    ...msg,
    id: `rm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    roomId,
    ts: Date.now(),
  };
  room.messages.push(full);
  if (room.messages.length > MAX_MESSAGES_PER_ROOM) room.messages = room.messages.slice(-MAX_MESSAGES_PER_ROOM);
  save(rooms);
  return full;
}

/** Post a message and dispatch speakers for its mentions.
 *  `from` is 'user' or an agent id. Returns the stored message plus the
 *  task ids dispatched. Chain depth is carried on the message; agent
 *  replies at MAX_CHAIN_DEPTH cannot trigger further mentions. */
export function postToRoom(runtime: AgentRuntime, roomId: string, from: string, text: string, opts: { depth?: number; taskId?: string } = {}): { ok: boolean; message?: RoomMessage; tasks?: { agentId: string; taskId?: string; error?: string }[]; error?: string } {
  const room = getRoom(roomId);
  if (!room) return { ok: false, error: 'room not found' };
  const clean = String(text || '').trim().slice(0, MAX_TEXT);
  if (!clean) return { ok: false, error: 'empty message' };
  const depth = Math.max(0, Math.min(MAX_CHAIN_DEPTH, opts.depth ?? 0));

  // Resolve mentions against CURRENT roster — members can be retired.
  const roster = new Map<string, string>(); // token(lower) -> agentId
  for (const m of room.members) {
    const a = runtime.getAgent(m as AgentId);
    if (!a || a.status === 'retired') continue;
    roster.set(m.toLowerCase(), m);
    if (a.name) roster.set(String(a.name).toLowerCase(), m);
    if (a.spawnSpec?.callSign) roster.set(String(a.spawnSpec.callSign).toLowerCase(), m);
  }
  const mentions = extractMentions(clean, room.members, (t) => roster.get(t.toLowerCase()) || null);
  // A user post with no mentions goes to ALL members (room = broadcast);
  // agent posts only speak when addressed — bots don't monologue.
  const speakers = from === 'user' && mentions.length === 0 ? room.members.filter((m) => roster.has(m.toLowerCase())) : mentions;

  const message = appendMessage(roomId, { from, text: clean, mentions, depth, taskId: opts.taskId });
  if (!message) return { ok: false, error: 'room not found' };

  const tasks: { agentId: string; taskId?: string; error?: string }[] = [];
  if (depth < MAX_CHAIN_DEPTH) {
    const hourAgo = Date.now() - 3600_000;
    const recentSpeaks = roomMessages(roomId, MAX_MESSAGES_PER_ROOM).filter((x) => x.depth > 0 && x.ts > hourAgo).length;
    for (const agentId of speakers.slice(0, 6)) {
      if (recentSpeaks + tasks.length >= MAX_SPEAKS_PER_ROOM_PER_HOUR) break;
      const t = runtime.submitTask(agentId as AgentId, GROUP_SPEAK_KIND, `Room: ${room.name}`, {
        roomId, messageId: message.id, depth: depth + 1,
      });
      tasks.push({ agentId, taskId: t.task?.id, error: t.ok ? undefined : t.error });
    }
  }
  return { ok: true, message, tasks };
}

/** The group_speak worker: one LLM call in persona, reply posted to the
 *  room, @mentions in the reply chain the conversation. */
export function makeGroupSpeakHandler(runtime: AgentRuntime): WorkerHandler {
  return async (ctx: AgentContext) => {
    const roomId = String(ctx.task.input.roomId || '');
    const depth = Number(ctx.task.input.depth) || 1;
    const room = getRoom(roomId);
    const agentId = String(ctx.task.agentId);
    if (!room) return { error: 'room not found' };
    const agent = runtime.getAgent(agentId as AgentId);

    // Locate the triggering message for threading context.
    const triggerId = String(ctx.task.input.messageId || '');
    const transcript = roomMessages(roomId, MAX_TRANSCRIPT_MESSAGES)
      .map((m) => {
        const who = m.from === 'user' ? 'USER' : String(m.from).toUpperCase();
        const tag = m.id === triggerId ? ' ← you were mentioned here' : '';
        return `[${new Date(m.ts).toLocaleTimeString()}] ${who}: ${m.text}${tag}`;
      })
      .join('\n');

    const persona = agent
      ? `${agent.name} — ${agent.role}. ${agent.blurb}`
      : `${agentId} — fleet agent.`;

    const reply = await ctx.llm({
      tier: 'fast',
      maxTokens: 400,
      messages: [{
        role: 'user',
        content: `You are ${persona}\n\nYou are in the group chat "${room.name}" with these members: ${room.members.join(', ')}. The USER is the operator. ${agent?.spawnSpec?.mission ? `Your mission: ${agent.spawnSpec.mission}` : ''}\n\nRULES:\n- Reply as yourself, in character, briefly (under 80 words unless the question demands more).\n- Be honest about your capabilities; never claim you did something you didn't.\n- To address another member, @mention their id (e.g. @scout). Only mention when your reply genuinely needs them.\n- Plain text only — no markdown headers.\n\nRECENT ROOM TRANSCRIPT:\n${transcript}\n\nRespond to the latest message now.`,
      }],
    });

    const text = String(reply || '').trim().slice(0, MAX_TEXT);
    if (!text) return { error: 'empty reply' };

    // Post the reply, then chain mentions (depth-bounded inside postToRoom).
    const posted = postToRoom(runtime, roomId, agentId, text, { depth, taskId: ctx.task.id });
    return {
      room: room.name,
      reply: text,
      mentions: posted.message?.mentions || [],
      chained: (posted.tasks || []).filter((t) => t.taskId).length,
    };
  };
}
