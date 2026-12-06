import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getContinuityBrief, recordContinuityTurn } from './continuity';

describe('continuity ledger anti-replay deduplication', () => {
  let tmpFile = '';
  const prevEnv = process.env.CORTEX_CONTINUITY_FILE;

  beforeEach(() => {
    tmpFile = path.join(os.tmpdir(), `cortex-continuity-test-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.json`);
    process.env.CORTEX_CONTINUITY_FILE = tmpFile;
  });

  afterEach(() => {
    if (prevEnv === undefined) delete process.env.CORTEX_CONTINUITY_FILE;
    else process.env.CORTEX_CONTINUITY_FILE = prevEnv;
    try { fs.rmSync(tmpFile, { force: true }); } catch {}
  });

  it('collapses repeated identical AI replies so parrot loops cannot poison prompts', () => {
    const sid = 'test-voice-session';
    const repeated = "I'm actually running on the default voice right now - the \"Cortex\" voice.";

    recordContinuityTurn(sid, 'we changed your voice', repeated);
    recordContinuityTurn(sid, 'is the uncensored mlx working?', repeated);
    recordContinuityTurn(sid, 'why are you replaying that?', repeated);

    const saved = JSON.parse(fs.readFileSync(tmpFile, 'utf8'));
    expect(saved.sessions[sid].turns).toHaveLength(1);

    const brief = getContinuityBrief(sid, 1);
    expect(brief).not.toBeNull();
    const occurrences = (brief || '').split('running on the default voice right now').length - 1;
    expect(occurrences).toBe(1);
  });
});
