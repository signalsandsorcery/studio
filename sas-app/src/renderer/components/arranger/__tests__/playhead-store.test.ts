/**
 * The arrangement playhead store (S-061): beats from engine-reported seconds,
 * extrapolated per animation frame while playing, re-anchored by every report,
 * frozen on stop; tempo changes keep the position continuous. Fake clock.
 */
import { createPlayheadStore, type PlayheadClock } from '../playhead-store';
import { dbToLevel, levelsByTrack } from '../useArrangementEditor';

function fakeClock(): PlayheadClock & { advance(ms: number): void; frames: Array<() => void> } {
  let t = 0;
  const frames: Array<() => void> = [];
  return {
    now: () => t,
    requestFrame: (cb: () => void): number => frames.push(cb),
    cancelFrame: (handle: number): void => {
      frames[handle - 1] = (): void => undefined;
    },
    advance(ms: number): void {
      t += ms;
      const due = frames.splice(0);
      for (const f of due) f();
    },
    frames,
  };
}

it('reports seconds as beats at the tempo; stopped = no motion', () => {
  const clock = fakeClock();
  const store = createPlayheadStore(120, clock);
  store.report(3); // 3 s at 120 BPM = 6 beats
  expect(store.get()).toBe(6);
  clock.advance(1000);
  expect(store.get()).toBe(6);
});

it('extrapolates while playing (one frame loop), re-anchors on reports, freezes on stop', () => {
  const clock = fakeClock();
  const store = createPlayheadStore(120, clock);
  const seen: number[] = [];
  const off = store.subscribe((b) => seen.push(b));
  store.setPlaying(true);
  clock.advance(500); // +0.5 s → +1 beat
  expect(store.get()).toBeCloseTo(1, 6);
  expect(seen.at(-1)).toBeCloseTo(1, 6);
  store.report(10); // the engine says 10 s → 20 beats
  expect(store.get()).toBe(20);
  clock.advance(250);
  expect(store.get()).toBeCloseTo(20.5, 6);
  store.setPlaying(false);
  clock.advance(1000);
  expect(store.get()).toBeCloseTo(20.5, 6);
  expect(clock.frames).toHaveLength(0); // the loop stopped
  off();
});

it('a tempo change keeps the position continuous in seconds', () => {
  const clock = fakeClock();
  const store = createPlayheadStore(120, clock);
  store.report(4); // 8 beats at 120
  store.setBpm(60);
  expect(store.get()).toBe(4); // 4 s at 60 BPM
});

it('meters: dBFS → 0..1 above a −60 floor; engine track keys map to track ids', () => {
  expect(dbToLevel(-60)).toBe(0);
  expect(dbToLevel(0)).toBe(1);
  expect(dbToLevel(-30)).toBe(0.5);
  expect(dbToLevel(undefined)).toBe(0);
  expect(
    levelsByTrack({
      master: { leftDb: 0, rightDb: 0 },
      tracks: { 'scene-a|kick': { peakDb: -30, clipped: false }, 'scene-b|lead': { peakDb: -90, clipped: false, leftDb: -12, rightDb: -24 } },
      buses: {},
    })
  ).toEqual({ kick: 0.5, lead: 0.8 });
});
