import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import {
  createSceneInBrowser,
  deleteScene,
  duplicateScene,
  loadProjectState,
  saveProjectState,
  setSceneName,
} from '../browserProjectPersistence';
import { BrowserPluginStateStore } from '../browserPluginState';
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

describe('Browser mode create -> duplicate -> rename -> delete active scene orphan cleanup', () => {
  const origElectronApi = (window as unknown as { electronAPI?: unknown }).electronAPI;
  let storage: ReturnType<typeof createMemoryStorage>;
  let pluginStore: BrowserPluginStateStore;
  let removedTrackIds: string[];

  beforeEach(() => {
    storage = createMemoryStorage();
    removedTrackIds = [];
    pluginStore = new BrowserPluginStateStore();
    pluginStore.setOnTrackRemoved((id) => {
      removedTrackIds.push(id);
    });
    createSceneInBrowser('browser-default', 'Scene 1', '#3B82F6', storage);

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
      const tracks = pluginStore.listAllTracks().map((t, idx) => ({
        id: t.id,
        displayName: t.name,
        role: t.role,
        sceneId: t.sceneId,
        index: idx,
        bindingStatus: 'bound',
        volume: t.volume,
        pan: t.pan,
        muted: t.muted,
        soloed: t.soloed,
      }));
      return {
        id: 'browser-default',
        name: 'Untitled Studio Project',
        tempo: st.bpm ?? 120,
        activeSceneId,
        active_scene_id: activeSceneId,
        scenes,
        tracks,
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
          if (res.success) {
            pluginStore.removeSceneTracks(sceneId);
          }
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
    jest.restoreAllMocks();
  });

  it('cleans up deleted scene tracks & KV without orphaning UI state across create -> duplicate -> rename -> delete', async () => {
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

    // 1. Create Scene 2 and add a surviving track to it
    const scene2 = await service.createScene('');
    const survivingTrack = pluginStore.addTrack(
      '@signalsandsorcery/drum-generator',
      { name: 'Surviving Kit' },
      scene2.id,
    );

    // 2. Duplicate Scene 2, then make the copy active as the Duplicate control does; add 2 tracks + KV to it
    const dupRes = await api.projectBinding.duplicateScene(scene2.id);
    expect(dupRes.success).toBe(true);
    const dupId = dupRes.dbScene!.id;
    expect(await api.projectBinding.switchActiveScene(dupId)).toBe(true);
    const dupTrackA = pluginStore.addTrack('@signalsandsorcery/synth-generator', { name: 'Dup Synth' }, dupId);
    const dupTrackB = pluginStore.addTrack('@signalsandsorcery/bass-generator', { name: 'Dup Bass' }, dupId);
    pluginStore.save('@signalsandsorcery/synth-generator', 'preset', { patch: 'Lead' }, dupId);
    pluginStore.save('@signalsandsorcery/drum-generator', 'preset', { patch: 'Keep' }, scene2.id);

    // 3. Rename non-active Scene 2 -> activeSceneId remains dupId
    await api.loopProject.updateSceneDisplayName(scene2.id, 'Chorus');
    await service.reloadTracks();
    expect(service.getProject()!.activeSceneId).toBe(dupId);

    // 4. Delete active duplicated scene -> falls back cleanly & removes dup tracks/KV
    const delRes = await api.projectBinding.deleteScene(dupId);
    expect(delRes.success).toBe(true);
    expect(delRes.newActiveSceneId).toBeTruthy();
    expect(delRes.newActiveSceneId).not.toBe(dupId);

    await service.reloadTracks();
    const project = service.getProject()!;
    expect(project.scenes.some((s) => s.id === dupId)).toBe(false);
    expect(project.activeSceneId).toBe(delRes.newActiveSceneId);

    // No orphaned tracks in pluginStore or UI project state
    expect(pluginStore.listSceneTracks(dupId)).toEqual([]);
    expect(pluginStore.listAllTracks().map((t) => t.id)).toEqual([survivingTrack.id]);
    expect(removedTrackIds).toEqual([dupTrackA.id, dupTrackB.id]);
    expect(pluginStore.get('@signalsandsorcery/synth-generator', 'preset', dupId)).toBeNull();
    expect(pluginStore.get('@signalsandsorcery/drum-generator', 'preset', scene2.id)).toEqual({ patch: 'Keep' });
    expect(project.currentLoop.tracks.some((t) => t.sceneId === dupId)).toBe(false);
  });

  it('wires getBrowserPluginStateStore().removeSceneTracks(sid) inside browserElectronApiShim.ts deleteScene', () => {
    const shimSrc = fs.readFileSync(path.resolve(__dirname, '../browserElectronApiShim.ts'), 'utf8');
    expect(shimSrc).toContain('getBrowserPluginStateStore().removeSceneTracks(sid);');
  });
});
