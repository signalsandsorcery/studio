/**
 * S-296 (O0, D-137): the master meter costs no React render per reading.
 *   - the store notifies on CHANGE only, and stops after unsubscribe;
 *   - the meter moves each bar's unlit mask itself (a compositor-only transform, one write per frame);
 *   - useMasterMonitor's 30 Hz poll no longer re-renders its host (LoopWorkstation), while `levels`
 *     still reads the latest value live.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { act, render, renderHook, screen } from '@testing-library/react';
import React from 'react';

import { createMasterLevelsStore, staticMasterLevels } from '../../hooks/master-levels-store';
import { MasterLevelMeters, litFraction, maskTransform } from '../MasterLevelMeters';
import { MasterStrip } from '../MasterStrip';
import { useMasterMonitor } from '../../hooks/useMasterMonitor';
import { setArrangementPlaying } from '../../services/compose-activity';

const FLOOR = { leftDb: -120, rightDb: -120, active: false };

describe('S-296: the master levels store', () => {
  it('notifies on change only, and not after unsubscribe', () => {
    const store = createMasterLevelsStore(FLOOR);
    const seen: number[] = [];
    const off = store.subscribe((l) => seen.push(l.leftDb));

    store.set({ leftDb: -6, rightDb: -7, active: true });
    store.set({ leftDb: -6, rightDb: -7, active: true }); // equal reading: no change
    store.set({ leftDb: -3, rightDb: -7, active: true });
    off();
    store.set({ leftDb: -1, rightDb: -1, active: true });

    expect(seen).toEqual([-6, -3]);
    expect(store.get().leftDb).toBe(-1);
  });

  it('a static source reads its value and never notifies', () => {
    const src = staticMasterLevels({ leftDb: -12, rightDb: -12, active: true });
    const listener = jest.fn();
    src.subscribe(listener)();
    expect(src.get().leftDb).toBe(-12);
    expect(listener).not.toHaveBeenCalled();
  });
});

describe('S-296: the meter draws without rendering', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('the SDK scale: -60 dB → unlit, 0 dB → full, inactive → unlit', () => {
    expect(litFraction(-60, true)).toBe(0);
    expect(litFraction(0, true)).toBe(1);
    expect(litFraction(-30, true)).toBe(0.5);
    expect(litFraction(-6, false)).toBe(0);
    expect(litFraction(-Infinity, true)).toBe(0);
    expect(maskTransform(-30, true)).toBe('scaleX(0.5000)');
  });

  it('a reading moves the masks in the next frame, with no render of the meter', () => {
    const store = createMasterLevelsStore(FLOOR);
    let renders = 0;
    const Probe: React.FC = () => {
      renders += 1;
      return <MasterLevelMeters source={store} />;
    };
    render(<Probe />);
    const left = screen.getByTestId('master-meter-left-mask');
    const right = screen.getByTestId('master-meter-right-mask');
    expect(left.style.transform).toBe('scaleX(1.0000)');

    act(() => {
      store.set({ leftDb: -30, rightDb: 0, active: true });
    });
    // Not yet: the write waits for the frame.
    expect(left.style.transform).toBe('scaleX(1.0000)');
    act(() => {
      jest.advanceTimersByTime(20);
    });
    expect(left.style.transform).toBe('scaleX(0.5000)');
    expect(right.style.transform).toBe('scaleX(0.0000)');

    // Thirty readings in one frame: one write of the last one, and still one render in total.
    act(() => {
      for (let i = 0; i < 30; i++) store.set({ leftDb: -60 + i, rightDb: -60 + i, active: true });
      jest.advanceTimersByTime(20);
    });
    expect(left.style.transform).toBe(maskTransform(-31, true));
    expect(renders).toBe(1);
  });

  it('MasterStrip keeps its test ids, takes a fixed reading, and prefers the live source', () => {
    const { rerender } = render(<MasterStrip levels={{ leftDb: -30, rightDb: -30, active: true }} fxCount={0} drawerOpen={false} onToggleDrawer={jest.fn()} />);
    expect(screen.getByTestId('master-meter-left')).toBeTruthy();
    expect(screen.getByTestId('master-meter-right')).toBeTruthy();
    expect(screen.getByTestId('master-meter-left-mask').style.transform).toBe('scaleX(0.5000)');

    const live = createMasterLevelsStore({ leftDb: 0, rightDb: 0, active: true });
    rerender(<MasterStrip levelSource={live} levels={{ leftDb: -30, rightDb: -30, active: true }} fxCount={0} drawerOpen={false} onToggleDrawer={jest.fn()} />);
    expect(screen.getByTestId('master-meter-left-mask').style.transform).toBe('scaleX(0.0000)');
  });
});

describe('S-296: the 30 Hz poll re-renders nothing', () => {
  const getLevels = jest.fn(async () => ({ leftDb: -6, rightDb: -7, active: true }));
  beforeEach(() => {
    jest.useFakeTimers();
    getLevels.mockClear();
    let n = 0;
    getLevels.mockImplementation(async () => {
      n += 1;
      return { leftDb: -6 - (n % 5), rightDb: -7, active: true }; // a moving signal
    });
    (window as unknown as Record<string, unknown>).electronAPI = {
      masterMonitor: {
        getStatus: jest.fn(async () => ({ available: true, fxCount: 0, latencySamples: 0 })),
        listFx: jest.fn(async () => ({ available: true, fx: [] })),
        applyPersisted: jest.fn(async () => ({ restored: 0, missing: [], available: true })),
        getLevels,
        listAvailableFx: jest.fn(async () => ({ fx: [] })),
        rescanAvailableFx: jest.fn(async () => ({ fx: [] })),
        captureState: jest.fn(async () => ({ success: true })),
        onChanged: (): (() => void) => () => undefined,
      },
      engine: { onProjectLoaded: (): (() => void) => () => undefined },
    };
    setArrangementPlaying(false);
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('a second of polling at ~30 Hz: >20 readings, no re-render of the host; levels and levelSource read live', async () => {
    let renders = 0;
    const { result } = renderHook(() => {
      renders += 1;
      return useMasterMonitor({ playing: true });
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(200); // the probe settles; the strip is available
    });
    expect(result.current.available).toBe(true);
    const settled = renders;
    const seen: number[] = [];
    const off = result.current.levelSource.subscribe((l) => seen.push(l.leftDb));

    await act(async () => {
      await jest.advanceTimersByTimeAsync(1000);
    });
    off();

    expect(getLevels.mock.calls.length).toBeGreaterThan(20);
    expect(seen.length).toBeGreaterThan(10);
    expect(renders).toBe(settled);
    expect(result.current.levels.active).toBe(true);
    expect(result.current.levels.leftDb).toBe(result.current.levelSource.get().leftDb);
  });
});
