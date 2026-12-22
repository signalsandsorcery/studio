import { asReadMidiResult } from '../read-midi-result';

const note = { pitch: 60, startBeat: 0, durationBeats: 1, velocity: 100 };

describe('asReadMidiResult', () => {
  it('leaves an answer that has clips as it is', () => {
    const answer = { clips: [{ startTime: 0, endTime: 8, notes: [note] }] };
    expect(asReadMidiResult(answer)).toBe(answer);
  });

  it('reads the browser store\u2019s { notes } as one clip, so a panel finds the notes', () => {
    expect(asReadMidiResult({ notes: [note] }).clips[0]?.notes).toEqual([note]);
  });

  it('gives a track without notes no clip', () => {
    expect(asReadMidiResult({ notes: [] })).toEqual({ clips: [] });
    expect(asReadMidiResult(null)).toEqual({ clips: [] });
    expect(asReadMidiResult(undefined)).toEqual({ clips: [] });
  });
});
