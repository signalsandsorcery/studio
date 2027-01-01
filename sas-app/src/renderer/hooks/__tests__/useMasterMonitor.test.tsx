/**
 * useMasterMonitor — availability self-heals (S-043).
 *
 * Regression (2026-09-27): Steve's master strip (and the drawer button his VSX
 * lives behind) vanished. At boot the engine's message thread was busy ~31 s
 * loading VSX (the sandbox bridge gave up at 15 s, then the in-process
 * fallback), the ONE chain read this hook made after the restore timed out,
 * main answered `{ available: false }` for the failed read, and the hook
 * latched the strip hidden until the next mount. Nothing ever re-probed.
 *
 * Contract:
 *   - a failed probe/read (`retryable`, or a thrown invoke) never hides the
 *     strip; only the engine's own answer does;
 *   - a failed probe re-probes on a bounded backoff (1/2/4/8/15 s); an engine
 *     `projectLoaded` re-arms it; `masterMonitorChanged` re-reads the chain;
 *   - only an EMPTY engine chain is rehydrated;
 *   - unmount stops everything.
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { act, renderHook } from '@testing-library/react';

import {
  MASTER_MONITOR_RETRY_DELAYS_MS,
  MASTER_MONITOR_SIGNAL_SETTLE_MS,
  useMasterMonitor,
} from '../useMasterMonitor';
import type { MasterMonitorFxEntry } from '../../../shared/types/master-monitor.types';

type Status = { available: boolean; fxCount: number; latencySamples: number; error?: string; retryable?: boolean };
type Listed = { available: boolean; fx: MasterMonitorFxEntry[]; error?: string; retryable?: boolean };
type Applied = { restored: number; missing: string[]; available: boolean; error?: string };

const VSX: MasterMonitorFxEntry = {
  index: 0,
  pluginId: 'VST3-VSX-37a2e9e-def77725',
  name: 'VSX',
  enabled: true,
};

const STATUS_EMPTY: Status = { available: true, fxCount: 0, latencySamples: 0 };
const STATUS_LOADED: Status = { available: true, fxCount: 1, latencySamples: 0 };
const STATUS_FAILED: Status = {
  available: false,
  fxCount: 0,
  latencySamples: 0,
  error: 'Request timeout: masterMonitor.getStatus',
  retryable: true,
};
const STATUS_NO_CHAIN: Status = { available: false, fxCount: 0, latencySamples: 0 };
const LIST_VSX: Listed = { available: true, fx: [VSX] };
const LIST_TIMEOUT: Listed = {
  available: false,
  fx: [],
  error: 'Request timeout: masterMonitor.listFx',
  retryable: true,
};

const getStatus = jest.fn<() => Promise<Status>>();
const listFx = jest.fn<() => Promise<Listed>>();
const applyPersisted = jest.fn<() => Promise<Applied>>();
const getLevels = jest.fn(async () => ({ leftDb: -120, rightDb: -120, active: false }));
const listAvailableFx = jest.fn<() => Promise<{ fx: unknown[]; notReady?: boolean }>>(async () => ({ fx: [] }));
const captureState = jest.fn(async () => ({ success: true }));

let projectLoadedListeners: Array<() => void> = [];
let changedListeners: Array<(data: { op?: string }) => void> = [];
const offProjectLoaded = jest.fn();
const offChanged = jest.fn();

function installElectronApi(): void {
  (window as unknown as Record<string, unknown>).electronAPI = {
    masterMonitor: {
      getStatus,
      listFx,
      applyPersisted,
      getLevels,
      listAvailableFx,
      rescanAvailableFx: listAvailableFx,
      captureState,
      loadFx: jest.fn(async () => ({ success: true, index: 0 })),
      removeFx: jest.fn(async () => ({ success: true })),
      moveFx: jest.fn(async () => ({ success: true })),
      setFxEnabled: jest.fn(async () => ({ success: true })),
      showFxEditor: jest.fn(async () => ({ success: true })),
      onChanged: (callback: (data: { op?: string }) => void): (() => void) => {
        changedListeners.push(callback);
        return () => {
          offChanged();
          changedListeners = changedListeners.filter((cb) => cb !== callback);
        };
      },
    },
    engine: {
      onProjectLoaded: (callback: () => void): (() => void) => {
        projectLoadedListeners.push(callback);
        return () => {
          offProjectLoaded();
          projectLoadedListeners = projectLoadedListeners.filter((cb) => cb !== callback);
        };
      },
    },
  };
}

/** Run timers and the promise chains they start. */
async function advance(ms: number): Promise<void> {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });
}

const backoffTotal = MASTER_MONITOR_RETRY_DELAYS_MS.reduce((sum: number, ms: number) => sum + ms, 0);

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  getStatus.mockReset();
  listFx.mockReset();
  applyPersisted.mockReset();
  applyPersisted.mockResolvedValue({ restored: 1, missing: [], available: true });
  projectLoadedListeners = [];
  changedListeners = [];
  installElectronApi();
});

afterEach(() => {
  jest.useRealTimers();
});

describe('useMasterMonitor — the strip never latches hidden on a failed read', () => {
  it('the 2026-09-27 shape: the post-restore chain read timed out → the strip STAYS, and a re-probe fills it', async () => {
    getStatus.mockResolvedValueOnce(STATUS_EMPTY).mockResolvedValue(STATUS_LOADED);
    applyPersisted.mockResolvedValueOnce({ restored: 0, missing: ['VSX'], available: true });
    listFx.mockResolvedValueOnce(LIST_TIMEOUT).mockResolvedValue(LIST_VSX);

    const { result } = renderHook(() => useMasterMonitor({ playing: false }));
    await advance(0);

    expect(result.current.available).toBe(true);

    await advance(MASTER_MONITOR_RETRY_DELAYS_MS[0]);

    expect(result.current.available).toBe(true);
    expect(result.current.fx).toEqual([VSX]);
    // The chain was populated by then: no second rehydration.
    expect(applyPersisted).toHaveBeenCalledTimes(1);
  });

  it('a failed getStatus at boot re-probes on backoff and shows the strip once the engine answers', async () => {
    getStatus.mockResolvedValueOnce(STATUS_FAILED).mockResolvedValue(STATUS_LOADED);
    listFx.mockResolvedValue(LIST_VSX);

    const { result } = renderHook(() => useMasterMonitor({ playing: false }));
    await advance(0);
    expect(result.current.available).toBe(false);

    await advance(MASTER_MONITOR_RETRY_DELAYS_MS[0]);

    expect(result.current.available).toBe(true);
    expect(result.current.fx).toEqual([VSX]);
  });

  it('a thrown invoke is a failed probe too, not a verdict', async () => {
    getStatus.mockRejectedValueOnce(new Error('ipc gone')).mockResolvedValue(STATUS_LOADED);
    listFx.mockResolvedValue(LIST_VSX);

    const { result } = renderHook(() => useMasterMonitor({ playing: false }));
    await advance(0);
    await advance(MASTER_MONITOR_RETRY_DELAYS_MS[0]);

    expect(result.current.available).toBe(true);
  });

  it('the engine’s own "no chain" answer hides the strip and does not spin', async () => {
    getStatus.mockResolvedValue(STATUS_NO_CHAIN);

    const { result } = renderHook(() => useMasterMonitor({ playing: false }));
    await advance(0);
    await advance(backoffTotal + 10_000);

    expect(result.current.available).toBe(false);
    expect(getStatus).toHaveBeenCalledTimes(1);
  });

  it('the backoff is bounded; an engine projectLoaded re-arms it', async () => {
    getStatus.mockResolvedValue(STATUS_FAILED);
    listFx.mockResolvedValue(LIST_VSX);

    const { result } = renderHook(() => useMasterMonitor({ playing: false }));
    await advance(0);
    await advance(backoffTotal);
    const attempts = 1 + MASTER_MONITOR_RETRY_DELAYS_MS.length;
    expect(getStatus).toHaveBeenCalledTimes(attempts);

    await advance(120_000);
    expect(getStatus).toHaveBeenCalledTimes(attempts);

    getStatus.mockResolvedValue(STATUS_LOADED);
    act(() => {
      projectLoadedListeners.forEach((cb) => cb());
    });
    await advance(MASTER_MONITOR_SIGNAL_SETTLE_MS);

    expect(getStatus).toHaveBeenCalledTimes(attempts + 1);
    expect(result.current.available).toBe(true);
  });

  it('a masterMonitorChanged event re-reads the chain (a load that finished late)', async () => {
    getStatus.mockResolvedValue(STATUS_LOADED);
    listFx.mockResolvedValueOnce({ available: true, fx: [] }).mockResolvedValue(LIST_VSX);

    const { result } = renderHook(() => useMasterMonitor({ playing: false }));
    await advance(0);
    expect(result.current.fx).toEqual([]);

    act(() => {
      changedListeners.forEach((cb) => cb({ op: 'loadFx' }));
    });
    await advance(300);

    expect(result.current.fx).toEqual([VSX]);
  });

  it('a masterMonitorChanged event while hidden re-probes', async () => {
    getStatus.mockResolvedValueOnce(STATUS_NO_CHAIN).mockResolvedValue(STATUS_LOADED);
    listFx.mockResolvedValue(LIST_VSX);

    const { result } = renderHook(() => useMasterMonitor({ playing: false }));
    await advance(0);
    expect(result.current.available).toBe(false);

    act(() => {
      changedListeners.forEach((cb) => cb({ op: 'loadFx' }));
    });
    await advance(MASTER_MONITOR_SIGNAL_SETTLE_MS);

    expect(result.current.available).toBe(true);
  });
});

describe('useMasterMonitor — rehydration', () => {
  it('rehydrates an EMPTY engine chain once', async () => {
    getStatus.mockResolvedValueOnce(STATUS_EMPTY).mockResolvedValue(STATUS_LOADED);
    listFx.mockResolvedValue(LIST_VSX);

    renderHook(() => useMasterMonitor({ playing: false }));
    await advance(0);
    act(() => {
      projectLoadedListeners.forEach((cb) => cb());
    });
    await advance(MASTER_MONITOR_SIGNAL_SETTLE_MS);

    expect(applyPersisted).toHaveBeenCalledTimes(1);
    expect(getStatus).toHaveBeenCalledTimes(2);
  });

  it('never rehydrates a populated chain', async () => {
    getStatus.mockResolvedValue(STATUS_LOADED);
    listFx.mockResolvedValue(LIST_VSX);

    renderHook(() => useMasterMonitor({ playing: false }));
    await advance(0);

    expect(applyPersisted).not.toHaveBeenCalled();
  });

  it('a restore that did not run (its engine probe failed) is retried', async () => {
    getStatus.mockResolvedValue(STATUS_EMPTY);
    applyPersisted
      .mockResolvedValueOnce({ restored: 0, missing: [], available: false })
      .mockResolvedValue({ restored: 1, missing: [], available: true });
    listFx.mockResolvedValue(LIST_VSX);

    const { result } = renderHook(() => useMasterMonitor({ playing: false }));
    await advance(0);
    await advance(MASTER_MONITOR_RETRY_DELAYS_MS[0]);

    expect(applyPersisted).toHaveBeenCalledTimes(2);
    expect(result.current.fx).toEqual([VSX]);
  });
});

describe('useMasterMonitor — lifecycle', () => {
  it('unmount stops re-probing and unsubscribes', async () => {
    getStatus.mockResolvedValue(STATUS_FAILED);

    const { unmount } = renderHook(() => useMasterMonitor({ playing: false }));
    await advance(0);
    unmount();
    await advance(backoffTotal);

    expect(getStatus).toHaveBeenCalledTimes(1);
    expect(offProjectLoaded).toHaveBeenCalledTimes(1);
    expect(offChanged).toHaveBeenCalledTimes(1);
  });

  it('opened while the plug-ins are still scanned, the list of effects comes when that is done, and is not asked for after', async () => {
    getStatus.mockResolvedValue(STATUS_LOADED);
    listFx.mockResolvedValue(LIST_VSX);
    const found = { pluginId: 'gain', name: 'Gain' };
    listAvailableFx.mockResolvedValueOnce({ fx: [], notReady: true }).mockResolvedValueOnce({ fx: [], notReady: true }).mockResolvedValueOnce({ fx: [found], notReady: false });
    const { result } = renderHook(() => useMasterMonitor({ playing: false }));
    await advance(0);
    expect(result.current).toMatchObject({ availableFx: [], fxLoading: true });
    await advance(5000);
    expect(result.current).toMatchObject({ availableFx: [found], fxLoading: false });
    await advance(20_000);
    expect(listAvailableFx).toHaveBeenCalledTimes(3);
  });

  it('an effect whose window did not open says so, until one opens', async () => {
    getStatus.mockResolvedValue(STATUS_LOADED);
    listFx.mockResolvedValue(LIST_VSX);
    const open = jest.mocked(window.electronAPI.masterMonitor.showFxEditor);
    const { result } = renderHook(() => useMasterMonitor({ playing: false }));
    await advance(0);
    const press = async (): Promise<string | null> => { act(() => result.current.showFxEditor(0)); await advance(0); return result.current.lastError; };
    open.mockResolvedValueOnce({ success: false, error: 'It has no window' });
    expect(await press()).toBe('It has no window');
    open.mockRejectedValueOnce(new Error('The engine is gone'));
    expect(await press()).toBe('The engine is gone');
    expect(await press()).toBeNull();
  });
});
