import type { Key } from '../models/LoopProject';
import { chordPickerChoices, isSameChord } from '../chord-picker-choices';
import { parseChordString } from '../song-schema';

const choices = (tonic: string, mode: Key['mode']): string => chordPickerChoices({ tonic, mode } as Key).join(' ');

describe('the chords the picker offers', () => {
  it.each<[string, Key['mode'], string]>([
    ['C', 'major', 'C:maj D:min E:min F:maj G:maj A:min B:dim'],
    ['A', 'minor', 'A:min B:dim C:maj D:min E:min E:maj F:maj G:maj'],
    ['C', 'minor', 'C:min D:dim Eb:maj F:min G:min G:maj Ab:maj Bb:maj'],
    ['F#', 'minor', 'F#:min G#:dim A:maj B:min C#:min C#:maj D:maj E:maj'],
    ['D', 'aeolian', 'D:min E:dim F:maj G:min A:min A:maj Bb:maj C:maj'],
    ['D', 'dorian', 'D:min E:min F:maj G:maj A:min B:dim C:maj'],
    ['E', 'phrygian', 'E:min F:maj G:maj A:min B:dim C:maj D:min'],
    ['F', 'lydian', 'F:maj G:maj A:min B:dim C:maj D:min E:min'],
    ['G', 'mixolydian', 'G:maj A:min B:dim C:maj D:min E:min F:maj'],
    ['B', 'locrian', 'B:dim C:maj D:min E:min F:maj G:maj A:min'],
    ['C', 'blues', 'C:maj D:min E:min F:maj G:maj A:min B:dim'],
  ])('%s %s', (tonic, mode, want) => expect(choices(tonic, mode)).toBe(want));

  it('offers each chord once, and only chords the app can read, in every key', () => {
    for (const tonic of ['C', 'C#', 'Db', 'D', 'D#', 'Eb', 'E', 'F', 'F#', 'Gb', 'G', 'G#', 'Ab', 'A', 'A#', 'Bb', 'B']) {
      for (const mode of ['major', 'minor', 'dorian', 'phrygian', 'lydian', 'mixolydian', 'aeolian', 'locrian'] as const) {
        const list = chordPickerChoices({ tonic, mode } as Key);
        expect(new Set(list).size).toBe(mode === 'minor' || mode === 'aeolian' ? 8 : 7);
        for (const chord of list) expect(() => parseChordString(chord)).not.toThrow();
        expect(parseChordString(list[0]).root).toBe(tonic);
      }
    }
  });

  it('knows a chord by its notes, not by how its root is spelled', () => {
    expect(isSameChord('Eb:maj', 'D#:maj')).toBe(true);
    expect(isSameChord('Eb:maj', 'D#:min')).toBe(false);
    expect(isSameChord('Eb:maj', 'E:maj')).toBe(false);
    expect(isSameChord('', 'N')).toBe(false);
  });
});
