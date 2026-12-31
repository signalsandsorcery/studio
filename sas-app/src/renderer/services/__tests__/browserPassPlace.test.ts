/** Where a pass of the loop begins, in time and in the scene, when loop markers are set or moved while it plays. */
import { afterEach, expect, it, jest } from '@jest/globals';
import * as control from '../browserGrimoireControl';
import { BrowserAudioEngine } from '../browserAudioEngine';

interface Inside {
  ctx: { currentTime: number; sampleRate: number };
  tellWraps(): void;
  moveMarkers(window: { startBeat: number; beats: number } | null): void;
}

afterEach(() => { jest.restoreAllMocks(); });

it('a pass begins at the first marker of its own moment, though the markers are moved right after', () => {
  jest.spyOn(control, 'usesGrimoire').mockReturnValue(true);
  jest.spyOn(control, 'beatAt').mockImplementation((anchor, rate, frame) => anchor.beat + ((frame - anchor.frame) / rate) * (anchor.bpm / 60));
  const engine = new BrowserAudioEngine();
  const inside = engine as unknown as Inside;
  // Four bars at 120 bpm that began at 1 s, with markers around the third bar: a pass is two seconds.
  Object.assign(engine, { ctx: { currentTime: 1, sampleRate: 48000 }, playing: true, bpm: 120, sceneBars: 4, beatsPerBar: 4, anchor: { frame: 48000, beat: 0, bpm: 120 } });
  inside.moveMarkers({ startBeat: 8, beats: 4 });
  const wraps: number[] = [];
  engine.onLoopWrapped(({ at }) => { wraps.push(at); });
  const at = (seconds: number): void => { inside.ctx.currentTime = seconds; };
  at(1.5);
  inside.tellWraps();
  expect(engine.pass()).toEqual({ at: 1, from: 4 });
  // The wrap at 3 s is not told yet when the markers move to the second bar.
  at(3.02);
  inside.moveMarkers({ startBeat: 4, beats: 4 });
  expect(wraps).toEqual([3]);
  expect(engine.pass(wraps[0])).toEqual({ at: 3, from: 4 });
  at(5.02);
  inside.tellWraps();
  expect(engine.pass(wraps[1])).toEqual({ at: 5, from: 2 });
  // Taken off: a pass is the whole scene.
  inside.moveMarkers(null);
  at(9.02);
  inside.tellWraps();
  expect(engine.pass(wraps[2])).toEqual({ at: 9, from: 0 });
  // An older wrap keeps its place.
  expect(engine.pass(wraps[0])).toEqual({ at: 3, from: 4 });
  Object.assign(engine, { playing: false });
  expect(engine.pass()).toBeNull();
});
