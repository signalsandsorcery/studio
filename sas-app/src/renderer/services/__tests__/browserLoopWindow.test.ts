import { windowBuffer } from '../browserFreezePlayback';
import { clipLength, shownBeat, windowNotes } from '../browserLoopWindow';

const note = (startBeat: number, durationBeats = 1, pitch = 60) => ({ pitch, velocity: 1, startBeat, durationBeats });
const starts = (notes: Array<{ startBeat: number }>) => notes.map((n) => n.startBeat);

describe('loop markers', () => {
  it('keep the notes between them, counted from the first marker', () => {
    const notes = [note(0), note(4), note(5.5), note(8)];
    expect(starts(windowNotes(notes, 16, { startBeat: 4, beats: 4 }))).toEqual([0, 1.5]);
  });

  it('end a note at the last marker, and leave out one that began before the first', () => {
    const [held, ...rest] = windowNotes([note(3, 4), note(7, 4)], 16, { startBeat: 4, beats: 4 });
    expect(held).toMatchObject({ startBeat: 3, durationBeats: 1 });
    expect(rest).toEqual([]);
  });

  it('hear a clip shorter than the scene as often as it comes round', () => {
    expect(starts(windowNotes([note(0), note(3)], 4, { startBeat: 4, beats: 12 }))).toEqual([0, 3, 4, 7, 8, 11]);
    // A clip of three bars under markers from bar 3 to bar 5: its last bar, then its first.
    expect(starts(windowNotes([note(0), note(9)], 12, { startBeat: 8, beats: 8 }))).toEqual([1, 4]);
  });

  it('take a clip without a length as whole bars', () => {
    expect(clipLength([note(0), note(4, 1)], 0, 4)).toBe(8);
    expect(clipLength([note(0)], undefined, 3)).toBe(3);
    expect(clipLength([note(0)], 16, 4)).toBe(16);
  });

  it('show the playhead between them, however long it plays', () => {
    const window = { startBeat: 8, beats: 4 };
    expect([0, 3.5, 4, 41].map((beat) => shownBeat(beat, window))).toEqual([8, 11.5, 8, 9]);
    expect(shownBeat(41, null)).toBe(41);
  });

  it('cut a frozen track to the same bars, coming round again when it is shorter than the scene', () => {
    const buffer = (length: number, fill: (i: number) => number) => {
      const data = Float32Array.from({ length }, (_, i) => fill(i));
      return { numberOfChannels: 1, length, sampleRate: 4, getChannelData: () => data } as unknown as AudioBuffer;
    };
    const ctx = { createBuffer: (_channels: number, length: number) => buffer(length, () => -1) } as unknown as BaseAudioContext;
    // 60 BPM at four frames a second: one beat is four frames. A stem of eight frames, heard from beat 1 for two beats.
    const cut = windowBuffer(ctx, buffer(8, (i) => i), { startBeat: 1, beats: 2 }, 60);
    expect(Array.from(cut.getChannelData(0))).toEqual([4, 5, 6, 7, 0, 1, 2, 3]);
  });
});
