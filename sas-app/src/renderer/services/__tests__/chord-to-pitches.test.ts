import { chordSymbolToMidi, midiToPlaybackRate } from '../chord-to-pitches';

describe('chordSymbolToMidi', () => {
  it('converts a colon-delimited major triad', () => {
    expect(chordSymbolToMidi('C:maj')).toEqual([60, 64, 67]);
  });

  it('converts colon-delimited seventh chords', () => {
    expect(chordSymbolToMidi('C:maj7')).toEqual([60, 64, 67, 71]);
    expect(chordSymbolToMidi('A:m7')).toEqual([69, 72, 76, 79]);
    expect(chordSymbolToMidi('G:7')).toEqual([67, 71, 74, 77]);
  });

  it('accepts colloquial chord symbols without colon', () => {
    expect(chordSymbolToMidi('Cmaj7')).toEqual([60, 64, 67, 71]);
    expect(chordSymbolToMidi('Am')).toEqual([69, 72, 76]);
    expect(chordSymbolToMidi('F')).toEqual([65, 69, 72]);
  });

  it('handles sharps and flats in both formats', () => {
    expect(chordSymbolToMidi('F#:maj')).toEqual([66, 70, 73]);
    expect(chordSymbolToMidi('Bb:min')).toEqual([70, 73, 77]);
    expect(chordSymbolToMidi('Ebmaj7')).toEqual([63, 67, 70, 74]);
  });

  it('respects the voicingOctave parameter', () => {
    expect(chordSymbolToMidi('C:maj', 3)).toEqual([48, 52, 55]);
    expect(chordSymbolToMidi('C:maj', 5)).toEqual([72, 76, 79]);
  });

  it('falls back to a C major triad for an unknown root', () => {
    expect(chordSymbolToMidi('Xyz:maj')).toEqual([60, 64, 67]);
  });

  it('falls back to maj intervals for an unknown quality', () => {
    expect(chordSymbolToMidi('C:bogus')).toEqual([60, 64, 67]);
  });

  it('handles minor-ninth aliases', () => {
    expect(chordSymbolToMidi('A:m9')).toEqual(chordSymbolToMidi('A:min9'));
  });

  it('handles extended chords spanning past the octave', () => {
    // 9 contains a 14-semitone interval (major 9th)
    expect(chordSymbolToMidi('C:9')).toEqual([60, 64, 67, 70, 74]);
  });

  it('returns a triad for a suspended chord', () => {
    expect(chordSymbolToMidi('D:sus4')).toEqual([62, 67, 69]);
    expect(chordSymbolToMidi('E:sus2')).toEqual([64, 66, 71]);
  });
});

describe('midiToPlaybackRate', () => {
  it('returns 1 at the reference pitch', () => {
    expect(midiToPlaybackRate(60, 60)).toBe(1);
  });

  it('doubles per octave up', () => {
    expect(midiToPlaybackRate(72, 60)).toBeCloseTo(2, 10);
  });

  it('halves per octave down', () => {
    expect(midiToPlaybackRate(48, 60)).toBeCloseTo(0.5, 10);
  });

  it('uses C4 (60) as the default reference', () => {
    expect(midiToPlaybackRate(60)).toBe(1);
  });
});
