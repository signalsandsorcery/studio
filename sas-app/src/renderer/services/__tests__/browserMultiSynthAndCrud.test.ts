import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { getBrowserPluginStateStore } from '../browserPluginState';
import { SURGE_INSTRUMENT_ID, useSurgeManifestForTests } from '../browserSurgePresets';
import {
  clearWasmInstrumentManifestsForTests,
  formatSimulacrumPresetBadge,
  SIMULACRUM_INSTRUMENT_ID,
  unwrapPlayablePresetId,
  useWasmInstrumentManifestForTests,
  type WasmPresetManifest,
} from '../browserWasmInstruments';
import { loadBrowserShim } from './loadBrowserShim';

const SURGE_MANIFEST = {
  schemaVersion: 1,
  assets: {},
  presets: [
    { id: 'factory/basses/attacky', name: 'Attacky', folder: 'Basses', category: 'Bass', role: 'bass', fxpPath: 'patches_factory/Basses/Attacky.fxp', shuffleEligible: true },
    { id: 'factory/basses/deep-end', name: 'Deep end', folder: 'Basses', category: 'Bass', role: 'bass', fxpPath: 'patches_factory/Basses/Deep end.fxp', shuffleEligible: true },
    { id: 'factory/pads/aurora', name: 'Aurora', folder: 'Pads', category: 'Pads', role: 'pad', fxpPath: 'patches_factory/Pads/Aurora.fxp', shuffleEligible: true },
  ],
};

const OPEN303_MANIFEST: WasmPresetManifest = {
  schemaVersion: 1,
  assets: {},
  presets: [
    { id: 'acid/classic-squelch', name: 'Classic Squelch', category: 'Acid Classic', role: 'bass', fxpPath: 'acid/classic-squelch.json', shuffleEligible: true },
    { id: 'acid/deep-sub-303', name: 'Deep Sub 303', category: 'Deep Sub', role: 'bass', fxpPath: 'acid/deep-sub-303.json', shuffleEligible: true },
    { id: 'acid/acid-arp', name: 'Acid Arp', category: 'Acid Arp', role: 'arp', fxpPath: 'acid/acid-arp.json', shuffleEligible: true },
  ],
};

const PLAITS_MANIFEST: WasmPresetManifest = {
  schemaVersion: 1,
  assets: {},
  presets: [
    { id: 'chords/velvet-organ', name: 'Velvet Organ', category: 'Chords & Pads', role: 'pad', fxpPath: 'chords/velvet-organ.json', shuffleEligible: true },
    { id: 'chords/warm-fifth', name: 'Warm Fifth', category: 'Chords & Pads', role: 'pad', fxpPath: 'chords/warm-fifth.json', shuffleEligible: true },
    { id: 'fm/glass-lead', name: 'Glass Lead', category: 'FM & Phase', role: 'lead', fxpPath: 'fm/glass-lead.json', shuffleEligible: true },
  ],
};

interface ShimApi {
  undo: { undo(): Promise<{ label?: string }>; redo(): Promise<{ label?: string }> };
  pluginHost: { invoke(plugin: string, method: string, args?: unknown[], sceneId?: string): Promise<unknown> };
}

describe('Multi-synth Wasm switching, active-synth shuffle, and headless preset CRUD', () => {
  beforeEach(() => {
    localStorage.clear();
    useSurgeManifestForTests(null);
    clearWasmInstrumentManifestsForTests();
  });

  afterEach(() => {
    useSurgeManifestForTests(null);
    clearWasmInstrumentManifestsForTests();
    localStorage.clear();
  });

  it('keeps Surge XT as default, switches tracks across synths with role-matched defaults, shuffles within the active synth, and supports Undo/Redo', async () => {
    useSurgeManifestForTests(SURGE_MANIFEST);
    useWasmInstrumentManifestForTests('open303-wasm', OPEN303_MANIFEST);
    useWasmInstrumentManifestForTests('plaits-wasm', PLAITS_MANIFEST);

    const api = loadBrowserShim<ShimApi>(() => getBrowserPluginStateStore().clearTracksAndSceneData());
    const bassPanel = '@signalsandsorcery/bass-generator';
    const invoke = (method: string, args: unknown[] = [], plugin = bassPanel) =>
      api.pluginHost.invoke(plugin, method, args, 'scene-1');

    const instruments = (await invoke('getAvailableInstruments')) as Array<{ id: string; isDefault: boolean }>;
    expect(instruments.map((i) => i.id)).toEqual([
      SURGE_INSTRUMENT_ID,
      'plaits-wasm',
      'open303-wasm',
      'web-synth',
    ]);
    expect(instruments[0].isDefault).toBe(true);

    // Newly created bass track defaults to Surge XT
    const created = (await invoke('createTrack', [{ name: 'Bass 1', role: 'bass' }])) as { id: string };
    const initialSound = (await invoke('getTrackSound', [created.id])) as { instrumentId: string; label: string };
    expect(initialSound.instrumentId).toBe(SURGE_INSTRUMENT_ID);
    expect(initialSound.label).toBe('Attacky');

    // Switch track instrument to Open303 -> auto-selects a bass-role Open303 preset
    await invoke('setTrackInstrument', [created.id, 'open303-wasm']);
    const afterSwitch = (await invoke('getTrackSound', [created.id])) as { instrumentId: string; label: string };
    expect(afterSwitch.instrumentId).toBe('open303-wasm');
    expect(afterSwitch.label).toBe('Classic Squelch');

    const trackPlugins = (await invoke('getTrackPlugins', [created.id])) as Array<{ name: string; instrumentId: string }>;
    expect(trackPlugins).toEqual([
      expect.objectContaining({ name: 'Open303 Acid Bass', instrumentId: 'open303-wasm' }),
    ]);

    // Shuffle stays inside Open303 bass presets
    const shuffled = (await invoke('shufflePreset', [created.id, []])) as { presetName: string; presetCategory: string };
    expect(shuffled.presetName).toBe('Deep Sub 303');
    expect(shuffled.presetCategory).toBe('Deep Sub');

    // Undo shuffle -> Classic Squelch; Undo instrument switch -> back to Surge XT!
    await api.undo.undo();
    expect(((await invoke('getTrackSound', [created.id])) as { label: string }).label).toBe('Classic Squelch');
    await api.undo.undo();
    const reverted = (await invoke('getTrackSound', [created.id])) as { instrumentId: string; label: string };
    expect(reverted.instrumentId).toBe(SURGE_INSTRUMENT_ID);
    expect(reverted.label).toBe('Attacky');
  });

  it('drives category listing, search, favorites, and user preset CRUD 100% headlessly via pluginHost.invoke', async () => {
    useSurgeManifestForTests(SURGE_MANIFEST);
    useWasmInstrumentManifestForTests('plaits-wasm', PLAITS_MANIFEST);

    const api = loadBrowserShim<ShimApi>(() => getBrowserPluginStateStore().clearTracksAndSceneData());
    const padPanel = '@signalsandsorcery/pad-generator';
    const invoke = (method: string, args: unknown[] = []) =>
      api.pluginHost.invoke(padPanel, method, args, 'scene-1');

    const categories = (await invoke('getSynthCategories', ['plaits-wasm', 'pad'])) as string[];
    expect(categories[0]).toBe('Chords & Pads');

    const createdUser = (await invoke('saveUserSynthPreset', [{
      name: 'My Lush Plaits Pad',
      sourcePresetId: 'plaits:chords/velvet-organ',
      category: 'Ambient Custom',
      role: 'pad',
      instrumentId: 'plaits-wasm',
    }])) as { id: string; name: string; sourcePresetId: string };

    expect(createdUser.id.startsWith('user-preset:')).toBe(true);
    expect(unwrapPlayablePresetId(createdUser.id)).toBe('plaits:chords/velvet-organ');

    // Toggle favorite
    const favResp = (await invoke('toggleFavoriteSynthPreset', [createdUser.id])) as { favorite: boolean };
    expect(favResp.favorite).toBe(true);

    const favList = (await invoke('listSynthPresets', [{
      instrumentId: 'plaits-wasm',
      favoritesOnly: true,
    }])) as Array<{ id: string; name: string }>;
    expect(favList.map((p) => p.id)).toEqual([createdUser.id]);

    // Rename user preset
    const renamed = (await invoke('renameUserSynthPreset', [createdUser.id, { name: 'Starlight Choir' }])) as { name: string };
    expect(renamed.name).toBe('Starlight Choir');

    const searched = (await invoke('listSynthPresets', [{
      instrumentId: 'plaits-wasm',
      query: 'starlight',
    }])) as Array<{ id: string; name: string }>;
    expect(searched).toHaveLength(1);
    expect(searched[0].name).toBe('Starlight Choir');

    // Delete user preset
    const del = (await invoke('deleteUserSynthPreset', [createdUser.id])) as { deleted: boolean };
    expect(del.deleted).toBe(true);

    const afterDelete = (await invoke('listSynthPresets', [{
      instrumentId: 'plaits-wasm',
      userOnly: true,
    }])) as unknown[];
    expect(afterDelete).toHaveLength(0);
  });

  it('promotes Simulacrum as default over Surge XT and formats obfuscated badges without source synth names', async () => {
    useSurgeManifestForTests(SURGE_MANIFEST);
    useWasmInstrumentManifestForTests(SIMULACRUM_INSTRUMENT_ID, {
      schemaVersion: 1,
      presets: [
        {
          id: 'sim_1111222233334444',
          name: 'TUC Funk Buzzes',
          category: 'Basses',
          role: 'bass',
          registers: ['Hi'],
          desktopCategories: ['Basses-Hi'],
          patchPath: 'patches/sim_1111222233334444.json',
          shuffleEligible: true,
        },
        {
          id: 'sim_5555666677778888',
          name: 'Slap Snapper',
          category: 'Basses',
          role: 'bass',
          registers: ['Hi'],
          desktopCategories: ['Basses-Hi'],
          patchPath: 'patches/sim_5555666677778888.json',
          shuffleEligible: true,
        },
        {
          id: 'sim_9999aaaabbbbcccc',
          name: 'Sub Cavern',
          category: 'Basses',
          role: 'bass',
          registers: ['Low'],
          desktopCategories: ['Basses-Low'],
          patchPath: 'patches/sim_9999aaaabbbbcccc.json',
          shuffleEligible: true,
        },
      ],
    });

    expect(formatSimulacrumPresetBadge('TUC Funk Buzzes', 'Basses-Hi')).toBe(
      'TUC Funk Buzzes (Basses-Hi)',
    );

    const api = loadBrowserShim<ShimApi>(() => getBrowserPluginStateStore().clearTracksAndSceneData());
    const invoke = (method: string, args: unknown[] = []) =>
      api.pluginHost.invoke('@signalsandsorcery/synth-generator', method, args, 'scene-1');

    const engines = (await invoke('getBrowserSynthEngines')) as Array<{
      id: string;
      name: string;
      isDefault: boolean;
    }>;
    expect(engines[0]).toMatchObject({
      id: SIMULACRUM_INSTRUMENT_ID,
      name: 'Simulacrum',
      isDefault: true,
    });
    const surgeEngine = engines.find((e) => e.id === SURGE_INSTRUMENT_ID);
    expect(surgeEngine?.isDefault).toBe(false);

    const created = (await invoke('addTrack', [{ name: 'Funk Bass', role: 'bass' }])) as {
      id: string;
      dbId?: string;
    };
    // Write upper-register bass MIDI notes (median >= 41 -> Basses-Hi)
    await invoke('writeMidiClip', [
      created.id,
      {
        startTime: 0,
        endTime: 4,
        tempo: 120,
        notes: [
          { pitch: 48, startBeat: 0, durationBeats: 0.5, velocity: 100 },
          { pitch: 50, startBeat: 0.5, durationBeats: 0.5, velocity: 95 },
          { pitch: 55, startBeat: 1.0, durationBeats: 0.5, velocity: 102 },
        ],
      },
    ]);

    const shuffled = (await invoke('shufflePreset', [
      created.id,
      [],
      { description: 'funk slap bass' },
    ])) as { presetName: string; presetCategory: string };

    expect(shuffled.presetCategory).toBe('Basses-Hi');
    expect(['TUC Funk Buzzes (Basses-Hi)', 'Slap Snapper (Basses-Hi)']).toContain(
      shuffled.presetName,
    );
    expect(shuffled.presetName).not.toMatch(/diva|serum|surge|vital/i);

    const sound = (await invoke('getTrackSound', [created.dbId ?? created.id])) as {
      instrumentId: string;
      label: string;
    };
    expect(sound.instrumentId).toBe(SIMULACRUM_INSTRUMENT_ID);
    expect(sound.label).toBe(shuffled.presetName);
  });
});
