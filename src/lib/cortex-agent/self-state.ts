/**
 * self-state.ts — Cortex's measured self-model, beyond "which model am I".
 *
 * self-model.ts answers identity (provider/model/turns). This module answers
 * the harder question: what is my *state* — architecture census, fleet health,
 * SLO compliance, and epistemic calibration (how often my shipped claims
 * survive audit). Every field is measured from live files/process state;
 * missing data reports null, never a guess.
 *
 * The calibration block is the math layer: a rolling-window verification rate
 * over epistemic-audit.jsonl with a trend delta, so "how reliable am I" is a
 * computed statistic, not self-esteem.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import childProcess from 'node:child_process';
import { getSelfModel } from './self-model';
import { getKevStatus } from './kev';
import { getScoutDigest } from './upgrade-scout';
import { getImprovementDigest } from './self-improvement';
import { getSecurityDigest } from './security-sentinel';
import { mathLayerDigest } from '../cortex-math';

const IS_NODE = typeof window === 'undefined' && typeof process !== 'undefined' && !!process?.versions?.node;
const RUNTIME = () => path.resolve(process.cwd(), '.cortex-runtime');

// Registered by cortex-tools-routes at module init — avoids a circular import
// (tools routes already imports vitals transitively).
let registeredToolCount: number | null = null;
export function registerSelfToolCount(n: number): void { registeredToolCount = n; }
export function getSelfToolCount(): number | null { return registeredToolCount; }

function readJson<T>(file: string): T | null {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; } catch { return null; }
}

function countFiles(dir: string): number {
  try { return fs.readdirSync(dir).filter((f) => f.endsWith('.ts')).length; } catch { return 0; }
}

let gitShaCache: { at: number; sha: string | null } | null = null;
function gitSha(): string | null {
  if (!IS_NODE) return null;
  if (gitShaCache && Date.now() - gitShaCache.at < 60_000) return gitShaCache.sha;
  let sha: string | null = null;
  try { sha = childProcess.execSync('git rev-parse --short HEAD', { cwd: process.cwd(), timeout: 3000 }).toString().trim() || null; } catch {}
  gitShaCache = { at: Date.now(), sha };
  return sha;
}

// ── Calibration: rolling verification rate over epistemic-audit.jsonl ─────
// Each audit record marks whether shipped claims survived rescan
// (clean:true) or were flagged. Rate = clean/(clean+flagged) over the last
// CALIBRATION_WINDOW records; trend compares the second half of the window
// against the first — positive delta means improving, negative means decay.
const CALIBRATION_WINDOW = 400;

interface AuditRec { ts?: number; clean?: boolean; verdict?: string }

function calibration(): { window: number; verified: number; flagged: number; rate: number | null; trendDelta: number | null; lastAuditAt: string | null } | null {
  if (!IS_NODE) return null;
  const file = process.env.CORTEX_EPISTEMIC_AUDIT_FILE || path.join(RUNTIME(), 'epistemic-audit.jsonl');
  let lines: string[];
  try {
    const raw = fs.readFileSync(file, 'utf8');
    lines = raw.trim().split('\n').filter(Boolean);
  } catch { return null; }
  const recs: AuditRec[] = [];
  for (const l of lines.slice(-CALIBRATION_WINDOW * 2)) { // read 2x to allow split-half trend
    try { recs.push(JSON.parse(l)); } catch {}
  }
  const scored = recs.filter((r) => r.clean === true || r.clean === false || r.verdict === 'clean' || r.verdict === 'flagged');
  const window = scored.slice(-CALIBRATION_WINDOW);
  if (!window.length) return null;
  const isClean = (r: AuditRec) => r.clean === true || r.verdict === 'clean';
  const mid = Math.floor(window.length / 2);
  const rate = (rs: AuditRec[]) => rs.length ? rs.filter(isClean).length / rs.length : null;
  const overall = rate(window);
  const first = rate(window.slice(0, mid));
  const second = rate(window.slice(mid));
  const lastTs = window[window.length - 1]?.ts;
  return {
    window: window.length,
    verified: window.filter(isClean).length,
    flagged: window.length - window.filter(isClean).length,
    rate: overall === null ? null : Math.round(overall * 1000) / 1000,
    trendDelta: overall !== null && first !== null && second !== null
      ? Math.round((second - first) * 1000) / 1000 : null,
    lastAuditAt: typeof lastTs === 'number' ? new Date(lastTs).toISOString() : null,
  };
}

export interface SelfState {
  identity: ReturnType<typeof getSelfModel> extends infer T ? (T extends null ? null : { provider: string; model: string; protocol?: string; turns: number; ageSec: number }) : never;
  architecture: {
    commit: string | null;
    uptimeSec: number;
    cortexAgentModules: number;
    cortexAgentFleetModules: number;
    toolCount: number | null;
    node: string;
    platform: string;
  };
  fleet: { modelsTotal: number; modelsHealthy: number; modelsDegraded: number } | null;
  slo: { reportPass: boolean | null; checksTotal: number; checksPassing: number; ranAt: string | null } | null;
  calibration: ReturnType<typeof calibration>;
  resonance: { uptimeRatio: number | null; nodesUp: number | null; fleetSize: number | null; posture: string | null } | null;
  kev: { reachable: boolean | null; model?: string; backend?: string; ageSec: number | null };
  scout: ReturnType<typeof getScoutDigest>;
  tuning: ReturnType<typeof getImprovementDigest>;
  security: ReturnType<typeof getSecurityDigest>;
  math: ReturnType<typeof mathLayerDigest>;
}

export function getSelfState(): SelfState | null {
  if (!IS_NODE) return null;
  const m = getSelfModel();

  const reg = readJson<{ models?: { status?: string }[] }>(path.join(RUNTIME(), 'model-registry.json'));
  const fleet = reg?.models
    ? {
        modelsTotal: reg.models.length,
        modelsHealthy: reg.models.filter((x) => x.status === 'healthy').length,
        modelsDegraded: reg.models.filter((x) => x.status && x.status !== 'healthy').length,
      }
    : null;

  const rep = readJson<{ pass?: boolean; ranAt?: number; slos?: { pass?: boolean }[] }>(path.join(RUNTIME(), 'resilience-report.json'));
  const slo = rep
    ? {
        reportPass: typeof rep.pass === 'boolean' ? rep.pass : null,
        checksTotal: rep.slos?.length ?? 0,
        checksPassing: (rep.slos ?? []).filter((s) => s.pass === true).length,
        ranAt: typeof rep.ranAt === 'number' ? new Date(rep.ranAt).toISOString() : null,
      }
    : null;

  const res = readJson<{ uptimeRatio?: number; nodesUp?: number; fleetSize?: number; capacityLine?: string }>(path.join(RUNTIME(), 'resonance', 'latest.json'));
  const resonance = res
    ? {
        uptimeRatio: typeof res.uptimeRatio === 'number' ? res.uptimeRatio : null,
        nodesUp: typeof res.nodesUp === 'number' ? res.nodesUp : null,
        fleetSize: typeof res.fleetSize === 'number' ? res.fleetSize : null,
        posture: res.capacityLine ?? null,
      }
    : null;

  return {
    identity: m ? { provider: m.provider, model: m.model, protocol: m.protocol, turns: m.turns, ageSec: Math.round(m.ageMs / 1000) } : null,
    architecture: {
      commit: gitSha(),
      uptimeSec: Math.round(process.uptime()),
      cortexAgentModules: countFiles(path.join(process.cwd(), 'src', 'lib', 'cortex-agent')),
      cortexAgentFleetModules: countFiles(path.join(process.cwd(), 'src', 'lib', 'cortex-agents')),
      toolCount: registeredToolCount,
      node: process.version,
      platform: `${os.platform()}/${os.arch()}`,
    },
    fleet,
    slo,
    calibration: calibration(),
    resonance,
    kev: getKevStatus(),
    scout: getScoutDigest(),
    tuning: getImprovementDigest(),
    security: getSecurityDigest(),
    math: mathLayerDigest(),
  };
}

/** One-line digest for system prompts — measured, compact, honest nulls. */
export function selfStateDigest(): string {
  const s = getSelfState();
  if (!s) return '';
  const id = s.identity ? `${s.identity.provider}#${s.identity.model}` : 'unidentified';
  const cal = s.calibration?.rate != null
    ? `calibration=${Math.round(s.calibration.rate * 100)}% over ${s.calibration.window} audits (trend ${s.calibration.trendDelta != null && s.calibration.trendDelta >= 0 ? '+' : ''}${s.calibration.trendDelta ?? 'n/a'})`
    : 'calibration=no audit data';
  const fleet = s.fleet ? `fleet=${s.fleet.modelsHealthy}/${s.fleet.modelsTotal} healthy` : 'fleet=unknown';
  return `self=[id:${id}, commit:${s.architecture.commit ?? '?'}, uptime:${Math.round(s.architecture.uptimeSec / 60)}m, tools:${s.architecture.toolCount ?? '?'}, ${fleet}, ${cal}]`;
}
