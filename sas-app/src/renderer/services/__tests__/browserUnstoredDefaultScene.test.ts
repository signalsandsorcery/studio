/**
 * A project is never edited without a stored scene. If the open project's stored scenes are gone (storage emptied
 * behind the page), the page still shows a default first scene; an edit of that scene stores it and is applied,
 * and is not refused as a scene the project does not have. Through the real shim.
 */
import { beforeEach, describe, expect, it } from '@jest/globals';
import { loadProjectState, projectStateKey } from '../browserProjectPersistence';
import { loadBrowserShim } from './loadBrowserShim';

interface Answer { success: boolean; error?: string }
interface ShimApi {
  projectBinding: {
    getCurrentProject(): Promise<{ project: { id: string; active_scene_id: string; tempo: number; scenes: { id: string }[] } }>;
    saveSceneGenre(sceneId: string, genre: string | null): Promise<Answer>;
    saveTempo(bpm: number): Promise<Answer>;
  };
  scene: { setBars(sceneId: string, bars: number): Promise<Answer> };
}

describe('Web: the open project always has a stored scene to edit', () => {
  let api: ShimApi;
  let projectId: string;
  let shown: string;

  beforeEach(async () => {
    api = loadBrowserShim<ShimApi>();
    expect(await api.projectBinding.saveTempo(133)).toMatchObject({ success: true });
    const { project } = await api.projectBinding.getCurrentProject();
    projectId = project.id;
    // The project's stored state goes away behind the page; the tab is still the current writer.
    localStorage.removeItem(projectStateKey(projectId));
    expect(loadProjectState(projectId).scenes).toEqual({});
    // The page still shows one scene.
    const after = (await api.projectBinding.getCurrentProject()).project;
    expect(after.scenes).toHaveLength(1);
    shown = after.scenes[0].id;
    expect(after.active_scene_id).toBe(shown);
    // Showing it stored nothing: a read never writes.
    expect(loadProjectState(projectId).scenes).toEqual({});
  });

  it('an edit of the scene on screen stores it and is applied', async () => {
    expect(await api.projectBinding.saveSceneGenre(shown, 'house')).toMatchObject({ success: true });
    const stored = loadProjectState(projectId);
    expect(Object.keys(stored.scenes)).toEqual([shown]);
    expect(stored.scenes[shown]).toMatchObject({ id: shown, genre: 'house' });
    expect(stored.activeSceneId).toBe(shown);
    // The tempo on screen is kept: it was this project's.
    expect(stored.bpm).toBe(133);
    expect((await api.projectBinding.getCurrentProject()).project.tempo).toBe(133);
  });

  it('a length change of the scene on screen is applied too', async () => {
    expect(await api.scene.setBars(shown, 8)).toMatchObject({ success: true });
    expect(loadProjectState(projectId).scenes[shown]).toMatchObject({ id: shown, bars: 8 });
  });

  it('a scene that is not on screen is still refused', async () => {
    expect(await api.projectBinding.saveSceneGenre('no-such-scene', 'house'))
      .toMatchObject({ success: false, error: 'scene_not_found' });
    expect(loadProjectState(projectId).scenes['no-such-scene']).toBeUndefined();
  });
});
