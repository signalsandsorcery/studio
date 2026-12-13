/**
 * S-411: `readTrackOnsets` runs on the plugin's SERIALIZED invoke chain, like exportTrackAudio (mgmt's ruling: a cold
 * read is a bounce and queues with the other heavy calls) — a later call on the same plugin waits for it.
 * Same harness as ipc-plugin-host.test.ts (captured ipcMain handlers, a mock host).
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

const mockHost: Record<string, unknown> = {
  _setActiveSceneId: jest.fn() as MockFn,
  getActiveSceneId: jest.fn().mockReturnValue('scene-1') as MockFn,
  createTrack: (jest.fn() as MockFn).mockResolvedValue({ id: 'track-1', name: 'Test' }),
  readTrackOnsets: jest.fn() as MockFn,
};
const mockRegistryGet = jest.fn().mockReturnValue({ host: mockHost }) as MockFn;
const mockNotifySceneChanged = (jest.fn() as MockFn).mockResolvedValue(undefined);

jest.mock('../services/plugin-registry', () => ({
  PluginRegistry: {
    getInstance: jest.fn().mockReturnValue({
      get: (...args: unknown[]) => mockRegistryGet(...args),
      notifySceneChanged: (...args: unknown[]) => mockNotifySceneChanged(...args),
    }),
  },
}));
jest.mock('../services/plugin-host-impl', () => ({ PluginHostImpl: jest.fn() }));

import { registerPluginHostHandlers, cleanupPluginHostSubscriptions } from '../ipc-plugin-host';

const PLUGIN_ID = 'test-plugin';
const invoke = (...args: unknown[]): Promise<unknown> => ipcHandlers['pluginHost:invoke']({}, ...args);
const flushAll = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
};

describe('pluginHost:invoke — readTrackOnsets routing (S-411)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    cleanupPluginHostSubscriptions();
    mockRegistryGet.mockReturnValue({ host: mockHost });
    mockNotifySceneChanged.mockResolvedValue(undefined);
    (mockHost.createTrack as MockFn).mockResolvedValue({ id: 'track-1', name: 'Test' });
    registerPluginHostHandlers(() => ({ webContents: { send: jest.fn() } }) as unknown as import('electron').BrowserWindow);
  });

  it('a createTrack on the same plugin waits until the reading has finished (serialized)', async () => {
    const events: string[] = [];
    let finish!: (v: null) => void;
    const bouncing = new Promise<null>((r) => {
      finish = r;
    });
    (mockHost.readTrackOnsets as MockFn).mockImplementationOnce(async () => {
      events.push('onsets:start');
      const v = await bouncing;
      events.push('onsets:end');
      return v;
    });
    (mockHost.createTrack as MockFn).mockImplementationOnce(async () => {
      events.push('create:done');
      return { id: 't1', name: 'A' };
    });

    const pOnsets = invoke(PLUGIN_ID, 'readTrackOnsets', ['track-db-1', { maxCount: 64 }], 'scene-1');
    const pCreate = invoke(PLUGIN_ID, 'createTrack', [{ name: 'A' }], 'scene-1');
    await flushAll();
    expect(events).toEqual(['onsets:start']);

    finish(null);
    await expect(pOnsets).resolves.toBeNull();
    await pCreate;
    expect(events).toEqual(['onsets:start', 'onsets:end', 'create:done']);
    expect(mockHost.readTrackOnsets as MockFn).toHaveBeenCalledWith('track-db-1', { maxCount: 64 });
  });
});
