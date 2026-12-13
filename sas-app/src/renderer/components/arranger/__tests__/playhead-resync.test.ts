/**
 * S-217 (D-092): the arranger playhead keeps in step with the audio under load. The level stream
 * is advisory (late events behind the playhead are ignored), a single-flight read of the engine's
 * real position re-anchors it every ~0.75 s while playing (half its round trip added; replies older
 * than a seek dropped), errors over 50 ms snap and smaller ones glide, the extrapolation wraps at the
 * ruler loop like the engine, and a stalled renderer resyncs on its next frame. Fake clock + reads.
 */
import {
  PLAYHEAD_ANCHOR_QUIET_MS,
  PLAYHEAD_GLIDE_MS,
  PLAYHEAD_RESYNC_MS,
  createPlayheadStore,
  type PlayheadClock,
} from '../playhead-store';

interface FakeClock extends PlayheadClock {
  advance(ms: number): void;
  t(): number;
}

/** Frames fire on advance; timers fire when due. */
function fakeClock(): FakeClock {
  let t = 0;
  let frames: Array<() => void> = [];
  let timers: Array<{ at: number; cb: () => void; id: number }> = [];
  let ids = 0;
  return {
    now: () => t,
    t: () => t,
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

/** A controllable engine read: answer later, with a round trip. */
function engineRead(clock: FakeClock): {
  read: () => Promise<{ positionSeconds: number; playing: boolean } | null>;
  calls: number;
  answer(pos: { positionSeconds: number; playing: boolean } | null, afterMs?: number): Promise<void>;
} {
  let resolve: ((v: { positionSeconds: number; playing: boolean } | null) => void) | null = null;
  const state = {
    calls: 0,
    read: (): Promise<{ positionSeconds: number; playing: boolean } | null> => {
      state.calls += 1;
      return new Promise((r) => {
        resolve = r;
      });
    },
    async answer(pos: { positionSeconds: number; playing: boolean } | null, afterMs = 0): Promise<void> {
      clock.advance(afterMs);
      const r = resolve;
      resolve = null;
      r?.(pos);
      await flush();
    },
  };
  return state;
}

const secondsOf = (beats: number): number => beats / 2; // 120 BPM

describe('S-217: the playhead resyncs to the engine', () => {
  it('a late (behind) stream event never drags the playhead back; one at or ahead corrects it', () => {
    const clock = fakeClock();
    const store = createPlayheadStore(120, clock);
    store.report(10);
    store.setPlaying(true);
    clock.advance(1000); // shows 11 s
    store.observe(10.2); // 800 ms late: ignored
    expect(secondsOf(store.get())).toBeCloseTo(11, 6);
    store.observe(11.5); // ahead by 500 ms: snaps
    expect(secondsOf(store.get())).toBeCloseTo(11.5, 6);
  });

  it('the resync read re-anchors (half its round trip added) — a snap over 50 ms, a glide under', async () => {
    const clock = fakeClock();
    const engine = engineRead(clock);
    const store = createPlayheadStore(120, clock, engine.read);
    store.report(0);
    clock.advance(PLAYHEAD_ANCHOR_QUIET_MS); // out of the seek's quiet window
    store.setPlaying(true); // starts with a read
    expect(engine.calls).toBe(1);
    await engine.answer({ positionSeconds: 0, playing: true }, 0);
    clock.advance(2000); // shows 2.0 s; the audio stalled: the engine is at 1.7 s
    const read = store.resync();
    await engine.answer({ positionSeconds: 1.7, playing: true }, 100); // read mid-trip: ≈ 1.75 s at receipt
    await read;
    expect(secondsOf(store.get())).toBeCloseTo(1.75, 3); // snapped (error ≈ −350 ms)

    clock.advance(1000); // shows 2.75 s
    const small = store.resync();
    await engine.answer({ positionSeconds: 2.77, playing: true }, 20); // ≈ 2.78 vs 2.77 shown: +10 ms
    await small;
    const shownNow = secondsOf(store.get());
    expect(shownNow).toBeCloseTo(2.77, 3); // a glide: no jump this instant
    clock.advance(PLAYHEAD_GLIDE_MS);
    expect(secondsOf(store.get())).toBeCloseTo(2.77 + 0.3 + 0.01, 3); // …absorbed over the glide
  });

  it('single-flight: a read while one is in flight is skipped — reads never pile up', async () => {
    const clock = fakeClock();
    const engine = engineRead(clock);
    const store = createPlayheadStore(120, clock, engine.read);
    clock.advance(PLAYHEAD_ANCHOR_QUIET_MS);
    store.setPlaying(true);
    void store.resync();
    void store.resync();
    expect(engine.calls).toBe(1);
    clock.advance(PLAYHEAD_RESYNC_MS * 3); // the timer finds the read still out
    expect(engine.calls).toBe(1);
    await engine.answer({ positionSeconds: 2.25, playing: true });
    clock.advance(PLAYHEAD_RESYNC_MS); // the next periodic read
    expect(engine.calls).toBe(2);
  });

  it('a reply older than a seek is dropped (it may predate the engine applying it)', async () => {
    const clock = fakeClock();
    const engine = engineRead(clock);
    const store = createPlayheadStore(120, clock, engine.read);
    clock.advance(PLAYHEAD_ANCHOR_QUIET_MS);
    store.setPlaying(true);
    await engine.answer({ positionSeconds: 0, playing: true });
    clock.advance(500);
    const read = store.resync();
    store.report(30); // the user seeks while the read is out
    await engine.answer({ positionSeconds: 0.5, playing: true }, 10);
    await read;
    expect(secondsOf(store.get())).toBeCloseTo(30.01, 3);
    // A stream event from before the seek is ignored too.
    store.observe(35);
    expect(secondsOf(store.get())).toBeCloseTo(30.01, 3);
  });

  it('a read within its own uncertainty (a slow round trip) changes nothing; past it, it corrects', async () => {
    const clock = fakeClock();
    const engine = engineRead(clock);
    const store = createPlayheadStore(120, clock, engine.read);
    clock.advance(PLAYHEAD_ANCHOR_QUIET_MS);
    store.setPlaying(true);
    await engine.answer({ positionSeconds: 0, playing: true });
    clock.advance(10_000); // shows 10 s
    const slow = store.resync();
    await engine.answer({ positionSeconds: 8.6, playing: true }, 2000); // ≈ 9.6 vs 12 shown: −2.4 s > the ±1 s doubt
    await slow;
    expect(secondsOf(store.get())).toBeCloseTo(9.6, 3);
    const doubt = store.resync();
    await engine.answer({ positionSeconds: 9.4, playing: true }, 2000); // ≈ 10.4 vs 11.6: −1.2 s… within ±1 s? no: corrects
    await doubt;
    expect(secondsOf(store.get())).toBeCloseTo(10.4, 3);
    const within = store.resync();
    await engine.answer({ positionSeconds: 11.7, playing: true }, 2000); // ≈ 12.7 vs 12.4: +0.3 s, inside ±1 s: kept
    await within;
    expect(secondsOf(store.get())).toBeCloseTo(12.4, 3);
  });

  it('a lost stop / play event: the read is the truth', async () => {
    const clock = fakeClock();
    const engine = engineRead(clock);
    const store = createPlayheadStore(120, clock, engine.read);
    clock.advance(PLAYHEAD_ANCHOR_QUIET_MS);
    store.setPlaying(true);
    await engine.answer({ positionSeconds: 0, playing: true });
    clock.advance(3000);
    const read = store.resync();
    await engine.answer({ positionSeconds: 2.5, playing: false }, 0); // the engine stopped
    await read;
    clock.advance(1000);
    expect(secondsOf(store.get())).toBeCloseTo(2.5, 6); // frozen where the engine is
  });

  it('the extrapolation wraps at the ruler loop end, like the engine (the error the short way round)', () => {
    const clock = fakeClock();
    const store = createPlayheadStore(120, clock);
    store.setLoop({ startBeat: 8, endBeat: 16 }); // 4 s .. 8 s
    store.report(7);
    store.setPlaying(true);
    clock.advance(1500); // 8.5 s → wraps to 4.5 s
    expect(secondsOf(store.get())).toBeCloseTo(4.5, 6);
    store.observe(7.98); // the engine just before its wrap: 0.52 s "behind" the short way → ignored as late
    expect(secondsOf(store.get())).toBeCloseTo(4.5, 6);
    store.observe(4.6); // just after: +100 ms → snaps
    expect(secondsOf(store.get())).toBeCloseTo(4.6, 6);
  });

  it('a stalled renderer (a long frame gap) resyncs on its next frame', async () => {
    const clock = fakeClock();
    const engine = engineRead(clock);
    const store = createPlayheadStore(120, clock, engine.read);
    const off = store.subscribe(() => undefined);
    clock.advance(PLAYHEAD_ANCHOR_QUIET_MS);
    store.setPlaying(true);
    await engine.answer({ positionSeconds: 0, playing: true });
    clock.advance(16);
    expect(engine.calls).toBe(1);
    clock.advance(600); // a 600 ms frame gap (before the 750 ms timer)
    expect(engine.calls).toBe(2);
    off();
  });

  it('stop ends the reads; dispose leaves nothing scheduled', async () => {
    const clock = fakeClock();
    const engine = engineRead(clock);
    const store = createPlayheadStore(120, clock, engine.read);
    clock.advance(PLAYHEAD_ANCHOR_QUIET_MS);
    store.setPlaying(true);
    await engine.answer({ positionSeconds: 0, playing: true });
    store.setPlaying(false);
    clock.advance(PLAYHEAD_RESYNC_MS * 4);
    expect(engine.calls).toBe(1);
    store.setPlaying(true);
    await engine.answer({ positionSeconds: 0, playing: true });
    store.dispose();
    clock.advance(PLAYHEAD_RESYNC_MS * 4);
    expect(engine.calls).toBe(2);
  });
});

describe('S-224 (D-096): a seek outside the loop while looping', () => {
  // 120 BPM: a beat is 0.5 s. The ruler loop: beats 8..14 = 4 s..7 s (a 3 s loop).
  const LOOP = { startBeat: 8, endBeat: 14 };

  async function playingAt(clock: FakeClock, engine: ReturnType<typeof engineRead>, store: ReturnType<typeof createPlayheadStore>, at: number): Promise<void> {
    store.setLoop(LOOP);
    store.report(at);
    store.setPlaying(true);
    await engine.answer({ positionSeconds: at, playing: true }); // the play-start read (inside the quiet window: dropped)
    clock.advance(PLAYHEAD_ANCHOR_QUIET_MS);
  }

  it('before the loop: rolls in linearly from the click, then wraps at the loop end to its start', async () => {
    const clock = fakeClock();
    const engine = engineRead(clock);
    const store = createPlayheadStore(120, clock, engine.read);
    await playingAt(clock, engine, store, 2); // clicked 2 s — the loop starts at 4 s
    const shown = secondsOf(store.get());
    const read = store.resync();
    await engine.answer({ positionSeconds: shown, playing: true }); // the engine rolls in too (app S-224)
    await read;
    expect(secondsOf(store.get())).toBeCloseTo(shown, 2); // no fold: in step
    clock.advance(7000 - shown * 1000); // to 7 s, the loop end
    expect(secondsOf(store.get())).toBeCloseTo(4, 2); // wrapped to the loop start
  });

  it('an engine that clamped into the loop: the playhead follows the audio — linearly, never folded the wrong way', async () => {
    const clock = fakeClock();
    const engine = engineRead(clock);
    const store = createPlayheadStore(120, clock, engine.read);
    await playingAt(clock, engine, store, 2.5); // shown ≈ 2.8 s (before the loop)
    const read = store.resync();
    await engine.answer({ positionSeconds: 4.4, playing: true }); // the audio is inside: +1.6 s, more than half the 3 s loop
    await read;
    // The old fold turned +1.6 into −1.4 (the playhead went further BACK); now it snaps to the audio.
    expect(secondsOf(store.get())).toBeCloseTo(4.4, 2);
  });

  it('after the loop end: plays through — no wrap, linear corrections', async () => {
    const clock = fakeClock();
    const engine = engineRead(clock);
    const store = createPlayheadStore(120, clock, engine.read);
    await playingAt(clock, engine, store, 9); // past the 7 s loop end
    clock.advance(2000);
    expect(secondsOf(store.get())).toBeCloseTo(11.3, 2); // no wrap
    const read = store.resync();
    await engine.answer({ positionSeconds: 11.0, playing: true });
    await read;
    expect(secondsOf(store.get())).toBeCloseTo(11.0, 2); // −0.3 s: a plain correction, not a fold
  });

  it('inside the loop, the short way across the wrap still applies', async () => {
    const clock = fakeClock();
    const engine = engineRead(clock);
    const store = createPlayheadStore(120, clock, engine.read);
    await playingAt(clock, engine, store, 6.5); // shown ≈ 6.8 s
    const read = store.resync();
    await engine.answer({ positionSeconds: 4.05, playing: true }); // the engine already wrapped: −2.75 s = +0.25 s the short way
    await read;
    expect(secondsOf(store.get())).toBeCloseTo(4.05, 2);
  });
});
