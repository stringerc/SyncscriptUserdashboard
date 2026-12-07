import { describe, it, expect } from 'vitest';
import { isPartialEntityTail, isBackchannelText, BACKCHANNEL_RE } from '../voice-endpointing';

describe('isPartialEntityTail', () => {
  it('flags a partial phone number (digit run continuing earlier digits)', () => {
    expect(isPartialEntityTail('call me at 555 123')).toBe(true);
    expect(isPartialEntityTail('my number is 415 555 01')).toBe(true);
  });

  it('does not flag a lone complete number', () => {
    expect(isPartialEntityTail("the answer is 42")).toBe(false);
    expect(isPartialEntityTail('order 1234 please')).toBe(false);
    expect(isPartialEntityTail("it's 5")).toBe(false);
  });

  it('flags dangling @ and short email tails', () => {
    expect(isPartialEntityTail('email me at bob@')).toBe(true);
    expect(isPartialEntityTail('reach me at bob@gm')).toBe(true);
    expect(isPartialEntityTail('my address is bob@gmail.com')).toBe(false);
  });

  it('flags incomplete URLs and spelled-out domains', () => {
    expect(isPartialEntityTail('go to example dot')).toBe(true);
    expect(isPartialEntityTail('check www.example')).toBe(true);
    expect(isPartialEntityTail('visit example.c')).toBe(true);
    expect(isPartialEntityTail('visit example.com today')).toBe(false);
  });

  it('flags trailing conjunctions and filler', () => {
    expect(isPartialEntityTail('I was going to say and')).toBe(true);
    expect(isPartialEntityTail('well um')).toBe(true);
    expect(isPartialEntityTail('it kind of like')).toBe(true);
    expect(isPartialEntityTail('because')).toBe(true);
  });

  it('flags trailing clause punctuation', () => {
    expect(isPartialEntityTail('so the plan is,')).toBe(true);
    expect(isPartialEntityTail('wait —')).toBe(true);
    expect(isPartialEntityTail('let me think...')).toBe(true);
  });

  it('does not flag complete sentences', () => {
    expect(isPartialEntityTail('what is the weather today')).toBe(false);
    expect(isPartialEntityTail('that is it')).toBe(false);
    expect(isPartialEntityTail('this is you')).toBe(false);
    expect(isPartialEntityTail('call me tomorrow')).toBe(false);
    expect(isPartialEntityTail('set a timer for five minutes')).toBe(false);
  });
});

describe('isBackchannelText / BACKCHANNEL_RE', () => {
  it('matches common backchannels', () => {
    for (const bc of ['uh huh', 'mm hmm', 'right', 'okay', 'yeah', 'got it', 'sure', 'i see', 'alright', 'exactly', 'copy that']) {
      expect(isBackchannelText(bc)).toBe(true);
      expect(BACKCHANNEL_RE.test(bc)).toBe(true);
    }
  });

  it('rejects non-backchannel interruptions', () => {
    for (const t of [
      'wait stop',
      'actually change the subject',
      'what did you just say',
      'okay but listen',
      'yeah right whatever',
      'tell me a joke',
    ]) {
      expect(isBackchannelText(t)).toBe(false);
    }
  });

  it('enforces the ≤3 word cap', () => {
    expect(isBackchannelText('mm hmm right')).toBe(false); // multi-phrase — not a single backchannel
    expect(isBackchannelText('right right right right')).toBe(false); // >3 words
  });
});
