// Parity tests verifying Web Studio (browserChordPadSynth.ts, browserContractPrompt.ts)
// and Electron (music-theory-constants.ts) share one single source of truth for
// pitch-class lookup, MIDI->frequency conversion, and CHORD_TYPES intervals.

import { describe, expect, it } from '@jest/globals';
import {
  CHORD_TYPES,
  midiToFreq as sharedMidiToFreq,
  notePc,
  tryNotePc,
} from '../../../music-engine/music-theory-constants';
import {
  midiToFreq as browserMidiToFreq,
  parseChordSymbolToMidi,
} from '../browserChordPadSynth';
import { parseContractPromptOffline } from '../browserContractPrompt';

describe('Web <-> Electron music-theory-constants parity', () => {
  it('re-exports the exact shared midiToFreq function', () => {
    expect(browserMidiToFreq).toBe(sharedMidiToFreq);
    expect(browserMidiToFreq(69)).toBe(440);
    expect(browserMidiToFreq(60)).toBeCloseTo(261.6256, 3);
  });

  it('shares tryNotePc including enharmonic spellings while keeping notePc throwing semantics', () => {
    expect(tryNotePc('c#')).toBe(notePc('C#'));
    expect(tryNotePc('DB')).toBe(notePc('Db'));
    expect(tryNotePc('B#')).toBe(0);
    expect(tryNotePc('E#')).toBe(5);
    expect(tryNotePc('Fb')).toBe(4);
    expect(tryNotePc('Cb')).toBe(11);
    expect(tryNotePc('H')).toBeUndefined();
    expect(tryNotePc('')).toBeUndefined();
    expect(() => notePc('H')).toThrow('Unknown note: H');
  });

  it('uses canonical CHORD_TYPES intervals including 4-note dim7 and enharmonic roots', () => {
    expect(parseChordSymbolToMidi('C:dim7')).toEqual(
      CHORD_TYPES.DIM7.intervals.map((iv) => 48 + iv),
    );
    expect(parseChordSymbolToMidi('C:dim')).toEqual(
      CHORD_TYPES.DIM.intervals.map((iv) => 48 + iv),
    );
    expect(parseChordSymbolToMidi('Cb:maj')).toEqual([59, 63, 66]);
    expect(parseChordSymbolToMidi('Fb:maj')).toEqual([52, 56, 59]);
  });

  it('resolves enharmonic keys in parseContractPromptOffline via shared tryNotePc', () => {
    expect(parseContractPromptOffline('pad in Cb minor').parameters.key).toEqual({
      tonic: 'B',
      mode: 'minor',
    });
    expect(parseContractPromptOffline('bright lead in E# major').parameters.key).toEqual({
      tonic: 'F',
      mode: 'major',
    });
  });
});
