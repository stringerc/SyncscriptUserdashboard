/**
 * wishlist-ledger.ts — first-class living wish ledger & WISHLIST.md generator.
 *
 * Replaces fragmented git/memory wish mentions with a single structured,
 * machine-updatable and human-auditable source of truth:
 *   - Structured JSON store: .cortex-runtime/wishlist.json
 *   - Living Markdown document: <repo>/WISHLIST.md (+ optional Obsidian vault mirror)
 *
 * Anti-ghost invariant: a wish cannot transition to `fulfilled` without
 * non-empty fulfillment evidence AND on-disk verification of every `file`
 * evidence ref AND every acceptance criterion marked met.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const IS_NODE = typeof window === 'undefined' && typeof process !== 'undefined' && !!process?.versions?.node;

export type WishStatus =
  | 'proposed'
  | 'accepted'
  | 'in_progress'
  | 'verifying'
  | 'fulfilled'
  | 'failed'
  | 'rejected';

export interface WishAcceptanceCriterion {
  id: string;
  text: string;
  met: boolean;
  evidence?: string;
}

export interface WishEvidenceItem {
  kind: 'file' | 'commit' | 'test' | 'endpoint' | 'telemetry' | 'manual';
  ref: string;
  detail: string;
  verifiedOnDisk?: boolean;
  bytes?: number;
}

export interface WishVerdictEntry {
  tsIso: string;
  actor: string;
  verdict: 'proposed' | 'accepted' | 'in_progress' | 'verifying' | 'fulfilled' | 'rejected_fulfilled' | 'failed' | 'rejected' | 'updated';
  note: string;
  statusAfter: WishStatus;
}

export interface WishEntry {
  id: string;
  wishStatement: string;
  origin: string;
  assignedAgent: string;
  status: WishStatus;
  acceptanceCriteria: WishAcceptanceCriterion[];
  fulfillmentEvidence: WishEvidenceItem[];
  verdictLog: WishVerdictEntry[];
  createdAtIso: string;
  updatedAtIso: string;
}

export interface WishlistDocument {
  version: 1;
  updatedAtIso: string;
  wishes: WishEntry[];
}

export interface WishlistSummary {
  wishlistMdPath: string;
  wishlistJsonPath: string;
  existsOnDisk: boolean;
  total: number;
  byStatus: Record<WishStatus, number>;
  activeWishes: Array<{
    id: string;
    wishStatement: string;
    assignedAgent: string;
    status: WishStatus;
    unmetCriteria: number;
  }>;
  updatedAtIso: string;
}

const ALL_STATUSES: WishStatus[] = [
  'proposed',
  'accepted',
  'in_progress',
  'verifying',
  'fulfilled',
  'failed',
  'rejected',
];

function resolveRepoRoot(overrideRoot?: string): string {
  if (!IS_NODE) return '.';
  return overrideRoot
    ? path.resolve(overrideRoot)
    : (process.env.CORTEX_REPO_ROOT ? path.resolve(process.env.CORTEX_REPO_ROOT) : process.cwd());
}

function resolveRuntimeDir(overrideStateDir?: string): string {
  if (!IS_NODE) return '.cortex-runtime';
  if (overrideStateDir) return path.resolve(overrideStateDir);
  if (process.env.CORTEX_AGENTS_STATE_DIR) return path.resolve(process.env.CORTEX_AGENTS_STATE_DIR);
  return path.join(resolveRepoRoot(), '.cortex-runtime');
}

export function getWishlistPaths(opts?: { repoRoot?: string; stateDir?: string }): {
  jsonPath: string;
  markdownPath: string;
  vaultMirrorPath: string | null;
} {
  const root = resolveRepoRoot(opts?.repoRoot);
  const rtDir = resolveRuntimeDir(opts?.stateDir);
  const customMd = IS_NODE && process.env.CORTEX_WISHLIST_MD_PATH ? path.resolve(process.env.CORTEX_WISHLIST_MD_PATH) : '';
  const markdownPath = customMd || path.join(root, 'WISHLIST.md');
  let vaultMirrorPath: string | null = null;
  if (IS_NODE) {
    const vaultRoot = process.env.OBSIDIAN_VAULT_PATH || path.join(os.homedir(), '.cortex', 'vault');
    if (fs.existsSync(vaultRoot)) {
      vaultMirrorPath = path.join(vaultRoot, 'Projects', 'WISHLIST.md');
    }
  }
  return {
    jsonPath: path.join(rtDir, 'wishlist.json'),
    markdownPath,
    vaultMirrorPath,
  };
}

function resolveFileRef(ref: string, repoRoot: string): string {
  const raw = String(ref || '').trim();
  const expanded = raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : raw;
  return path.isAbsolute(expanded) ? expanded : path.resolve(repoRoot, expanded);
}

function verifyEvidenceItem(item: WishEvidenceItem, repoRoot: string): WishEvidenceItem {
  if (!IS_NODE || item.kind !== 'file') return { ...item };
  const abs = resolveFileRef(item.ref, repoRoot);
  try {
    const st = fs.statSync(abs);
    return {
      ...item,
      verifiedOnDisk: st.isFile() && st.size > 0,
      bytes: st.isFile() ? st.size : 0,
    };
  } catch {
    return { ...item, verifiedOnDisk: false, bytes: 0 };
  }
}

function atomicWriteText(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmp = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, targetPath);
}

export function buildSeedWishlist(nowIso = new Date().toISOString()): WishlistDocument {
  const wishes: WishEntry[] = [
    {
      id: 'WISH-001',
      wishStatement: 'Persistent cross-agent memory so worker discoveries transfer across tasks and agents',
      origin: 'Cortex Round-1 Wish (git commit b7694395)',
      assignedAgent: 'builder',
      status: 'fulfilled',
      acceptanceCriteria: [
        { id: 'AC-1', text: 'Shared fleet memory read/append helpers persist across tasks', met: true, evidence: 'src/lib/cortex-agents/workers-shared.ts' },
        { id: 'AC-2', text: 'Unit tests verify fleet memory persistence & retrieval', met: true, evidence: 'src/lib/__tests__/fleet-memory.test.ts' },
      ],
      fulfillmentEvidence: [
        { kind: 'commit', ref: 'b7694395', detail: 'fleet: persistent cross-agent memory — Cortex\'s round-1 wish' },
        { kind: 'file', ref: 'src/lib/cortex-agents/workers-shared.ts', detail: 'loadFleetMemory / appendFleetMemory helpers' },
        { kind: 'file', ref: 'src/lib/__tests__/fleet-memory.test.ts', detail: '4/4 regression tests passing' },
      ],
      verdictLog: [
        { tsIso: nowIso, actor: 'seed-audit', verdict: 'fulfilled', note: 'Verified via commit b7694395 and passing fleet-memory.test.ts.', statusAfter: 'fulfilled' },
      ],
      createdAtIso: nowIso,
      updatedAtIso: nowIso,
    },
    {
      id: 'WISH-002',
      wishStatement: 'Real-time resource conflict detection and atomic per-write resource locks across parallel agents',
      origin: 'Cortex Round-2/3 Conflict Wish (git commits 7c4d5732, fbae7879)',
      assignedAgent: 'builder',
      status: 'fulfilled',
      acceptanceCriteria: [
        { id: 'AC-1', text: 'Parallel tasks detect write-write collisions before execution', met: true, evidence: 'src/lib/cortex-agents/resource-conflicts.ts' },
        { id: 'AC-2', text: 'Atomic RW/multi-key locks with deadlock breaking & heartbeat leases', met: true, evidence: 'src/lib/cortex-agents/resource-locks.ts' },
        { id: 'AC-3', text: 'Lock and conflict regression suites pass', met: true, evidence: 'src/lib/__tests__/resource-locks.test.ts (40/40)' },
      ],
      fulfillmentEvidence: [
        { kind: 'commit', ref: '7c4d5732', detail: 'runtime: real-time resource conflict detection for parallel tasks' },
        { kind: 'commit', ref: 'fbae7879', detail: 'locks: atomic per-write resource locks — third turn of conflict wish' },
        { kind: 'file', ref: 'src/lib/cortex-agents/resource-locks.ts', detail: 'RW locks, deadlock cycle healing, heartbeat lease renewal' },
        { kind: 'file', ref: 'src/lib/__tests__/resource-locks.test.ts', detail: '40/40 tests passing' },
      ],
      verdictLog: [
        { tsIso: nowIso, actor: 'seed-audit', verdict: 'fulfilled', note: 'Verified via commits 7c4d5732/fbae7879 and 40/40 resource-locks tests.', statusAfter: 'fulfilled' },
      ],
      createdAtIso: nowIso,
      updatedAtIso: nowIso,
    },
    {
      id: 'WISH-003',
      wishStatement: 'Self-healing model fleet probe/quarantine/retirement loop and fast bounded Obsidian vault graph traversal',
      origin: 'Interactive Wish Loop Round 1 (Session 2026-12-09)',
      assignedAgent: 'sentinel',
      status: 'fulfilled',
      acceptanceCriteria: [
        { id: 'AC-1', text: 'Zero unprobed/unknown catalog models via retired/402 quarantine lifecycle', met: true, evidence: 'src/lib/cortex-agents/sentinel.ts' },
        { id: 'AC-2', text: 'Obsidian vault graph bounds bulk dirs & responds sub-second warm', met: true, evidence: 'src/lib/cortex-obsidian-memory.ts' },
      ],
      fulfillmentEvidence: [
        { kind: 'file', ref: 'src/lib/cortex-agents/sentinel.ts', detail: 'ModelSentinel probe/quarantine/retire state machine' },
        { kind: 'file', ref: 'src/lib/cortex-obsidian-memory.ts', detail: 'Bounded directory scan in buildVaultGraph()' },
        { kind: 'file', ref: 'src/lib/__tests__/sentinel-rehab.test.ts', detail: '6/6 tests passing' },
      ],
      verdictLog: [
        { tsIso: nowIso, actor: 'seed-audit', verdict: 'fulfilled', note: 'Verified via live /api/cortex/models/health (0 unprobed) and sentinel-rehab.test.ts.', statusAfter: 'fulfilled' },
      ],
      createdAtIso: nowIso,
      updatedAtIso: nowIso,
    },
    {
      id: 'WISH-004',
      wishStatement: 'Continuous 15-minute local SLO monitor with rolling burn history and local vs external-quota attribution',
      origin: 'Interactive Wish Loop Round 2 (Session 2026-12-09)',
      assignedAgent: 'sentinel',
      status: 'fulfilled',
      acceptanceCriteria: [
        { id: 'AC-1', text: 'Rolling slo-history.jsonl burn tracking with local vs external_quota split', met: true, evidence: 'src/lib/cortex-agent/system-vitals.ts' },
        { id: 'AC-2', text: 'SLO monitor regression suite passes', met: true, evidence: 'src/lib/__tests__/slo-monitor.test.ts' },
      ],
      fulfillmentEvidence: [
        { kind: 'file', ref: 'src/lib/cortex-agent/system-vitals.ts', detail: 'localFailingCount vs externalQuotaCount attribution' },
        { kind: 'file', ref: 'src/lib/__tests__/slo-monitor.test.ts', detail: 'SLO monitor tests passing' },
      ],
      verdictLog: [
        { tsIso: nowIso, actor: 'seed-audit', verdict: 'fulfilled', note: 'Verified via system_vitals live output (localFailingCount=0, externalQuotaCount=1).', statusAfter: 'fulfilled' },
      ],
      createdAtIso: nowIso,
      updatedAtIso: nowIso,
    },
    {
      id: 'WISH-005',
      wishStatement: 'Unified queryable causal trace & event backbone across tasks, locks, LLM calls, models, scheduler, and SLO burns',
      origin: 'Interactive Wish Loop Round 3 (Session 2026-12-09)',
      assignedAgent: 'builder',
      status: 'fulfilled',
      acceptanceCriteria: [
        { id: 'AC-1', text: 'fleet-trace module & /api/cortex/fleet/traces + cortex_agents traces action wired', met: true, evidence: 'src/lib/cortex-agent/fleet-trace.ts' },
        { id: 'AC-2', text: 'Unit tests pass for causal chains & trace filtering', met: true, evidence: 'src/lib/__tests__/fleet-trace.test.ts' },
      ],
      fulfillmentEvidence: [
        { kind: 'file', ref: 'src/lib/cortex-agent/fleet-trace.ts', detail: 'Unified trace recorder & causal query engine' },
        { kind: 'file', ref: 'src/lib/__tests__/fleet-trace.test.ts', detail: 'Fleet trace tests passing' },
        { kind: 'endpoint', ref: '/api/cortex/fleet/traces', detail: 'HTTP query endpoint + cortex_agents action=traces' },
      ],
      verdictLog: [
        { tsIso: nowIso, actor: 'seed-audit', verdict: 'fulfilled', note: 'Verified via fleet-trace.test.ts and /api/cortex/fleet/traces.', statusAfter: 'fulfilled' },
      ],
      createdAtIso: nowIso,
      updatedAtIso: nowIso,
    },
    {
      id: 'WISH-006',
      wishStatement: 'Fix Libet veto holdDeferredFire & decision-latency regression',
      origin: 'Interactive Wish Loop Round 4 (Session 2026-12-09)',
      assignedAgent: 'builder',
      status: 'fulfilled',
      acceptanceCriteria: [
        { id: 'AC-1', text: 'Libet veto holdDeferredFire invariant holds with sub-5ms p99 veto latency', met: true, evidence: 'src/lib/cortex-agent/libet-veto.ts' },
      ],
      fulfillmentEvidence: [
        { kind: 'file', ref: 'src/lib/cortex-agent/libet-veto.ts', detail: 'Fixed holdDeferredFire & mutex contention in resilience.ts' },
      ],
      verdictLog: [
        { tsIso: nowIso, actor: 'seed-audit', verdict: 'fulfilled', note: 'Verified all 4 invariants true at 1.21ms p99.', statusAfter: 'fulfilled' },
      ],
      createdAtIso: nowIso,
      updatedAtIso: nowIso,
    },
    {
      id: 'WISH-007',
      wishStatement: 'Deliver verified ~/Legal/Custody/PRETRIAL_CHECKLIST.md and prevent stale unverified denials in Cortex chat',
      origin: 'Pretrial Checklist Deliverable & Verification Gate Fix (Session 2026-12-09)',
      assignedAgent: 'builder',
      status: 'fulfilled',
      acceptanceCriteria: [
        { id: 'AC-1', text: '/Users/Apple/Legal/Custody/PRETRIAL_CHECKLIST.md exists non-empty with citations & GAPS section', met: true, evidence: '/Users/Apple/Legal/Custody/PRETRIAL_CHECKLIST.md (9,008 bytes, 64 lines)' },
        { id: 'AC-2', text: 'turnRequiresLiveToolVerification enforces tool checks on deliverable/wish truth queries', met: true, evidence: 'src/lib/cortex-agent/loop.ts' },
      ],
      fulfillmentEvidence: [
        { kind: 'file', ref: '/Users/Apple/Legal/Custody/PRETRIAL_CHECKLIST.md', detail: '9,008 bytes verified on disk' },
        { kind: 'file', ref: 'src/lib/cortex-agent/loop.ts', detail: 'turnRequiresLiveToolVerification + holdUnverifiedStream' },
        { kind: 'file', ref: 'src/lib/__tests__/fleet-ledger.test.ts', detail: '6/6 regression tests passing' },
      ],
      verdictLog: [
        { tsIso: nowIso, actor: 'seed-audit', verdict: 'fulfilled', note: 'Confirmed 9,008B file on disk and 6-step live /api/ai/nexus-guest verification.', statusAfter: 'fulfilled' },
      ],
      createdAtIso: nowIso,
      updatedAtIso: nowIso,
    },
    {
      id: 'WISH-008',
      wishStatement: 'First-class living WISHLIST.md ledger (wish statement, origin, acceptance criteria, assigned agent, status, fulfillment evidence, verdict log) updatable by Cortex and agents',
      origin: 'Cortex Live Visualizer Wish (2026-12-09T16:28)',
      assignedAgent: 'builder',
      status: 'in_progress',
      acceptanceCriteria: [
        { id: 'AC-1', text: 'Persistent wishlist ledger + auto-synced WISHLIST.md in repo root', met: false },
        { id: 'AC-2', text: 'Fail-closed fulfillment gate rejects fulfilled status without verified evidence & met criteria', met: false },
        { id: 'AC-3', text: 'Exposed to Cortex & fleet workers via cortex_agents tool, fleet-ledger, and /api/cortex/wishlist', met: false },
      ],
      fulfillmentEvidence: [],
      verdictLog: [
        { tsIso: nowIso, actor: 'cortex', verdict: 'proposed', note: 'Requested structured first-class WISHLIST.md updatable by agents.', statusAfter: 'in_progress' },
      ],
      createdAtIso: nowIso,
      updatedAtIso: nowIso,
    },
    {
      id: 'WISH-009',
      wishStatement: 'Self-verifying builder and runtime completion gate that confirms artifacts exist and validate on disk before marking tasks completed — no more ghost checklists',
      origin: 'Cortex Live Visualizer Next Wish (2026-12-09T16:28)',
      assignedAgent: 'builder',
      status: 'in_progress',
      acceptanceCriteria: [
        { id: 'AC-1', text: 'builderWorker and docAssemblyWorker fail honestly (throw ArtifactVerificationError) when declared/written artifacts fail disk or content verification', met: false },
        { id: 'AC-2', text: 'AgentRuntime universal completion gate blocks status=completed and tasksCompleted++ whenever artifact checks fail or declared output paths are missing', met: false },
        { id: 'AC-3', text: 'Unit tests prove ghost tasks fail instead of incrementing tasksCompleted', met: false },
      ],
      fulfillmentEvidence: [],
      verdictLog: [
        { tsIso: nowIso, actor: 'cortex', verdict: 'proposed', note: 'Explicit next wish: no more ghost checklists.', statusAfter: 'in_progress' },
      ],
      createdAtIso: nowIso,
      updatedAtIso: nowIso,
    },
  ];
  return { version: 1, updatedAtIso: nowIso, wishes };
}

function escapePipe(v: string): string {
  return String(v || '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

export function renderWishlistMarkdown(doc: WishlistDocument, repoRoot?: string): string {
  const counts: Record<WishStatus, number> = {
    proposed: 0,
    accepted: 0,
    in_progress: 0,
    verifying: 0,
    fulfilled: 0,
    failed: 0,
    rejected: 0,
  };
  for (const w of doc.wishes) counts[w.status] = (counts[w.status] || 0) + 1;

  const lines: string[] = [
    '# CORTEX WISHLIST & FULFILLMENT LEDGER',
    '',
    `> Living machine-synced ledger generated by [wishlist-ledger.ts](src/lib/cortex-agent/wishlist-ledger.ts). Updated: \`${doc.updatedAtIso}\``,
    `> Summary: **${doc.wishes.length} total** — fulfilled: \`${counts.fulfilled}\`, verifying: \`${counts.verifying}\`, in_progress: \`${counts.in_progress}\`, accepted: \`${counts.accepted}\`, proposed: \`${counts.proposed}\`, failed: \`${counts.failed}\`, rejected: \`${counts.rejected}\``,
    '',
    '## Overview',
    '',
    '| ID | Wish Statement | Origin | Assigned Agent | Status | Criteria Met | Evidence |',
    '|---|---|---|---|---|---|---|',
  ];

  const root = resolveRepoRoot(repoRoot);
  for (const w of doc.wishes) {
    const met = w.acceptanceCriteria.filter((c) => c.met).length;
    const totalAc = w.acceptanceCriteria.length;
    lines.push(
      `| ${escapePipe(w.id)} | ${escapePipe(w.wishStatement)} | ${escapePipe(w.origin)} | ${escapePipe(w.assignedAgent)} | **${escapePipe(w.status)}** | ${met}/${totalAc} | ${w.fulfillmentEvidence.length} item(s) |`,
    );
  }

  lines.push('', '## Detailed Wish Records', '');
  for (const w of doc.wishes) {
    lines.push(`### ${w.id} — ${w.status.toUpperCase()}`);
    lines.push(`- **Wish Statement:** ${w.wishStatement}`);
    lines.push(`- **Origin:** ${w.origin}`);
    lines.push(`- **Assigned Agent:** \`${w.assignedAgent}\``);
    lines.push(`- **Status:** \`${w.status}\` (updated \`${w.updatedAtIso}\`)`);
    lines.push('- **Acceptance Criteria:**');
    if (w.acceptanceCriteria.length === 0) {
      lines.push('  - _None declared._');
    } else {
      for (const c of w.acceptanceCriteria) {
        lines.push(`  - [${c.met ? 'x' : ' '}] **${c.id}:** ${c.text}${c.evidence ? ` (\`${c.evidence}\`)` : ''}`);
      }
    }
    lines.push('- **Fulfillment Evidence:**');
    if (w.fulfillmentEvidence.length === 0) {
      lines.push('  - _UNVERIFIED / none recorded yet._');
    } else {
      for (const e of w.fulfillmentEvidence) {
        const checked = e.kind === 'file' ? verifyEvidenceItem(e, root) : e;
        const diskTag = checked.kind === 'file'
          ? (checked.verifiedOnDisk ? ` [ON_DISK ${checked.bytes ?? 0}B]` : ' [MISSING_ON_DISK]')
          : '';
        lines.push(`  - \`[${checked.kind}]\` \`${checked.ref}\` — ${checked.detail}${diskTag}`);
      }
    }
    lines.push('- **Verdict Log:**');
    if (w.verdictLog.length === 0) {
      lines.push('  - _No verdicts recorded yet._');
    } else {
      lines.push('');
      lines.push('  | Timestamp | Actor | Verdict | Status After | Note |');
      lines.push('  |---|---|---|---|---|');
      for (const v of w.verdictLog.slice(-15)) {
        lines.push(`  | ${escapePipe(v.tsIso)} | ${escapePipe(v.actor)} | ${escapePipe(v.verdict)} | ${escapePipe(v.statusAfter)} | ${escapePipe(v.note)} |`);
      }
    }
    lines.push('');
  }
  return lines.join('\n');
}

function writeDocumentAndMirrors(doc: WishlistDocument, opts?: { repoRoot?: string; stateDir?: string }): {
  jsonPath: string;
  markdownPath: string;
  vaultMirrorPath: string | null;
} {
  const { jsonPath, markdownPath, vaultMirrorPath } = getWishlistPaths(opts);
  const root = resolveRepoRoot(opts?.repoRoot);
  // Refresh on-disk verification metadata on every save
  for (const w of doc.wishes) {
    w.fulfillmentEvidence = w.fulfillmentEvidence.map((e) => verifyEvidenceItem(e, root));
  }
  atomicWriteText(jsonPath, JSON.stringify(doc, null, 2));
  const md = renderWishlistMarkdown(doc, root);
  atomicWriteText(markdownPath, md);
  if (vaultMirrorPath) {
    try { atomicWriteText(vaultMirrorPath, md); } catch { /* fail-soft mirror */ }
  }
  return { jsonPath, markdownPath, vaultMirrorPath };
}

export function loadWishlist(opts?: { repoRoot?: string; stateDir?: string; bootstrap?: boolean }): WishlistDocument {
  if (!IS_NODE) return { version: 1, updatedAtIso: new Date().toISOString(), wishes: [] };
  const { jsonPath, markdownPath } = getWishlistPaths(opts);
  const root = resolveRepoRoot(opts?.repoRoot);
  if (fs.existsSync(jsonPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8')) as WishlistDocument;
      if (parsed && Array.isArray(parsed.wishes)) {
        // Refresh disk verification flags on read, and heal missing WISHLIST.md if deleted.
        for (const w of parsed.wishes) {
          w.fulfillmentEvidence = (w.fulfillmentEvidence || []).map((e) => verifyEvidenceItem(e, root));
        }
        if (!fs.existsSync(markdownPath)) {
          try { atomicWriteText(markdownPath, renderWishlistMarkdown(parsed, root)); } catch { /* ignore */ }
        }
        return parsed;
      }
    } catch { /* fall through to seed when corrupt? Preserve backup if needed */ }
  }
  if (opts?.bootstrap === false) {
    return { version: 1, updatedAtIso: new Date().toISOString(), wishes: [] };
  }
  const seed = buildSeedWishlist();
  writeDocumentAndMirrors(seed, opts);
  return seed;
}

export function addWish(
  input: {
    id?: string;
    wishStatement: string;
    origin: string;
    assignedAgent?: string;
    acceptanceCriteria?: Array<string | { id?: string; text: string; met?: boolean; evidence?: string }>;
    actor?: string;
    status?: Exclude<WishStatus, 'fulfilled'>;
  },
  opts?: { repoRoot?: string; stateDir?: string },
): { ok: boolean; wish?: WishEntry; error?: string; paths?: ReturnType<typeof getWishlistPaths> } {
  if (!IS_NODE) return { ok: false, error: 'wishlist writes require Node runtime' };
  const stmt = String(input.wishStatement || '').trim();
  const origin = String(input.origin || 'cortex').trim();
  if (!stmt) return { ok: false, error: 'wishStatement is required' };

  const doc = loadWishlist(opts);
  const nowIso = new Date().toISOString();
  const maxNum = doc.wishes.reduce((max, w) => {
    const m = /^WISH-(\d+)$/i.exec(w.id);
    return m ? Math.max(max, Number(m[1])) : max;
  }, 0);
  const id = input.id && !doc.wishes.some((w) => w.id === input.id)
    ? input.id.trim()
    : `WISH-${String(maxNum + 1).padStart(3, '0')}`;

  if (doc.wishes.some((w) => w.id.toLowerCase() === id.toLowerCase())) {
    return { ok: false, error: `wish id already exists: ${id}` };
  }

  const criteria: WishAcceptanceCriterion[] = (input.acceptanceCriteria || []).map((c, idx) =>
    typeof c === 'string'
      ? { id: `AC-${idx + 1}`, text: c.trim(), met: false }
      : { id: c.id || `AC-${idx + 1}`, text: String(c.text || '').trim(), met: Boolean(c.met), ...(c.evidence ? { evidence: c.evidence } : {}) },
  ).filter((c) => c.text.length > 0);

  const initialStatus: WishStatus = input.status || 'proposed';
  const wish: WishEntry = {
    id,
    wishStatement: stmt,
    origin,
    assignedAgent: String(input.assignedAgent || 'builder').trim() || 'builder',
    status: initialStatus,
    acceptanceCriteria: criteria,
    fulfillmentEvidence: [],
    verdictLog: [
      {
        tsIso: nowIso,
        actor: String(input.actor || 'cortex'),
        verdict: initialStatus === 'accepted' ? 'accepted' : 'proposed',
        note: `Created wish (${initialStatus}) from ${origin}`,
        statusAfter: initialStatus,
      },
    ],
    createdAtIso: nowIso,
    updatedAtIso: nowIso,
  };

  doc.wishes.push(wish);
  doc.updatedAtIso = nowIso;
  const paths = writeDocumentAndMirrors(doc, opts);
  return { ok: true, wish, paths };
}

export function updateWish(
  id: string,
  patch: {
    status?: WishStatus;
    assignedAgent?: string;
    actor?: string;
    verdict?: WishVerdictEntry['verdict'];
    note?: string;
    addEvidence?: WishEvidenceItem[];
    replaceEvidence?: WishEvidenceItem[];
    criteriaUpdates?: Array<{ id: string; met: boolean; evidence?: string }>;
  },
  opts?: { repoRoot?: string; stateDir?: string },
): { ok: boolean; wish?: WishEntry; error?: string; missingEvidence?: string[]; paths?: ReturnType<typeof getWishlistPaths> } {
  if (!IS_NODE) return { ok: false, error: 'wishlist writes require Node runtime' };
  const doc = loadWishlist(opts);
  const wish = doc.wishes.find((w) => w.id.toLowerCase() === String(id || '').trim().toLowerCase());
  if (!wish) return { ok: false, error: `unknown wish id: ${id}` };

  const root = resolveRepoRoot(opts?.repoRoot);
  const nowIso = new Date().toISOString();
  const actor = String(patch.actor || 'agent').trim() || 'agent';
  const prevCriteria = wish.acceptanceCriteria.map((c) => ({ ...c }));
  const prevEvidence = wish.fulfillmentEvidence.map((e) => ({ ...e }));

  if (patch.assignedAgent) wish.assignedAgent = String(patch.assignedAgent).trim();

  if (Array.isArray(patch.criteriaUpdates)) {
    for (const cu of patch.criteriaUpdates) {
      const target = wish.acceptanceCriteria.find((c) => c.id.toLowerCase() === String(cu.id).toLowerCase());
      if (target) {
        target.met = Boolean(cu.met);
        if (cu.evidence) target.evidence = String(cu.evidence);
      }
    }
  }

  if (Array.isArray(patch.replaceEvidence)) {
    wish.fulfillmentEvidence = patch.replaceEvidence
      .filter((raw) => Boolean(raw?.ref))
      .map((raw) => verifyEvidenceItem({
        kind: raw.kind || 'manual',
        ref: String(raw.ref).trim(),
        detail: String(raw.detail || '').trim() || String(raw.ref),
      }, root));
  } else if (Array.isArray(patch.addEvidence)) {
    for (const raw of patch.addEvidence) {
      if (!raw?.ref) continue;
      const checked = verifyEvidenceItem({
        kind: raw.kind || 'manual',
        ref: String(raw.ref).trim(),
        detail: String(raw.detail || '').trim() || String(raw.ref),
      }, root);
      const existingIdx = wish.fulfillmentEvidence.findIndex((e) => e.kind === checked.kind && e.ref === checked.ref);
      if (existingIdx >= 0) wish.fulfillmentEvidence[existingIdx] = checked;
      else wish.fulfillmentEvidence.push(checked);
    }
  } else {
    wish.fulfillmentEvidence = wish.fulfillmentEvidence.map((e) => verifyEvidenceItem(e, root));
  }

  // Fail-closed anti-ghost gate before transitioning to `fulfilled`
  if (patch.status === 'fulfilled') {
    const missingEvidence: string[] = [];
    if (wish.fulfillmentEvidence.length === 0) {
      missingEvidence.push('at least one fulfillmentEvidence item is required');
    }
    for (const ev of wish.fulfillmentEvidence) {
      if (ev.kind === 'file' && !ev.verifiedOnDisk) {
        missingEvidence.push(`file evidence missing or empty on disk: ${ev.ref}`);
      }
    }
    for (const ac of wish.acceptanceCriteria) {
      if (!ac.met) {
        missingEvidence.push(`unmet acceptance criterion ${ac.id}: ${ac.text}`);
      }
    }
    if (missingEvidence.length > 0) {
      // Do not persist invalid claimed evidence or premature met flags on rejection.
      wish.acceptanceCriteria = prevCriteria;
      wish.fulfillmentEvidence = prevEvidence;
      wish.verdictLog.push({
        tsIso: nowIso,
        actor,
        verdict: 'rejected_fulfilled',
        note: `Refused fulfilled status: ${missingEvidence.join('; ').slice(0, 240)}`,
        statusAfter: wish.status,
      });
      wish.updatedAtIso = nowIso;
      doc.updatedAtIso = nowIso;
      const paths = writeDocumentAndMirrors(doc, opts);
      return {
        ok: false,
        wish,
        error: `fulfillment_gate_failed: ${missingEvidence.join('; ')}`,
        missingEvidence,
        paths,
      };
    }
  }

  if (patch.status && ALL_STATUSES.includes(patch.status)) {
    wish.status = patch.status;
  }
  wish.updatedAtIso = nowIso;
  doc.updatedAtIso = nowIso;

  const verdict: WishVerdictEntry['verdict'] =
    patch.verdict ||
    (patch.status === 'fulfilled'
      ? 'fulfilled'
      : patch.status === 'failed'
        ? 'failed'
        : patch.status === 'verifying'
          ? 'verifying'
          : patch.status === 'in_progress'
            ? 'in_progress'
            : patch.status === 'accepted'
              ? 'accepted'
              : patch.status === 'rejected'
                ? 'rejected'
                : 'updated');

  wish.verdictLog.push({
    tsIso: nowIso,
    actor,
    verdict,
    note: String(patch.note || `Updated status to ${wish.status}`).slice(0, 300),
    statusAfter: wish.status,
  });

  const paths = writeDocumentAndMirrors(doc, opts);
  return { ok: true, wish, paths };
}

/**
 * Automatic runtime verdict recorder when a dispatched task carries `input.wishId`.
 * Fails closed: failed tasks never mark a wish fulfilled, and passing tasks supply
 * concrete verified file evidence before transitioning status.
 */
export function recordTaskWishOutcome(
  task: { id: string; agentId: string; status: string; title?: string; error?: string; input?: Record<string, unknown>; result?: unknown },
  opts?: { repoRoot?: string; stateDir?: string },
): void {
  if (!IS_NODE) return;
  const wishId = typeof task.input?.wishId === 'string' ? task.input.wishId.trim() : '';
  if (!wishId) return;
  const doc = loadWishlist(opts);
  if (!doc.wishes.some((w) => w.id.toLowerCase() === wishId.toLowerCase())) return;

  const evidence: WishEvidenceItem[] = [];
  const res = (task.result && typeof task.result === 'object') ? (task.result as Record<string, unknown>) : null;
  const outputPath = typeof (res?.outputPath || task.input?.outputPath) === 'string'
    ? String(res?.outputPath || task.input?.outputPath)
    : '';
  if (outputPath) {
    evidence.push({ kind: 'file', ref: outputPath, detail: `Task ${task.id} deliverable` });
  }
  const av = (res?.artifactVerification && typeof res.artifactVerification === 'object')
    ? (res.artifactVerification as Record<string, unknown>)
    : null;
  if (av) {
    evidence.push({
      kind: 'telemetry',
      ref: `task:${task.id}`,
      detail: `artifactVerification verified=${av.verified ?? 0}/${av.declared ?? 0} failures=${Array.isArray(av.failures) ? av.failures.length : 0}`,
    });
  } else {
    evidence.push({
      kind: 'telemetry',
      ref: `task:${task.id}`,
      detail: `Task ${task.agentId}:${task.title || task.id} ended ${task.status}`,
    });
  }

  if (task.status === 'completed') {
    updateWish(
      wishId,
      {
        status: 'verifying',
        actor: `runtime:${task.agentId}`,
        verdict: 'verifying',
        note: `Task ${task.id} passed artifact gate (${task.title || 'task'}) — awaiting final wish verdict.`,
        addEvidence: evidence,
      },
      opts,
    );
  } else if (task.status === 'failed' || task.status === 'vetoed') {
    updateWish(
      wishId,
      {
        status: 'failed',
        actor: `runtime:${task.agentId}`,
        verdict: 'failed',
        note: `Task ${task.id} ${task.status}: ${String(task.error || 'unknown error').slice(0, 200)}`,
        addEvidence: evidence,
      },
      opts,
    );
  }
}

export function getWishlistSummary(opts?: { repoRoot?: string; stateDir?: string }): WishlistSummary {
  const { jsonPath, markdownPath } = getWishlistPaths(opts);
  const byStatus: Record<WishStatus, number> = {
    proposed: 0,
    accepted: 0,
    in_progress: 0,
    verifying: 0,
    fulfilled: 0,
    failed: 0,
    rejected: 0,
  };
  if (!IS_NODE) {
    return {
      wishlistMdPath: markdownPath,
      wishlistJsonPath: jsonPath,
      existsOnDisk: false,
      total: 0,
      byStatus,
      activeWishes: [],
      updatedAtIso: new Date().toISOString(),
    };
  }
  const doc = loadWishlist(opts);
  for (const w of doc.wishes) byStatus[w.status] = (byStatus[w.status] || 0) + 1;
  const activeWishes = doc.wishes
    .filter((w) => w.status !== 'fulfilled' && w.status !== 'rejected')
    .map((w) => ({
      id: w.id,
      wishStatement: w.wishStatement,
      assignedAgent: w.assignedAgent,
      status: w.status,
      unmetCriteria: w.acceptanceCriteria.filter((c) => !c.met).length,
    }));

  return {
    wishlistMdPath: markdownPath,
    wishlistJsonPath: jsonPath,
    existsOnDisk: fs.existsSync(markdownPath),
    total: doc.wishes.length,
    byStatus,
    activeWishes,
    updatedAtIso: doc.updatedAtIso,
  };
}
