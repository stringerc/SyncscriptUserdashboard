/**
 * voice-endpointing — entity-aware turn-end + back-channel helpers.
 *
 * Endpointing: STT finals/interims that end on a *partial entity* (mid digit
 * run, dangling "@", incomplete URL/"dot" spelling, trailing conjunction or
 * filler) almost never mark a finished thought — the speaker is mid-entry.
 * `isPartialEntityTail` lets the VAD/finish-window paths buy ~400ms instead
 * of committing the turn on a fragment (Deepgram Flux-style eager-vs-confirm
 * endpointing).
 *
 * Back-channel: short acknowledgements ("mm hmm", "right", "got it") spoken
 * while Cortex is talking are listener feedback, not interruptions.
 * `isBackchannelText` gates the barge-in path so they don't cut her off.
 *
 * Pure functions — unit-testable, no DOM/browser deps.
 */

/** Common English back-channels — listener feedback, not a new turn.
 *  Anchored: the WHOLE utterance must be a back-channel (≤3 words enforced
 *  by isBackchannelText). */
export const BACKCHANNEL_RE =
  /^(?:(?:uh+|um+|hmm+|mm+)\s*(?:huh|hmm|mm|hm)?|mhm+|right|okay|ok|yeah|yep|yup|yes|sure|got it|i see|alright|cool|thanks|thank you|exactly|true|indeed|absolutely|correct|makes sense|fair enough|understood|roger|copy that|k|no problem|sounds good|uh huh|mm hmm)[\s.,!…?]*$/i;

/** Trailing conjunction/preposition/filler that signals the clause
 *  grammatically continues. Deliberately excludes words that legitimately
 *  END complete sentences ("that's it", "this is you", "I am") — a false
 *  positive only costs ~400ms, but common sentence-final words would hold
 *  every turn. */
const TRAILING_FILLER_RE =
  /\b(?:and|or|but|so|because|cause|um|uh|er|erm|like|you know|i mean|with|to|for|of|in|on|at|my|your|our|their|his)\s*[.,;:…\-–—]*$/i;

/**
 * True when the trailing edge of `text` looks like an unfinished entity —
 * the turn should be held ~400ms longer rather than committed.
 *
 * Heuristics (conservative — false positives only cost 400ms):
 *  - trailing digit run continuing an earlier digit sequence (phone/card/ID
 *    mid-entry). A lone number with NO other digits ("it's 5", "order 42")
 *    is a complete answer, not a fragment.
 *  - dangling "@" or a short @-handle/domain tail ("bob@", "bob@gm")
 *  - incomplete URL / spelled-out domain ending in "dot" or a 1-char TLD
 *  - trailing conjunction/filler word ("…and", "…but", "…um", "…like")
 *  - trailing clause punctuation (",", ";", ":", "—", "...") — mid-thought
 */
export function isPartialEntityTail(text: string): boolean {
  const t = (text || '').trim();
  if (t.length < 2) return false;

  // Trailing clause punctuation — speaker was mid-thought.
  if (/[,;:—–-]\s*$/.test(t) || /(\.\.\.|…+)\s*$/.test(t)) return true;

  // Dangling "@" or short email/domain tail: "bob@", "bob@gm", "mail me at a@".
  if (/@\s*$/.test(t)) return true;
  const atTail = t.match(/@([A-Za-z0-9._-]{0,3})$/);
  if (atTail && /[\w.%-]@[A-Za-z0-9._-]{0,3}$/.test(t)) {
    // "@gmail" (5+ chars) is plausibly complete; ≤3 chars is mid-typing.
    return true;
  }

  // Incomplete URL / spelled-out domain: ends with "dot", "dot com" cut off,
  // a bare "www."/"http" tail, or a dotted token with a ≤1-char TLD.
  if (/\bdot\s*$/i.test(t)) return true;
  const lastToken = t.split(/\s+/).pop() || '';
  if (/^(?:https?:\/\/|www\.)\S*$/i.test(lastToken)) {
    const host = lastToken.replace(/^https?:\/\//i, '').replace(/^www\./i, '');
    const labels = host.split('.');
    if (labels.length < 2 || (labels[labels.length - 1] || '').length <= 1) return true;
  }
  if (/^[^\s]+\.[A-Za-z]{1}$/.test(lastToken)) return true; // "example.c"

  // Trailing digit run that continues an earlier digit sequence —
  // phone numbers, card IDs, ZIP+4 are entered in chunks; the chunk
  // boundary is exactly where STT tends to fire a premature final.
  const digitTail = t.match(/(\d+)\s*$/);
  if (digitTail && typeof digitTail.index === 'number') {
    const before = t.slice(0, digitTail.index);
    const earlierDigits = (before.match(/\d/g) || []).length;
    if (earlierDigits > 0) return true;
    // Short trailing chunk after another digit group + separator —
    // "555 123" is mid-entry even though only 3 digits follow the space.
    if (digitTail[1].length <= 3 && /\d[\s,]+$/.test(before)) {
      return true;
    }
  }

  // Trailing conjunction / filler — the clause grammatically continues.
  if (TRAILING_FILLER_RE.test(t)) return true;

  return false;
}

/** Whole-utterance back-channel check: ≤3 words AND matches BACKCHANNEL_RE.
 *  Used to suppress barge-in on listener feedback ("mm hmm", "right"). */
export function isBackchannelText(text: string): boolean {
  const t = (text || '').trim();
  if (!t) return false;
  const words = t.split(/\s+/).filter(Boolean);
  if (words.length === 0 || words.length > 3) return false;
  return BACKCHANNEL_RE.test(t);
}
