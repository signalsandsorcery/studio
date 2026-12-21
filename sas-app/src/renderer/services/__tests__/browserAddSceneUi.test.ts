import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { createSceneInBrowser, loadProjectState } from '../browserProjectPersistence';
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
    expect(project!.activeSceneId).toBe(created.id);
  });

  it('wires displayName, display_name, active_scene_id, and browser-default fallback in browserElectronApiShim.ts', () => {
    const shimSrc = fs.readFileSync(path.resolve(__dirname, '../browserElectronApiShim.ts'), 'utf8');
    expect(shimSrc).toContain('displayName: sc.name ?? `Scene ${idx + 1}`');
    expect(shimSrc).toContain('display_name: sc.name ?? `Scene ${idx + 1}`');
    expect(shimSrc).toContain('active_scene_id: activeSceneId');
    expect(shimSrc).toContain("const pid = readActiveProjectId() || 'browser-default';");
  });
});
