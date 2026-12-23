/**
 * A new project starts at 120 BPM, as on Desktop, whatever the tempo of the project that was open before it.
 * Through the real shim.
 */
import { describe, expect, it } from '@jest/globals';
import { loadBrowserShim } from './loadBrowserShim';

interface Opened { success: boolean; projectId?: string; error?: string }
interface ShimApi {
  binding: {
    newProject(options: { name: string }): Promise<Opened>;
    openProject(id: string): Promise<Opened>;
  };
  projectBinding: {
    getCurrentProject(): Promise<{ success: boolean; project: { id: string; tempo: number } }>;
    saveTempo(bpm: number): Promise<{ success: boolean }>;
  };
  engineState: { getState(): Promise<{ transport: { bpm: number } }> };
}

describe('Web: the tempo of a new project', () => {
  const tempos = async (api: ShimApi): Promise<{ id: string; project: number; engine: number }> => {
    const { project } = await api.projectBinding.getCurrentProject();
    return { id: project.id, project: project.tempo, engine: (await api.engineState.getState()).transport.bpm };
  };
  const create = async (api: ShimApi, name: string): Promise<string> => {
    const made = await api.binding.newProject({ name });
    expect(made).toMatchObject({ success: true, projectId: expect.any(String) });
    return made.projectId as string;
  };

  it('a second New Project starts at 120, not at the tempo of the project before it', async () => {
    const api = loadBrowserShim<ShimApi>();
    const first = await create(api, 'First');
    expect(await tempos(api)).toEqual({ id: first, project: 120, engine: 120 });
    expect(await api.projectBinding.saveTempo(137)).toMatchObject({ success: true });
    expect(await tempos(api)).toEqual({ id: first, project: 137, engine: 137 });

    const second = await create(api, 'Second');
    expect(second).not.toBe(first);
    expect(await tempos(api)).toEqual({ id: second, project: 120, engine: 120 });

    // The first project kept its own tempo, and a third project made from it starts at 120 again.
    expect(await api.binding.openProject(first)).toMatchObject({ success: true });
    expect(await tempos(api)).toEqual({ id: first, project: 137, engine: 137 });
    const third = await create(api, 'Third');
    expect(await tempos(api)).toEqual({ id: third, project: 120, engine: 120 });
  });

  it('the page starts at 120 on a fresh store, whatever tempo the engine was left at', async () => {
    // The audio engine module outlives a page's storage in Jest: leave it at another tempo, then start again.
    const before = loadBrowserShim<ShimApi>();
    expect(await before.projectBinding.saveTempo(151)).toMatchObject({ success: true });
    const api = loadBrowserShim<ShimApi>();
    expect(await tempos(api)).toMatchObject({ project: 120, engine: 120 });
  });
});
