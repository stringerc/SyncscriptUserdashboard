/**
 * context-passport.ts — Context-Aware Agent Handoff Protocol ("Context Passport").
 *
 * When an upstream agent (FORECASTER, PREP, Execution Coach, or Session Handoff)
 * delegates work via `submitTask`, it can serialize its already-gathered
 * ContextBundle / FieldBundle into a bounded, TTL-stamped ContextPassport.
 *
 * The receiving agent calls `hydrateContextPassport(taskInput)` to reuse
 * fresh cited sources and typed fields immediately, skipping redundant
 * provider calls for needs already covered by the passport.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readEvents } from './eventlog';
import { recordFluxOutcome } from './flux';
import {
  getContextCacheStats,
  type ContextBundle,
  type ContextField,
  type ContextFieldNeed,
  type ContextNeed,
  type ContextSource,
  type FieldBundle,
} from './context-aggregator';

export type EpistemicProvenance = 'measured' | 'memory' | 'inferred' | 'emergency';

export interface PassportSource {
  kind: string;
  ref: string;
  label: string;
  text: string;
  provenance?: EpistemicProvenance;
  confidence?: number;
  observedAtMs?: number;
  halfLifeMs?: number;
}

export interface PassportField {
  provider: string;
  name: string;
  label: string;
  value: unknown;
  text: string;
}

export interface PassportChainHop {
  passportId: string;
  fromAgent: string;
  toAgent: string;
  digestHash: string;
  issuedAtMs: number;
  leafHash: string;
}

export interface ContextPassport {
  version: 1;
  passportId: string;
  fromAgent: string;
  toAgent: string;
  issuedAtMs: number;
  expiresAtMs: number;
  digestHash: string;
  digest: string;
  sources: PassportSource[];
  fields: PassportField[];
  coveredNeeds: Array<{ kind: string; query?: string; ref?: string }>;
  coveredFieldNeeds: Array<{ kind: string; name: string }>;
  /** Cryptographic provenance chain across multi-hop handoffs. */
  chain?: PassportChainHop[];
  merkleRoot?: string;
  signature?: string;
  hopCount?: number;
  compressed?: boolean;
  dedupedRefs?: number;
}

export const DEFAULT_PASSPORT_TTL_MS = 120_000;
export const MAX_DIGEST_CHARS = 4000;
const MAX_SOURCES = 12;
const MAX_FIELDS = 8;

export interface BoundaryPassportStats {
  boundary: string;
  fromAgent: string;
  toAgent: string;
  hits: number;
  misses: number;
  expired: number;
  sourcesReused: number;
  fieldsReused: number;
  needsSkipped: number;
  estimatedCharsSaved: number;
  lastSeenAtMs: number;
}

const passportStats = {
  issued: 0,
  hits: 0,
  misses: 0,
  expired: 0,
  sourcesReused: 0,
  fieldsReused: 0,
  needsSkipped: 0,
  estimatedCharsSaved: 0,
  creditsAssigned: 0,
};

let customDefaultPassportTtlFn: (() => number) | null = null;

/** Allow meta-architecture (cognitive plasticity) to tune default passport TTL dynamically. */
export function registerDefaultPassportTtlFn(fn: () => number): void {
  customDefaultPassportTtlFn = fn;
}

function getEffectiveDefaultPassportTtlMs(): number {
  if (customDefaultPassportTtlFn) {
    try {
      const v = customDefaultPassportTtlFn();
      if (Number.isFinite(v) && v >= 5_000) return Math.min(600_000, v);
    } catch { /* fallback */ }
  }
  return DEFAULT_PASSPORT_TTL_MS;
}

const boundaryStats = new Map<string, BoundaryPassportStats>();
let passportTelemetryLoaded = false;
let flushTimer: ReturnType<typeof setTimeout> | null = null;

function telemetryFilePath(): string {
  const dir = process.env.CORTEX_AGENTS_STATE_DIR || path.join(process.cwd(), '.cortex-runtime');
  return path.join(dir, 'context-telemetry.json');
}

function ensurePassportTelemetryLoaded(): void {
  if (passportTelemetryLoaded) return;
  passportTelemetryLoaded = true;
  try {
    const raw = JSON.parse(fs.readFileSync(telemetryFilePath(), 'utf8'));
    const t = raw?.passport?.totals;
    if (t && typeof t.issued === 'number') {
      passportStats.issued = Number(t.issued || 0);
      passportStats.hits = Number(t.hits || 0);
      passportStats.misses = Number(t.misses || 0);
      passportStats.expired = Number(t.expired || 0);
      passportStats.sourcesReused = Number(t.sourcesReused || 0);
      passportStats.fieldsReused = Number(t.fieldsReused || 0);
      passportStats.needsSkipped = Number(t.needsSkipped || 0);
      passportStats.estimatedCharsSaved = Number(t.estimatedCharsSaved || 0);
    }
    const boundaries = Array.isArray(raw?.passport?.byBoundary) ? raw.passport.byBoundary : [];
    for (const b of boundaries) {
      if (b?.boundary && !boundaryStats.has(b.boundary)) {
        boundaryStats.set(String(b.boundary), {
          boundary: String(b.boundary),
          fromAgent: String(b.fromAgent || 'unknown'),
          toAgent: String(b.toAgent || 'unknown'),
          hits: Number(b.hits || 0),
          misses: Number(b.misses || 0),
          expired: Number(b.expired || 0),
          sourcesReused: Number(b.sourcesReused || 0),
          fieldsReused: Number(b.fieldsReused || 0),
          needsSkipped: Number(b.needsSkipped || 0),
          estimatedCharsSaved: Number(b.estimatedCharsSaved || 0),
          lastSeenAtMs: Number(b.lastSeenAtMs || Date.now()),
        });
      }
    }
  } catch { /* no persisted snapshot yet */ }
}

export function flushContextTelemetry(): void {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  try {
    const file = telemetryFilePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const payload = {
      updatedAt: Date.now(),
      cache: getContextCacheStats(),
      passport: getPassportTelemetry(),
    };
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 1));
    fs.renameSync(tmp, file);
  } catch { /* telemetry persistence is best-effort */ }
}

function scheduleTelemetryFlush(): void {
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flushContextTelemetry();
  }, 1500);
  flushTimer.unref?.();
}

export function resetPassportTelemetryDiskLoadForTests(): void {
  passportTelemetryLoaded = false;
  clearPassportTelemetry();
  passportTelemetryLoaded = false;
}

function getOrCreateBoundary(fromAgent: string, toAgent: string): BoundaryPassportStats {
  ensurePassportTelemetryLoaded();
  const from = fromAgent || 'unknown';
  const to = toAgent || 'unknown';
  const boundary = `${from}->${to}`;
  let entry = boundaryStats.get(boundary);
  if (!entry) {
    entry = {
      boundary,
      fromAgent: from,
      toAgent: to,
      hits: 0,
      misses: 0,
      expired: 0,
      sourcesReused: 0,
      fieldsReused: 0,
      needsSkipped: 0,
      estimatedCharsSaved: 0,
      lastSeenAtMs: Date.now(),
    };
    boundaryStats.set(boundary, entry);
  }
  return entry;
}

export function clearPassportTelemetry(): void {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  passportStats.issued = 0;
  passportStats.hits = 0;
  passportStats.misses = 0;
  passportStats.expired = 0;
  passportStats.sourcesReused = 0;
  passportStats.fieldsReused = 0;
    passportStats.needsSkipped = 0;
  passportStats.estimatedCharsSaved = 0;
  passportStats.creditsAssigned = 0;
  boundaryStats.clear();
  passportTelemetryLoaded = true;
}

export function getPassportTelemetry() {
  ensurePassportTelemetryLoaded();
  const attempts = passportStats.hits + passportStats.misses + passportStats.expired;
  return {
    totals: {
      ...passportStats,
      attempts,
      hitRate: attempts > 0 ? Number((passportStats.hits / attempts).toFixed(4)) : 0,
    },
    byBoundary: Array.from(boundaryStats.values()).map((b) => {
      const bAttempts = b.hits + b.misses + b.expired;
      return {
        ...b,
        attempts: bAttempts,
        hitRate: bAttempts > 0 ? Number((b.hits / bAttempts).toFixed(4)) : 0,
      };
    }),
  };
}

function hashDigest(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
}

function passportSecret(): string {
  return process.env.CORTEX_PASSPORT_SECRET || 'cortex-passport-hmac-key';
}

function computeHopLeaf(hop: Omit<PassportChainHop, 'leafHash'>): string {
  return crypto
    .createHash('sha256')
    .update(`${hop.passportId}|${hop.fromAgent}|${hop.toAgent}|${hop.digestHash}|${hop.issuedAtMs}`)
    .digest('hex')
    .slice(0, 24);
}

export function computeMerkleRoot(leaves: string[]): string {
  if (!leaves.length) return hashDigest('empty-chain');
  let level = leaves.slice();
  while (level.length > 1) {
    const next: string[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i];
      const right = level[i + 1] ?? left;
      next.push(
        crypto.createHash('sha256').update(`${left}:${right}`).digest('hex').slice(0, 24),
      );
    }
    level = next;
  }
  return level[0];
}

function signPassportRoot(passportId: string, digestHash: string, merkleRoot: string): string {
  return crypto
    .createHmac('sha256', passportSecret())
    .update(`${passportId}|${digestHash}|${merkleRoot}`)
    .digest('hex')
    .slice(0, 32);
}

export function defaultHalfLifeForKind(kind: string): number {
  const k = kind.toLowerCase();
  if (k === 'temporal' || k === 'event' || k === 'calendar') return 120_000;
  if (k === 'gmail') return 300_000;
  return 600_000; // memory, hindsight, world-model, plan, brief
}

export function defaultProvenanceForKind(kind: string): EpistemicProvenance {
  const k = kind.toLowerCase();
  if (k === 'temporal' || k === 'event' || k === 'world-model' || k === 'causal' || k === 'plan') return 'measured';
  if (k === 'memory' || k === 'hindsight' || k === 'gmail') return 'memory';
  return 'inferred';
}

/**
 * Decay a PassportSource's epistemic confidence by age and hop count so aged or
 * multi-hop claims cannot silently masquerade as fresh measured facts.
 */
export function decayedSourceConfidence(
  src: PassportSource,
  now = Date.now(),
  hopMultiplier = 1,
): number {
  const base = typeof src.confidence === 'number' ? Math.max(0.05, Math.min(1, src.confidence)) : 1;
  const observedAt = typeof src.observedAtMs === 'number' ? src.observedAtMs : now;
  const halfLife = typeof src.halfLifeMs === 'number' && src.halfLifeMs > 0
    ? src.halfLifeMs
    : defaultHalfLifeForKind(src.kind);
  const ageMs = Math.max(0, now - observedAt);
  const timeFactor = Math.pow(0.5, ageMs / halfLife);
  return Number(Math.max(0.05, Math.min(1, base * timeFactor * hopMultiplier)).toFixed(3));
}

/**
 * Deduplicate sources/fields by canonical key and delta-compress repeated
 * text across long multi-hop chains so digest stays within MAX_DIGEST_CHARS.
 */
export function compressPassportPayload(
  sources: PassportSource[],
  fields: PassportField[],
  maxDigestChars = MAX_DIGEST_CHARS,
  explicitDigest?: string,
  now = Date.now(),
): {
  sources: PassportSource[];
  fields: PassportField[];
  digest: string;
  dedupedRefs: number;
  compressed: boolean;
} {
  let dedupedRefs = 0;
  const sourceMap = new Map<string, PassportSource>();
  for (const s of sources) {
    const key = `${s.kind}:${s.ref}`;
    if (sourceMap.has(key)) dedupedRefs += 1;
    const provenance = s.provenance ?? defaultProvenanceForKind(s.kind);
    const observedAtMs = typeof s.observedAtMs === 'number' ? s.observedAtMs : now;
    const halfLifeMs = typeof s.halfLifeMs === 'number' ? s.halfLifeMs : defaultHalfLifeForKind(s.kind);
    const confidence = decayedSourceConfidence({ ...s, observedAtMs, halfLifeMs }, now, 1);
    sourceMap.set(key, {
      kind: String(s.kind),
      ref: String(s.ref),
      label: String(s.label).slice(0, 120),
      text: String(s.text).replace(/\s+/g, ' ').trim().slice(0, 500),
      provenance,
      confidence,
      observedAtMs,
      halfLifeMs,
    });
  }
  const dedupedSources = Array.from(sourceMap.values()).slice(-MAX_SOURCES);

  const fieldMap = new Map<string, PassportField>();
  for (const f of fields) {
    const key = `${f.provider}:${f.name}`;
    if (fieldMap.has(key)) dedupedRefs += 1;
    fieldMap.set(key, {
      provider: String(f.provider),
      name: String(f.name),
      label: String(f.label).slice(0, 120),
      value: f.value,
      text: String(f.text).replace(/\s+/g, ' ').trim().slice(0, 500),
    });
  }
  const dedupedFields = Array.from(fieldMap.values()).slice(-MAX_FIELDS);

  const formatSourceLine = (s: PassportSource, textLimit?: number) => {
    const body = textLimit ? s.text.slice(0, textLimit) : s.text;
    const confTag = (s.confidence ?? 1) < 0.75 ? ` [${s.provenance || 'memory'} conf=${s.confidence}]` : '';
    return `[${s.kind}:${s.ref}]${confTag} ${s.label}: ${body}`;
  };

  const rawDigest = explicitDigest && explicitDigest.length <= maxDigestChars
    ? explicitDigest
    : [
        ...dedupedSources.map((s) => formatSourceLine(s)),
        ...dedupedFields.map((f) => `## ${f.provider}:${f.name}\n${f.text}`),
      ]
        .filter(Boolean)
        .join('\n');

  let digest = rawDigest;
  let compressed = dedupedRefs > 0;
  if (digest.length > maxDigestChars) {
    compressed = true;
    // Delta-compact: preserve full refs + provenance confidence + proportional slice
    const perSlot = Math.max(80, Math.floor((maxDigestChars - 120) / Math.max(1, dedupedSources.length + dedupedFields.length)));
    digest = [
      ...dedupedSources.map((s) => formatSourceLine(s, perSlot)),
      ...dedupedFields.map((f) => `## ${f.provider}:${f.name} ${f.text.slice(0, perSlot)}`),
    ]
      .join('\n')
      .slice(0, maxDigestChars);
  }

  return {
    sources: dedupedSources,
    fields: dedupedFields,
    digest,
    dedupedRefs,
    compressed,
  };
}

export function verifyPassportChain(passport: unknown): {
  valid: boolean;
  reason?: string;
  hops: number;
} {
  if (!passport || typeof passport !== 'object') {
    return { valid: false, reason: 'not an object', hops: 0 };
  }
  const p = passport as Partial<ContextPassport>;
  const chain = Array.isArray(p.chain) ? p.chain : [];
  if (!chain.length) {
    return { valid: false, reason: 'missing provenance chain', hops: 0 };
  }
  for (let i = 0; i < chain.length; i++) {
    const hop = chain[i];
    const expectedLeaf = computeHopLeaf({
      passportId: hop.passportId,
      fromAgent: hop.fromAgent,
      toAgent: hop.toAgent,
      digestHash: hop.digestHash,
      issuedAtMs: hop.issuedAtMs,
    });
    if (hop.leafHash !== expectedLeaf) {
      return { valid: false, reason: `tampered leaf at hop ${i}`, hops: chain.length };
    }
  }
  const tip = chain[chain.length - 1];
  if (tip.passportId !== p.passportId || tip.digestHash !== p.digestHash) {
    return { valid: false, reason: 'chain tip mismatch', hops: chain.length };
  }
  const computedRoot = computeMerkleRoot(chain.map((h) => h.leafHash));
  if (p.merkleRoot !== computedRoot) {
    return { valid: false, reason: 'merkle root mismatch', hops: chain.length };
  }
  const expectedSig = signPassportRoot(String(p.passportId), String(p.digestHash), computedRoot);
  if (typeof p.signature !== 'string' || p.signature.length !== expectedSig.length) {
    return { valid: false, reason: 'invalid signature length', hops: chain.length };
  }
  const ok = crypto.timingSafeEqual(Buffer.from(p.signature), Buffer.from(expectedSig));
  return ok
    ? { valid: true, hops: chain.length }
    : { valid: false, reason: 'signature verification failed', hops: chain.length };
}

export function createContextPassport(opts: {
  fromAgent: string;
  toAgent: string;
  contextBundle?: ContextBundle | null;
  fieldBundle?: FieldBundle | null;
  needs?: ContextNeed[];
  fieldNeeds?: ContextFieldNeed[];
  ttlMs?: number;
}): ContextPassport {
  const now = Date.now();
  const baseTtl = opts.ttlMs ?? getEffectiveDefaultPassportTtlMs();
  const ttlMs = Math.max(5_000, Math.min(baseTtl, 600_000));

  const rawSources: PassportSource[] = (opts.contextBundle?.sources ?? []).map((s: ContextSource) => {
    const isEmergency = String(s.ref).startsWith('emergency-');
    return {
      kind: String(s.kind),
      ref: String(s.ref),
      label: String(s.label).slice(0, 120),
      text: String(s.text).slice(0, 500),
      provenance: isEmergency ? 'emergency' : defaultProvenanceForKind(String(s.kind)),
      confidence: isEmergency ? 0.65 : 1,
      observedAtMs: now,
      halfLifeMs: defaultHalfLifeForKind(String(s.kind)),
    };
  });

  const rawFields: PassportField[] = (opts.fieldBundle?.fields ?? []).map((f: ContextField) => ({
    provider: String(f.provider),
    name: String(f.name),
    label: String(f.label).slice(0, 120),
    value: f.value,
    text: String(f.text).slice(0, 500),
  }));

  const explicitDigest = [
    opts.contextBundle?.digest || '',
    opts.fieldBundle?.digest || '',
  ]
    .filter(Boolean)
    .join('\n\n---\n\n');

  const compacted = compressPassportPayload(rawSources, rawFields, MAX_DIGEST_CHARS, explicitDigest);
  const passportId = `pass-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const digestHash = hashDigest(compacted.digest || `${compacted.sources.length}:${compacted.fields.length}`);
  const hopBase = {
    passportId,
    fromAgent: opts.fromAgent,
    toAgent: opts.toAgent,
    digestHash,
    issuedAtMs: now,
  };
  const chain: PassportChainHop[] = [{ ...hopBase, leafHash: computeHopLeaf(hopBase) }];
  const merkleRoot = computeMerkleRoot(chain.map((h) => h.leafHash));
  const signature = signPassportRoot(passportId, digestHash, merkleRoot);

  ensurePassportTelemetryLoaded();
  passportStats.issued += 1;
  scheduleTelemetryFlush();

  return {
    version: 1,
    passportId,
    fromAgent: opts.fromAgent,
    toAgent: opts.toAgent,
    issuedAtMs: now,
    expiresAtMs: now + ttlMs,
    digestHash,
    digest: compacted.digest,
    sources: compacted.sources,
    fields: compacted.fields,
    coveredNeeds: (opts.needs ?? []).slice(0, 24).map((n) => ({
      kind: n.kind,
      ...(n.query ? { query: n.query } : {}),
      ...(n.ref ? { ref: n.ref } : {}),
    })),
    coveredFieldNeeds: (opts.fieldNeeds ?? []).slice(0, 24).map((n) => ({
      kind: n.kind,
      name: n.name,
    })),
    chain,
    merkleRoot,
    signature,
    hopCount: 1,
    compressed: compacted.compressed,
    dedupedRefs: compacted.dedupedRefs,
  };
}

/**
 * Forward an existing ContextPassport to the next agent in a multi-hop workflow,
 * validating the parent chain, delta-compressing sources/fields, and appending
 * a new cryptographically signed Merkle hop.
 */
export function forwardContextPassport(opts: {
  parent: ContextPassport;
  toAgent: string;
  contextBundle?: ContextBundle | null;
  fieldBundle?: FieldBundle | null;
  needs?: ContextNeed[];
  fieldNeeds?: ContextFieldNeed[];
  ttlMs?: number;
}): ContextPassport {
  if (opts.parent.chain?.length || opts.parent.signature) {
    const check = verifyPassportChain(opts.parent);
    if (!check.valid) {
      throw new Error(`Cannot forward invalid passport chain: ${check.reason}`);
    }
  }

  const now = Date.now();
  const baseTtl = opts.ttlMs ?? getEffectiveDefaultPassportTtlMs();
  const ttlMs = Math.max(5_000, Math.min(baseTtl, 600_000));

  const attenuatedParentSources: PassportSource[] = opts.parent.sources.map((s) => ({
    ...s,
    provenance: s.provenance ?? defaultProvenanceForKind(s.kind),
    observedAtMs: s.observedAtMs ?? opts.parent.issuedAtMs,
    halfLifeMs: s.halfLifeMs ?? defaultHalfLifeForKind(s.kind),
    confidence: decayedSourceConfidence(
      { ...s, observedAtMs: s.observedAtMs ?? opts.parent.issuedAtMs },
      now,
      0.95,
    ),
  }));

  const mergedSources: PassportSource[] = [
    ...attenuatedParentSources,
    ...(opts.contextBundle?.sources ?? []).map((s: ContextSource) => ({
      kind: String(s.kind),
      ref: String(s.ref),
      label: String(s.label).slice(0, 120),
      text: String(s.text).slice(0, 500),
      provenance: defaultProvenanceForKind(String(s.kind)),
      confidence: 1,
      observedAtMs: now,
      halfLifeMs: defaultHalfLifeForKind(String(s.kind)),
    })),
  ];
  const mergedFields: PassportField[] = [
    ...opts.parent.fields,
    ...(opts.fieldBundle?.fields ?? []).map((f: ContextField) => ({
      provider: String(f.provider),
      name: String(f.name),
      label: String(f.label).slice(0, 120),
      value: f.value,
      text: String(f.text).slice(0, 500),
    })),
  ];

  const compacted = compressPassportPayload(mergedSources, mergedFields, MAX_DIGEST_CHARS);
  const passportId = `pass-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const digestHash = hashDigest(compacted.digest || `${compacted.sources.length}:${compacted.fields.length}`);

  const parentChain: PassportChainHop[] = opts.parent.chain?.length
    ? opts.parent.chain
    : [{
        passportId: opts.parent.passportId,
        fromAgent: opts.parent.fromAgent,
        toAgent: opts.parent.toAgent,
        digestHash: opts.parent.digestHash,
        issuedAtMs: opts.parent.issuedAtMs,
        leafHash: computeHopLeaf({
          passportId: opts.parent.passportId,
          fromAgent: opts.parent.fromAgent,
          toAgent: opts.parent.toAgent,
          digestHash: opts.parent.digestHash,
          issuedAtMs: opts.parent.issuedAtMs,
        }),
      }];

  const newHopBase = {
    passportId,
    fromAgent: opts.parent.toAgent,
    toAgent: opts.toAgent,
    digestHash,
    issuedAtMs: now,
  };
  const chain = [...parentChain, { ...newHopBase, leafHash: computeHopLeaf(newHopBase) }];
  const merkleRoot = computeMerkleRoot(chain.map((h) => h.leafHash));
  const signature = signPassportRoot(passportId, digestHash, merkleRoot);

  const coveredNeedMap = new Map<string, { kind: string; query?: string; ref?: string }>();
  for (const n of opts.parent.coveredNeeds) {
    coveredNeedMap.set(`${n.kind}|${n.query || ''}|${n.ref || ''}`, n);
  }
  for (const n of opts.needs ?? []) {
    coveredNeedMap.set(`${n.kind}|${n.query || ''}|${n.ref || ''}`, {
      kind: n.kind,
      ...(n.query ? { query: n.query } : {}),
      ...(n.ref ? { ref: n.ref } : {}),
    });
  }

  const coveredFieldMap = new Map<string, { kind: string; name: string }>();
  for (const n of [...opts.parent.coveredFieldNeeds, ...(opts.fieldNeeds ?? [])]) {
    coveredFieldMap.set(`${n.kind}:${n.name}`, { kind: n.kind, name: n.name });
  }

  ensurePassportTelemetryLoaded();
  passportStats.issued += 1;
  scheduleTelemetryFlush();

  return {
    version: 1,
    passportId,
    fromAgent: opts.parent.toAgent,
    toAgent: opts.toAgent,
    issuedAtMs: now,
    expiresAtMs: now + ttlMs,
    digestHash,
    digest: compacted.digest,
    sources: compacted.sources,
    fields: compacted.fields,
    coveredNeeds: Array.from(coveredNeedMap.values()).slice(0, 24),
    coveredFieldNeeds: Array.from(coveredFieldMap.values()).slice(0, 24),
    chain,
    merkleRoot,
    signature,
    hopCount: chain.length,
    compressed: compacted.compressed,
    dedupedRefs: (opts.parent.dedupedRefs ?? 0) + compacted.dedupedRefs,
  };
}

function buildEmergencyPassport(
  events: any[],
  agent: string,
  query?: string,
  limit = 10,
): { recovered: boolean; passport: ContextPassport; eventCount: number } {
  const needle = (query || '').toLowerCase();
  const filtered = needle
    ? events.filter((e) => JSON.stringify(e).toLowerCase().includes(needle))
    : events;
  const selected = (filtered.length ? filtered : events).slice(-limit);

  const sources: ContextSource[] = selected.map((e, i) => ({
    kind: 'event',
    ref: `emergency-${e?.id || e?.seq || e?.ts || i}`,
    label: String(e?.type || e?.kind || 'event-snapshot'),
    text: String(e?.summary || e?.message || JSON.stringify(e)).slice(0, 400),
  }));

  const digest = sources
    .map((s) => `[${s.kind}:${s.ref}] ${s.label}: ${s.text}`)
    .join('\n')
    .slice(0, MAX_DIGEST_CHARS);

  const bundle: ContextBundle = {
    sources,
    known: new Map(sources.map((s) => [`${s.kind}:${s.ref}`, s])),
    byKind: sources.length ? { event: sources } : {},
    errors: [],
    digest,
    elapsedMs: 0,
  };

  const passport = createContextPassport({
    fromAgent: 'emergency-recovery',
    toAgent: agent,
    contextBundle: bundle,
    needs: [{ kind: 'event', query: query || 'emergency-snapshot' }],
    ttlMs: 30_000,
  });

  return {
    recovered: sources.length > 0,
    passport,
    eventCount: sources.length,
  };
}

/**
 * Synchronous Emergency Context Recovery for tick loops (e.g. plan.ts).
 */
export function recoverEmergencyContextSync(opts: {
  agent: string;
  query?: string;
  limit?: number;
}): { recovered: boolean; passport: ContextPassport; eventCount: number } {
  const limit = Math.max(1, Math.min(opts.limit ?? 10, 30));
  let events: any[] = [];
  try {
    events = readEvents({ limit });
  } catch {
    events = [];
  }
  return buildEmergencyPassport(events, opts.agent, opts.query, limit);
}

/**
 * Emergency Context Recovery — reconstructs a bounded ContextPassport from
 * recent eventlog snapshots when cached/upstream context has expired during a
 * critical operation. Returns honest-empty sources if eventlog has no records.
 */
export async function recoverEmergencyContext(opts: {
  agent: string;
  query?: string;
  limit?: number;
  readEventsFn?: (o?: { limit?: number }) => Promise<any[]> | any[];
}): Promise<{ recovered: boolean; passport: ContextPassport; eventCount: number }> {
  const limit = Math.max(1, Math.min(opts.limit ?? 10, 30));
  const reader = opts.readEventsFn ?? ((o?: { limit?: number }) => readEvents(o as any));
  let events: any[] = [];
  try {
    events = await reader({ limit });
  } catch {
    events = [];
  }
  return buildEmergencyPassport(events, opts.agent, opts.query, limit);
}

export function attachContextPassport(
  input: Record<string, unknown> | undefined,
  passport: ContextPassport,
): Record<string, unknown> {
  return {
    ...(input || {}),
    contextPassport: passport,
  };
}

export function isPassportFresh(passport: unknown, now = Date.now()): passport is ContextPassport {
  if (!passport || typeof passport !== 'object') return false;
  const p = passport as Partial<ContextPassport>;
  return (
    p.version === 1 &&
    typeof p.passportId === 'string' &&
    typeof p.expiresAtMs === 'number' &&
    now < p.expiresAtMs &&
    Array.isArray(p.sources) &&
    Array.isArray(p.fields)
  );
}

export interface HydratedPassport {
  fresh: boolean;
  passport: ContextPassport | null;
  digest: string;
  sources: PassportSource[];
  fields: PassportField[];
}

export function hydrateContextPassport(
  input: Record<string, unknown> | undefined,
  now = Date.now(),
  opts?: { agent?: string },
): HydratedPassport {
  const raw = input?.contextPassport as Partial<ContextPassport> | undefined;
  if (!isPassportFresh(raw, now)) {
    const isExpiredOrMalformed = raw !== undefined && raw !== null;
    if (isExpiredOrMalformed) {
      const from = typeof raw?.fromAgent === 'string' ? raw.fromAgent : 'unknown';
      const to = opts?.agent || (typeof raw?.toAgent === 'string' ? raw.toAgent : 'unknown');
      const b = getOrCreateBoundary(from, to);
      if (typeof raw?.expiresAtMs === 'number' && now >= raw.expiresAtMs) {
        passportStats.expired += 1;
        b.expired += 1;
      } else {
        passportStats.misses += 1;
        b.misses += 1;
      }
      b.lastSeenAtMs = now;
    } else if (opts?.agent) {
      passportStats.misses += 1;
      const b = getOrCreateBoundary('unknown', opts.agent);
      b.misses += 1;
      b.lastSeenAtMs = now;
    }
    return { fresh: false, passport: null, digest: '', sources: [], fields: [] };
  }

  // Verify cryptographic Merkle chain if present
  if (raw.chain?.length || raw.signature) {
    const check = verifyPassportChain(raw);
    if (!check.valid) {
      passportStats.misses += 1;
      const b = getOrCreateBoundary(raw.fromAgent, opts?.agent || raw.toAgent);
      b.misses += 1;
      b.lastSeenAtMs = now;
      return { fresh: false, passport: null, digest: '', sources: [], fields: [] };
    }
  }

  passportStats.hits += 1;
  passportStats.sourcesReused += raw.sources.length;
  passportStats.fieldsReused += raw.fields.length;
  passportStats.estimatedCharsSaved += raw.digest.length;

  const b = getOrCreateBoundary(raw.fromAgent, opts?.agent || raw.toAgent);
  b.hits += 1;
  b.sourcesReused += raw.sources.length;
  b.fieldsReused += raw.fields.length;
  b.estimatedCharsSaved += raw.digest.length;
  b.lastSeenAtMs = now;
  scheduleTelemetryFlush();

  return {
    fresh: true,
    passport: raw,
    digest: raw.digest,
    sources: raw.sources,
    fields: raw.fields,
  };
}

/**
 * Filter out ContextNeeds already satisfied by a fresh passport so the
 * receiving agent only queries incremental/missing context.
 */
export function filterMissingNeeds(
  needs: ContextNeed[],
  passport: ContextPassport | null,
  opts?: { agent?: string },
): ContextNeed[] {
  if (!passport) return needs;
  const covered = new Set(
    passport.coveredNeeds.map(
      (n) => `${n.kind}|${(n.query || '').toLowerCase()}|${(n.ref || '').toLowerCase()}`,
    ),
  );
  const missing = needs.filter((n) => {
    const key = `${n.kind}|${(n.query || '').toLowerCase()}|${(n.ref || '').toLowerCase()}`;
    return !covered.has(key);
  });
  const skipped = needs.length - missing.length;
  if (skipped > 0) {
    passportStats.needsSkipped += skipped;
    const b = getOrCreateBoundary(passport.fromAgent, opts?.agent || passport.toAgent);
    b.needsSkipped += skipped;
  }
  return missing;
}

/**
 * Merkle Passport Multi-Hop Causal Credit Assignment:
 * Verifies chain integrity first (tampered chains receive zero credit), then
 * walks backwards from chain tip to root with exponential discount (gamma^d)
 * to attribute observed outcome reward across every contributing agent hop.
 */
export function assignPassportCredit(opts: {
  passport: ContextPassport | null | undefined;
  reward: number;
  kind?: string;
  gamma?: number;
  recordFluxFn?: (kind: string, agentId: string, reward: number) => void;
}): {
  creditedHops: number;
  rejectedReason?: string;
  weights: Array<{ agentId: string; weight: number; weightedReward: number }>;
} {
  const p = opts.passport;
  if (!p) return { creditedHops: 0, rejectedReason: 'missing passport', weights: [] };

  if (p.chain?.length || p.signature) {
    const check = verifyPassportChain(p);
    if (!check.valid) {
      return { creditedHops: 0, rejectedReason: check.reason || 'invalid chain', weights: [] };
    }
  }

  const chain: PassportChainHop[] = p.chain?.length
    ? p.chain
    : [{
        passportId: p.passportId,
        fromAgent: p.fromAgent,
        toAgent: p.toAgent,
        digestHash: p.digestHash,
        issuedAtMs: p.issuedAtMs,
        leafHash: '',
      }];

  const gamma = Math.max(0.1, Math.min(opts.gamma ?? 0.8, 0.99));
  const reward = Math.max(0, Math.min(1, opts.reward));
  const kind = opts.kind || 'passport-relay';
  const recordFn = opts.recordFluxFn || recordFluxOutcome;

  const agentBestWeight = new Map<string, number>();
  // Attribute backward from tip to root, tracking highest eligibility weight per distinct agent
  for (let idx = chain.length - 1; idx >= 0; idx--) {
    const hop = chain[idx];
    const dist = chain.length - 1 - idx;
    const toWeight = Number(Math.pow(gamma, dist).toFixed(4));
    const fromWeight = Number(Math.pow(gamma, dist + 1).toFixed(4));
    const pairs: Array<[string, number]> = [
      [hop.toAgent, toWeight],
      [hop.fromAgent, fromWeight],
    ];
    for (const [agent, w] of pairs) {
      if (!agent || agent === 'unknown' || agent === 'emergency-recovery') continue;
      const prev = agentBestWeight.get(agent) ?? 0;
      if (w > prev) agentBestWeight.set(agent, w);
    }
  }

  const weights: Array<{ agentId: string; weight: number; weightedReward: number }> = [];
  for (const [agentId, weight] of agentBestWeight.entries()) {
    const weightedReward = Number((reward * weight).toFixed(4));
    try {
      recordFn(kind, agentId, weightedReward);
    } catch { /* flux is advisory */ }
    weights.push({ agentId, weight, weightedReward });
  }

  passportStats.creditsAssigned += weights.length;
  scheduleTelemetryFlush();
  return { creditedHops: weights.length, weights };
}
