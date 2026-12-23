/**
 * When the open project changes, the page is told at once, so that it shows the new project and not the tracks of
 * the one before. Every Web project's first scene has the same id, so a panel that lists its tracks for a scene
 * cannot see the change by itself. Through the real shim.
 */
import { beforeEach, describe, expect, it } from '@jest/globals';
import { loadBrowserShim } from './loadBrowserShim';

const SYNTH = '@signalsandsorcery/synth-generator';

interface Opened { success: boolean; projectId?: string; error?: string }
interface Track { id: string; name: string }
interface ToolExecuted { action: string; result: unknown }
interface ShimApi {
  binding: {
    newProject(options: { name: string }): Promise<Opened>;
    openProject(id: string): Promise<Opened>;
  };
  mutations: { onToolExecuted(cb: (data: ToolExecuted) => void): () => void };
  pluginHost: { invoke(pluginId: string, method: string, args?: unknown[], sceneId?: string | null): Promise<unknown> };
  projectBinding: { getCurrentProject(): Promise<{ project: { id: string; active_scene_id: string } }> };
}

describe('Web: a change of project is announced to the panels', () => {
  let api: ShimApi;
  /** What a panel does on the signal: it lists its tracks again. One entry per signal, in order. */
  let listed: { action: string; projectId: unknown; tracks: Promise<Track[]> }[];
  const list = (): Promise<Track[]> => api.pluginHost.invoke(SYNTH, 'getPluginTracks', []) as Promise<Track[]>;
  const names = async (tracks: Promise<Track[]>): Promise<string[]> => (await tracks).map(track => track.name);
  const create = async (name: string): Promise<string> => {
    const made = await api.binding.newProject({ name });
    expect(made).toMatchObject({ success: true, projectId: expect.any(String) });
    return made.projectId as string;
  };

  beforeEach(() => {
    api = loadBrowserShim<ShimApi>();
    listed = [];
    api.mutations.onToolExecuted((data) => {
      if (data.action !== 'project_switch') return;
      listed.push({ action: data.action, projectId: (data.result as { projectId?: unknown }).projectId, tracks: list() });
    });
  });

  it('New Project: the panels are told, and what they then list is the new project, empty', async () => {
    const first = await create('First');
    await api.pluginHost.invoke(SYNTH, 'createTrack', [{ name: 'Old lead', role: 'lead' }]);
    expect(await names(list())).toEqual(['Old lead']);
    listed = [];

    const second = await create('Second');
    expect(second).not.toBe(first);
    expect(listed.map(entry => entry.projectId)).toEqual([second]);
    expect(await names(listed[0].tracks)).toEqual([]);
    // Both projects' first scene has the same id: the scene alone does not tell them apart.
    expect((await api.projectBinding.getCurrentProject()).project.id).toBe(second);
  });

  it('opening the other project again tells the panels, and they list its own track', async () => {
    const first = await create('First');
    await api.pluginHost.invoke(SYNTH, 'createTrack', [{ name: 'Old lead', role: 'lead' }]);
    await create('Second');
    listed = [];

    expect(await api.binding.openProject(first)).toMatchObject({ success: true });
    expect(listed.map(entry => entry.projectId)).toEqual([first]);
    expect(await names(listed[0].tracks)).toEqual(['Old lead']);
  });

  it('an open that is refused tells nobody', async () => {
    await create('First');
    listed = [];
    expect(await api.binding.openProject('no-such-project')).toMatchObject({ success: false });
    expect(listed).toEqual([]);
  });
});
