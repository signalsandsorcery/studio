/**
 * A track's sound on Web, as the panels read and set it: the instrument it lists, the state they capture for the sound
 * history and put back, and the sound another panel or scene copies. Through the real shim.
 */
import { describe, expect, it } from '@jest/globals';
import { familyFromPluginId } from '../../../main/tools/lib/track-sound-context';
import { getWebSynthPresets } from '../../../shared/audio/webSynthPresets';
import type { PluginSynthInfo, TrackSoundSnapshot } from '../../../shared/types/plugin-sdk.types';
import { getBrowserPluginStateStore } from '../browserPluginState';
import {
  clearWasmInstrumentManifestsForTests,
  useWasmInstrumentManifestForTests,
} from '../browserWasmInstruments';
import {
  decodePresetState,
  encodePresetState,
  OPEN_WEB_SYNTH_PRESET_BROWSER_EVENT,
  soundFamily,
} from '../browserTrackSound';
import { loadBrowserShim } from './loadBrowserShim';

const SYNTH = '@signalsandsorcery/synth-generator';
const BASS = '@signalsandsorcery/bass-generator';
const DRUMS = '@signalsandsorcery/drum-generator';
const INSTRUMENTS = '@signalsandsorcery/instrument-generator';
const [FIRST, SECOND] = getWebSynthPresets('lead');

interface ShimApi {
  undo: { undo(): Promise<{ label?: string }>; redo(): Promise<{ label?: string }> };
  pluginHost: { invoke(plugin: string, method: string, args: unknown[], sceneId?: string): Promise<unknown> };
}

function open() {
  const api = loadBrowserShim<ShimApi>(() => getBrowserPluginStateStore().clearTracksAndSceneData());
  const call = (method: string, args: unknown[] = [], plugin = SYNTH) => api.pluginHost.invoke(plugin, method, args, 'scene-1');
  const add = async (plugin = SYNTH) => ((await call('createTrack', [{ name: 'A', role: 'lead' }], plugin)) as { id: string }).id;
  const preset = (id: string) => getBrowserPluginStateStore().listAllTracks().find(t => t.id === id)?.meta?.presetId;
  return { api, call, add, preset };
}

describe('Web: a track names its instrument and its sound', () => {
  it('lists the synth as the one instrument, so the sound history can record', async () => {
    const { call, add } = open();
    const rows = (await call('getTrackPlugins', [await add()])) as PluginSynthInfo[];
    expect(rows).toEqual([expect.objectContaining({ index: 0, enabled: true, role: 'instrument', instrumentId: 'web-synth' })]);
    expect(await call('getAvailableInstruments')).toEqual([expect.objectContaining({ pluginId: rows[0].instrumentId })]);
    expect(await call('getTrackPlugins', [await add(DRUMS)], DRUMS)).toEqual([]);
    await expect(call('getTrackPlugins', ['zz'])).rejects.toMatchObject({ code: 'TRACK_NOT_FOUND' });
  });

  it.each(['PluginState', 'RawPluginState'])('get%s and its setter carry a sound there and back, one Undo step', async (form) => {
    const { api, call, add, preset } = open();
    const id = await add();
    await call(`set${form}`, [id, 0, encodePresetState(FIRST.id)]);
    const captured = await call(`get${form}`, [id, 0]);
    await call(`set${form}`, [id, 0, encodePresetState(SECOND.id)]);
    expect(preset(id)).toBe(SECOND.id);
    expect(await call(`set${form}`, [id, 0, captured])).toBeUndefined();
    expect(preset(id)).toBe(FIRST.id);
    // The sound that already plays is no step.
    await call(`set${form}`, [id, 0, captured]);
    expect(await api.undo.undo()).toMatchObject({ label: 'Change sound' });
    expect(preset(id)).toBe(SECOND.id);
    expect(await api.undo.redo()).toMatchObject({ label: 'Change sound' });
    expect(preset(id)).toBe(FIRST.id);
  });

  it('Undo of a sound leaves the panel\'s sound history as it is', async () => {
    const { api, call, add } = open();
    const id = await add();
    const other = (await call('getTrackSound', [id]) as { label: string }).label === SECOND.name ? FIRST : SECOND;
    await call('setPluginState', [id, 0, encodePresetState(other.id)]);
    const history = { entries: [{ label: other.name }], cursor: 0 };
    await call('setSceneData', ['scene-1', `track:${id}:soundHistory`, history]);
    expect(await api.undo.undo()).toMatchObject({ label: 'Change sound' });
    expect(await call('getSceneData', ['scene-1', `track:${id}:soundHistory`])).toEqual(history);
  });

  it('refuses a state it cannot read, a wrong index and another panel\'s track, and changes nothing', async () => {
    const { api, call, add, preset } = open();
    const id = await add();
    const good = encodePresetState(FIRST.id);
    const foreign = btoa('<PLUGIN type="vst" uniqueId="1"/>');
    const refusals: [string, unknown[], string, string?][] = [
      ['setPluginState', [id, 0, ''], 'VALIDATION_ERROR'],
      ['setPluginState', [id, 0, foreign], 'ENGINE_ERROR'],
      ['setRawPluginState', [id, 0, '%%%'], 'ENGINE_ERROR'],
      ['setPluginState', [id, 0, encodePresetState('no-such-preset')], 'ENGINE_ERROR'],
      ['setPluginState', [id, 1, good], 'ENGINE_ERROR'],
      ['setPluginState', [id, -1, good], 'VALIDATION_ERROR'],
      ['setPluginState', [id, 0, good], 'NOT_OWNED', BASS],
      ['getPluginState', [id, 1], 'ENGINE_ERROR'],
      ['getRawPluginState', ['zz', 0], 'NOT_OWNED'],
    ];
    const before = preset(id);
    for (const [method, args, code, plugin] of refusals) {
      await expect(call(method, args, plugin)).rejects.toMatchObject({ name: 'PluginError', code });
    }
    expect(preset(id)).toBe(before);
    expect(await api.undo.undo()).toMatchObject({ label: 'Add track' });
  });

  it('a Shuffle is one Undo step', async () => {
    const { api, call, add } = open();
    const id = await add();
    const label = async () => ((await call('getTrackSound', [id])) as { label: string }).label;
    const first = await label();
    await call('shufflePreset', [id, []]);
    const second = await label();
    expect(second).not.toBe(first);
    expect(await api.undo.undo()).toMatchObject({ label: 'Change sound' });
    expect(await label()).toBe(first);
    expect(await api.undo.redo()).toMatchObject({ label: 'Change sound' });
    expect(await label()).toBe(second);
  });

  it('a new drum sample is one Undo step, on the track and where the panel reads it', async () => {
    const { api, call, add, preset } = open();
    const id = await add(DRUMS);
    const kit = (tone: string) => `web-synth://drums/kick/kick${tone}.wav`;
    const panelPath = () => call('getSceneData', ['scene-1', `track:${id}:samplePath`], DRUMS);
    await call('setTrackDrumKit', [id, { samplePath: kit('') }], DRUMS);
    // The panel's Shuffle: its own data first, then the sound.
    await call('setSceneData', ['scene-1', `track:${id}:samplePath`, kit('-deep')], DRUMS);
    await call('setTrackDrumKit', [id, { samplePath: kit('-deep') }], DRUMS);
    // The sample that already plays is no step.
    await call('setTrackDrumKit', [id, { samplePath: kit('-deep') }], DRUMS);
    expect(await api.undo.undo()).toMatchObject({ label: 'Change sound' });
    expect([preset(id), await panelPath()]).toEqual(['web-drum-kit', kit('')]);
    expect(await api.undo.redo()).toMatchObject({ label: 'Change sound' });
    expect([preset(id), await panelPath()]).toEqual(['web-drum-kit-deep', kit('-deep')]);
    await api.undo.undo();
    expect(await api.undo.undo()).toMatchObject({ label: 'Change sound' });
    expect([preset(id), await panelPath()]).toEqual([undefined, null]);
    expect(await api.undo.undo()).toMatchObject({ label: 'Add track' });
  });

  it('a new instrument is one Undo step, and the replay of a panel that loads does not bring it back', async () => {
    const { api, call, add, preset } = open();
    const id = await add(INSTRUMENTS);
    const zones = (name: string) => ({ name, zones: [{ samplePath: `web/${name}.wav`, rootKey: 60, minKey: 0, maxKey: 127 }] });
    await call('setTrackInstrumentSampler', [id, zones('lead-soft-sine')], INSTRUMENTS);
    await call('setTrackInstrumentSampler', [id, zones('keys-glass-fm')], INSTRUMENTS);
    expect(await api.undo.undo()).toMatchObject({ label: 'Change sound' });
    expect(preset(id)).toBe('lead-soft-sine');
    // The panel's history still points at the later sound.
    await call('setTrackInstrumentSampler', [id, { ...zones('keys-glass-fm'), restore: true }], INSTRUMENTS);
    expect(preset(id)).toBe('lead-soft-sine');
    expect(await api.undo.redo()).toMatchObject({ label: 'Change sound' });
    expect(preset(id)).toBe('keys-glass-fm');
  });

  it('a replay heals a track without a sound, and is no Undo step', async () => {
    const { api, call, add, preset } = open();
    const id = await add(DRUMS);
    await call('setTrackDrumKit', [id, { samplePath: 'web-synth://drums/snare/snare.wav', restore: true }], DRUMS);
    expect(preset(id)).toBe('web-drum-kit');
    expect(await api.undo.undo()).toMatchObject({ label: 'Add track' });
  });

  it('refuses by name what a browser cannot do, and never answers it with a value', async () => {
    const { api, call, add } = open();
    const id = await add();
    expect(await call('loadSynthPlugin', [id, 'web-synth'])).toBe(0);
    expect(await call('setSynthParameters', [id, {}])).toBeUndefined();
    expect(await call('setSynthParameters', [id, { Cutoff: 1 }, 0, { skipUnknown: true }])).toBeUndefined();
    for (const own of ['web-synth', 'Surge XT']) expect(await call('setTrackInstrument', [id, own])).toBeUndefined();
    const refused: [string, unknown[], string][] = [
      ['loadSynthPlugin', [id, 'Diva'], 'Loading a plugin'],
      ['setTrackInstrument', [id, 'Diva'], 'Loading a plugin'],
      ['removePlugin', [id, 0], 'Removing the built-in synth'],
      ['setSynthParameters', [id, { Cutoff: 1 }], 'Setting a synth parameter by name'],
    ];
    for (const [method, args, feature] of refused) {
      await expect(call(method, args)).rejects.toMatchObject({
        name: 'PluginError', code: 'NOT_IMPLEMENTED', message: expect.stringContaining(`${feature}: not available in Web Studio`),
      });
    }
    for (const method of ['loadSynthPlugin', 'removePlugin', 'setSynthParameters', 'setTrackInstrument']) {
      await expect(call(method, [id, 0], BASS)).rejects.toMatchObject({ code: 'NOT_OWNED' });
    }
    expect(await api.undo.undo()).toMatchObject({ label: 'Add track' });
  });

  it('getTrackSound answers in the terms of the panel that asks', async () => {
    const { call, add } = open();
    const synth = await add();
    await call('setPluginState', [synth, 0, encodePresetState(SECOND.id)]);
    // Another synth panel may read it, and can put it on a track of its own.
    const sound = (await call('getTrackSound', [synth], BASS)) as Extract<TrackSoundSnapshot, { kind: 'preset' }>;
    expect(sound).toMatchObject({ kind: 'preset', label: SECOND.name, stateType: 'raw' });
    expect(decodePresetState(sound.state)?.id).toBe(SECOND.id);
    expect(await call('getTrackSound', ['zz'])).toBeNull();

    const drum = await add(DRUMS);
    expect(await call('getTrackSound', [drum], DRUMS)).toBeNull();
    await call('setSceneData', ['scene-1', `track:${drum}:samplePath`, 'opfs://browser-packs/drums/kicks/deep.wav'], DRUMS);
    expect(await call('getTrackSound', [drum], DRUMS))
      .toEqual({ kind: 'sample', samplePath: 'opfs://browser-packs/drums/kicks/deep.wav', label: 'deep.wav' });
    expect(await call('getTrackSound', [drum])).toBeNull();

    const flute = await add(INSTRUMENTS);
    expect(await call('getTrackSound', [flute], INSTRUMENTS)).toBeNull();
    const zones = [{ samplePath: 'flute.wav', rootKey: 60, minKey: 0, maxKey: 127, openEnded: false }];
    await call('setSceneData', ['scene-1', `track:${flute}:soundHistory`, {
      entries: [{ label: 'Flute', descriptor: { displayName: 'Soft flute', zones } }, { label: 'Broken', descriptor: { zones: [{}] } }],
      cursor: 0,
    }], INSTRUMENTS);
    expect(await call('getTrackSound', [flute], INSTRUMENTS))
      .toEqual({ kind: 'instrument', displayName: 'Soft flute', instrumentId: null, zones, label: 'Flute' });
  });

  it('knows the same sound families as Desktop', () => {
    for (const panel of ['synth', 'bass', 'ensemble', 'arp', 'pad', 'drum', 'instrument', 'loops', 'stems', 'toString']) {
      const id = `@signalsandsorcery/${panel}-generator`;
      expect([id, soundFamily(id)]).toEqual([id, familyFromPluginId(id)]);
    }
  });

  it('reports non-default Web Wasm synths via getTrackInstrument and opens the Web preset browser via showInstrumentEditor', async () => {
    clearWasmInstrumentManifestsForTests();
    useWasmInstrumentManifestForTests('plaits-wasm', {
      schemaVersion: 1,
      assets: {},
      presets: [
        {
          id: 'lead/bright-va',
          name: 'Bright VA',
          category: 'Lead',
          role: 'lead',
          fxpPath: 'lead/bright-va.json',
          shuffleEligible: true,
        },
      ],
    });
    try {
      const { call, add } = open();
      const id = await add();
      expect(await call('getTrackInstrument', [id])).toBeNull();

      const received: Array<{ pluginId?: string; trackId?: string; open?: boolean; source?: string }> = [];
      const listener = (ev: Event) => {
        received.push((ev as CustomEvent).detail);
      };
      window.addEventListener(OPEN_WEB_SYNTH_PRESET_BROWSER_EVENT, listener);
      try {
        await call('setTrackInstrument', [id, 'plaits-wasm']);
        expect(await call('getTrackInstrument', [id])).toMatchObject({
          id: 'plaits-wasm',
          pluginId: 'plaits-wasm',
          name: 'Plaits 16-Model Synth',
          type: 'synth',
          category: 'Synth',
          format: 'wasm',
          isDefault: false,
          missing: false,
        });
        expect(received.at(-1)).toEqual({
          pluginId: SYNTH,
          trackId: id,
          open: true,
          source: 'switch',
        });

        expect(await call('showInstrumentEditor', [id])).toBeUndefined();
        expect(received.at(-1)).toEqual({
          pluginId: SYNTH,
          trackId: id,
          open: true,
          source: 'editor',
        });

        expect(await call('hideInstrumentEditor', [id])).toBeUndefined();
        expect(received.at(-1)).toEqual({
          pluginId: SYNTH,
          trackId: id,
          open: false,
          source: 'editor',
        });

        await expect(call('showInstrumentEditor', [id], BASS)).rejects.toMatchObject({ code: 'NOT_OWNED' });
        const drumId = await add(DRUMS);
        await expect(call('showInstrumentEditor', [drumId], DRUMS)).rejects.toMatchObject({
          code: 'NOT_IMPLEMENTED',
          message: expect.stringContaining('Plug-in windows: not available in Web Studio'),
        });

        await call('setTrackInstrument', [id, 'web-synth']);
        expect(await call('getTrackInstrument', [id])).toBeNull();
      } finally {
        window.removeEventListener(OPEN_WEB_SYNTH_PRESET_BROWSER_EVENT, listener);
      }
    } finally {
      clearWasmInstrumentManifestsForTests();
    }
  });
});
