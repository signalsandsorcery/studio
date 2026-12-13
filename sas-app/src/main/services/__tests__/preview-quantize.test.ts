import {
  BOUNDARY_EPSILON_SECONDS,
  cancelPendingPreviewStart,
  deferPreviewStart,
  hasPendingPreviewStart,
  secondsUntilNextBoundary,
  type DeckClockSnapshot,
} from '../preview-quantize';

/**
 * Build a deck-clock snapshot. Defaults model a 4-bar loop at 120 BPM
 * (8s long → 2s per bar), playing, sitting exactly on the loop top.
 */
function snapshot(overrides: Partial<DeckClockSnapshot> = {}): DeckClockSnapshot {
  return {
    isPlaying: true,
    phase: 0,
    loopLengthSeconds: 8,
    loopBars: 4,
    ...overrides,
  };
}

describe('secondsUntilNextBoundary', () => {
  it('returns 0 when no deck is playing (nothing to sync to)', () => {
    expect(secondsUntilNextBoundary(snapshot({ isPlaying: false, phase: 0.3 }))).toBe(0);
  });

  it('returns 0 for a null/undefined snapshot', () => {
    expect(secondsUntilNextBoundary(null)).toBe(0);
    expect(secondsUntilNextBoundary(undefined)).toBe(0);
  });

  it('returns 0 when the loop length is non-positive', () => {
    expect(secondsUntilNextBoundary(snapshot({ phase: 0.5, loopLengthSeconds: 0 }))).toBe(0);
    expect(secondsUntilNextBoundary(snapshot({ phase: 0.5, loopLengthSeconds: -4 }))).toBe(0);
  });

  describe('bar granularity (default)', () => {
    it('waits out the remainder of the current bar when mid-bar', () => {
      // phase 0.0625 → 0.5s elapsed into an 8s loop; 2s bars → 1.5s left in bar 1.
      expect(secondsUntilNextBoundary(snapshot({ phase: 0.0625 }))).toBeCloseTo(1.5, 6);
    });

    it('waits to the next bar line, not the loop top', () => {
      // phase 0.30 → 2.4s elapsed; into bar 2 by 0.4s → 1.6s to bar 3.
      expect(secondsUntilNextBoundary(snapshot({ phase: 0.3 }))).toBeCloseTo(1.6, 6);
    });

    it('plays now when sitting exactly on a bar line (loop top)', () => {
      expect(secondsUntilNextBoundary(snapshot({ phase: 0 }))).toBe(0);
    });

    it('plays now just after crossing a bar line (does not wait a near-full bar)', () => {
      // phase 0.25 → exactly bar 2 start. Just-crossed → remaining≈unit → 0.
      expect(secondsUntilNextBoundary(snapshot({ phase: 0.25 }))).toBe(0);
    });

    it('plays now when within epsilon before the next bar line', () => {
      // 2s/bar; 10ms before bar 2 → remaining ≤ epsilon → 0.
      const phase = (2 - 0.01) / 8;
      expect(secondsUntilNextBoundary(snapshot({ phase }))).toBe(0);
    });

    it('treats loopBars=0 as a single bar spanning the whole loop', () => {
      // unit == loopLen; phase 0.5 → 4s elapsed of 8 → 4s remaining.
      expect(secondsUntilNextBoundary(snapshot({ phase: 0.5, loopBars: 0 }))).toBeCloseTo(4, 6);
    });
  });

  describe('loop granularity', () => {
    it('waits to the loop top regardless of bar lines', () => {
      // phase 0.25 → 2s elapsed of 8 → 6s to the loop top.
      expect(secondsUntilNextBoundary(snapshot({ phase: 0.25 }), 'loop')).toBeCloseTo(6, 6);
    });

    it('plays now at the loop top', () => {
      expect(secondsUntilNextBoundary(snapshot({ phase: 0 }), 'loop')).toBe(0);
    });
  });

  describe('phase clamping', () => {
    it('clamps phase >= 1 to the loop top (plays now)', () => {
      expect(secondsUntilNextBoundary(snapshot({ phase: 1 }), 'loop')).toBe(0);
    });

    it('clamps negative phase to 0', () => {
      expect(secondsUntilNextBoundary(snapshot({ phase: -0.5 }), 'loop')).toBe(0);
    });

    it('treats a NaN phase as 0', () => {
      expect(secondsUntilNextBoundary(snapshot({ phase: Number.NaN }), 'loop')).toBe(0);
    });
  });

  it('exposes a small (sub-100ms) epsilon', () => {
    expect(BOUNDARY_EPSILON_SECONDS).toBeGreaterThan(0);
    expect(BOUNDARY_EPSILON_SECONDS).toBeLessThan(0.1);
  });
});

describe('deferred-start scheduler', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    cancelPendingPreviewStart();
  });
  afterEach(() => {
    cancelPendingPreviewStart();
    jest.useRealTimers();
  });

  const flush = (): Promise<void> => Promise.resolve().then(() => undefined);

  it('does not fire before the delay, fires once after it', () => {
    const play = jest.fn();
    deferPreviewStart(1.5, play);
    expect(play).not.toHaveBeenCalled();
    expect(hasPendingPreviewStart()).toBe(true);

    jest.advanceTimersByTime(1499);
    expect(play).not.toHaveBeenCalled();

    jest.advanceTimersByTime(1);
    expect(play).toHaveBeenCalledTimes(1);
    expect(hasPendingPreviewStart()).toBe(false);
  });

  it('cancel before the timer fires means play never runs', () => {
    const play = jest.fn();
    deferPreviewStart(2, play);
    cancelPendingPreviewStart();
    expect(hasPendingPreviewStart()).toBe(false);

    jest.advanceTimersByTime(5000);
    expect(play).not.toHaveBeenCalled();
  });

  it('a new deferred start supersedes the previous one', () => {
    const first = jest.fn();
    const second = jest.fn();
    deferPreviewStart(1, first);
    deferPreviewStart(1, second); // replaces `first`

    jest.advanceTimersByTime(1000);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('routes a rejected deferred play to onError', async () => {
    const onError = jest.fn();
    const boom = new Error('engine refused');
    deferPreviewStart(0.5, () => Promise.reject(boom), onError);

    jest.advanceTimersByTime(500);
    await flush();
    expect(onError).toHaveBeenCalledWith(boom);
  });

  it('routes a synchronous throw to onError', () => {
    const onError = jest.fn();
    const boom = new Error('sync boom');
    deferPreviewStart(0.5, () => {
      throw boom;
    }, onError);

    jest.advanceTimersByTime(500);
    expect(onError).toHaveBeenCalledWith(boom);
  });
});
