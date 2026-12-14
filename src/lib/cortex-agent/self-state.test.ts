import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { calibrationPosture } from './epistemic';
import { getSelfState } from './self-state';

// Hermetic fixtures via CORTEX_EPISTEMIC_AUDIT_FILE — never touch the
// live .cortex-runtime ledger.
let tmpDir: string;
let auditFile: string;
const ENV = 'CORTEX_EPISTEMIC_AUDIT_FILE';

function writeAudit(records: Array<{ clean: boolean }>) {
  fs.writeFileSync(auditFile, records.map((r) => JSON.stringify({ ts: Date.now(), surface: 'test', phase: 'rescan', ...r })).join('\n'));
}
const cleans = (n: number) => Array.from({ length: n }, () => ({ clean: true }));
const flags = (n: number) => Array.from({ length: n }, () => ({ clean: false }));
// Evenly interleave flags among cleans so the split-half trend ≈ 0 —
// clustered flags would (correctly) read as a declining trend.
function mix(cleanN: number, flagN: number) {
  const out: Array<{ clean: boolean }> = [];
  const step = cleanN / flagN;
  let fi = 0;
  for (let i = 0; i < cleanN; i++) {
    if (fi < flagN && i >= fi * step) { out.push({ clean: false }); fi++; }
    out.push({ clean: true });
  }
  return out;
}

describe('calibration posture (self-awareness → behavior)', () => {
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'selfstate-'));
    auditFile = path.join(tmpDir, 'audit.jsonl');
    process.env[ENV] = auditFile;
  });
  afterEach(() => {
    delete process.env[ENV];
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('nominal when audit survival is high and stable', () => {
    writeAudit(mix(380, 20)); // ~95% clean, flat trend
    const p = calibrationPosture();
    expect(p.posture).toBe('nominal');
    expect(p.rate).toBeCloseTo(0.95, 2);
  });

  it('degraded when survival rate drops below 0.80', () => {
    writeAudit(mix(300, 100)); // ~75% clean
    expect(calibrationPosture().posture).toBe('degraded');
  });

  it('degraded on steep declining trend even at acceptable rate', () => {
    // First half ~97% clean, second half ~70% clean → trend ≈ -0.27
    writeAudit([...cleans(97), ...flags(3), ...cleans(70), ...flags(30)]);
    const p = calibrationPosture();
    expect(p.posture).toBe('degraded');
    expect(p.trendDelta!).toBeLessThan(-0.05);
  });

  it('watch in the 0.80–0.90 band', () => {
    writeAudit(mix(340, 60)); // ~85% clean, flat trend
    expect(calibrationPosture().posture).toBe('watch');
  });

  it('unknown when no audit data exists', () => {
    fs.writeFileSync(auditFile, '');
    expect(calibrationPosture().posture).toBe('unknown');
  });

  it('selfState exposes calibration + architecture census', () => {
    writeAudit(cleans(50));
    const s = getSelfState();
    expect(s).not.toBeNull();
    expect(s!.calibration!.rate).toBe(1);
    expect(s!.architecture.cortexAgentModules).toBeGreaterThan(0);
    expect(s!.architecture.commit).toBeTruthy();
  });
});
