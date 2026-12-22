import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, it, expect, beforeEach } from '@jest/globals';
import {
  createSceneInBrowser,
  deleteScene,
  duplicateScene,
  loadProjectState,
  setSceneBars,
  setSceneTimeSignature,
  saveSceneChordProgression,
} from '../browserProjectPersistence';

function installMemoryLocalStorage() {
  const map = new Map<string, string>();
  const storage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
    clear: () => map.clear(),
  };
  Object.defineProperty(window, 'localStorage', {
    value: storage,
    configurable: true,
    writable: true,
  });
  return storage;
}

interface ShimApi {
  projectBinding: {
    getCurrentProject: () => Promise<{
      success: boolean;
      project: {
        id: string;
        activeSceneId: string;
        scenes: Array<{
          id: string;
          name: string;
          displayName?: string;
          bars: number;
          timeSignature: string;
          chordProgression: { chords: string[]; key: { tonic: string; mode: string } };
        }>;
      };
    }>;
    createScene: (name?: string, color?: string) => Promise<{ success: boolean; id?: string }>;
    duplicateScene: (sceneId: string) => Promise<{ success: boolean; dbScene?: { id: string } }>;
    deleteScene: (sceneId: string) => Promise<{ success: boolean; newActiveSceneId: string | null }>;
  };
  loopProject: {
    updateSceneDisplayName: (sceneId: string, name: string | null) => Promise<{ success: boolean }>;
  };
}

function mountRealShim(clearStorage: boolean): ShimApi {
  if (clearStorage) {
    window.localStorage.clear();
  }
  const win = window as unknown as Record<string, unknown>;
  delete win.electronAPI;
  delete win.__SAS_PHASE3__;
  delete win.__SAS_CLERK_GET_TOKEN__;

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

  const api = win.electronAPI as ShimApi | undefined;
  if (!api) {
    throw new Error('browserElectronApiShim did not mount window.electronAPI');
  }
  return api;
}

function assertCanonicalBeatChords(chords: readonly string[], expectedLen: number) {
  expect(chords).toHaveLength(expectedLen);
  for (const c of chords) {
    expect(c).not.toBe('-');
    expect(c).toMatch(/^[A-G][#b]?:.+$/);
  }
}

describe('Browser scene chords lifecycle (Scene 1 -> Add -> Duplicate -> Rename -> Delete -> Reload)', () => {
  beforeEach(() => {
    installMemoryLocalStorage();
  });

  it('preserves canonical 16-beat chords through Add -> Duplicate -> Rename -> Delete -> Reload', async () => {
    const api = mountRealShim(true);

    // 1. Starter Scene 1
    const init = await api.projectBinding.getCurrentProject();
    expect(init.success).toBe(true);
    expect(init.project.scenes).toHaveLength(1);
    assertCanonicalBeatChords(init.project.scenes[0].chordProgression.chords, 16);

    // 2. Add Scene (Scene 2) with empty name (mirrors UI Add Scene) -> verify BOTH Scene 1 & Scene 2 survive Reload
    const created = await api.projectBinding.createScene('', '#10B981');
    expect(created.success).toBe(true);
    const scene2Id = created.id!;

    // Persisted immediately in localStorage with 16 canonical beat-chords
    const afterAddStorage = loadProjectState('browser-default');
    assertCanonicalBeatChords(afterAddStorage.scenes[scene2Id].chords ?? [], 16);

    // Simulate reload right after Add Scene 2 (Round 36 check): BOTH Scene 1 & Scene 2 survive
    const reloadAfterAddApi = mountRealShim(false);
    const reloadAfterAdd = await reloadAfterAddApi.projectBinding.getCurrentProject();
    expect(reloadAfterAdd.project.scenes).toHaveLength(2);
    const rScene1 = reloadAfterAdd.project.scenes.find((s) => s.name === 'Scene 1');
    const rScene2 = reloadAfterAdd.project.scenes.find((s) => s.id === scene2Id);
    expect(rScene1).toBeDefined();
    expect(rScene1?.displayName).toBe('Scene 1');
    expect(rScene2).toBeDefined();
    expect(rScene2?.name).toBe('Scene 2');
    expect(rScene2?.displayName).toBe('Scene 2');
    assertCanonicalBeatChords(rScene1!.chordProgression.chords, 16);
    assertCanonicalBeatChords(rScene2!.chordProgression.chords, 16);

    // 3. Customize Scene 2 chords (4-bar minor progression) and Duplicate
    saveSceneChordProgression('browser-default', scene2Id, {
      key: { tonic: 'A', mode: 'minor' },
      chords: [
        'A:min', 'A:min', 'A:min', 'A:min',
        'F:maj', 'F:maj', 'F:maj', 'F:maj',
        'C:maj', 'C:maj', 'C:maj', 'C:maj',
        'G:maj', 'G:maj', 'G:maj', 'G:maj',
      ],
    });
    const dup = await api.projectBinding.duplicateScene(scene2Id);
    expect(dup.success).toBe(true);
    const dupId = dup.dbScene!.id;
    const afterDupStorage = loadProjectState('browser-default');
    assertCanonicalBeatChords(afterDupStorage.scenes[dupId].chords ?? [], 16);
    expect(afterDupStorage.scenes[dupId].chords?.[0]).toBe('A:min');

    // 4. Rename duplicated scene
    const renamed = await api.loopProject.updateSceneDisplayName(dupId, 'Chorus');
    expect(renamed.success).toBe(true);
    const afterRenameStorage = loadProjectState('browser-default');
    expect(afterRenameStorage.scenes[dupId].name).toBe('Chorus');
    assertCanonicalBeatChords(afterRenameStorage.scenes[dupId].chords ?? [], 16);

    // 5. Delete original Scene 2
    const del = await api.projectBinding.deleteScene(scene2Id);
    expect(del.success).toBe(true);

    // 6. Simulate full browser Reload by remounting shim against persisted localStorage
    const reloadedApi = mountRealShim(false);
    const reloaded = await reloadedApi.projectBinding.getCurrentProject();
    expect(reloaded.success).toBe(true);
    expect(reloaded.project.scenes).toHaveLength(2);
    for (const sc of reloaded.project.scenes) {
      assertCanonicalBeatChords(sc.chordProgression.chords, 16);
    }
    const chorus = reloaded.project.scenes.find((s) => s.id === dupId);
    expect(chorus?.name).toBe('Chorus');
    expect(chorus?.chordProgression.chords[0]).toBe('A:min');
  });

  it('keeps exact bars * beatsPerBar length across meter inheritance and duplicate; a new length clears the chords', () => {
    const s1 = createSceneInBrowser('p-meter', 'Scene 1');
    const s1Id = s1.sceneId!;
    assertCanonicalBeatChords(loadProjectState('p-meter').scenes[s1Id].chords ?? [], 16);

    expect(setSceneTimeSignature('p-meter', s1Id, '3/4').success).toBe(true);
    assertCanonicalBeatChords(loadProjectState('p-meter').scenes[s1Id].chords ?? [], 12);

    // The same length keeps them.
    expect(setSceneBars('p-meter', s1Id, 4)).toMatchObject({ success: true, bars: 4, chordProgressionCleared: false });
    assertCanonicalBeatChords(loadProjectState('p-meter').scenes[s1Id].chords ?? [], 12);

    expect(setSceneBars('p-meter', s1Id, 8)).toMatchObject({ success: true, bars: 8, chordProgressionCleared: true });
    expect(loadProjectState('p-meter').scenes[s1Id].chords).toEqual([]);

    // Nothing left to clear, and a copy of a scene without chords has none.
    expect(setSceneBars('p-meter', s1Id, 2)).toMatchObject({ success: true, bars: 2, chordProgressionCleared: false });
    const bare = duplicateScene('p-meter', s1Id);
    expect(loadProjectState('p-meter').scenes[bare.sceneId!].chords).toEqual([]);
    expect(deleteScene('p-meter', bare.sceneId!).success).toBe(true);

    // New scene inherits 3/4 meter -> 4 bars * 3 beats = 12 beat-chords
    const s2 = createSceneInBrowser('p-meter', 'Waltz');
    assertCanonicalBeatChords(loadProjectState('p-meter').scenes[s2.sceneId!].chords ?? [], 12);

    const dup = duplicateScene('p-meter', s2.sceneId!);
    expect(dup.success).toBe(true);
    assertCanonicalBeatChords(loadProjectState('p-meter').scenes[dup.sceneId!].chords ?? [], 12);

    expect(deleteScene('p-meter', s2.sceneId!).success).toBe(true);
    expect(loadProjectState('p-meter').scenes[s2.sceneId!]).toBeUndefined();
    assertCanonicalBeatChords(loadProjectState('p-meter').scenes[dup.sceneId!].chords ?? [], 12);
  });
});
