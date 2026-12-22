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

  it('exposes virtual Web synth zones and assigns the flute voice through the SDK', async () => {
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
    expect(scan.root).toBe('opfs://browser-packs');
    expect(scan.flat.map(f => f.categoryId)).toEqual(['flute', 'flute', 'keys', 'keys']);
    expect(scan.folders).toHaveLength(0);
    expect(await instHost.getPluginTracks()).toEqual([]);
    const track = store.addTrack('@signalsandsorcery/instrument-generator', {}, 'scene-1');
    await instHost.setTrackInstrumentSampler(track.id, {
      name: 'Flute',
      zones: [{
        samplePath: scan.root + '/flute/' + scan.flat[0].filename,
        rootKey: 60,
        minKey: 0,
        maxKey: 127,
        openEnded: true,
      }],
    });
    expect(store.listAllTracks().find(t => t.id === track.id)?.meta?.presetId).toBe('lead-soft-sine');

    const synthHost = new RendererPluginHost('@signalsandsorcery/synth-generator');
    synthHost._setActiveSceneId('scene-1');
    expect(await synthHost.getPluginTracks()).toEqual([]);
    expect(await synthHost.getPresetCategories('Surge XT')).toEqual([]);
    expect(await synthHost.getPluginPresets()).toEqual([]);
    expect(await synthHost.getAvailableInstruments()).toEqual([]);
    expect(await synthHost.getTrackPlugins('trk-1')).toEqual([]);
    const synth = store.addTrack('@signalsandsorcery/synth-generator', {}, 'scene-1');
    const first = await synthHost.shufflePreset(synth.id);
    const second = await synthHost.shufflePreset(synth.id, [first.presetName]);
    expect(second.presetName).not.toBe(first.presetName);
    expect(second.presetCategory).toBe('lead');
    expect(store.getTrackInfo('@signalsandsorcery/instrument-generator', track.id, 'scene-1')?.meta?.presetId).toBe('lead-soft-sine');
  });
});
