import { describe, expect, it } from '@jest/globals';
import {
  compareKeys,
  normalizeAccidentals,
  normalizeMode,
  parseKeyText,
  pitchClassOf,
} from '../key-compare';
import {
  parseContractPromptOffline,
  toCanonicalChordSymbol,
} from '../../../renderer/services/browserContractPrompt';

describe('key-compare (shared Web + Electron key/mode/accidental helpers)', () => {
  it('normalizes Unicode accidentals globally and matches enharmonic pitch classes', () => {
    expect(normalizeAccidentals('F♯m7 / B♭maj7')).toBe('F#m7 / Bbmaj7');
    expect(pitchClassOf('F♯')).toBe(pitchClassOf('Gb'));
    expect(pitchClassOf('B♭')).toBe(pitchClassOf('A#'));
    expect(pitchClassOf('Cb')).toBe(11);
    expect(pitchClassOf('Z')).toBeNull();
  });

  it('normalizes mode names identically for Electron and Web callers', () => {
    expect(normalizeMode('maj')).toBe('major');
    expect(normalizeMode('Major')).toBe('major');
    expect(normalizeMode('ionian')).toBe('major');
    expect(normalizeMode('min')).toBe('minor');
    expect(normalizeMode('minor')).toBe('minor');
    expect(normalizeMode('aeolian')).toBe('minor');
    expect(normalizeMode(null)).toBeNull();
  });

  it('compares and parses keys accurately', () => {
    expect(compareKeys('Db', 'minor', 'C#', 'min')).toBe(true);
    expect(compareKeys('C', 'major', 'C', 'minor')).toBe(false);
    expect(compareKeys('F', null, 'F', 'minor')).toBe(true);
    expect(compareKeys(null, 'minor', 'F', 'minor')).toBeNull();
    expect(parseKeyText('F♯ min')).toEqual({ tonic: 'F♯', mode: 'min' });
    expect(parseKeyText('C#m')).toEqual({ tonic: 'C#', mode: 'minor' });
  });

  it('reuses shared normalizeAccidentals and normalizeMode in browserContractPrompt', () => {
    expect(toCanonicalChordSymbol('F♯m7')).toBe('F#:min7');
    expect(toCanonicalChordSymbol('B♭maj7')).toBe('Bb:maj7');
    expect(parseContractPromptOffline('pad in B♭ maj').parameters.key).toEqual({
      tonic: 'Bb',
      mode: 'major',
    });
    expect(parseContractPromptOffline('lead in C♯ min').parameters.key).toEqual({
      tonic: 'C#',
      mode: 'minor',
    });
  });
});
