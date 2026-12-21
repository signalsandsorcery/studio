import { describe, it, expect } from '@jest/globals';
import { parseContractPromptOffline } from '../browserContractPrompt';

describe('parseContractPromptOffline edge cases', () => {
  it('clamps BPM across 1-digit through 4-digit values to 40..240', () => {
    expect(parseContractPromptOffline('5 bpm ambient').parameters.bpm).toBe(40);
    expect(parseContractPromptOffline('20 bpm techno').parameters.bpm).toBe(40);
    expect(parseContractPromptOffline('tempo: 350').parameters.bpm).toBe(240);
    expect(parseContractPromptOffline('1200 bpm speedcore').parameters.bpm).toBe(240);
    expect(parseContractPromptOffline('140 bpm dubstep').parameters.bpm).toBe(140);
  });

  it('parses sharps, flats, and shorthand "in F#m" / "in Bbm" keys', () => {
    expect(parseContractPromptOffline('F# minor').parameters.key).toEqual({
      tonic: 'F#',
      mode: 'minor',
    });
    expect(parseContractPromptOffline('Bb major').parameters.key).toEqual({
      tonic: 'Bb',
      mode: 'major',
    });
    expect(parseContractPromptOffline('groove in F#m').parameters.key).toEqual({
      tonic: 'F#',
      mode: 'minor',
    });
    expect(parseContractPromptOffline('ballad in Bbm').parameters.key).toEqual({
      tonic: 'Bb',
      mode: 'minor',
    });
    // Does not misparse "10 am" as A minor
    expect(parseContractPromptOffline('bright beat at 10 am').parameters.key).toEqual({
      tonic: 'C',
      mode: 'major',
    });
  });

  it('handles uppercase/mixed-case genres and empty/whitespace prompts safely', () => {
    const upper = parseContractPromptOffline('TECHNO');
    expect(upper.genre).toBe('techno');
    expect(upper.parameters.bpm).toBe(130);

    const mixed = parseContractPromptOffline('Drum & Bass');
    expect(mixed.genre).toBe('dnb');
    expect(mixed.parameters.bpm).toBe(174);

    const lofi = parseContractPromptOffline('LO-FI');
    expect(lofi.genre).toBe('lofi');
    expect(lofi.parameters.bpm).toBe(84);

    const empty = parseContractPromptOffline('   ');
    expect(empty.success).toBe(true);
    expect(empty.parameters.bpm).toBe(120);
    expect(empty.chords).toHaveLength(16);
  });

  it('sizes chord progression to bars * beatsPerBar across 2/4/8/16 bars', () => {
    for (const bars of [2, 4, 8, 16] as const) {
      const res = parseContractPromptOffline(`groove ${bars} bars`, {
        bars,
        barsAuthority: 'caller',
        timeSignature: '4/4',
      });
      expect(res.effectiveBars).toBe(bars);
      expect(res.chords).toHaveLength(bars * 4);
    }
  });
});
