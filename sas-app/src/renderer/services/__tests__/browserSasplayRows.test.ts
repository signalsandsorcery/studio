/** Row order, groups of voices and fades: saved in the file, opened as they were, and nothing else along with them. */
import { beforeEach, describe, expect, it } from '@jest/globals';
import { BrowserPluginStateStore } from '../browserPluginState';
import { buildSasplayZip, exportSasplayTrack } from '../browserSasplayExport';
import { parseSasplayZip, restoreSasplayProject } from '../browserSasplayImport';

const BASS = '@signalsandsorcery/bass-generator';
const SYNTH = '@signalsandsorcery/synth-generator';
const SCENE = 'scene-1';
const scenes = [{ id: SCENE, name: 'Verse', updatedAt: '2026-01-01T00:00:00.000Z' }];

const zipOf = (tracks: Record<string, unknown>[]) =>
  buildSasplayZip({ projectId: 'p1', projectName: 'Rows', bpm: 120, activeSceneId: SCENE, scenes, tracks }).bytes;
const save = (store: BrowserPluginStateStore) => zipOf(store.listAllTracks().map((track) => exportSasplayTrack(track, store)));
function open(bytes: Uint8Array): BrowserPluginStateStore {
  const parsed = parseSasplayZip(bytes);
  if (!parsed.ok) throw new Error(parsed.error);
  localStorage.clear();
  const store = new BrowserPluginStateStore();
  expect(restoreSasplayProject(parsed.project, { storage: localStorage, pluginStore: store }).success).toBe(true);
  return store;
}

const voice = (voiceIndex: number) => ({ groupId: 'b0', voiceIndex, partition: 'split', label: `voice ${voiceIndex}` });
const fade = {
  direction: 'in', gesture: 'volume', sourceTrackDbId: 's0', sourceSceneId: 'scene-0', sourceName: 'Lead', soundLabel: 'Bright',
  sliderPos: 0.25, groupId: 's1', memberIndex: 1, memberLabel: 'low',
};
const cross = (slot: string, partnerDbId: string) => ({
  groupId: 'x', slot, partnerDbId, sourceTrackDbId: 's0', sourceSceneId: 'scene-0', sourceName: 'Lead', soundLabel: 'Bright', sliderPos: 0.75,
});

describe('the rows of a saved song', () => {
  let store: BrowserPluginStateStore;
  beforeEach(() => {
    localStorage.clear();
    store = new BrowserPluginStateStore();
    for (const id of ['b0', 'b1']) store.addTrack(BASS, { id, name: id }, SCENE);
    for (const id of ['s1', 's2', 's3']) store.addTrack(SYNTH, { id, name: id }, SCENE);
  });

  it('keep their order, their groups of voices and their fades, field by field', () => {
    store.reorderTracks(SYNTH, ['s3', 's1', 's2'], SCENE);
    store.save(BASS, 'track:b0:bassVoice', voice(0), SCENE);
    store.save(BASS, 'track:b1:bassVoice', voice(1), SCENE);
    store.save(SYNTH, 'track:s1:fade', fade, SCENE);
    store.save(SYNTH, 'track:s2:crossfade', cross('origin', 's3'), SCENE);
    store.save(SYNTH, 'track:s3:crossfade', cross('target', 's2'), SCENE);
    const saved = { [BASS]: store.getAllSceneData(BASS, SCENE), [SYNTH]: store.getAllSceneData(SYNTH, SCENE) };

    const opened = open(save(store));

    expect(opened.getSceneTracks(SYNTH, SCENE).map((t) => t.id)).toEqual(['s3', 's1', 's2']);
    expect({ [BASS]: opened.getAllSceneData(BASS, SCENE), [SYNTH]: opened.getAllSceneData(SYNTH, SCENE) }).toEqual(saved);
    // The fields live in the panel's values only, so a later edit there is not shadowed by a copy on the track.
    for (const track of opened.listAllTracks()) {
      for (const field of ['rowOrder', 'voice', 'fade', 'crossfade']) expect(track).not.toHaveProperty(field);
    }
    expect(open(save(opened)).getAllSceneData(SYNTH, SCENE)).toEqual(saved[SYNTH]);
  });

  it.each([
    ['padVoice', { groupId: 'b0', voiceIndex: 0, label: 'patch 1' }],
    ['arpVoice', { groupId: 'b0', voiceIndex: 0, label: 'arp line' }],
    ['ensembleVoice', { groupId: 'b0', voiceIndex: 0, label: 'horn', role: 'alto' }],
    ['text2voiceVoice', { groupId: 'b0', voiceIndex: 0, label: 'lead' }],
  ])('keep a %s', (family, value) => {
    store.save(BASS, `track:b0:${family}`, value, SCENE);
    expect(open(save(store)).get(BASS, `track:b0:${family}`, SCENE)).toEqual(value);
  });

  it('take no prompt, sound history, setting or unknown field into the file', () => {
    const secret = 'a private wish';
    for (const key of ['prompt', 'soundHistory', 'bassConfig', 'text2voiceConfig']) store.save(BASS, `track:b0:${key}`, { text: secret }, SCENE);
    store.save(BASS, 'notes', secret, SCENE);
    store.save(BASS, 'track:b0:bassVoice', { ...voice(0), prompt: secret }, SCENE);
    store.save(SYNTH, 'track:s1:fade', { ...fade, prompt: secret }, SCENE);
    expect(new TextDecoder().decode(save(store))).not.toContain(secret);
  });

  it('add nothing to a file whose rows were never moved, grouped or faded', () => {
    for (const track of store.listAllTracks()) expect(exportSasplayTrack(track, store)).toEqual(track);
    expect(open(save(store)).getSceneTracks(SYNTH, SCENE).map((t) => t.id)).toEqual(['s1', 's2', 's3']);
  });

  it('open without a field that is not well formed, and never write to another track', () => {
    const row = (id: string, more: Record<string, unknown>) => ({ id, pluginId: SYNTH, sceneId: SCENE, name: id, ...more });
    const opened = open(zipOf([
      row('a', { rowOrder: -1, voice: { family: 'midi', groupId: 'a', voiceIndex: 0 }, fade: { direction: 'up' }, crossfade: 'x' }),
      row('b', { rowOrder: 1.5, voice: { family: 'bassVoice', groupId: '', voiceIndex: 0 }, fade: { ...fade, sliderPos: 7 } }),
      row('c', { voice: { family: 'bassVoice', groupId: 'g'.repeat(5000), voiceIndex: 0 }, fade: { ...fade, sourceName: 'n'.repeat(5000) } }),
      row(`a::x`, { voice: { family: 'bassVoice', groupId: 'g', voiceIndex: 0 }, rowOrder: 0 }),
    ]));
    expect(opened.listAllTracks()).toHaveLength(4);
    expect(opened.snapshot().kv).toEqual({});
  });

  it('keep their effects, and so do the panels: made safe on the way in, and nothing written where there are none', () => {
    const reverb = { pluginId: 'web-reverb', enabled: false, params: { mix: 0.5, decaySec: 3 } };
    const eq = { pluginId: 'web-eq-3band', enabled: true, params: { lowGainDb: -24, midGainDb: 0, highGainDb: 6 } };
    const bus = { volumeDb: -3, muted: false, soloed: false, fx: [eq, reverb] };
    const file = (tracks: Record<string, unknown>[], fx: unknown) => {
      const parsed = parseSasplayZip(buildSasplayZip({
        projectId: 'p1', projectName: 'Rows', bpm: 120, activeSceneId: SCENE, scenes: [{ ...scenes[0], panelBuses: { [SYNTH]: { ...bus, fx } } }], tracks,
      }).bytes);
      if (!parsed.ok) throw new Error(parsed.error);
      return parsed.project;
    };
    store.addTrack(SYNTH, { id: 'fx', name: 'fx', meta: { presetId: 'pad', fx: [reverb, eq] } }, SCENE);
    const saved = file(store.listAllTracks().map((track) => exportSasplayTrack(track, store)), bus.fx);
    expect(saved.scenes[0].panelBuses).toEqual({ [SYNTH]: bus });
    expect(saved.tracks.find((t) => t.id === 'fx')?.meta).toEqual({ presetId: 'pad', fx: [reverb, eq] });

    const row = (fx: unknown) => ({ id: 'a', pluginId: SYNTH, sceneId: SCENE, name: 'a', meta: { presetId: 'pad', fx } });
    const wild = file([row([{ pluginId: 'a-vst' }, { ...reverb, params: { mix: 99, decaySec: 'long', code: 'x' } }])], 'loud');
    expect(wild.tracks[0].meta).toEqual({ presetId: 'pad', fx: [{ ...reverb, params: { mix: 1, decaySec: 1.4 } }] });
    expect(wild.scenes[0].panelBuses).toEqual({ [SYNTH]: { volumeDb: -3, muted: false, soloed: false } });
    expect(file([row(Array.from({ length: 5000 }, () => reverb))], []).tracks[0].meta?.fx).toHaveLength(16);
    expect(file([row({ length: 3 })], []).tracks[0].meta).toEqual({ presetId: 'pad' });
  });
});
