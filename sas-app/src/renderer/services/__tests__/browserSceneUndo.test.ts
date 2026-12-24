/** Web: adding, copying and deleting a scene, and deleting several tracks at once, are one Undo step each and come back whole. */
import { loadProjectState } from '../browserProjectPersistence';
import { newPageUndoStep } from '../../../shared/utils/page-undo-step';
import { getBrowserPluginStateStore } from '../browserPluginState';
import { loadBrowserShim } from './loadBrowserShim';

const BASS = '@signalsandsorcery/bass-generator';
const PID = 'browser-default';
interface Api {
  undo: Record<'undo' | 'redo', () => Promise<{ success: boolean; label?: string }>> & { canUndo(): Promise<boolean> };
  projectBinding: Record<'createScene' | 'deleteScene' | 'duplicateScene', (id: string) => Promise<{ success: boolean; sceneId?: string }>> & {
    saveSceneContractPrompt(id: string, prompt: string): Promise<{ success: boolean }>;
  };
  pluginHost: { invoke(plugin: string, method: string, args: unknown[], scene?: string, step?: string): Promise<unknown> };
}

/** The whole song as it is stored: scenes in their order, tracks in theirs, and everything the panels keep. */
const song = () => {
  const { scenes, activeSceneId } = loadProjectState(PID);
  const { tracks, kv } = getBrowserPluginStateStore().snapshot();
  return JSON.parse(JSON.stringify({ scenes: Object.entries(scenes), activeSceneId, tracks, kv: Object.fromEntries(Object.entries(kv).sort()) })) as object;
};

async function twoScenes(): Promise<{ api: Api; second: string }> {
  localStorage.clear();
  const api = loadBrowserShim() as unknown as Api;
  getBrowserPluginStateStore().clearTracksAndSceneData();
  const { sceneId: second = '' } = await api.projectBinding.createScene('Second');
  for (const scene of ['scene-1', second]) {
    const { id } = await api.pluginHost.invoke(BASS, 'createTrack', [{ name: 'Low' }], scene) as { id: string };
    await api.pluginHost.invoke(BASS, 'writeMidiClip', [id, { notes: [{ pitch: 40, velocity: 100, startBeat: 0, durationBeats: 2 }] }], scene);
    await api.pluginHost.invoke(BASS, 'setSceneData', [scene, `track:${id}:prompt`, 'deep'], scene);
    await api.pluginHost.invoke(BASS, 'setSceneData', [scene, 'panelNote', { kept: true }], scene);
  }
  return { api, second };
}

describe('a scene on Web', () => {
  it.each(['scene-1', 'second'])('that is deleted (%s) comes back whole, in its place, and Redo deletes it again', async (which) => {
    const { api, second } = await twoScenes();
    const id = which === 'second' ? second : which;
    const before = song();
    expect(await api.projectBinding.deleteScene(id)).toMatchObject({ success: true });
    const after = song();
    expect(after).not.toEqual(before);
    expect(await api.undo.undo()).toMatchObject({ success: true, label: 'Delete scene' });
    expect(song()).toEqual(before);
    expect(await api.undo.redo()).toMatchObject({ success: true });
    expect(song()).toEqual(after);
    await api.undo.undo();
    expect(song()).toEqual(before);
  });

  it.each(['createScene', 'duplicateScene'] as const)('from %s goes with one Undo, and comes back with what it holds by then', async (method) => {
    const { api } = await twoScenes();
    const before = song();
    const { sceneId = '' } = await api.projectBinding[method](method === 'createScene' ? 'Third' : 'scene-1');
    // The panels' own data is no step of its own.
    await api.pluginHost.invoke(BASS, 'setSceneData', [sceneId, 'panelNote', 'later'], sceneId);
    const after = song();
    expect(await api.undo.undo()).toMatchObject({ success: true, label: method === 'createScene' ? 'Add scene' : 'Duplicate scene' });
    expect(song()).toEqual(before);
    expect(await api.undo.redo()).toMatchObject({ success: true });
    expect(song()).toEqual(after);
  });

  it('that was added stays when an older change is not what Undo takes back', async () => {
    const { api } = await twoScenes();
    await api.projectBinding.saveSceneContractPrompt('scene-1', 'dark');
    const { sceneId = '' } = await api.projectBinding.createScene('Third');
    await api.projectBinding.saveSceneContractPrompt(sceneId, 'light');
    // Undo used to jump to the snapshot before "dark", which had no third scene.
    await api.undo.undo();
    expect(loadProjectState(PID).scenes[sceneId]).toBeDefined();
    await api.undo.undo();
    expect(loadProjectState(PID).scenes[sceneId]).toBeUndefined();
    expect(loadProjectState(PID).scenes['scene-1'].contractPrompt).toBe('dark');
  });

  it('that cannot be written back stays deleted, and the step stays', async () => {
    const { api, second } = await twoScenes();
    await api.projectBinding.deleteScene(second);
    const after = song();
    const full = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError'); });
    try {
      expect(await api.undo.undo()).toMatchObject({ success: false });
    } finally {
      full.mockRestore();
    }
    expect(song()).toEqual(after);
    expect(await api.undo.undo()).toMatchObject({ success: true });
  });
});

describe('tracks that are deleted together', () => {
  it('come back with one Undo when the page names one step, and one by one when it does not', async () => {
    const { api } = await twoScenes();
    const ids: string[] = [];
    for (const name of ['A', 'B', 'C']) ids.push((await api.pluginHost.invoke(BASS, 'createTrack', [{ name }], 'scene-1') as { id: string }).id);
    const before = song();
    const step = newPageUndoStep();
    for (const id of [ids[0], ids[2]]) await api.pluginHost.invoke(BASS, 'deleteTrack', [id], 'scene-1', step);
    const after = song();
    expect(await api.undo.undo()).toMatchObject({ success: true, label: 'Delete track' });
    expect(song()).toEqual(before);
    await api.undo.redo();
    expect(song()).toEqual(after);
    await api.undo.undo();
    for (const id of [ids[0], ids[2]]) await api.pluginHost.invoke(BASS, 'deleteTrack', [id], 'scene-1');
    await api.undo.undo();
    expect(song()).not.toEqual(before);
    await api.undo.undo();
    expect(song()).toEqual(before);
  });
});
