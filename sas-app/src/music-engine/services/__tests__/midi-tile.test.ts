import { tileMidiNotes, type ImportMidiNote } from '../midi-tile';

function note(startTime: number, pitch = 60): ImportMidiNote {
  return { pitch, startTime, duration: 1, velocity: 100, channel: 0 };
}

describe('tileMidiNotes', () => {
  it('doubles a 2-bar pattern into a 4-bar loop, offsetting the repeat by 8 beats', () => {
    const src = [note(0), note(2), note(4), note(6)]; // 2 bars = 8 beats
    const tiled = tileMidiNotes(src, 2, 4);
    expect(tiled).toHaveLength(8);
    // First copy unchanged.
    expect(tiled.slice(0, 4).map(n => n.startTime)).toEqual([0, 2, 4, 6]);
    // Second copy shifted by one source length (2 bars * 4 beats = 8).
    expect(tiled.slice(4).map(n => n.startTime)).toEqual([8, 10, 12, 14]);
  });

  it('quadruples a 2-bar pattern into an 8-bar loop', () => {
    const src = [note(0), note(4)];
    const tiled = tileMidiNotes(src, 2, 8);
    expect(tiled).toHaveLength(8);
    expect(tiled.map(n => n.startTime)).toEqual([0, 4, 8, 12, 16, 20, 24, 28]);
  });

  it('preserves pitch/velocity/duration on every repeat', () => {
    const src: ImportMidiNote[] = [{ pitch: 48, startTime: 0, duration: 2, velocity: 77, channel: 1 }];
    const tiled = tileMidiNotes(src, 4, 8);
    expect(tiled).toHaveLength(2);
    for (const n of tiled) {
      expect(n.pitch).toBe(48);
      expect(n.duration).toBe(2);
      expect(n.velocity).toBe(77);
      expect(n.channel).toBe(1);
    }
  });

  it('returns an identity copy when lengths are equal', () => {
    const src = [note(0), note(2)];
    const out = tileMidiNotes(src, 4, 4);
    expect(out).toEqual(src);
    expect(out).not.toBe(src); // new array, not mutated input
  });

  it('returns an identity copy when destination is shorter (gate rejects this case upstream)', () => {
    const src = [note(0), note(2)];
    expect(tileMidiNotes(src, 8, 4)).toEqual(src);
  });

  it('does not mutate the input notes', () => {
    const src = [note(0)];
    tileMidiNotes(src, 2, 4);
    expect(src[0].startTime).toBe(0);
  });

  it('handles an empty pattern', () => {
    expect(tileMidiNotes([], 2, 4)).toEqual([]);
  });

  it('guards against a zero or non-finite source length', () => {
    const src = [note(0)];
    expect(tileMidiNotes(src, 0, 4)).toEqual(src);
    expect(tileMidiNotes(src, Number.NaN, 4)).toEqual(src);
  });
});
