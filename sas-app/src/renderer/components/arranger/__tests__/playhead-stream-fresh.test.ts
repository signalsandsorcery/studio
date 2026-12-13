/**
 * S-228 (D-095): the periodic engine-position read is skipped while the level stream itself agrees —
 * an event at or ahead of the playhead arrived < 0.75 s ago. An event BEHIND the playhead never counts
 * (that is exactly the case the read decides). Play start and a stalled renderer still read at once.
 * Fake clock + reads.
 */
import {
  PLAYHEAD_ANCHOR_QUIET_MS,
  PLAYHEAD_RESYNC_MS,
  PLAYHEAD_STREAM_FRESH_MS,
  createPlayheadStore,
  type PlayheadClock,
} from '../playhead-store';

interface FakeClock extends PlayheadClock {
  advance(ms: number): void;
}

function fakeClock(): FakeClock {
  let t = 0;
  let frames: Array<() => void> = [];
  let timers: Array<{ at: number; cb: () => void; id: number }> = [];
  let ids = 0;
  return {
    now: () => t,
    requestFrame: (cb: () => void): number => frames.push(cb),
    cancelFrame: (): void => {
      frames = [];
    },
    setTimer: (cb: () => void, ms: number): number => {
      ids += 1;
      timers.push({ at: t + ms, cb, id: ids });
      return ids;
    },
    clearTimer: (id: number): void => {
      timers = timers.filter((x) => x.id !== id);
    },
    advance(ms: number): void {
      t += ms;
      const due = timers.filter((x) => x.at <= t);
      timers = timers.filter((x) => x.at > t);
      for (const x of due) x.cb();
      const f = frames;
      frames = [];
      for (const cb of f) cb();
    },
  };
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

/** Reads answer at once with the engine's position (`at()`). */
function engine(at: () => number): { read: () => Promise<{ positionSeconds: number; playing: boolean }>; calls: number } {
  const state = {
    calls: 0,
    read: async (): Promise<{ positionSeconds: number; playing: boolean }> => {
      state.calls += 1;
      return { positionSeconds: at(), playing: true };
    },
  };
  return state;
}

/** Play from 0 at t = PLAYHEAD_ANCHOR_QUIET_MS; returns the audio's position now. */
async function startPlaying(clock: FakeClock, store: ReturnType<typeof createPlayheadStore>): Promise<void> {
  clock.advance(PLAYHEAD_ANCHOR_QUIET_MS);
  store.setPlaying(true); // reads once: where the engine really starts
  await flush();
}

describe('S-228: the periodic read rests while the stream agrees', () => {
  it('a stream at the playhead (~10 Hz): no periodic reads; the stream stops: reads resume within two periods', async () => {
    expect(PLAYHEAD_STREAM_FRESH_MS).toBe(750);
    const clock = fakeClock();
    let audio = 0;
    const e = engine(() => audio);
    const store = createPlayheadStore(120, clock, e.read);
    await startPlaying(clock, store);
    expect(e.calls).toBe(1);
    for (let i = 0; i < 40; i++) {
      clock.advance(100);
      audio += 0.1;
      store.observe(audio);
      await flush();
    }
    expect(e.calls).toBe(1); // 4 s of playback: ~5 periodic reads skipped
    for (let i = 0; i < 16; i++) {
      clock.advance(100);
      audio += 0.1;
      await flush();
    }
    expect(e.calls).toBeGreaterThanOrEqual(2); // silent stream: the engine is read again
    store.dispose();
  });

  it('events BEHIND the playhead (late, under load) never count: the periodic read runs', async () => {
    const clock = fakeClock();
    let audio = 0;
    const e = engine(() => audio);
    const store = createPlayheadStore(120, clock, e.read);
    await startPlaying(clock, store);
    for (let i = 0; i < 20; i++) {
      clock.advance(100);
      audio += 0.1;
      store.observe(audio - 0.3); // 300 ms late
      await flush();
    }
    expect(e.calls).toBeGreaterThanOrEqual(3); // ~every 0.75 s, as before
    store.dispose();
  });

  it('a seek forgets the stream: the next period reads again', async () => {
    const clock = fakeClock();
    let audio = 0;
    const e = engine(() => audio);
    const store = createPlayheadStore(120, clock, e.read);
    await startPlaying(clock, store);
    clock.advance(100);
    audio = 0.1;
    store.observe(audio);
    store.report(5); // a seek
    audio = 5;
    clock.advance(PLAYHEAD_RESYNC_MS);
    await flush();
    expect(e.calls).toBe(2);
    store.dispose();
  });

  it('a stalled renderer still reads at once, even with a fresh stream', async () => {
    const clock = fakeClock();
    let audio = 0;
    const e = engine(() => audio);
    const store = createPlayheadStore(120, clock, e.read);
    const off = store.subscribe(() => undefined); // frames run while someone paints
    await startPlaying(clock, store);
    clock.advance(16);
    audio = 0.016;
    store.observe(audio);
    clock.advance(400); // a 400 ms frame gap
    audio += 0.4;
    await flush();
    expect(e.calls).toBe(2);
    off();
    store.dispose();
  });
});
