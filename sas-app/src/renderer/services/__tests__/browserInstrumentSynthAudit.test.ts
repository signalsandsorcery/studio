import { describe, it, expect, afterEach, jest } from '@jest/globals';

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

describe('Browser mode instrument & synth pluginHost audit', () => {
  const origElectronApi = (window as unknown as { electronAPI?: unknown }).electronAPI;

  afterEach(() => {
    if (origElectronApi === undefined) {
      delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    } else {
      (window as unknown as { electronAPI?: unknown }).electronAPI = origElectronApi;
    }
    jest.restoreAllMocks();
  });

  it('returns { root, version: "", flat: [], folders: [] } for scanInstrumentLibrary("opfs://browser-packs")', async () => {
    const store = new BrowserPluginStateStore();
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      pluginHost: {
        invoke: async (
          pluginId: string,
          method: string,
          args: unknown[] = [],
          activeSceneId?: string | null,
        ) => {
          const handled = store.invoke(pluginId, method, args, activeSceneId);
          if (handled.handled) return handled.result;
          if (
            method === 'getTrackPlugins' ||
            method === 'getAvailableInstruments' ||
            method === 'getPresetCategories' ||
            method === 'getPluginPresets'
          ) {
            return [];
          }
          return null;
        },
      },
    };

    const instHost = new RendererPluginHost('@signalsandsorcery/instrument-generator');
    instHost._setActiveSceneId('scene-1');
    const scan = await instHost.scanInstrumentLibrary('opfs://browser-packs');
    expect(scan).toEqual({
      root: 'opfs://browser-packs',
      version: '',
      flat: [],
      folders: [],
    });
    expect(scan.flat.length).toBe(0);
    expect(scan.folders.length).toBe(0);
    expect(await instHost.getPluginTracks()).toEqual([]);

    const samplerRes = (await instHost.invoke('setTrackInstrumentSampler', 'trk-1', [])) as {
      success: boolean;
    };
    expect(samplerRes.success).toBe(true);

    const synthHost = new RendererPluginHost('@signalsandsorcery/synth-generator');
    synthHost._setActiveSceneId('scene-1');
    expect(await synthHost.getPluginTracks()).toEqual([]);
    expect(await synthHost.invoke('getPresetCategories')).toEqual([]);
    expect(await synthHost.invoke('getPluginPresets')).toEqual([]);
    expect(await synthHost.invoke('getAvailableInstruments')).toEqual([]);
    expect(await synthHost.invoke('getTrackPlugins', 'trk-1')).toEqual([]);
    expect(await synthHost.invoke('shufflePreset')).toEqual({
      presetName: 'Init Saw',
      presetCategory: 'synth',
    });
  });
});
