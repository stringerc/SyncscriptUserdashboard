/**
 * opportunity-sensor.ts — artifact-opportunity detector.
 *
 * The "Muse loop": projects self-declare the artifacts they need in an
 * OPPORTUNITIES.json manifest at their workspace root. This module scans the
 * registered workspace roots, freshness-checks each declared artifact, and
 * returns proposal-ready descriptors. The client initiative sensor submits
 * them into the governed engine (dedupe, daily cap, trust ladder, Inbox UI);
 * approval executes a real cortex_agents builder task. Nothing runs silently.
 *
 * Manifest schema (OPPORTUNITIES.json at a workspace root):
 * {
 *   "rules": [{
 *     "id": "hearing-notebook",
 *     "title": "Hearing notebook refresh",
 *     "summary": "What she says to the user — first person, concrete.",
 *     "urgency": "high" | "medium" | "low",
 *     "reviewEveryDays": 21,
 *     "artifacts": [{ "glob": "HEARING_NOTEBOOK_*.md" }],
 *     "instruction": "Full spec handed to the builder agent on approval.",
 *     "agentId": "builder",           // optional, default 'builder'
 *     "output": "FILE.md",            // optional → routes to scribe 'doc' kind
 *     "acceptanceCriteria": {...},    // optional → spec-anchored contract the
 *                                    //   artifact is verified against
 *     "reviewStandard": "..."         // optional → domain standard injected
 *                                    //   into the critic (per-rule or
 *                                    //   manifest-level)
 *   }],
 *   "reviewStandard": "..."           // optional manifest-level default
 * }
 *
 * Design rules:
 * - Deterministic freshness checks only — no LLM guesses about "would this help".
 * - The workspace manifest is the declaration; the engine owns the lifecycle.
 * - Missing/stale artifacts → propose; satisfied rules stay quiet, so an
 *   approved+executed artifact closes its own loop on the next scan.
 */
import fs from 'node:fs';
import path from 'node:path';
import { WORKSPACE_ROOTS } from './system-vitals';

const IS_NODE = typeof process !== 'undefined' && !!process?.versions?.node;

export interface OpportunityArtifactSpec {
  glob: string;
}

export interface OpportunityRule {
  id: string;
  title: string;
  summary: string;
  urgency?: 'high' | 'medium' | 'low';
  reviewEveryDays?: number;
  artifacts: OpportunityArtifactSpec[];
  instruction: string;
  /** Deliverable filename relative to the workspace — routes the task to the
   *  scribe ('doc') pipeline, which gathers → drafts → writes → verifies. */
  output?: string;
  agentId?: string;
  /** Spec-anchored contract: requiredSections / requireGapsSection /
   *  requireSourceMarkers / minWords / notes — verified deterministically. */
  acceptanceCriteria?: unknown;
  /** Domain standard injected into the doc critic (elite-counsel bar etc.). */
  reviewStandard?: string;
}

interface OpportunitiesManifest {
  rules?: OpportunityRule[];
  reviewStandard?: string;
}

/** Proposal-ready descriptor — mirrors ProactiveProposal minus engine-owned fields. */
export interface OpportunityProposalInput {
  category: 'artifact_opportunity';
  title: string;
  summary: string;
  urgency: 'high' | 'medium' | 'low';
  suggestedTool: 'cortex_agents';
  suggestedArgs: Record<string, unknown>;
  requiresApproval: true;
  autonomyTier: 2;
  epistemicConfidence: number;
  source: 'sensor';
  dedupeKey: string;
  why: string;
}

const DEFAULT_REVIEW_DAYS = 21;
const MAX_RULES_PER_MANIFEST = 12;

function expandHome(p: string): string {
  if (p === '~') return process.env.HOME || '';
  if (p.startsWith('~/')) return path.join(process.env.HOME || '', p.slice(2));
  return p;
}

/** Minimal glob → RegExp for the `*` and `?` forms manifests will use. */
function globToRegex(glob: string): RegExp {
  const esc = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const rx = esc.replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${rx}$`, 'i');
}

function listMatching(dir: string, glob: string): string[] {
  const rel = glob.replace(/\\/g, '/');
  const hasSlash = rel.includes('/');
  const searchDir = hasSlash ? path.join(dir, path.dirname(rel)) : dir;
  const pattern = path.basename(rel);
  if (!fs.existsSync(searchDir)) return [];
  const rx = globToRegex(pattern);
  const out: string[] = [];
  const walk = (d: string, depth: number) => {
    if (depth > 3) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) {
        if (!hasSlash) walk(full, depth + 1); // bare `*.md` searches recursively
      } else if (e.isFile() && rx.test(e.name)) {
        out.push(full);
      }
    }
  };
  walk(searchDir, 0);
  return out;
}

function artifactStateNote(newestMtime: number | null, reviewDays: number): string {
  if (newestMtime === null) return 'No matching artifact exists yet.';
  const ageDays = Math.floor((Date.now() - newestMtime) / 86400000);
  return `Newest matching artifact is ${ageDays}d old (review cadence ${reviewDays}d).`;
}

export function evaluateRuleFreshness(
  root: string,
  rule: Pick<OpportunityRule, 'reviewEveryDays' | 'artifacts'>,
  nowMs = Date.now(),
): { stale: boolean; missing: string[]; staleSpecs: string[]; effectiveMtime: number | null; reviewDays: number } {
  const reviewDays = rule.reviewEveryDays ?? DEFAULT_REVIEW_DAYS;
  const reviewMs = reviewDays * 24 * 60 * 60 * 1000;
  const missing: string[] = [];
  const staleSpecs: string[] = [];
  let newestAny = 0;
  let oldestSpecNewest = Infinity;
  for (const spec of rule.artifacts) {
    if (!spec?.glob) continue;
    const matches = listMatching(root, spec.glob);
    if (!matches.length) {
      missing.push(spec.glob);
      continue;
    }
    let specNewest = 0;
    for (const m of matches) {
      try {
        specNewest = Math.max(specNewest, fs.statSync(m).mtimeMs);
      } catch { /* ignore */ }
    }
    if (specNewest > 0) {
      newestAny = Math.max(newestAny, specNewest);
      oldestSpecNewest = Math.min(oldestSpecNewest, specNewest);
      if (nowMs - specNewest > reviewMs) staleSpecs.push(spec.glob);
    } else {
      missing.push(spec.glob);
    }
  }
  const effectiveMtime = oldestSpecNewest === Infinity ? (newestAny || null) : oldestSpecNewest;
  const stale = effectiveMtime === null || staleSpecs.length > 0 || (nowMs - effectiveMtime > reviewMs);
  return { stale, missing, staleSpecs, effectiveMtime, reviewDays };
}

/**
 * Scan all workspace roots for OPPORTUNITIES.json manifests and return a
 * proposal input for every declared artifact that is missing or stale.
 * Server-side only (needs fs); returns [] in the browser.
 */
export function collectOpportunityGaps(): { scanned: number; opportunities: OpportunityProposalInput[] } {
  const result: { scanned: number; opportunities: OpportunityProposalInput[] } = { scanned: 0, opportunities: [] };
  if (!IS_NODE) return result;

  const roots = (WORKSPACE_ROOTS as { path: string; role?: string }[])
    .map((r) => expandHome(r.path))
    .filter((p) => p && fs.existsSync(p));

  for (const root of roots) {
    const manifestPath = path.join(root, 'OPPORTUNITIES.json');
    if (!fs.existsSync(manifestPath)) continue;
    result.scanned++;
    let manifest: OpportunitiesManifest;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (err) {
      // A malformed manifest silently disables every declared rule —
      // exactly the "failed silently" class this sensor exists to prevent.
      console.warn(`[opportunity-sensor] OPPORTUNITIES.json parse failed in ${root}:`, err);
      continue;
    }
    const rules = Array.isArray(manifest.rules) ? manifest.rules.slice(0, MAX_RULES_PER_MANIFEST) : [];
    for (const rule of rules) {
      if (!rule?.id || !rule.instruction || !Array.isArray(rule.artifacts) || !rule.artifacts.length) continue;

      const { stale, missing, effectiveMtime, reviewDays } = evaluateRuleFreshness(root, rule);
      // All artifacts present and fresh → satisfied, stay quiet. If any
      // declared artifact spec is missing or stale individually, trigger gap
      // even when a sibling spec was recently modified.
      if (!stale && missing.length === 0) continue;

      const note = artifactStateNote(effectiveMtime, reviewDays);
      const agentId = rule.agentId || 'builder';
      const outputPath = rule.output ? path.join(root, rule.output) : undefined;
      const reviewStandard = rule.reviewStandard || manifest.reviewStandard;
      result.opportunities.push({
        category: 'artifact_opportunity',
        title: rule.title,
        summary: `${rule.summary} ${note} Workspace: ${root}. On approval I dispatch ${agentId} to assemble it — every claim cited to the record, gaps flagged, nothing asserted unverified.`,
        urgency: rule.urgency || 'medium',
        suggestedTool: 'cortex_agents',
        suggestedArgs: {
          action: 'task',
          agentId,
          kind: outputPath ? 'doc' : 'task',
          title: rule.title,
          input: {
            instruction: rule.instruction,
            workspace: root,
            ...(outputPath ? { outputPath } : {}),
            ...(rule.acceptanceCriteria ? { acceptanceCriteria: rule.acceptanceCriteria } : {}),
            ...(reviewStandard ? { reviewStandard } : {}),
          },
        },
        requiresApproval: true,
        autonomyTier: 2,
        epistemicConfidence: 0.75,
        source: 'sensor',
        dedupeKey: `artifact:${root}:${rule.id}`,
        why: `declared artifact opportunity in ${path.basename(root)}/OPPORTUNITIES.json — ${note}`,
      });
    }
  }
  return result;
}
