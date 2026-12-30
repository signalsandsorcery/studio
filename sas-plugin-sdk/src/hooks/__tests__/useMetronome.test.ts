import { describe, it, expect, jest } from '@jest/globals';
import {
  METRONOME_UNSUPPORTED_REASON,
  createMetronomeController,
  normalizeMetronomeState,
  type MetronomeSnapshot,
} from '../useMetronome';
import type { PluginHost, PluginMetronomeState } from '../../types/plugin-sdk.types';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe('normalizeMetronomeState', () => {
  it('forces enabled=false and supplies default reason when unsupported', () => {
    expect(normalizeMetronomeState({ enabled: true, supported: false })).toEqual({
      enabled: false,
      supported: false,
      note: METRONOME_UNSUPPORTED_REASON,
    });
    expect(normalizeMetronomeState({ enabled: false, supported: false, reason: 'No click' })).toEqual({
      enabled: false,
      supported: false,
      note: 'No click',
    });
  });

  it('clears note when supported', () => {
    expect(normalizeMetronomeState({ enabled: true, supported: true, reason: 'ignored' })).toEqual({
      enabled: true,
      supported: true,
      note: null,
    });
  });
});

describe('createMetronomeController', () => {
  it('stays inert when host omits getMetronome or setMetronome', async () => {
    const onChange = jest.fn<(snapshot: MetronomeSnapshot) => void>();
    const host = {} as PluginHost;
    const controller = createMetronomeController(host, onChange);

    expect(controller.snapshot).toEqual({
      available: false,
      enabled: false,
      supported: false,
      busy: false,
      note: null,
    });

    const dispose = controller.start();
    await controller.refresh();
    await controller.setEnabled(true);
    await controller.toggle();
    dispose();

    expect(onChange).not.toHaveBeenCalled();
  });

  it('reads initial state, toggles on/off, guards concurrent calls, and follows onMetronomeChange', async () => {
    let engineState: PluginMetronomeState = { enabled: false, supported: true };
    const listeners: Array<() => void> = [];
    const unsub = jest.fn();
    const pendingSet = deferred<PluginMetronomeState>();

    const getMetronome = jest.fn(async () => engineState);
    const setMetronome = jest.fn((next: boolean) => {
      if (next) return pendingSet.promise;
      engineState = { enabled: false, supported: true };
      return Promise.resolve(engineState);
    });
    const onMetronomeChange = jest.fn((cb: () => void) => {
      listeners.push(cb);
      return unsub;
    });

    const host = { getMetronome, setMetronome, onMetronomeChange } as unknown as PluginHost;
    const snapshots: MetronomeSnapshot[] = [];
    const controller = createMetronomeController(host, (snap) => snapshots.push(snap));

    const dispose = controller.start();
    await flush();
    expect(controller.snapshot).toEqual({
      available: true,
      enabled: false,
      supported: true,
      busy: false,
      note: null,
    });

    const firstToggle = controller.toggle();
    expect(controller.snapshot.busy).toBe(true);
    // Concurrent toggle while busy is ignored.
    await controller.toggle();
    expect(setMetronome).toHaveBeenCalledTimes(1);
    expect(setMetronome).toHaveBeenCalledWith(true);

    engineState = { enabled: true, supported: true };
    pendingSet.resolve(engineState);
    await firstToggle;
    expect(controller.snapshot).toEqual({
      available: true,
      enabled: true,
      supported: true,
      busy: false,
      note: null,
    });

    await controller.toggle();
    expect(setMetronome).toHaveBeenCalledWith(false);
    expect(controller.snapshot.enabled).toBe(false);

    // External change triggers refresh.
    engineState = { enabled: true, supported: true };
    expect(listeners).toHaveLength(1);
    listeners[0]();
    await flush();
    expect(controller.snapshot.enabled).toBe(true);

    dispose();
    expect(unsub).toHaveBeenCalledTimes(1);
  });

  it('ignores late async resolutions after dispose', async () => {
    const pendingRead = deferred<PluginMetronomeState>();
    const unsub = jest.fn();
    const host = {
      getMetronome: jest.fn(() => pendingRead.promise),
      setMetronome: jest.fn(async (enabled: boolean) => ({ enabled, supported: true })),
      onMetronomeChange: jest.fn(() => unsub),
    } as unknown as PluginHost;

    const onChange = jest.fn<(snapshot: MetronomeSnapshot) => void>();
    const controller = createMetronomeController(host, onChange);
    const dispose = controller.start();
    dispose();

    pendingRead.resolve({ enabled: true, supported: true });
    await flush();

    expect(unsub).toHaveBeenCalledTimes(1);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('exposes unsupported reason and blocks toggle when engine has no metronome', async () => {
    const setMetronome = jest.fn(async (enabled: boolean) => ({ enabled, supported: false }));
    const host = {
      getMetronome: jest.fn(async () => ({ enabled: false, supported: false, reason: 'No click' })),
      setMetronome,
    } as unknown as PluginHost;

    const controller = createMetronomeController(host, () => undefined);
    const dispose = controller.start();
    await flush();

    expect(controller.snapshot).toEqual({
      available: true,
      enabled: false,
      supported: false,
      busy: false,
      note: 'No click',
    });

    await controller.toggle();
    expect(setMetronome).not.toHaveBeenCalled();
    dispose();
  });

  it('surfaces read and write errors in note and clears busy', async () => {
    const getMetronome = jest.fn<() => Promise<PluginMetronomeState>>()
      .mockRejectedValueOnce(new Error('read boom'))
      .mockResolvedValueOnce({ enabled: true, supported: true });
    const setMetronome = jest.fn<() => Promise<PluginMetronomeState>>()
      .mockRejectedValueOnce(new Error('write boom'));

    const host = { getMetronome, setMetronome } as unknown as PluginHost;
    const controller = createMetronomeController(host, () => undefined);
    const dispose = controller.start();
    await flush();

    expect(controller.snapshot).toMatchObject({
      enabled: false,
      supported: false,
      busy: false,
      note: 'read boom',
    });

    await controller.refresh();
    expect(controller.snapshot).toMatchObject({
      enabled: true,
      supported: true,
      busy: false,
      note: null,
    });

    await controller.toggle();
    expect(controller.snapshot).toMatchObject({
      enabled: true,
      supported: true,
      busy: false,
      note: 'write boom',
    });
    dispose();
  });
});
