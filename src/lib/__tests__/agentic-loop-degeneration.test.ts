import { describe, it, expect } from 'vitest';
import { isDegenerateRepetition } from '../cortex-agent/loop';

describe('isDegenerateRepetition', () => {
  it('catches the observed live degeneration', () => {
    const line = 'Reading the belief ledger and recent findings to give you the honest split. ';
    expect(isDegenerateRepetition(line.repeat(200))).toBe(true);
  });

  it('catches shorter repeated sentences', () => {
    const s = 'I am still working through it. ';
    expect(isDegenerateRepetition(s.repeat(6))).toBe(true);
  });

  it('passes normal multi-sentence answers', () => {
    const ok = 'Here is what I found. The ledger has six active beliefs. Two are about you. The rest are about me.';
    expect(isDegenerateRepetition(ok)).toBe(false);
  });

  it('passes legitimate partial repetition below threshold', () => {
    const ok = 'Yes. Yes. Yes. No. Here is the real answer with more than twenty five characters of substance.';
    expect(isDegenerateRepetition(ok)).toBe(false);
  });

  it('ignores short repeated tokens (not full sentences)', () => {
    expect(isDegenerateRepetition('ha! '.repeat(50))).toBe(false);
    expect(isDegenerateRepetition('ok. '.repeat(50))).toBe(false);
  });

  it('handles empty and non-string input', () => {
    expect(isDegenerateRepetition('')).toBe(false);
    expect(isDegenerateRepetition(null as any)).toBe(false);
    expect(isDegenerateRepetition(undefined as any)).toBe(false);
  });
});
