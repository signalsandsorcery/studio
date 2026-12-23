/** What a panel is told about the song on Web, through the real shim: the saved project, and the store read again. */
import { describe, expect, it } from '@jest/globals';
import { asArrangementId, asSceneId, seedDoc } from '@signalsandsorcery/arranger-contract';
import { catalogOf } from '../browserArrangement';
import { BrowserPluginStateStore } from '../browserPluginState';
import { loadProjectState, saveProjectState } from '../browserProjectPersistence';
import { loadBrowserShim } from './loadBrowserShim';

const PANEL = '@signalsandsorcery/mix-assets';
const VOICE = '@signalsandsorcery/text2voice-generator';

interface ShimApi {
  projectBinding: { getCurrent(): Promise<{ projectId?: string; id?: string } | null> };
  undo: { canUndo(): Promise<boolean>; undo(): Promise<{ label?: string }>; redo(): Promise<{ label?: string }> };
  pluginHost: { invoke(plugin: string, method: string, args?: unknown[]): Promise<unknown> };
}

function open() {
  const api = loadBrowserShim<ShimApi>();
  const call = (method: string, args: unknown[] = [], panel = PANEL) => api.pluginHost.invoke(panel, method, args);
  /** Two scenes: one in A minor and 3/4, one that nobody gave a key. */
  const song = async () => {
    const track = (await call('createTrack', [{ name: 'T' }], '@signalsandsorcery/synth-generator')) as { sceneId: string };
    const key = Object.keys(localStorage).find(k => localStorage.getItem(k)?.includes('"scenes"') && localStorage.getItem(k)?.includes('"projectId"'))!;
    const { projectId } = JSON.parse(localStorage.getItem(key)!) as { projectId: string };
    const state = loadProjectState(projectId);
    const first = Object.keys(state.scenes)[0] ?? track.sceneId;
    state.scenes[first] = { ...state.scenes[first], id: first, name: 'Verse', bars: 8, timeSignature: '3/4', key: { tonic: 'A', mode: 'minor' } };
    state.scenes.s2 = { id: 's2', name: 'Chorus', bars: 4, updatedAt: '' };
    state.activeSceneId = first;
    saveProjectState(state);
    return { projectId, first };
  };
  return { api, call, song };
}

describe('Web: a panel asks about the song', () => {
  it('reads the scenes, their names and their keys', async () => {
    const { call, song } = open();
    const { first } = await song();
    // Desktop's list carries the id as the name; `getSceneName` has the words.
    expect(await call('getSceneList')).toEqual([{ id: first, name: first, isMuted: false }, { id: 's2', name: 's2', isMuted: false }]);
    expect(await call('getSceneName', ['s2'])).toBe('Chorus');
    expect(await call('getSceneKey', [first])).toEqual({ key: 'A', mode: 'minor' });
    for (const id of ['gone', '__proto__', undefined]) {
      expect(await call('getSceneName', [id])).toBeNull();
      expect(await call('getSceneKey', [id])).toBeNull();
    }
    expect(await call('getSceneKey', ['s2'])).toBeNull();
  });

  it('reads the transport in the active scene\'s meter', async () => {
    const { call, song } = open();
    await song();
    expect(await call('getTransportState')).toEqual({
      isPlaying: false, isPaused: false, bpm: expect.any(Number), position: 0, timeSignature: '3/4',
    });
  });

  it('reads the song order: none before there is an arrangement, then its sections', async () => {
    const { call, song } = open();
    const { projectId, first } = await song();
    expect(await call('getArrangementOutline')).toBeNull();
    const state = loadProjectState(projectId);
    state.arrangement = seedDoc(catalogOf(state), [asSceneId(first), asSceneId('s2')], {
      arrangementId: asArrangementId('a1'), projectId,
    });
    saveProjectState(state);
    const outline = (await call('getArrangementOutline')) as { sections: Record<string, unknown>[] };
    expect(outline.sections.map(s => [s.sceneId, s.sceneName, s.bars, s.occurrence])).toEqual([[first, 'Verse', 8, 1], ['s2', 'Chorus', 4, 1]]);
    expect(outline.sections.map(s => s.startBar)).toEqual([1, 9]);
  });
});

describe('Web: a panel keeps data for the whole project', () => {
  it('is saved, for its own panel only, and survives a reload', async () => {
    const { call } = open();
    expect(await call('getProjectData', ['freesound:libraryIndex'])).toBeNull();
    const value = { a: [1] };
    await call('setProjectData', ['freesound:libraryIndex', value]);
    value.a.push(2);
    expect(await call('getProjectData', ['freesound:libraryIndex'])).toEqual({ a: [1] });
    expect(new BrowserPluginStateStore().getProjectData(PANEL, 'freesound:libraryIndex')).toEqual({ a: [1] });
    expect(await call('getProjectData', ['freesound:libraryIndex'], VOICE)).toBeNull();
    // A scene's data under the same key is another value.
    expect(await call('getSceneData', ['s1', 'freesound:libraryIndex'])).toBeNull();
    await expect(call('setProjectData', ['', 1])).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('is one Undo step when it is music, and none when it is the panel\'s own bookkeeping', async () => {
    const { api, call } = open();
    await call('setProjectData', ['freesound:libraryIndex', 1]);
    expect(await api.undo.canUndo()).toBe(false);
    await call('setProjectData', ['text2voiceLyricPack', 'one'], VOICE);
    await call('setProjectData', ['text2voiceLyricPack', 'one'], VOICE);
    expect(await api.undo.undo()).toMatchObject({ label: 'Change panel data' });
    expect(await call('getProjectData', ['text2voiceLyricPack'], VOICE)).toBeNull();
    expect(await api.undo.canUndo()).toBe(false);
    await api.undo.redo();
    expect(new BrowserPluginStateStore().getProjectData(VOICE, 'text2voiceLyricPack')).toBe('one');
  });
});

describe('Web: what has nothing behind it says so', () => {
  it('answers empty where nothing is the truth', async () => {
    const { call } = open();
    expect(await call('getSongLyrics')).toBeNull();
    expect(await call('getAnimateState', ['s1'])).toEqual({ animations: [] });
    expect(await call('refreshAnimations', ['s1'])).toBeUndefined();
    expect(await call('listAppTools', [{ scope: 'project' }])).toEqual([]);
  });

  it('refuses the rest by name, in the shape each call promises', async () => {
    const { call } = open();
    for (const [method, words] of [['setSectionLyrics', 'Song lyrics'], ['setSongDescription', 'A song description'],
      ['setAnimation', 'Animations'], ['removeAnimation', 'Animations']]) {
      await expect(call(method, ['x', {}])).rejects.toMatchObject({
        name: 'PluginError', code: 'NOT_IMPLEMENTED', message: expect.stringContaining(`${words}: not available in Web Studio`),
      });
    }
    await expect(call('composeScene', [{}])).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(await call('composeScene', [{ contractPrompt: 'techno' }])).toEqual({
      success: false, tracksCreated: 0, error: expect.stringContaining('not available in Web Studio'),
    });
    expect(await call('executeAppTool', ['scene_create', {}])).toMatchObject({
      success: false, action: 'scene_create', message: expect.stringContaining('scene_create'),
    });
  });
});
