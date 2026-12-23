import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { createSceneInBrowser, loadProjectState } from '../browserProjectPersistence';
import { LoopProjectService } from '../../../music-engine/services/loop-project-service';
import { loadBrowserShim } from './loadBrowserShim';

interface SceneDto { id: string; name: string; displayName: string; display_name: string; position: number }
interface ProjectDto { id: string; activeSceneId: string; active_scene_id: string; scenes: SceneDto[] }
interface ShimApi {
  projectBinding: {
    getCurrentProject: () => Promise<{ success: boolean; project: ProjectDto }>;
    createScene: (name?: string, color?: string) => Promise<{ success: boolean; id?: string; name?: string; displayName?: string; display_name?: string }>;
    switchActiveScene: (sceneId: string) => Promise<boolean>;
  };
}

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
  };
}

describe('Browser mode Add Scene UI flow (Scene 2 visibility + selection)', () => {
  const origElectronApi = (window as unknown as { electronAPI?: unknown }).electronAPI;
  let storage: ReturnType<typeof createMemoryStorage>;

  beforeEach(() => {
    storage = createMemoryStorage();
    // Seed Scene 1 in browser-default
    createSceneInBrowser('browser-default', 'Scene 1', '#3B82F6', storage);
  });

  afterEach(() => {
    if (origElectronApi === undefined) {
      delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    } else {
      (window as unknown as { electronAPI?: unknown }).electronAPI = origElectronApi;
    }
  });

  it('persists Scene 2 with displayName/display_name and active_scene_id across createScene -> reloadTracks', async () => {
    const buildProject = () => {
      const st = loadProjectState('browser-default', storage);
      const scenes = Object.values(st.scenes).map((sc, idx) => ({
        id: sc.id,
        name: sc.name ?? `Scene ${idx + 1}`,
        displayName: sc.name ?? `Scene ${idx + 1}`,
        display_name: sc.name ?? `Scene ${idx + 1}`,
        position: idx,
        color: sc.color ?? '#3B82F6',
        length_bars: sc.bars ?? 4,
        time_signature: sc.timeSignature ?? '4/4',
        start_bar: 1,
      }));
      const activeSceneId = st.activeSceneId ?? scenes[0]?.id ?? 'scene-1';
      return {
        id: 'browser-default',
        name: 'Untitled Studio Project',
        tempo: st.bpm ?? 120,
        activeSceneId,
        active_scene_id: activeSceneId,
        scenes,
        tracks: [],
      };
    };

    (window as unknown as { electronAPI: unknown }).electronAPI = {
      projectBinding: {
        getCurrentProject: async () => ({ success: true, project: buildProject() }),
        createScene: async (name?: string, color?: string) => {
          const res = createSceneInBrowser('browser-default', name, color, storage);
          const created = res.sceneId ? res.state?.scenes[res.sceneId] : undefined;
          return {
            ...res,
            id: res.sceneId,
            displayName: created?.name ?? (name || 'Scene'),
            name: created?.name ?? (name || 'Scene'),
            color: created?.color ?? color,
          };
        },
      },
    };

    const service = new LoopProjectService();
    await service.reloadTracks();

    const created = await service.createScene('');
    expect(created.id).toBeTruthy();
    expect(created.displayName).toBe('Scene 2');
    expect(created.name).toBe('Scene 2');

    await service.reloadTracks();

    const project = service.getProject();
    expect(project).not.toBeNull();
    expect(project!.scenes).toHaveLength(2);
    const scene2 = project!.scenes.find((s) => s.id === created.id);
    expect(scene2).toBeDefined();
    expect(scene2!.name).toBe('Scene 2');
    expect(scene2!.displayName).toBe('Scene 2');
    // createScene adds the scene and leaves the active scene alone (#683 3f).
    expect(project!.activeSceneId).toBe(project!.scenes.find((s) => s.id !== created.id)!.id);
  });

  it('the real shim names every scene three ways, marks the active one; createScene leaves it alone and the second call makes Scene 2 active', async () => {
    const api = loadBrowserShim<ShimApi>();

    // No project was ever opened: the shim answers for the default project, with its seeded first scene.
    const first = (await api.projectBinding.getCurrentProject()).project;
    expect(first.id).toBe('browser-default');
    expect(first.scenes).toHaveLength(1);
    const scene1 = first.scenes[0];
    expect(scene1.displayName).toBe(scene1.name);
    expect(scene1.display_name).toBe(scene1.name);
    expect(first.activeSceneId).toBe(scene1.id);
    expect(first.active_scene_id).toBe(scene1.id);

    // Add Scene with no name, as the button does.
    const created = await api.projectBinding.createScene('');
    expect(created.success).toBe(true);
    expect(created.id).toBeTruthy();
    expect(created.name).toBe('Scene 2');
    expect(created.displayName).toBe('Scene 2');
    expect(created.display_name).toBe('Scene 2');

    const after = (await api.projectBinding.getCurrentProject()).project;
    expect(after.scenes.map((s) => [s.name, s.displayName, s.display_name, s.position])).toEqual([
      [scene1.name, scene1.name, scene1.name, 0],
      ['Scene 2', 'Scene 2', 'Scene 2', 1],
    ]);
    // One call, one effect: the scene is added and the active scene stays (#683 3f).
    expect(after.activeSceneId).toBe(scene1.id);
    expect(after.active_scene_id).toBe(scene1.id);
    // The Add Scene control makes the second call when the deck is stopped.
    expect(await api.projectBinding.switchActiveScene(created.id as string)).toBe(true);
    const selected = (await api.projectBinding.getCurrentProject()).project;
    expect(selected.activeSceneId).toBe(created.id);
    expect(selected.active_scene_id).toBe(created.id);
    // The scene is in the default project's stored state, not only in the reply.
    expect(loadProjectState('browser-default').scenes[created.id as string]?.name).toBe('Scene 2');
  });
});
