import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

jest.mock(
  '@signalsandsorcery/plugin-sdk',
  () => ({
    PluginError: class PluginError extends Error {
      code: string;
      constructor(code: string, message: string) {
        super(message);
        this.code = code;
      }
    },
  }),
  { virtual: true },
);

import { BrowserPluginStateStore } from '../browserPluginState';
import { RendererPluginHost } from '../renderer-plugin-host';

const STORAGE_KEY = 'sas-web-plugin-state-v1';

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (i: number) => Array.from(map.keys())[i] ?? null,
    removeItem: (k: string) => {
      map.delete(k);
    },
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
  };
}

describe('Browser mode Delete Track confirm -> BrowserPluginStateStore & localStorage cleanup', () => {
  const origElectronApi = (window as unknown as { electronAPI?: unknown }).electronAPI;
  const origStorageDescriptor = Object.getOwnPropertyDescriptor(window, 'localStorage');

  beforeEach(() => {
    const storage = createMemoryStorage();
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      value: storage,
    });
  });

  afterEach(() => {
    if (origStorageDescriptor) {
      Object.defineProperty(window, 'localStorage', origStorageDescriptor);
    }
    if (origElectronApi === undefined) {
      delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    } else {
      (window as unknown as { electronAPI?: unknown }).electronAPI = origElectronApi;
    }
    jest.restoreAllMocks();
  });

  it('removes track from BrowserPluginStateStore & localStorage on deleteTrack with zero console errors', async () => {
    const store = new BrowserPluginStateStore();
    const removedIds: string[] = [];
    store.setOnTrackRemoved((id) => {
      removedIds.push(id);
    });

    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    (window as unknown as { electronAPI: unknown }).electronAPI = {
      pluginHost: {
        invoke: async (
          pluginId: string,
          method: string,
          args: unknown[] = [],
          activeSceneId?: string | null,
        ) => store.invoke(pluginId, method, args, activeSceneId).result,
      },
    };

    const host = new RendererPluginHost('@signalsandsorcery/drum-generator');
    host._setActiveSceneId('scene-1');

    const created = (await host.invoke('createTrack', { name: 'Kick' })) as { id: string };
    expect(created.id).toBeTruthy();

    const rawBefore = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? '{}') as {
      tracks?: Array<{ id: string }>;
    };
    expect(rawBefore.tracks?.map((t) => t.id)).toContain(created.id);

    await host.deleteTrack(created.id);

    expect(await host.getPluginTracks()).toEqual([]);
    expect(store.listAllTracks()).toEqual([]);
    expect(removedIds).toEqual([created.id]);

    // Verify localStorage has zero orphaned tracks on fresh store reload
    const rawAfter = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? '{}') as {
      tracks?: Array<{ id: string }>;
    };
    expect(rawAfter.tracks).toEqual([]);
    const reloaded = new BrowserPluginStateStore();
    expect(reloaded.listAllTracks()).toEqual([]);
    expect(errSpy).not.toHaveBeenCalled();
  });

  it('syncs audioEngine on removeTrack/deleteTrack in browserElectronApiShim.ts', () => {
    const shimSrc = fs.readFileSync(path.resolve(__dirname, '../browserElectronApiShim.ts'), 'utf8');
    expect(shimSrc).toContain("method === 'removeTrack'");
    expect(shimSrc).toContain("method === 'deleteTrack'");
    expect(shimSrc).toContain('audioEngine.syncTracks(getBrowserPluginStateStore().listAllTracks());');
  });
});
