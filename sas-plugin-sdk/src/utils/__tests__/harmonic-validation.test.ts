import {
  parseChordPitchClasses,
  parseKeyScalePitchClasses,
  snapOutOfScaleNotes,
  validateNotesAgainstHarmony,
} from '../harmonic-validation';
import type { PluginMidiNote } from '../../types/plugin-sdk.types';

const note = (pitch: number, startBeat: number, durationBeats = 1): PluginMidiNote => ({
  pitch,
  startBeat,
  durationBeats,
  velocity: 100,
});

describe('harmonic-validation (SAS-047)', () => {
  it('parses chord symbols including colon qualities, add9/9th, and slash bass', () => {
    expect(parseChordPitchClasses('Am7')).toEqual([0, 4, 7, 9]);
    expect(parseChordPitchClasses('A:min7')).toEqual([0, 4, 7, 9]);
    expect(parseChordPitchClasses('C9')).toEqual([0, 2, 4, 7, 10]); // preserves 3rd (E=4) + b7 (Bb=10)
    expect(parseChordPitchClasses('Cadd9')).toEqual([0, 2, 4, 7]); // preserves 3rd (E=4), no 7th
    expect(parseChordPitchClasses('C/E')).toEqual([0, 4, 7]);
    expect(parseChordPitchClasses('G/B')).toEqual([2, 7, 11]);
    expect(parseChordPitchClasses('F/A')).toEqual([0, 5, 9]);
    expect(parseChordPitchClasses('D/C')).toEqual([0, 2, 6, 9]);
    expect(parseChordPitchClasses('F#dim')).toEqual([0, 6, 9]);
    expect(parseChordPitchClasses('G7sus4')).toEqual([0, 2, 5, 7]);
    expect(parseChordPitchClasses('???')).toBeNull();
  });

  it('parses common key and mode strings', () => {
    expect(parseKeyScalePitchClasses('C major')).toEqual([0, 2, 4, 5, 7, 9, 11]);
    expect(parseKeyScalePitchClasses('A minor')).toEqual([0, 2, 4, 5, 7, 9, 11]);
    expect(parseKeyScalePitchClasses('Em')).toEqual([0, 2, 4, 6, 7, 9, 11]);
    expect(parseKeyScalePitchClasses('F# dorian')).toEqual([1, 3, 4, 6, 8, 9, 11]);
    expect(parseKeyScalePitchClasses('Eb harmonic minor')).toEqual([2, 3, 5, 6, 8, 10, 11]);
    expect(parseKeyScalePitchClasses('not a key')).toBeNull();
  });

  it('validates per-bar chord changes and custom beatsPerBar (e.g. 3/4 or 6/8)', () => {
    const notes = [
      note(60, 0), // bar 0 (C): C4 -> chord tone
      note(61, 1), // bar 0 (C): C#4 -> out of scale
      note(65, 3), // bar 1 in 3/4 (F): F4 -> chord tone
    ];
    const report = validateNotesAgainstHarmony(notes, {
      chords: ['C', 'F'],
      key: 'C major',
      beatsPerBar: 3,
    });
    expect(report.totalNotes).toBe(3);
    expect(report.chordToneCount).toBe(2);
    expect(report.inScaleCount).toBe(2);
    expect(report.outOfScaleCount).toBe(1);
    expect(report.violations[0]).toMatchObject({
      index: 1,
      pitch: 61,
      barIndex: 0,
      activeChord: 'C',
    });
  });

  it('snaps only out-of-scale notes and clamps within MIDI [0, 127]', () => {
    const notes = [note(60, 0), note(61, 0.5), note(127, 1)];
    const snapped = snapOutOfScaleNotes(notes, { key: 'C major' });
    expect(snapped[0].pitch).toBe(60); // untouched
    expect([60, 62]).toContain(snapped[1].pitch); // snapped to C4 or D4
    expect(snapped[2].pitch).toBeLessThanOrEqual(127);
    expect(snapped[2].pitch).toBeGreaterThanOrEqual(0);
  });

  it('reports zero violations for empty notes or unparseable context', () => {
    expect(validateNotesAgainstHarmony([], { key: 'C major' })).toEqual({
      totalNotes: 0,
      chordToneCount: 0,
      inScaleCount: 0,
      outOfScaleCount: 0,
      chordToneRatio: 1,
      inScaleRatio: 1,
      violations: [],
    });
    const notes = [note(61, 0)];
    expect(validateNotesAgainstHarmony(notes, { key: 'invalid', chords: ['invalid'] }).outOfScaleCount).toBe(0);
  });
});
