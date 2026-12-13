/**
 * S-245 (D-103) — the arranger playhead line is where the audio is HEARD:
 *   - it starts when the engine's audio really starts moving (`startAt`, from `transportAdvancing`), not
 *     at the Play reply (measured 40–107 ms early);
 *   - while playing it trails the engine's processing position by the output delay (output latency +
 *     one device buffer), holding at the run's start until that delay has passed;
 *   - a seek holds at its target the same way; stopped, it shows the true position;
 *   - it wraps at the loop end only once the HEARD position gets there;
 *   - corrections still compare RAW engine positions (no double compensation).
 * Fake clock, no periodic resync.
 */
import { createPlayheadStore, type PlayheadClock } from '../playhead-store';

function clock(): PlayheadClock & { advance(ms: number): void } {
  let t = 0;
  return {
    now: () => t,
    requestFrame: (): number => 1,
    cancelFrame: (): void => undefined,
    advance(ms: number): void {
      t += ms;
    },
  };
}
/** seconds at 120 BPM: 2 beats per second. */
const sec = (beats: number): number => beats / 2;

describe('S-245: the heard playhead', () => {
  it('starts at the advancing position and holds there for the output delay, then moves', () => {
    const c = clock();
    const store = createPlayheadStore(120, c);
    store.setLatency(0.05);
    store.startAt(2);
    expect(sec(store.get())).toBeCloseTo(2, 6);
    c.advance(30); // still inside the delay: nothing heard yet
    expect(sec(store.get())).toBeCloseTo(2, 6);
    c.advance(70); // 100 ms in: heard = 2.1 − 0.05
    expect(sec(store.get())).toBeCloseTo(2.05, 6);
  });

  it('no latency (an older engine, or unknown): the line is the engine position, as before', () => {
    const c = clock();
    const store = createPlayheadStore(120, c);
    store.startAt(1);
    c.advance(100);
    expect(sec(store.get())).toBeCloseTo(1.1, 6);
  });

  it('a seek while playing holds at its target for the delay; stopped shows the true position', () => {
    const c = clock();
    const store = createPlayheadStore(120, c);
    store.setLatency(0.04);
    store.startAt(0);
    c.advance(500);
    store.report(10); // the seek
    c.advance(20);
    expect(sec(store.get())).toBeCloseTo(10, 6);
    c.advance(80);
    expect(sec(store.get())).toBeCloseTo(10.06, 6);
    store.setPlaying(false);
    expect(sec(store.get())).toBeCloseTo(10.1, 6); // the true (processing) position
  });

  it('wraps at the loop end only once the HEARD position reaches it', () => {
    const c = clock();
    const store = createPlayheadStore(120, c);
    store.setLoop({ startBeat: 0, endBeat: 8 }); // 0–4 s
    store.setLatency(0.1);
    store.startAt(3.9);
    c.advance(150); // processing 4.05 (already wrapped), heard 3.95 (not yet)
    expect(sec(store.get())).toBeCloseTo(3.95, 6);
    c.advance(100); // heard 4.05 → wrapped to 0.05
    expect(sec(store.get())).toBeCloseTo(0.05, 6);
  });

  it('corrections compare raw positions: an engine report at the processing position moves nothing', () => {
    const c = clock();
    const store = createPlayheadStore(120, c);
    store.setLatency(0.05);
    store.startAt(0);
    c.advance(1000);
    const before = store.get();
    store.observe(1.0); // the level stream: exactly where the engine processes — no error
    expect(store.get()).toBeCloseTo(before, 6);
    expect(sec(before)).toBeCloseTo(0.95, 6);
  });
});
