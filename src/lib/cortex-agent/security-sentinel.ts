/**
 * security-sentinel.ts — Cortex's exposure watchdog.
 *
 * Periodically audits the machine's actual attack surface and reports
 * findings through her normal announcement path (ambientPush 'system' →
 * Bark/attention queue) plus self-state. Read-only: it never blocks,
 * never modifies services — it measures and reports, like every other
 * sentinel in the fleet.
 *
 * Checks (v1):
 *   1. Non-loopback TCP listeners — anything Cortex-related bound to
 *      0.0.0.0/* is reachable from the LAN; known exposures are graded,
 *      unknown ones are critical.
 *   2. CORTEX_EDGE_TOKEN presence — the vite edge gate only arms when
 *      set; unset means tunnel auth relies solely on the Oracle proxy.
 *   3. Sensitive-file permissions — .env, .env.keys, edge-token,
 *      mcp-servers.json must not be group/world-readable.
 *   4. Dedupe: findings carry a stable signature; only NEW or CHANGED
 *      severities announce — a persistent known-risk doesn't re-page.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';

const IS_NODE = typeof window === 'undefined' && typeof process !== 'undefined' && !!process?.versions?.node;
const AUDIT_FILE = () => path.resolve(process.cwd(), '.cortex-runtime', 'security-audit.jsonl');
const AUDIT_CAP = 2000;

type Severity = 'critical' | 'high' | 'warn' | 'note';
export interface SecurityFinding {
  signature: string;
  severity: Severity;
  check: string;
  detail: string;
  ts: number;
}

// macOS/system daemons that legitimately bind non-loopback — not Cortex's
// attack surface, skip entirely rather than page on them.
const SYSTEM_PROC = /rapportd|ControlCe|synergy|tailscale|ARDAgent|screensharing|screenshar|sharingd|AirPlay|remotepairingd|identityservicesd/i;
// Cortex-stack processes — non-loopback binds here are graded findings.
const CORTEX_PROC = /node|python|uvicorn|magpie|openclaw|hermes|vite|deno|bun|mlx/i;

// Cortex-adjacent listeners allowed to be non-loopback, with the reason.
// Anything else bound to */0.0.0.0 is critical until explained.
const KNOWN_EXPOSED: Record<number, { sev: Severity; note: string }> = {
  18789: { sev: 'high', note: 'openclaw gateway — channel body; verify auth before treating as acceptable' },
  18880: { sev: 'high', note: 'hermes-executor — fs/git roots on syncscript; edge_configured but LAN-reachable' },
};

const SENSITIVE_FILES = [
  { p: () => path.resolve(process.cwd(), '.env'), label: '.env' },
  { p: () => path.resolve(process.cwd(), '.env.keys'), label: '.env.keys' },
  { p: () => path.join(os.homedir(), '.cortex', 'edge-token'), label: '~/.cortex/edge-token' },
  { p: () => path.resolve(process.cwd(), '.cortex-runtime', 'mcp-servers.json'), label: 'mcp-servers.json (MCP bearer tokens)' },
];

function run(cmd: string, timeoutMs = 8000): string {
  try {
    return childProcess.execSync(cmd, { timeout: timeoutMs, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch { return ''; }
}

function checkListeners(): SecurityFinding[] {
  const out = run('lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null');
  const findings: SecurityFinding[] = [];
  const seen = new Set<number>();
  for (const line of out.split('\n')) {
    const m = line.match(/TCP\s+([^\s]+):(\d+)\s+\(LISTEN\)/);
    if (!m) continue;
    const addr = m[1];
    const port = Number(m[2]);
    // '*' or '0.0.0.0' or any non-loopback literal counts as exposed.
    const exposed = addr === '*' || addr.startsWith('0.0.0.0') || addr.startsWith('[::]') || (/^\d+\.\d+\.\d+\.\d+$/.test(addr) && addr !== '127.0.0.1');
    if (!exposed || seen.has(port)) continue;
    seen.add(port);
    const proc = line.trim().split(/\s+/)[0];
    if (SYSTEM_PROC.test(proc)) continue;
    const known = KNOWN_EXPOSED[port];
    const inScope = CORTEX_PROC.test(proc);
    findings.push({
      signature: `listen:${port}`,
      severity: known ? known.sev : inScope ? 'critical' : 'warn',
      check: 'listeners',
      detail: `${proc} listening on ${addr}:${port}${known ? ` — ${known.note}` : inScope ? ' — UNRECOGNIZED non-loopback listener' : ' — non-Cortex process bound non-loopback'}`,
      ts: Date.now(),
    });
  }
  return findings;
}

function checkEdgeToken(): SecurityFinding[] {
  if (process.env.CORTEX_EDGE_TOKEN) return [];
  return [{
    signature: 'edge-token:unset',
    severity: 'warn',
    check: 'edge-auth',
    detail: 'CORTEX_EDGE_TOKEN unset — vite edge gate disabled; tunnel auth relies entirely on the Oracle proxy. Set it for defense-in-depth.',
    ts: Date.now(),
  }];
}

function checkFilePerms(): SecurityFinding[] {
  const findings: SecurityFinding[] = [];
  for (const f of SENSITIVE_FILES) {
    const p = f.p();
    try {
      const st = fs.statSync(p);
      const mode = st.mode & 0o777;
      if (mode & 0o077) {
        findings.push({
          signature: `perm:${f.label}`,
          severity: 'high',
          check: 'file-perms',
          detail: `${f.label} mode ${mode.toString(8)} — group/other readable; contains secrets (chmod 600 recommended)`,
          ts: Date.now(),
        });
      }
    } catch { /* absent file is not a finding */ }
  }
  return findings;
}

const RUN_BATCH_MS = 2 * 60 * 1000;

function loadAuditRecords(): SecurityFinding[] {
  try {
    return fs.readFileSync(AUDIT_FILE(), 'utf8').split('\n').filter(Boolean).slice(-AUDIT_CAP)
      .map((l) => { try { return JSON.parse(l) as SecurityFinding; } catch { return null; } })
      .filter((r): r is SecurityFinding => !!r?.signature);
  } catch { return []; }
}

/** Signature→severity map of the most recent completed run before `now`.
 *  Findings are deduped against the prior run — a resolved-then-recurring
 *  exposure announces again, and stale signatures don't linger. */
function priorRunMap(nowTs: number): Map<string, Severity> {
  const recs = loadAuditRecords().filter((r) => typeof r.ts === 'number' && r.ts < nowTs - 1000);
  if (!recs.length) return new Map();
  const maxTs = Math.max(...recs.map((r) => r.ts as number));
  const map = new Map<string, Severity>();
  for (const r of recs.filter((r) => (r.ts as number) >= maxTs - RUN_BATCH_MS)) {
    map.set(r.signature, (SEV_ORDER.includes(r.severity) ? r.severity : 'note') as Severity);
  }
  return map;
}

/** Findings belonging to the latest run batch — resolved issues drop out. */
function latestRunFindings(): SecurityFinding[] {
  const recs = loadAuditRecords().filter((r) => typeof r.ts === 'number');
  if (!recs.length) return [];
  const maxTs = Math.max(...recs.map((r) => r.ts as number));
  const batch = recs.filter((r) => (r.ts as number) >= maxTs - RUN_BATCH_MS);
  const latest = new Map<string, SecurityFinding>();
  for (const r of batch) latest.set(r.signature, r);
  return [...latest.values()];
}

export interface SecurityReport {
  ranAt: number;
  findings: SecurityFinding[];
  newFindings: SecurityFinding[];
  counts: Record<Severity, number>;
}

const SEV_ORDER: Severity[] = ['critical', 'high', 'warn', 'note'];

/** Run the audit. Announces-worthy findings = new signatures or escalated severity. */
export function runSecurityAudit(): SecurityReport {
  if (!IS_NODE) return { ranAt: Date.now(), findings: [], newFindings: [], counts: { critical: 0, high: 0, warn: 0, note: 0 } };
  const findings = [...checkListeners(), ...checkEdgeToken(), ...checkFilePerms()];
  const now = Date.now();
  for (const f of findings) f.ts = now;
  const prior = priorRunMap(now);
  const newFindings = findings.filter((f) => {
    const old = prior.get(f.signature);
    if (!old) return true;
    return SEV_ORDER.indexOf(f.severity) < SEV_ORDER.indexOf(old as Severity);
  });
  const counts: Record<Severity, number> = { critical: 0, high: 0, warn: 0, note: 0 };
  for (const f of findings) counts[f.severity]++;
  try {
    fs.mkdirSync(path.dirname(AUDIT_FILE()), { recursive: true });
    fs.appendFileSync(AUDIT_FILE(), findings.map((f) => JSON.stringify(f)).join('\n') + '\n');
    const st = fs.statSync(AUDIT_FILE());
    if (st.size > AUDIT_CAP * 400) {
      const lines = fs.readFileSync(AUDIT_FILE(), 'utf8').split('\n').filter(Boolean);
      fs.writeFileSync(AUDIT_FILE(), lines.slice(-AUDIT_CAP).join('\n') + '\n');
    }
  } catch { }
  return { ranAt: Date.now(), findings, newFindings, counts };
}

export function getSecurityDigest(): { lastRunAt: number | null; openCritical: number; openHigh: number; totalFindings: number } {
  if (!IS_NODE) return { lastRunAt: null, openCritical: 0, openHigh: 0, totalFindings: 0 };
  const open = latestRunFindings();
  const lastRunAt = open.length ? Math.max(...open.map((f) => f.ts)) : null;
  return {
    lastRunAt,
    openCritical: open.filter((f) => f.severity === 'critical').length,
    openHigh: open.filter((f) => f.severity === 'high').length,
    totalFindings: open.length,
  };
}
