/**
 * minProgress (SDK 3.11.0 honest floor) contract of SorceryProgressBar:
 * a reported floor lifts the time-eased bar within one tick, never lowers it
 * (the bar is monotonic), clamps to 95 while loading, and completion still
 * jumps to 100. Kept byte-identical with the SDK copy — this suite exercises
 * the shared logic from the app side.
 */

import React from 'react';
import { render, act } from '@testing-library/react';
import { SorceryProgressBar } from '../SorceryProgressBar';

// One tick is scheduled every 200-300ms (TIME_BASED_TICK_MIN + jitter);
// 400ms guarantees at least one tick has fired.
const ONE_TICK_MS = 400;

describe('SorceryProgressBar — minProgress floor', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  function mountBar(minProgress?: number): {
    progressValues: number[];
    rerenderWithFloor: (floor?: number) => void;
    setLoading: (loading: boolean) => void;
  } {
    const progressValues: number[] = [];
    const props = (loading: boolean, floor?: number): React.ComponentProps<typeof SorceryProgressBar> => ({
      isLoading: loading,
      estimatedDurationMs: 60000,
      minProgress: floor,
      onProgressChange: (p: number): void => {
        progressValues.push(p);
      },
    });
    const { rerender } = render(<SorceryProgressBar {...props(true, minProgress)} />);
    return {
      progressValues,
      rerenderWithFloor: (floor?: number): void => rerender(<SorceryProgressBar {...props(true, floor)} />),
      setLoading: (loading: boolean): void => rerender(<SorceryProgressBar {...props(loading)} />),
    };
  }

  it('lifts progress to the floor within one tick', () => {
    const bar = mountBar();
    act(() => {
      jest.advanceTimersByTime(ONE_TICK_MS);
    });
    // 400ms into a 60s estimate the eased curve is still tiny.
    expect(bar.progressValues[bar.progressValues.length - 1]).toBeLessThan(10);

    bar.rerenderWithFloor(60);
    act(() => {
      jest.advanceTimersByTime(ONE_TICK_MS);
    });
    expect(bar.progressValues[bar.progressValues.length - 1]).toBeGreaterThanOrEqual(60);
  });

  it('never lowers progress when the floor later drops or vanishes', () => {
    const bar = mountBar(60);
    act(() => {
      jest.advanceTimersByTime(ONE_TICK_MS);
    });
    expect(bar.progressValues[bar.progressValues.length - 1]).toBeGreaterThanOrEqual(60);

    bar.rerenderWithFloor(10);
    act(() => {
      jest.advanceTimersByTime(ONE_TICK_MS * 3);
    });
    bar.rerenderWithFloor(undefined);
    act(() => {
      jest.advanceTimersByTime(ONE_TICK_MS * 3);
    });
    for (let i = 1; i < bar.progressValues.length; i++) {
      expect(bar.progressValues[i]).toBeGreaterThanOrEqual(bar.progressValues[i - 1]);
    }
    expect(bar.progressValues[bar.progressValues.length - 1]).toBeGreaterThanOrEqual(60);
  });

  it('clamps a floor above 95 to 95 while loading', () => {
    const bar = mountBar(99);
    act(() => {
      jest.advanceTimersByTime(ONE_TICK_MS * 3);
    });
    const last = bar.progressValues[bar.progressValues.length - 1];
    expect(last).toBeGreaterThanOrEqual(95);
    expect(last).toBeLessThanOrEqual(95);
  });

  it('completion still jumps to 100', () => {
    const bar = mountBar(80);
    act(() => {
      jest.advanceTimersByTime(ONE_TICK_MS);
    });
    act(() => {
      bar.setLoading(false);
    });
    expect(bar.progressValues[bar.progressValues.length - 1]).toBe(100);
  });
});
