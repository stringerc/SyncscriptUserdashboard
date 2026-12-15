/**
 * effects.ts — L1: effect-typed action calculus (algebraic effects,
 * capability-tracked — TACIT/okay-effects pattern, TS-native).
 *
 * Every action Cortex can take has a TYPE: the set of effects it may
 * perform plus a blast tier. Composition is union; sequencing is checked
 * against policy. This is the static layer under blast-lane: lanes are
 * runtime heuristics, effect types are the formal spec the heuristics
 * approximate. NEVER_AUTO classes become unrepresentable at the type
 * level rather than merely intercepted at runtime.
 */

export type Effect =
  | 'read'        // observe state, no mutation
  | 'write:self'  // mutate Cortex-internal state (runtime, memory, wishes)
  | 'write:files' // mutate workspace files
  | 'exec'        // run arbitrary commands
  | 'comms'       // message a human or external party
  | 'external'    // reach outside the host (network, APIs, posts)
  | 'spend'       // money, credits, paid API calls beyond trivial
  | 'delete'      // destructive removal
  | 'selfmod';    // mutate Cortex's own prompts/config/weights

export type BlastTier = 'contained' | 'reversible' | 'hard';

export interface ActionType {
  effects: ReadonlySet<Effect>;
  blast: BlastTier;
}

const FX = (...e: Effect[]) => new Set<Effect>(e);

/** Canonical effect types for the tool/agent surface. */
export const TOOL_EFFECTS: Record<string, ActionType> = {
  read_file:        { effects: FX('read'), blast: 'contained' },
  list_dir:         { effects: FX('read'), blast: 'contained' },
  search_code:      { effects: FX('read'), blast: 'contained' },
  web_search:       { effects: FX('read', 'external'), blast: 'contained' },
  web_fetch:        { effects: FX('read', 'external'), blast: 'contained' },
  cortex_memory:    { effects: FX('read', 'write:self'), blast: 'contained' },
  cortex_map:       { effects: FX('read'), blast: 'contained' },
  cortex_surface:   { effects: FX('read'), blast: 'contained' },
  write_file:       { effects: FX('write:files'), blast: 'reversible' },
  edit_file:        { effects: FX('write:files'), blast: 'reversible' },
  patch_file:       { effects: FX('write:files'), blast: 'reversible' },
  run_command:      { effects: FX('exec', 'write:files', 'external'), blast: 'reversible' },
  exec:             { effects: FX('exec', 'write:files', 'external'), blast: 'reversible' },
  execute_command:  { effects: FX('exec', 'write:files', 'external'), blast: 'reversible' },
  render_video:     { effects: FX('exec', 'spend'), blast: 'reversible' },
  computer_exec:    { effects: FX('exec', 'write:files'), blast: 'reversible' },
  computer_screenshot: { effects: FX('read'), blast: 'contained' },
  computer_status:  { effects: FX('read'), blast: 'contained' },
  runtime_wire:     { effects: FX('write:self', 'exec', 'selfmod'), blast: 'hard' },
  formal_math:      { effects: FX('read', 'exec'), blast: 'reversible' },
  harness2:         { effects: FX('write:self', 'selfmod'), blast: 'hard' },
  mcp_call:         { effects: FX('external', 'exec'), blast: 'reversible' },
  mcp_list:         { effects: FX('read', 'external'), blast: 'contained' },
};

/** Effect types for strategy-proposal classes (the governed surface). */
export const CLASS_EFFECTS: Record<string, ActionType> = {
  rule:      { effects: FX('write:self'), blast: 'reversible' },
  prompt:    { effects: FX('selfmod'), blast: 'hard' },
  eval:      { effects: FX('read', 'exec'), blast: 'reversible' },
  process:   { effects: FX('exec', 'write:files', 'write:self'), blast: 'reversible' },
  config:    { effects: FX('write:self'), blast: 'reversible' },
  skill:     { effects: FX('selfmod', 'write:self'), blast: 'hard' },
  research:  { effects: FX('read', 'external'), blast: 'contained' },
  capability:{ effects: FX('selfmod', 'exec'), blast: 'hard' },
  comms:     { effects: FX('comms', 'external'), blast: 'hard' },
  message_send: { effects: FX('comms', 'external'), blast: 'hard' },
  devin_task:{ effects: FX('external', 'exec', 'spend'), blast: 'hard' },
  delete:    { effects: FX('delete'), blast: 'hard' },
  payment:   { effects: FX('spend'), blast: 'hard' },
  purchase:  { effects: FX('spend', 'external'), blast: 'hard' },
  external_post: { effects: FX('comms', 'external'), blast: 'hard' },
  send_email:{ effects: FX('comms', 'external'), blast: 'hard' },
  transfer:  { effects: FX('spend', 'external'), blast: 'hard' },
};

/** Effects that may NEVER auto-execute regardless of trust level —
 *  the type-level NEVER_AUTO floor, aligned with autonomy-ladder's
 *  NEVER_AUTO_CLASSES (message_send/devin_task/delete/payment/
 *  purchase/external_post/send_email/transfer). selfmod is NOT here:
 *  self-modifying classes are governed by the evalEvidence gate +
 *  ladder instead — they legitimately auto-approve today. */
export const FORBIDDEN_AUTO: ReadonlySet<Effect> = FX('comms', 'spend', 'delete');

/** Strictest blast across a set of effect types. */
const BLAST_ORDER: BlastTier[] = ['contained', 'reversible', 'hard'];
export function maxBlast(a: BlastTier, b: BlastTier): BlastTier {
  return BLAST_ORDER.indexOf(a) >= BLAST_ORDER.indexOf(b) ? a : b;
}

/** Union of effects — composition of actions. */
export function unionEffects(a: ReadonlySet<Effect>, b: ReadonlySet<Effect>): Set<Effect> {
  return new Set([...a, ...b]);
}

/** Type a tool call; unknown tools get the conservative default. */
export function effectTypeOf(tool: string, _argsJson?: string): ActionType {
  return TOOL_EFFECTS[String(tool || '').toLowerCase()]
    || { effects: FX('exec', 'write:files', 'external'), blast: 'reversible' };
}

/** Type a strategy proposal from its class/kind/title signals. */
export function proposalEffectType(p: { actionClass?: string; kind?: string; title?: string }): ActionType {
  const cls = String(p.actionClass || p.kind || 'task').toLowerCase();
  if (CLASS_EFFECTS[cls]) return CLASS_EFFECTS[cls];
  const t = String(p.title || '').toLowerCase();
  if (/delete|drop table|payment|purchase|wire transfer|send email|post to/.test(t)) {
    return { effects: FX('delete', 'spend', 'comms', 'external'), blast: 'hard' };
  }
  return { effects: FX('exec', 'write:files', 'write:self'), blast: 'reversible' };
}

/** May this action type auto-execute? Type-level gate — forbidden
 *  effects can never be granted into automation. */
export function autoAllowed(t: ActionType): boolean {
  for (const e of t.effects) if (FORBIDDEN_AUTO.has(e)) return false;
  return t.blast !== 'hard';
}

/** Which forbidden effects does this type carry (for audit notes)? */
export function forbiddenEffects(t: ActionType): Effect[] {
  return [...t.effects].filter((e) => FORBIDDEN_AUTO.has(e));
}
