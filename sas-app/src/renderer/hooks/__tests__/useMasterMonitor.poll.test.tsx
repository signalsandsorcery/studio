/**
 * S-228 (D-095): the master meter polls only while something plays AND the meter can be seen.
 *   - a deck playing → ~30 Hz; only the arrangement playing → 2 Hz (the cadence it always had);
 *   - nothing playing → no poll (the old idle 2 Hz ran all session long);
 *   - the strip's row collapsed (`visible: false`) or the window hidden → no poll;
 *   - when the poll stops, the meter rests at the floor.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { act, renderHook } from '@testing-library/react';

import { useMasterMonitor } from '../useMasterMonitor';
import { setArrangementPlaying } from '../../services/compose-activity';

const getLevels = jest.fn(async () => ({ leftDb: -6, rightDb: -7, active: true }));

function installElectronApi(): void {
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
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });
}

function setDocumentHidden(hidden: boolean): void {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  document.dispatchEvent(new Event('visibilitychange'));
}

beforeEach(() => {
  jest.useFakeTimers();
  getLevels.mockClear();
  installElectronApi();
  setArrangementPlaying(false);
  setDocumentHidden(false);
});
afterEach(() => {
  setArrangementPlaying(false);
  setDocumentHidden(false);
  jest.useRealTimers();
});

describe('S-228: the master meter polls only while something plays and it can be seen', () => {
  it('nothing playing: no poll at all; a deck starts: ~30 Hz; it stops: the poll ends and the meter floors', async () => {
    const { result, rerender } = renderHook(({ playing }: { playing: boolean }) => useMasterMonitor({ playing }), { initialProps: { playing: false } });
    await advance(100); // the probe settles: the strip is available
    expect(result.current.available).toBe(true);
    await advance(5000);
    expect(getLevels).not.toHaveBeenCalled();

    rerender({ playing: true });
    await advance(1000);
    expect(getLevels.mock.calls.length).toBeGreaterThan(20);
    expect(result.current.levels.leftDb).toBe(-6);

    rerender({ playing: false });
    await advance(0);
    const stopped = getLevels.mock.calls.length;
    await advance(3000);
    expect(getLevels.mock.calls.length).toBe(stopped);
    expect(result.current.levels.active).toBe(false);
  });

  it('only the arrangement playing: 2 Hz (as before); it stops: no poll', async () => {
    renderHook(() => useMasterMonitor({ playing: false }));
    await advance(100);
    act(() => setArrangementPlaying(true));
    await advance(2000);
    const calls = getLevels.mock.calls.length;
    expect(calls).toBeGreaterThanOrEqual(4);
    expect(calls).toBeLessThanOrEqual(6);
    act(() => setArrangementPlaying(false));
    await advance(3000);
    expect(getLevels.mock.calls.length).toBe(calls);
  });

  it('the strip off screen (row collapsed) or the window hidden: no poll even while a deck plays', async () => {
    const { rerender } = renderHook(({ visible }: { visible: boolean }) => useMasterMonitor({ playing: true, visible }), { initialProps: { visible: false } });
    await advance(2000);
    expect(getLevels).not.toHaveBeenCalled();

    rerender({ visible: true });
    await advance(500);
    expect(getLevels.mock.calls.length).toBeGreaterThan(5);

    act(() => setDocumentHidden(true));
    await advance(0);
    const hiddenAt = getLevels.mock.calls.length;
    await advance(2000);
    expect(getLevels.mock.calls.length).toBe(hiddenAt);

    act(() => setDocumentHidden(false));
    await advance(500);
    expect(getLevels.mock.calls.length).toBeGreaterThan(hiddenAt);
  });
});

/**
 * S-650 (D-499, mgmt's ruling on #46): on the engine core, getStatus answers `{available: true, fxCount: 0}` and listFx
 * `{available: true, fx: []}` for an empty chain (S-653: the core hosts the chain, so the restore is the legacy engine's). The
 * strip stays available and the master meter polls the core's getLevels while a deck plays. Before the ruling the core
 * answered `available: false`, and the meter never polled.
 */
describe('S-650: the master meter on the engine core (an empty chain)', () => {
  function installCoreAnswers(available: boolean): void {
    installElectronApi();
    const mm = (window as unknown as { electronAPI: { masterMonitor: Record<string, unknown> } }).electronAPI
      .masterMonitor;
    mm.getStatus = jest.fn(async () => ({ available, fxCount: 0, latencySamples: 0 }));
    mm.listFx = jest.fn(async () => ({ available, fx: [] }));
    mm.applyPersisted = jest.fn(async () => ({ restored: 0, missing: [], available: true }));
  }

  it("polls the core's getLevels while a deck plays", async () => {
    installCoreAnswers(true);
    const { result, rerender } = renderHook(({ playing }: { playing: boolean }) => useMasterMonitor({ playing }), {
      initialProps: { playing: false },
    });
    await advance(100);
    expect(result.current.available).toBe(true);
    expect(result.current.fx).toEqual([]);
    rerender({ playing: true });
    await advance(1000);
    expect(getLevels.mock.calls.length).toBeGreaterThan(20);
    expect(result.current.levels.leftDb).toBe(-6);
  });

  it('the old core answer (available: false) never polls', async () => {
    installCoreAnswers(false);
    const { result, rerender } = renderHook(({ playing }: { playing: boolean }) => useMasterMonitor({ playing }), {
      initialProps: { playing: false },
    });
    await advance(100);
    expect(result.current.available).toBe(false);
    rerender({ playing: true });
    await advance(1000);
    expect(getLevels).not.toHaveBeenCalled();
  });
});
