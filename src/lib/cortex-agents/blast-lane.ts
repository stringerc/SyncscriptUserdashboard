/**
 * blast-lane — tool blast-radius lane classifier extracted from workers.ts
 * (ELITE_AUDIT_2026-12 Phase 3 god-file split). Lane policy is data
 * (lane-policy.json) with a closed fallback; blastLane maps a tool call to
 * contained | reversible | hard. Re-exported by workers.ts for compat.
 */
import fs from 'node:fs';
import path from 'node:path';

export type BlastLane = 'contained' | 'reversible' | 'hard';

interface LanePolicy {
  destructivePatterns: string[];
  tier2Patterns: string[];
  containedTools: string[];
  reversibleTools: string[];
  defaultLane: BlastLane;
}

const LANE_POLICY: LanePolicy = (() => {
  try {
    return JSON.parse(
      fs.readFileSync(path.join(process.cwd(), 'src/lib/cortex-agents/lane-policy.json'), 'utf-8')
    ) as LanePolicy;
  } catch {
    // Fallback mirrors the policy file — keeps lanes closed if the JSON
    // is ever missing/corrupt rather than failing open.
    return {
      destructivePatterns: ['rm\\s+-rf', 'rm\\s+-f\\s', 'git\\s+reset\\s+--hard', 'git\\s+clean\\s+-f', 'drop\\s+table', 'mkfs', 'dd\\s+if='],
      tier2Patterns: ['deploy', 'publish', 'push\\s+--force', 'rm\\s+-rf', 'shutdown', 'reboot'],
      containedTools: ['read_file', 'list_dir', 'search_code', 'web_search', 'web_fetch', 'cortex_memory', 'cortex_map', 'cortex_surface'],
      reversibleTools: ['write_file', 'edit_file', 'patch_file', 'run_command', 'exec', 'execute_command', 'render_video'],
      defaultLane: 'reversible',
    };
  }
})();

const DESTRUCTIVE_RE = new RegExp(LANE_POLICY.destructivePatterns.join('|'), 'i');
export const TIER2_RE = new RegExp(LANE_POLICY.tier2Patterns.join('|'), 'i');
const CONTAINED_TOOLS = new Set(LANE_POLICY.containedTools);
const REVERSIBLE_TOOLS = new Set(LANE_POLICY.reversibleTools);

export function blastLane(tool: string, argsJson: string): BlastLane {
  if (DESTRUCTIVE_RE.test(tool + ' ' + argsJson) || TIER2_RE.test(tool + ' ' + argsJson)) return 'hard';
  if (CONTAINED_TOOLS.has(tool)) return 'contained';
  if (REVERSIBLE_TOOLS.has(tool)) return 'reversible';
  // Unknown tools default to the strictest executable lane — never 'hard'
  // (that path is proposal-only); 'reversible' still runs the governor's
  // destructive regex above first, so truly dangerous args never reach here.
  return LANE_POLICY.defaultLane;
}
