import * as fs from 'node:fs';
import * as path from 'node:path';
import ts from 'typescript';
import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import {
  createSceneInBrowser,
  deleteScene,
  duplicateScene,
  loadProjectState,
  saveProjectState,
  setSceneName,
} from '../browserProjectPersistence';
import { LoopProjectService } from '../../../music-engine/services/loop-project-service';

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

interface ShimApi {
  projectBinding: {
    getCurrentProject: () => Promise<{ project: { id: string; scenes: { id: string; displayName: string }[] } }>;
  };
  loopProject: { updateSceneDisplayName: (id: string, name: string | null) => Promise<{ success: boolean }> };
}

function mountShim(): ShimApi {
  const shimPath = path.resolve(__dirname, '../browserElectronApiShim.ts');
  const rawSource = fs
    .readFileSync(shimPath, 'utf8')
    .replace(/\bimport\.meta\b/g, '({ env: {} })');
  const { outputText } = ts.transpileModule(rawSource, {
    fileName: shimPath,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
  });

  const shimDir = path.dirname(shimPath);
  const jestRequire = (id: string): unknown =>
    id.startsWith('.') ? require(path.resolve(shimDir, id)) : require(id);
  const cjsExports: Record<string, unknown> = {};
  const cjsModule = { exports: cjsExports };
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  new Function('require', 'module', 'exports', outputText)(
    jestRequire,
    cjsModule,
    cjsExports,
  );
  return (window as unknown as { electronAPI: ShimApi }).electronAPI;
}

describe('Browser mode Duplicate / Delete / Rename Scene end-to-end', () => {
  const origElectronApi = (window as unknown as { electronAPI?: unknown }).electronAPI;
  let storage: ReturnType<typeof createMemoryStorage>;
  let scene1Id: string;

  beforeEach(() => {
    storage = createMemoryStorage();
    const seeded = createSceneInBrowser('browser-default', 'Scene 1', '#3B82F6', storage);
    scene1Id = seeded.sceneId!;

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
      const activeSceneId = st.activeSceneId ?? scenes[0]?.id ?? scene1Id;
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
        duplicateScene: async (sceneId: string) => {
          const res = duplicateScene('browser-default', sceneId, undefined, storage);
          const dup = res.sceneId ? res.state?.scenes[res.sceneId] : undefined;
          return {
            ...res,
            dbScene:
              res.success && res.sceneId
                ? { id: res.sceneId, displayName: dup?.name ?? 'Scene (Copy)' }
                : undefined,
          };
        },
        // As the shim's switchActiveScene: the Duplicate control calls it once the copy is made.
        switchActiveScene: async (sceneId: string) => {
          const st = loadProjectState('browser-default', storage);
          if (!Object.hasOwn(st.scenes, sceneId)) return false;
          return saveProjectState({ ...st, activeSceneId: sceneId }, storage).success;
        },
        deleteScene: async (sceneId: string) => {
          const res = deleteScene('browser-default', sceneId, storage);
          return { ...res, newActiveSceneId: res.state?.activeSceneId ?? null };
        },
      },
      loopProject: {
        updateSceneDisplayName: async (sceneId: string, displayName: string | null) =>
          setSceneName('browser-default', sceneId, displayName ?? '', storage),
      },
    };
  });

  afterEach(() => {
    if (origElectronApi === undefined) {
      delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    } else {
      (window as unknown as { electronAPI?: unknown }).electronAPI = origElectronApi;
    }
  });

  it('duplicates, renames non-active scene without clobbering activeSceneId, and deletes active scene with fallback', async () => {
    const api = (window as unknown as {
      electronAPI: {
        projectBinding: {
          duplicateScene: (id: string) => Promise<{ success: boolean; dbScene?: { id: string; displayName: string } }>;
          switchActiveScene: (id: string) => Promise<boolean>;
          deleteScene: (id: string) => Promise<{ success: boolean; newActiveSceneId: string | null }>;
        };
        loopProject: {
          updateSceneDisplayName: (id: string, name: string | null) => Promise<{ success: boolean }>;
        };
      };
    }).electronAPI;

    const service = new LoopProjectService();
    await service.reloadTracks();
    expect(service.getProject()!.scenes).toHaveLength(1);

    // 1. Duplicate Scene 1 -> Scene 1 (Copy) is added and Scene 1 stays active: one call, one effect
    const dupRes = await api.projectBinding.duplicateScene(scene1Id);
    expect(dupRes.success).toBe(true);
    expect(dupRes.dbScene?.displayName).toBe('Scene 1 (Copy)');
    const dupId = dupRes.dbScene!.id;

    await service.reloadTracks();
    expect(service.getProject()!.scenes).toHaveLength(2);
    expect(service.getProject()!.activeSceneId).toBe(scene1Id);

    // The Duplicate control then makes the copy active, as a click on it would
    expect(await api.projectBinding.switchActiveScene(dupId)).toBe(true);
    await service.reloadTracks();
    expect(service.getProject()!.activeSceneId).toBe(dupId);

    // 2. Rename non-active Scene 1 -> preserves activeSceneId (dupId)
    const renameRes = await api.loopProject.updateSceneDisplayName(scene1Id, 'Intro');
    expect(renameRes.success).toBe(true);
    await service.reloadTracks();
    const renamed = service.getProject()!.scenes.find((s) => s.id === scene1Id);
    expect(renamed?.displayName).toBe('Intro');
    expect(service.getProject()!.activeSceneId).toBe(dupId);

    // 3. Delete active duplicated scene -> falls back to Scene 1 ('Intro')
    const delRes = await api.projectBinding.deleteScene(dupId);
    expect(delRes.success).toBe(true);
    expect(delRes.newActiveSceneId).toBe(scene1Id);

    await service.reloadTracks();
    expect(service.getProject()!.scenes).toHaveLength(1);
    expect(service.getProject()!.activeSceneId).toBe(scene1Id);
  });

  it('renames a scene through the shim in the active project only, and keeps the name after a reload', async () => {
    localStorage.clear();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    const api = mountShim();
    const { project } = await api.projectBinding.getCurrentProject();
    const other = createSceneInBrowser('other-project', 'Verse', '#3B82F6', localStorage).sceneId!;
    expect(await api.loopProject.updateSceneDisplayName(project.scenes[0].id, 'Intro')).toMatchObject({ success: true });
    expect(loadProjectState('other-project', localStorage).scenes[other].name).toBe('Verse');

    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    const reopened = (await mountShim().projectBinding.getCurrentProject()).project;
    expect(reopened.id).toBe(project.id);
    expect(reopened.scenes.map(s => [s.id, s.displayName])).toEqual([[project.scenes[0].id, 'Intro']]);
  });
});
