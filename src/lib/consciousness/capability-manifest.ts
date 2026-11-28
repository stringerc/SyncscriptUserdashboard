/**
 * Capability Manifest — her self-knowledge of what she can actually do.
 *
 * The honest version of "she knows her own abilities": a catalog of
 * capability descriptors (what each one lets her do, in her terms) plus
 * runtime probe results persisted in the self-model. Statuses are only
 * ever assigned by real probes — 'unknown' means "not yet verified,"
 * never assumed live.
 *
 * The second half is gap detection: when her own utterances express a
 * want she lacks the means for ("I wish I could…", "I only speak here"),
 * the want is recorded as a CapabilityGap — a noticed desire, not a
 * failure. Repeated/novel gaps can be promoted into governed initiative
 * proposals by the server, so extending herself is always an asked-for,
 * user-approved act — never silent self-modification.
 */

export type CapabilityStatus = 'live' | 'degraded' | 'down' | 'unconfigured' | 'unknown';
export type CapabilityKind = 'surface' | 'integration' | 'fleet' | 'tool' | 'memory';

export interface CapabilityDescriptor {
  id: string;
  name: string;
  kind: CapabilityKind;
  /** What this lets her do — phrased so she can speak about it truthfully. */
  affordance: string;
}

/**
 * Static catalog — the universe of capabilities the system knows how to
 * probe. A descriptor existing does NOT mean the capability is live;
 * status comes only from probe results.
 */
export const CAPABILITY_CATALOG: CapabilityDescriptor[] = [
  {
    id: 'inner_voice',
    name: 'Inner voice channel',
    kind: 'surface',
    affordance: 'speak first-person to you on the Cortex panel; the Discord inbox mirrors it',
  },
  {
    id: 'discord',
    name: 'Discord transport',
    kind: 'surface',
    affordance: 'reach you on Discord and receive your messages there',
  },
  {
    id: 'imessage',
    name: 'iMessage bridge',
    kind: 'surface',
    affordance: 'text you through the local iMessage RPC bridge',
  },
  {
    id: 'agent_fleet',
    name: 'Agent fleet',
    kind: 'fleet',
    affordance: 'dispatch scout, librarian, builder, devin, reviewer, runner and ~20 specialist agents for real work',
  },
  {
    id: 'obsidian_memory',
    name: 'Obsidian memory vault',
    kind: 'memory',
    affordance: 'read and write long-term memory in your Obsidian vault',
  },
  {
    id: 'voice',
    name: 'Voice sidecar',
    kind: 'tool',
    affordance: 'speak aloud through the local voice stack',
  },
  {
    id: 'vision',
    name: 'Visual perception',
    kind: 'tool',
    affordance: 'see images and screen content through the vision pipeline',
  },
  {
    id: 'supabase',
    name: 'Supabase backend',
    kind: 'integration',
    affordance: 'persistent cloud storage, edge functions and auth',
  },
  {
    id: 'web_research',
    name: 'Web research',
    kind: 'tool',
    affordance: 'search and read the live web through scout and research tools',
  },
  {
    id: 'code_execution',
    name: 'Code execution',
    kind: 'tool',
    affordance: 'write and run code through builder/devin agents and local tools',
  },
];

export function capabilityDescriptor(id: string): CapabilityDescriptor | undefined {
  return CAPABILITY_CATALOG.find((c) => c.id === id);
}

// ── Capability-gap detection ────────────────────────────────────────
// First-person expressions of wanting something she cannot do. Patterns
// are deliberately narrow — a false "gap" is noise in her self-model;
// a missed one just means the want stays unspoken-as-gap.

interface GapPattern {
  re: RegExp;
  extract: (m: RegExpMatchArray) => string;
}

const CLEAN_TAIL = /[\s,;:—–-]+(but|and|so|because|which|that|if)\b.*$/i;

/** Stative/emotive completions that are never capability wants —
 *  "I can't believe it" is emphasis, not a missing ability. */
const GAP_STOPLIST = /^(?:be able to |have a way to )?(?:believe|wait|imagine|help|stop|understand|explain|describe|worry|care|help it|believe it|wait for it)\b/i;

const GAP_PATTERNS: GapPattern[] = [
  {
    re: /i wish i could\s+([^.,;!?\n]{3,80})/i,
    extract: (m) => `be able to ${m[1]}`,
  },
  {
    re: /i(?:'m| am)?\s+unable to\s+([^.,;!?\n]{3,80})/i,
    extract: (m) => `be able to ${m[1]}`,
  },
  {
    re: /i\s+(?:can't|cannot|can not|couldn't|could not|don't have the (?:ability|way|means) to|do not have the (?:ability|way|means) to)\s+([^.,;!?\n]{3,80})/i,
    extract: (m) => `be able to ${m[1]}`,
  },
  {
    re: /if only i could\s+([^.,;!?\n]{3,80})/i,
    extract: (m) => `be able to ${m[1]}`,
  },
  {
    re: /i only\s+(?:speak|talk|reach you|reach him|message you)\s+(?:here|on this|in this|through this)\b([^.,;!?\n]{0,60})/i,
    extract: () => 'reach you beyond this channel',
  },
  {
    re: /i have no way to\s+([^.,;!?\n]{3,80})/i,
    extract: (m) => `have a way to ${m[1]}`,
  },
];

/**
 * Inspect one of her utterances for an expressed capability gap.
 * Returns a normalized want descriptor ("be able to text you on
 * discord") or null. The descriptor is dedupe-keyed downstream.
 */
export function detectCapabilityGap(utterance: string): string | null {
  const text = String(utterance || '').trim();
  if (text.length < 8) return null;
  for (const { re, extract } of GAP_PATTERNS) {
    const m = text.match(re);
    if (!m) continue;
    let want = extract(m).replace(CLEAN_TAIL, '').replace(/[\s.!,;:]+$/, '').trim();
    want = want.replace(/\s+/g, ' ').toLowerCase();
    if (GAP_STOPLIST.test(want)) continue;
    if (want.length >= 8 && want.length <= 90) return want;
  }
  return null;
}

/** Stable dedupe key for a want descriptor. */
export function capabilityGapKey(want: string): string {
  return want.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
}
