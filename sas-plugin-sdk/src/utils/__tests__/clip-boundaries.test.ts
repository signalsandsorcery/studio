import { clampNotesWithBoundary, splitClipBoundaries } from '../clip-boundaries';
import type { PluginMidiNote } from '../../types/plugin-sdk.types';

const note = (
  pitch: number,
  startBeat: number,
  durationBeats: number,
  velocity = 100,
): PluginMidiNote => ({ pitch, startBeat, durationBeats, velocity });

describe('clip-boundaries (SAS-078)', () => {
  it('partitions empty input cleanly', () => {
    expect(splitClipBoundaries([], 4)).toEqual({
      preEntry: [],
      body: [],
      postExitTail: [],
    });
    expect(clampNotesWithBoundary([], 4)).toEqual([]);
  });

  it('splits pre-entry pickups, body notes, and post-exit tails', () => {
    const pickup = note(60, -0.5, 0.5);
    const downbeat = note(64, 0, 1);
    const ringing = note(67, 3.5, 1.5);
    const tail = note(72, 4, 0.75);

    const parts = splitClipBoundaries([pickup, downbeat, ringing, tail], 4);
    expect(parts.preEntry).toEqual([pickup]);
    expect(parts.body).toEqual([downbeat, ringing]);
    expect(parts.postExitTail).toEqual([tail]);
  });

  it('treats negative or NaN loopBeats as 0', () => {
    const n1 = note(60, -1, 0.5);
    const n2 = note(62, 0, 1);
    expect(splitClipBoundaries([n1, n2], -4)).toEqual({
      preEntry: [n1],
      body: [],
      postExitTail: [n2],
    });
    expect(splitClipBoundaries([n1, n2], Number.NaN)).toEqual({
      preEntry: [n1],
      body: [],
      postExitTail: [n2],
    });
  });

  it('defaults to rectangular [0, loopBeats] clamping when window is omitted', () => {
    const notes = [
      note(60, -0.5, 0.5),
      note(62, 0, 1),
      note(64, 3.5, 1.5),
      note(67, 4, 0.5),
      note(69, 1, 0),
    ];
    expect(clampNotesWithBoundary(notes, 4)).toEqual([
      note(62, 0, 1),
      note(64, 3.5, 0.5),
    ]);
  });

  it('preserves pickups and ringing tails within the configured boundary window', () => {
    const notes = [
      note(55, -2.0, 0.5), // outside preEntry window
      note(60, -1.0, 1.25), // inside preEntry window
      note(64, 0, 1),
      note(67, 3.5, 2.5), // tail clipped at 4 + 1.5 = 5.5
      note(72, 4.5, 0.75), // post-exit note kept intact
      note(76, 5.5, 0.5), // starts at maxEnd -> dropped
    ];
    expect(
      clampNotesWithBoundary(notes, 4, {
        preEntryBeats: 1,
        postExitTailBeats: 1.5,
        boundaryRole: 'entry',
      }),
    ).toEqual([
      note(60, -1.0, 1.25),
      note(64, 0, 1),
      note(67, 3.5, 2.0),
      note(72, 4.5, 0.75),
    ]);
  });

  it('sanitizes negative or non-finite window bounds to 0', () => {
    const notes = [note(60, -0.5, 0.5), note(64, 3.5, 1.5)];
    expect(
      clampNotesWithBoundary(notes, 4, {
        preEntryBeats: -2,
        postExitTailBeats: Number.NaN,
      }),
    ).toEqual([note(64, 3.5, 0.5)]);
  });
});
