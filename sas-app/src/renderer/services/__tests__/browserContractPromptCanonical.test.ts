import { describe, it, expect } from '@jest/globals';
import {
  parseContractPromptOffline,
  toCanonicalChordSymbol,
} from '../browserContractPrompt';

describe('parseContractPromptOffline canonical root:quality chord format', () => {
  it('emits canonical root:quality chords for minor and major keys', () => {
    const cMinor = parseContractPromptOffline('dark techno 4 bars in C minor');
    expect(cMinor.chords.slice(0, 4)).toEqual(['C:min', 'C:min', 'C:min', 'C:min']);
    expect(cMinor.chords.slice(4, 8)).toEqual(['Ab:maj', 'Ab:maj', 'Ab:maj', 'Ab:maj']);
    expect(cMinor.chords.slice(8, 12)).toEqual(['Eb:maj', 'Eb:maj', 'Eb:maj', 'Eb:maj']);
    expect(cMinor.chords.slice(12, 16)).toEqual(['Bb:maj', 'Bb:maj', 'Bb:maj', 'Bb:maj']);
    expect(cMinor.chords.every((c) => c.includes(':'))).toBe(true);

    const dMajor = parseContractPromptOffline('bright pop 4 bars in D major');
    expect(dMajor.chords.slice(0, 4)).toEqual(['D:maj', 'D:maj', 'D:maj', 'D:maj']);
    expect(dMajor.chords.slice(4, 8)).toEqual(['A:maj', 'A:maj', 'A:maj', 'A:maj']);
    expect(dMajor.chords.slice(8, 12)).toEqual(['B:min', 'B:min', 'B:min', 'B:min']);
    expect(dMajor.chords.slice(12, 16)).toEqual(['G:maj', 'G:maj', 'G:maj', 'G:maj']);
    expect(dMajor.chords.every((c) => c.includes(':'))).toBe(true);
  });

  it('handles sharp and flat keys cleanly', () => {
    const fSharpMin = parseContractPromptOffline('dubstep 2 bars in F# minor');
    expect(fSharpMin.chords.slice(0, 4)).toEqual(['F#:min', 'F#:min', 'F#:min', 'F#:min']);
    expect(fSharpMin.chords.slice(4, 8)).toEqual(['D:maj', 'D:maj', 'D:maj', 'D:maj']);

    const bbMaj = parseContractPromptOffline('lofi 2 bars in Bb major');
    expect(bbMaj.chords.slice(0, 4)).toEqual(['Bb:maj', 'Bb:maj', 'Bb:maj', 'Bb:maj']);
    expect(bbMaj.chords.slice(4, 8)).toEqual(['F:maj', 'F:maj', 'F:maj', 'F:maj']);
  });

  it('normalizes shorthand minor, major, flat/sharp, and 7th chords via toCanonicalChordSymbol', () => {
    expect(toCanonicalChordSymbol('Cm')).toBe('C:min');
    expect(toCanonicalChordSymbol('Bbm')).toBe('Bb:min');
    expect(toCanonicalChordSymbol('F#m')).toBe('F#:min');
    expect(toCanonicalChordSymbol('C')).toBe('C:maj');
    expect(toCanonicalChordSymbol('F')).toBe('F:maj');
    expect(toCanonicalChordSymbol('G7')).toBe('G:7');
    expect(toCanonicalChordSymbol('Dm7')).toBe('D:min7');
    expect(toCanonicalChordSymbol('Fmaj7')).toBe('F:maj7');
    expect(toCanonicalChordSymbol('A:min')).toBe('A:min');
  });
});
