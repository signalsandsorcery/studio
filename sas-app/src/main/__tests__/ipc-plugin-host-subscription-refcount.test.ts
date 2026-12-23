/**
 * pluginHost:subscribe / pluginHost:unsubscribe are reference-counted per
 * `${pluginId}:${eventName}` (S-019, 2026-09-26).
 *
 * Main keeps ONE forwarder per plugin+event; every renderer subscriber of it
 * listens on the same `pluginHost:event:<plugin>:<event>` channel. The old
 * keyed removal tore that forwarder down on the FIRST unsubscribe, deafening
 * every other subscriber — e.g. panel-core's `onEngineReady` re-adoption (and
 * the SDK's usePanelBus re-read that now rides the same event) going quiet
 * when a sibling component of the same panel unmounted.
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MockFn = jest.Mock<(...args: any[]) => any>;

const ipcHandlers: Record<string, (...args: unknown[]) => Promise<unknown>> = {};

jest.mock('electron', () => ({
  ipcMain: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    handle: jest.fn().mockImplementation((...ipcArgs: any[]) => {
      ipcHandlers[ipcArgs[0] as string] = ipcArgs[1] as (...args: unknown[]) => Promise<unknown>;
    }),
  },
}));

const engineReadyListeners: Array<() => void> = [];
const levelListeners = new Set<() => void>();
const mockHost = {
  onPanelBusLevels: jest.fn((listener: () => void) => {
    levelListeners.add(listener);
    return (): void => { levelListeners.delete(listener); };
  }) as MockFn,
  onEngineReady: jest.fn((listener: () => void) => {
    engineReadyListeners.push(listener);
    return (): void => {
      const i = engineReadyListeners.indexOf(listener);
      if (i >= 0) engineReadyListeners.splice(i, 1);
    };
  }) as MockFn,
};

jest.mock('../services/plugin-registry', () => ({
  PluginRegistry: {
    getInstance: jest.fn().mockReturnValue({
      get: () => ({ host: mockHost }),
      notifySceneChanged: jest.fn(),
    }),
  },
}));

jest.mock('../services/plugin-host-impl', () => ({
  PluginHostImpl: jest.fn(),
}));

jest.mock('../services/panel-bus-level-stream', () => ({ wirePanelBusStreamWindow: jest.fn() }));

import { registerPluginHostHandlers, cleanupPluginHostSubscriptions } from '../ipc-plugin-host';

const PLUGIN = '@signalsandsorcery/drum-generator';
const CHANNEL = `pluginHost:event:${PLUGIN}:engineReady`;

describe('pluginHost subscription refcount', () => {
  const send = jest.fn() as MockFn;
  const subscribe = (): Promise<unknown> => ipcHandlers['pluginHost:subscribe']({}, PLUGIN, 'engineReady');
  const unsubscribe = (): Promise<unknown> => ipcHandlers['pluginHost:unsubscribe']({}, PLUGIN, 'engineReady');
  const fireEngineReady = (): void => {
    for (const l of [...engineReadyListeners]) l();
  };

  beforeEach(() => {
    cleanupPluginHostSubscriptions();
    engineReadyListeners.length = 0;
    send.mockReset();
    registerPluginHostHandlers(() => ({ webContents: { send } }) as never);
  });

  it('one subscriber leaving does not deafen the others', async () => {
    await subscribe(); // panel-core track re-adoption
    await subscribe(); // usePanelBus re-read
    await unsubscribe(); // one of them unmounts

    fireEngineReady();
    expect(send).toHaveBeenCalledWith(CHANNEL);
  });

  it('keeps exactly one main-side forwarder however many subscribe', async () => {
    await subscribe();
    await subscribe();
    await subscribe();
    expect(engineReadyListeners).toHaveLength(1);
    fireEngineReady();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('tears the forwarder down when the LAST subscriber leaves', async () => {
    await subscribe();
    await subscribe();
    await unsubscribe();
    await unsubscribe();
    expect(engineReadyListeners).toHaveLength(0);

    fireEngineReady();
    expect(send).not.toHaveBeenCalled();
  });

  it('an unmatched unsubscribe is a harmless no-op and does not go negative', async () => {
    await unsubscribe();
    await subscribe();
    fireEngineReady();
    expect(send).toHaveBeenCalledTimes(1);
    await unsubscribe();
    expect(engineReadyListeners).toHaveLength(0);
  });

  it('a meter that goes before its subscription is made leaves nobody listening', async () => {
    const call = (what: 'subscribe' | 'unsubscribe'): Promise<unknown> => ipcHandlers[`pluginHost:${what}`]({}, PLUGIN, 'panelBusLevels');
    await Promise.all([call('subscribe'), call('unsubscribe')]);
    expect(levelListeners.size).toBe(0);
    await Promise.all([call('subscribe'), call('unsubscribe'), call('subscribe')]);
    expect(levelListeners.size).toBe(1);
    await call('unsubscribe');
    expect(levelListeners.size).toBe(0);
  });

  it('cleanup resets the counts', async () => {
    await subscribe();
    await subscribe();
    cleanupPluginHostSubscriptions();
    expect(engineReadyListeners).toHaveLength(0);

    await subscribe();
    await unsubscribe();
    expect(engineReadyListeners).toHaveLength(0);
  });
});
