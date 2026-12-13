/**
 * Behavioural coverage for the SDK's per-track meter hooks. Lives in the app
 * because the SDK package has no test runner; it imports the hook SOURCE
 * directly (relative path) so it tracks current code, and uses the app's
 * jest + jsdom + fake timers.
 *
 * The hard constraint for this feature is "playback ALWAYS wins over the GUI;
 * NO blocking threads." These tests pin the behaviours that enforce it:
 *  - the poller never overlaps reads (one in flight; next tick after await),
 *  - it goes idle and clears when the transport stops,
 *  - it tears down cleanly on unmount,
 *  - and it degrades to "no meter" against a host that predates getTrackLevels.
 */
import { renderHook, act } from '@testing-library/react';
import {
  useTrackLevels,
  useTrackLevel,
  useTrackMeter,
  useTransportPlaying,
  type TrackLevelsHandle,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
} from '../../../../sas-plugin-sdk/src/hooks/useTrackLevels';

type Level = { trackId: string; peakDb: number; clipped: boolean };

// Flush pending microtasks (the awaited getTrackLevels resolution) plus one
// scheduled timer step, all inside act so state updates are applied.
async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('useTrackLevels + useTrackLevel', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  function makeHost(levels: Level[]) {
    const getTrackLevels = jest.fn<Promise<Level[]>, []>().mockResolvedValue(levels);
    // Partial host stub — only getTrackLevels is exercised by these hooks.
    const host = { getTrackLevels } as unknown as Parameters<typeof useTrackLevels>[0];
    return { host, getTrackLevels };
  }

  it('polls while active and exposes per-track levels, one read at a time', async () => {
    const { host, getTrackLevels } = makeHost([
      { trackId: '1025', peakDb: -10, clipped: false },
    ]);

    const { result } = renderHook(() => {
      const handle = useTrackLevels(host, true);
      const level = useTrackLevel(handle, '1025');
      return { handle, level };
    });

    // First poll fires immediately on mount (no timer wait).
    await flushMicrotasks();
    expect(getTrackLevels).toHaveBeenCalledTimes(1);
    expect(result.current.level).toEqual({ trackId: '1025', peakDb: -10, clipped: false });

    // Backpressure: the next read is scheduled only AFTER the prior resolved.
    // Advancing one interval triggers exactly one more read, never a backlog.
    await act(async () => {
      jest.advanceTimersByTime(33);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getTrackLevels).toHaveBeenCalledTimes(2);
  });

  it('goes idle and clears when enabled flips false', async () => {
    const { host, getTrackLevels } = makeHost([
      { trackId: '1025', peakDb: -6, clipped: false },
    ]);

    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) => {
        const handle = useTrackLevels(host, enabled);
        return useTrackLevel(handle, '1025');
      },
      { initialProps: { enabled: true } }
    );

    await flushMicrotasks();
    expect(result.current).toEqual({ trackId: '1025', peakDb: -6, clipped: false });
    const callsWhileEnabled = getTrackLevels.mock.calls.length;

    // Disable: the hook clears to idle (null) and must NOT poll any more.
    rerender({ enabled: false });
    await flushMicrotasks();
    expect(result.current).toBeNull();

    await act(async () => {
      jest.advanceTimersByTime(200);
      await Promise.resolve();
    });
    expect(getTrackLevels).toHaveBeenCalledTimes(callsWhileEnabled);
  });

  it('stops polling after unmount (clean teardown)', async () => {
    const { host, getTrackLevels } = makeHost([
      { trackId: '1', peakDb: -20, clipped: false },
    ]);

    const { unmount } = renderHook(() => useTrackLevels(host, true));
    await flushMicrotasks();
    const callsBefore = getTrackLevels.mock.calls.length;

    unmount();
    await act(async () => {
      jest.advanceTimersByTime(200);
      await Promise.resolve();
    });
    expect(getTrackLevels).toHaveBeenCalledTimes(callsBefore);
  });

  it('degrades to no-meter against a host without getTrackLevels', async () => {
    const legacyHost = {} as Parameters<typeof useTrackLevels>[0];

    const { result } = renderHook(() => {
      const handle: TrackLevelsHandle = useTrackLevels(legacyHost, true);
      return useTrackLevel(handle, 'anything');
    });

    await flushMicrotasks();
    await act(async () => {
      jest.advanceTimersByTime(200);
      await Promise.resolve();
    });
    // No crash, no level — just an empty bar.
    expect(result.current).toBeNull();
  });
});

describe('useTransportPlaying', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  it('seeds from getTransportState and follows transport events', async () => {
    let listener: ((evt: { type: string; isPlaying?: boolean }) => void) | null = null;
    const host = {
      getTransportState: jest.fn().mockResolvedValue({ isPlaying: false }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      onTransportEvent: jest.fn((cb: any) => {
        listener = cb;
        return () => {
          listener = null;
        };
      }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any;

    const { result } = renderHook(() => useTransportPlaying(host));

    await flushMicrotasks();
    expect(result.current).toBe(false);

    await act(async () => {
      listener?.({ type: 'play' });
    });
    expect(result.current).toBe(true);

    await act(async () => {
      listener?.({ type: 'stop' });
    });
    expect(result.current).toBe(false);
  });
});

describe('useTrackMeter (peak-hold)', () => {
  // Drives a fake handle + a mocked performance.now so hold/decay timing is
  // deterministic. No real timers: ticks are simulated by invoking the
  // shared-scheduler listener directly.
  let nowMs = 0;
  let nowSpy: jest.SpyInstance;

  beforeEach(() => {
    nowMs = 1000;
    nowSpy = jest.spyOn(performance, 'now').mockImplementation(() => nowMs);
  });
  afterEach(() => nowSpy.mockRestore());

  function makeHandle() {
    let current: Level | null = null;
    let listener: (() => void) | null = null;
    const handle: TrackLevelsHandle = {
      getLevel: () => current,
      subscribe: (l: () => void) => {
        listener = l;
        return () => {
          listener = null;
        };
      },
    };
    return {
      handle,
      setLevel: (v: Level | null) => {
        current = v;
      },
      tick: (atMs: number) => {
        nowMs = atMs;
        act(() => {
          listener?.();
        });
      },
    };
  }

  it('captures the peak immediately, holds it, then decays after the window', () => {
    const h = makeHandle();
    h.setLevel({ trackId: 'X', peakDb: -6, clipped: false });

    const { result } = renderHook(() => useTrackMeter(h.handle, 'X'));

    // Seeded on mount: held peak == current peak.
    expect(result.current).toEqual({ peakDb: -6, peakHoldDb: -6, clipped: false, active: true });

    // Level drops, but within the hold window the held peak stays put.
    h.setLevel({ trackId: 'X', peakDb: -30, clipped: false });
    h.tick(1300); // +300ms, < HOLD_MS
    expect(result.current.peakDb).toBe(-30);
    expect(result.current.peakHoldDb).toBe(-6);

    // Past the hold window: the held peak falls toward the current level.
    h.tick(3000); // well beyond HOLD_MS
    expect(result.current.peakHoldDb).toBeLessThan(-6);
    expect(result.current.peakHoldDb).toBeGreaterThanOrEqual(-30);
  });

  it('resets to idle when the track has no live row', () => {
    const h = makeHandle();
    h.setLevel({ trackId: 'X', peakDb: -10, clipped: false });
    const { result } = renderHook(() => useTrackMeter(h.handle, 'X'));
    expect(result.current.active).toBe(true);

    h.setLevel(null);
    h.tick(1100);
    expect(result.current.active).toBe(false);
    expect(result.current.peakHoldDb).toBe(-120);
  });
});
