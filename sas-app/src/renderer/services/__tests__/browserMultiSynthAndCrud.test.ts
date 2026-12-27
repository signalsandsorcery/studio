import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { getBrowserPluginStateStore } from '../browserPluginState';
import { SURGE_INSTRUMENT_ID, useSurgeManifestForTests } from '../browserSurgePresets';
import {
  clearWasmInstrumentManifestsForTests,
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

  it('keeps instrumentId, presetId, and getTrackSound synchronized across preset picker updateTrack and Undo/Redo', async () => {
    useSurgeManifestForTests(SURGE_MANIFEST);
    useWasmInstrumentManifestForTests('open303-wasm', OPEN303_MANIFEST);
    useWasmInstrumentManifestForTests('plaits-wasm', PLAITS_MANIFEST);
    const api = loadBrowserShim<ShimApi>(() => getBrowserPluginStateStore().clearTracksAndSceneData());
    const bassPlugin = '@signalsandsorcery/bass-generator';
    const invoke = (method: string, args: unknown[] = []) => api.pluginHost.invoke(bassPlugin, method, args, 'scene-1');

    const created = (await invoke('createTrack', [{ name: 'Acid Bass', role: 'bass' }])) as { id: string };
    expect(await invoke('getTrackSound', [created.id])).toMatchObject({
      instrumentId: SURGE_INSTRUMENT_ID,
      label: 'Attacky',
    });

    // 1. Switch engine from Surge XT -> Open303
    await invoke('setTrackInstrument', [created.id, 'open303-wasm']);
    expect(await invoke('getTrackSound', [created.id])).toMatchObject({
      instrumentId: 'open303-wasm',
      label: 'Classic Squelch',
    });

    // 2. Select another Open303 preset via updateTrack (as BrowserWebSynthPresetPicker does)
    await invoke('updateTrack', [created.id, { meta: { presetId: 'open303:acid/deep-sub-303' } }]);
    expect(await invoke('getTrackSound', [created.id])).toMatchObject({
      instrumentId: 'open303-wasm',
      label: 'Deep Sub 303',
    });

    // 3. Switch engine from Open303 -> Plaits via updateTrack presetId alone (verifies inferred instrumentId sync)
    await invoke('updateTrack', [created.id, { meta: { presetId: 'plaits:fm/glass-lead' } }]);
    expect(await invoke('getTrackSound', [created.id])).toMatchObject({
      instrumentId: 'plaits-wasm',
      label: 'Glass Lead',
    });
    const trackNow = getBrowserPluginStateStore().getTrackInfo(bassPlugin, created.id, 'scene-1');
    expect(trackNow?.meta?.instrumentId).toBe('plaits-wasm');

    // 4. Undo steps cleanly restore Open303 ("Deep Sub 303") -> Open303 ("Classic Squelch") -> Surge XT ("Attacky")
    expect(await api.undo.undo()).toMatchObject({ label: 'Change sound' });
    expect(await invoke('getTrackSound', [created.id])).toMatchObject({
      instrumentId: 'open303-wasm',
      label: 'Deep Sub 303',
    });
    expect(getBrowserPluginStateStore().getTrackInfo(bassPlugin, created.id, 'scene-1')?.meta?.instrumentId).toBe('open303-wasm');

    expect(await api.undo.undo()).toMatchObject({ label: 'Change sound' });
    expect(await invoke('getTrackSound', [created.id])).toMatchObject({
      instrumentId: 'open303-wasm',
      label: 'Classic Squelch',
    });

    expect(await api.undo.undo()).toMatchObject({ label: 'Change sound' });
    expect(await invoke('getTrackSound', [created.id])).toMatchObject({
      instrumentId: SURGE_INSTRUMENT_ID,
      label: 'Attacky',
    });
    expect(getBrowserPluginStateStore().getTrackInfo(bassPlugin, created.id, 'scene-1')?.meta?.instrumentId).toBeUndefined();

    // 5. Redo restores Open303 ("Classic Squelch")
    expect(await api.undo.redo()).toMatchObject({ label: 'Change sound' });
    expect(await invoke('getTrackSound', [created.id])).toMatchObject({
      instrumentId: 'open303-wasm',
      label: 'Classic Squelch',
    });
  });

  it('delivers every downbeat note across 10 fractional-BPM loop wraps in public/instruments/worklet.js without drops', async () => {
    const workletSrc = fs.readFileSync(
      path.resolve(__dirname, '../../../../public/instruments/worklet.js'),
      'utf8',
    );
    const midiEvents: Array<{ frame: number; status: number; d1: number; d2: number }> = [];
    let registeredClass: (new (opts: { processorOptions: Record<string, unknown> }) => {
      port: { onmessage?: (e: { data: unknown }) => void; postMessage: (msg: unknown) => void };
      process: (inputs: Float32Array[][], outputs: Float32Array[][]) => boolean;
    }) | null = null;

    let simCurrentFrame = 0;
    const heapBuffer = new ArrayBuffer(65536);
    const heapU8 = new Uint8Array(heapBuffer);
    const heapF32 = new Float32Array(heapBuffer);
    let nextAlloc = 256;

    const sandbox: Record<string, unknown> = {
      sampleRate: 48000,
      get currentFrame() {
        return simCurrentFrame;
      },
      Uint8Array,
      Float32Array,
      Int16Array,
      Map,
      Set,
      Math,
      Number,
      Array,
      Error,
      WebAssembly: {
        Instance: class {
          exports = {};
        },
      },
      AudioWorkletProcessor: class {
        port = {
          onmessage: undefined as ((e: { data: unknown }) => void) | undefined,
          postMessage: (_msg: unknown) => undefined,
        };
      },
      registerProcessor: (_name: string, cls: typeof registeredClass) => {
        registeredClass = cls;
      },
      globalThis: {
        webInstruments: {
          'test-wasm': {
            abi: 0x46574901,
            create: async () => ({
              HEAPU8: heapU8,
              HEAPF32: heapF32,
              _wasm_synth_get_block_size: () => 32,
              _wasm_synth_create: () => 1,
              _wasm_synth_destroy: () => undefined,
              _wasm_synth_stage_asset: () => 1,
              _wasm_synth_refresh_assets: () => undefined,
              _wasm_synth_set_polyphony: () => undefined,
              _wasm_synth_load_preset: () => 1,
              _wasm_synth_midi_event: (_h: number, status: number, d1: number, d2: number) => {
                midiEvents.push({ frame: simCurrentFrame, status, d1, d2 });
              },
              _wasm_synth_process_32: (_h: number, outL: number, outR: number) => {
                for (let i = 0; i < 32; i++) {
                  heapF32[(outL >> 2) + i] = 0.25;
                  heapF32[(outR >> 2) + i] = 0.25;
                }
              },
              _malloc: (n: number) => {
                const ptr = nextAlloc;
                nextAlloc += Math.ceil(n / 16) * 16;
                return ptr;
              },
              _free: () => undefined,
            }),
          },
        },
      },
    };

    vm.runInNewContext(workletSrc, sandbox);
    expect(registeredClass).not.toBeNull();

    const messages: Array<Record<string, unknown>> = [];
    const proc = new registeredClass!({
      processorOptions: {
        instrumentId: 'test-wasm',
        module: {},
        presetBytes: new Uint8Array([1, 2, 3, 4]),
        assets: [],
        polyphony: 8,
      },
    });
    proc.port.postMessage = (msg: unknown) => {
      messages.push(msg as Record<string, unknown>);
    };

    await new Promise((r) => setTimeout(r, 10));
    expect(messages.some((m) => m.type === 'ready')).toBe(true);

    // Fractional loopFrames = 97631.4 frames (tests exact boundary where (relEnd - 1) / loopFrames < 1 while relEnd / loopFrames >= 1)
    const fractionalBpm = (48000 * 60 * 4) / 97631.4;
    proc.port.onmessage!({
      data: {
        type: 'plan',
        revision: 1,
        bpm: fractionalBpm,
        barBeats: 4,
        loopBeats: 4,
        notes: [{ pitch: 60, velocity: 0.9, startBeat: 0, durationBeats: 1 }],
      },
    });
    expect(messages.some((m) => m.type === 'prepared' && m.revision === 1 && m.ok === true)).toBe(true);

    proc.port.onmessage!({
      data: {
        type: 'launch',
        revision: 1,
        frame: 0,
        beat: 0,
        tempoOnly: false,
      },
    });

    // Render 10 full 1-bar cycles (~976,314 frames) in 128-frame Web Audio quanta
    const totalQuanta = Math.floor((97631.4 * 10) / 128);
    const outL = new Float32Array(128);
    const outR = new Float32Array(128);
    for (let q = 0; q < totalQuanta; q++) {
      simCurrentFrame = q * 128;
      proc.process([], [[outL, outR]]);
    }

    const noteOns = midiEvents.filter((e) => e.status === 0x90 && e.d1 === 60);
    const noteOffs = midiEvents.filter((e) => e.status === 0x80 && e.d1 === 60);
    expect(noteOns).toHaveLength(10);
    expect(noteOffs).toHaveLength(10);
  });
});
