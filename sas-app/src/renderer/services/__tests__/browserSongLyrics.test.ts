/** The song's words on Web, through the real shim: the tab's and the agent's tools, a panel's calls, and the store read again. */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { asArrangementId, asInstanceId, keyBetween, orderedInstances, seedDoc, type Op } from '@signalsandsorcery/arranger-contract';
import { lyricsCards, INITIAL_LYRICS_TAB_STATE, isSongLyricsView } from '../../components/arranger/lyrics/lyrics-tab-model';
import type { SongLyrics, SongLyricsView } from '../../../shared/types/song-lyrics.types';
import { catalogOf } from '../browserArrangement';
import { BrowserPluginStateStore, getBrowserPluginStateStore } from '../browserPluginState';
import { loadProjectState, saveProjectState } from '../browserProjectPersistence';
import { loadBrowserShim } from './loadBrowserShim';

const VOICE = '@signalsandsorcery/text2voice-generator';
const SYNTH = '@signalsandsorcery/synth-generator';
type Reply = { success: boolean; message: string; error?: string; changes: Record<string, unknown> };
interface ShimApi {
  tools: { execute(name: string, params?: object): Promise<Reply> };
  events: { onDomainEvent(type: string, heard: (e: { payload: object }) => void): () => void };
  arrangement: { applyOps(id: string, ops: Op[], label: string): Promise<{ ok: boolean }>; undo(id: string): Promise<{ ok: boolean }> };
  undo: { canUndo(): Promise<boolean> };
  pluginHost: {
    invoke(plugin: string, method: string, args?: unknown[]): Promise<unknown>;
    subscribe(plugin: string, event: string, heard: (...a: unknown[]) => void): () => void;
  };
}

/** A song of one scene placed three times: verse, chorus, chorus by role. */
async function open() {
  const api = loadBrowserShim<ShimApi>();
  const { id: track } = await api.pluginHost.invoke(SYNTH, 'createTrack', [{ name: 'T' }]) as { id: string };
  const key = Object.keys(localStorage).find(k => localStorage.getItem(k)?.includes('"scenes"') && localStorage.getItem(k)?.includes('"projectId"'))!;
  const { projectId } = JSON.parse(localStorage.getItem(key)!) as { projectId: string };
  const state = loadProjectState(projectId);
  const doc = seedDoc(catalogOf(state), null, { projectId, arrangementId: asArrangementId('a') });
  saveProjectState({ ...state, arrangement: doc });
  const [first] = orderedInstances(doc);
  const at2 = keyBetween(first.orderKey, null);
  await api.arrangement.applyOps('a', [
    { op: 'insert_instance', instanceId: asInstanceId('two'), orderKey: at2, variantId: first.variantId },
    { op: 'insert_instance', instanceId: asInstanceId('three'), orderKey: keyBetween(at2, null), variantId: first.variantId },
  ], 'Place');
  const get = async (): Promise<SongLyricsView> => {
    const { changes } = await api.tools.execute('lyrics_get');
    if (!isSongLyricsView(changes)) throw Error('not a view');
    return changes;
  };
  const set = (params: object) => api.tools.execute('lyrics_set_section', params);
  return { api, track, first: String(first.id), get, set };
}
beforeEach(() => {
  localStorage.clear();
  getBrowserPluginStateStore().setProjectData('sas:lyrics', 'song', undefined);
  // jsdom has none; every browser does.
  globalThis.structuredClone ??= <T>(value: T): T => value === undefined ? value : JSON.parse(JSON.stringify(value)) as T;
});
const lines = (view: SongLyricsView) => view.sections.map(s => s.lines);

describe('Web: the words of the song', () => {
  it('are written by section and by name, kept, and no Undo step', async () => {
    const { api, get, set, first } = await open();
    const heard = jest.fn();
    api.events.onDomainEvent('lyrics:changed', heard);
    const canUndo = await api.undo.canUndo();
    expect(lines(await get())).toEqual([[], [], []]);
    expect(await set({ instanceId: first, lines: 'night falls\nI wait' })).toMatchObject({ success: true, message: 'Wrote 1 section.' });
    expect(await set({ index: 1, lines: ['two'] })).toMatchObject({ success: true });
    expect(await set({ instance: 'the bridge', lines: ['x'] })).toMatchObject({ success: false, error: 'unknown-section' });
    expect(await set({ index: 1, lines: ['two'] })).toMatchObject({ success: false, error: 'no_change' });
    expect(await api.tools.execute('lyrics_set_description', { description: ' a late confession ' })).toMatchObject({ success: true });
    expect(heard).toHaveBeenCalledTimes(3);
    expect(await get()).toMatchObject({ description: 'a late confession' });
    expect(lines(await get())).toEqual([['night falls', 'I wait'], ['two'], []]);
    expect(await api.undo.canUndo()).toBe(canUndo);
    expect(JSON.stringify(new BrowserPluginStateStore().getProjectData('sas:lyrics', 'song'))).toContain('night falls');
  });

  it('a role links the later sections, whose words follow', async () => {
    const { get, set } = await open();
    await set({ index: 1, lines: ['sing'], role: 'Chorus' });
    expect((await set({ index: 2, role: 'chorus' })).changes.repeats).toEqual([{ instanceId: 'three', sameAs: 'two' }]);
    await set({ index: 1, lines: ['sing louder'] });
    expect(lines(await get())[2]).toEqual(['sing louder']);
  });

  it('of a section taken out are set aside, and come back with Undo', async () => {
    const { api, get, set } = await open();
    await set({ instanceId: 'two', lines: ['mine'] });
    await api.arrangement.applyOps('a', [{ op: 'delete_instance', instanceId: asInstanceId('two') }], 'Delete');
    expect(await get()).toMatchObject({ sections: [{}, {}], spare: [{ from: 'two', lines: ['mine'] }] });
    await api.arrangement.undo('a');
    expect(lines(await get())).toEqual([[], ['mine'], []]);
    expect((await get()).spare).toEqual([]);
  });

  it('are read and written by a panel, which hears every change and cannot take another panel\'s section', async () => {
    const { api, track, set } = await open();
    const heard = jest.fn();
    api.pluginHost.subscribe(VOICE, 'songLyricsChanged', heard);
    const call = (method: string, args: unknown[] = [], panel = VOICE) => api.pluginHost.invoke(panel, method, args);
    expect(await call('getSongLyrics')).toBeNull();
    await call('setSectionLyrics', ['two', { lines: ['la'] }]);
    await call('setSongDescription', ['sad']);
    expect((await call('getSongLyrics') as SongLyrics).sections.two.lines).toEqual(['la']);
    expect(heard).toHaveBeenLastCalledWith(expect.objectContaining({ description: 'sad' }), { description: true, byPluginId: VOICE });
    await expect(call('setSectionLyrics', ['gone', { lines: [] }])).rejects.toMatchObject({ code: 'VALIDATION_ERROR', details: { reason: 'unknown-section' } });
    await expect(call('setSectionLyrics', ['two', { voiceTrackDbId: track }])).rejects.toMatchObject({ code: 'NOT_OWNED' });
    await call('setSectionLyrics', ['two', { voiceTrackDbId: track }], SYNTH);
    await expect(call('setSectionLyrics', ['two', { lines: ['no'] }])).rejects.toMatchObject({ code: 'NOT_OWNED' });
    expect(await set({ instanceId: 'two', lines: ['host may'] })).toMatchObject({ success: true });
  });

  it('go with the order of the scenes while the song has no order of its own', async () => {
    const api = loadBrowserShim<ShimApi>();
    await api.pluginHost.invoke(SYNTH, 'createTrack', [{ name: 'T' }]);
    expect(await api.tools.execute('lyrics_get')).toMatchObject({ success: true });
    await api.pluginHost.invoke(VOICE, 'setSongDescription', ['x']);
    expect(JSON.stringify(await api.tools.execute('lyrics_get'))).toContain('"x"');
    expect(await api.tools.execute('no_such_tool')).toMatchObject({ success: false });
  });

  it('can be typed into every section where no voice sings', async () => {
    const { get } = await open();
    const state = { ...INITIAL_LYRICS_TAB_STATE, view: await get() };
    expect(lyricsCards(state, false).map(c => c.instrumental)).toEqual([false, false, false]);
    expect(lyricsCards(state).map(c => c.instrumental)).toEqual([true, true, true]);
  });
});
