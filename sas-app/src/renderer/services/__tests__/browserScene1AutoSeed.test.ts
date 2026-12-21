// Behavioral test for fresh-session Scene 1 auto-seeding and per-project isolation
// on the real browserElectronApiShim (no mocks of browserProjectPersistence).

import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { loadProjectState } from '../browserProjectPersistence';

interface ShimApi {
  binding: {
    newProject: (payload?: Record<string, unknown>) => Promise<{
      success: boolean;
      projectId?: string;
      projectName?: string;
    }>;
  };
  projectBinding: {
    getCurrentProject: () => Promise<{
      project: {
        id: string;
        name?: string;
        scenes: Array<{ id: string; chordProgression?: { chords: string[] } }>;
        currentLoop?: { chordProgression?: { chords: string[] } };
      };
    }>;
    saveSceneContractPrompt: (
      projectId: string,
      sceneId: string,
      prompt: string,
    ) => Promise<{ success: boolean; sceneId?: string }>;
  };
  scene: {
    setBars: (sceneId: string, bars: number) => Promise<{ success: boolean }>;
    setTimeSignature: (sceneId: string, timeSignature: string) => Promise<{ success: boolean }>;
  };
  engineState: {
    getState: () => Promise<{
      ready: boolean;
      project: { id: string } | null;
      scenes: Array<{
        id: string;
        name?: string;
        contractPrompt?: string;
        bars?: number;
        timeSignature?: string;
      }>;
      activeSceneId: string | null;
    }>;
  };
}

function loadFreshShim(): ShimApi {
  localStorage.clear();
  const win = window as unknown as Record<string, unknown>;
  delete win.electronAPI;
  delete win.__SAS_PHASE3__;
  delete win.__SAS_CLERK_GET_TOKEN__;

  // Compile the real browserElectronApiShim.ts with Vite's `import.meta` stubbed for CJS Jest.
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

describe('browserElectronApiShim Scene 1 auto-seed & isolation', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    const win = window as unknown as Record<string, unknown>;
    delete win.electronAPI;
    delete win.__SAS_PHASE3__;
  });

  it('auto-seeds scene-1 on empty localStorage and persists prompt/bars/meter onto scene-1', async () => {
    const api = loadFreshShim();
    // Shim init auto-seeds browser-default's scene-1 immediately on mount
    expect(localStorage.length).toBe(1);
    const seededKey = localStorage.key(0);
    expect(seededKey).toContain('browser-default');
    const seededState = JSON.parse(localStorage.getItem(seededKey!) ?? '{}') as {
      activeSceneId?: string;
      scenes?: Record<string, { id: string; name?: string }>;
    };
    expect(seededState.activeSceneId).toBe('scene-1');
    expect(seededState.scenes?.['scene-1']?.id).toBe('scene-1');

    const current = await api.projectBinding.getCurrentProject();
    expect(current.project.id).toBe('browser-default');
    const expected16Chords = [
      'C:maj', 'C:maj', 'C:maj', 'C:maj',
      'A:min', 'A:min', 'A:min', 'A:min',
      'F:maj', 'F:maj', 'F:maj', 'F:maj',
      'G:maj', 'G:maj', 'G:maj', 'G:maj',
    ];
    expect(current.project.scenes[0]?.chordProgression?.chords).toEqual(expected16Chords);
    expect(current.project.currentLoop?.chordProgression?.chords).toEqual(expected16Chords);

    const st = await api.engineState.getState();
    expect(st.activeSceneId).toBe('scene-1');
    expect(st.scenes).toHaveLength(1);
    expect(st.scenes[0].id).toBe('scene-1');

    const promptRes = await api.projectBinding.saveSceneContractPrompt(
      current.project.id,
      'scene-1',
      'warm analog bassline',
    );
    expect(promptRes.success).toBe(true);
    expect(promptRes.sceneId).toBe('scene-1');

    const barsRes = await api.scene.setBars('scene-1', 8);
    expect(barsRes.success).toBe(true);

    const meterRes = await api.scene.setTimeSignature('scene-1', '3/4');
    expect(meterRes.success).toBe(true);

    const persisted = loadProjectState('browser-default', localStorage);
    expect(persisted.activeSceneId).toBe('scene-1');
    expect(Object.keys(persisted.scenes)).toEqual(['scene-1']);
    expect(persisted.scenes.legacy_scene).toBeUndefined();
    expect(persisted.scenes['scene-1'].contractPrompt).toBe('warm analog bassline');
    expect(persisted.scenes['scene-1'].bars).toBe(8);
    expect(persisted.scenes['scene-1'].timeSignature).toBe('3/4');
  });

  it('gives a second project created via binding.newProject its own isolated scene-1', async () => {
    const api = loadFreshShim();

    // Seed and customize browser-default first.
    const first = await api.projectBinding.getCurrentProject();
    await api.projectBinding.saveSceneContractPrompt(
      first.project.id,
      'scene-1',
      'secret first project prompt',
    );
    await api.scene.setBars('scene-1', 16);
    await api.scene.setTimeSignature('scene-1', '7/8');

    // Create second project.
    const second = await api.binding.newProject({ name: 'Second Project' });
    expect(second.success).toBe(true);
    expect(second.projectId).toBeTruthy();
    expect(second.projectId).not.toBe('browser-default');

    const st2 = await api.engineState.getState();
    expect(st2.activeSceneId).toBe('scene-1');
    expect(st2.scenes).toHaveLength(1);
    expect(st2.scenes[0].id).toBe('scene-1');
    expect(st2.scenes[0].contractPrompt).toBeNull();
    expect(st2.scenes[0].bars).not.toBe(16);
    expect(st2.scenes[0].timeSignature).not.toBe('7/8');

    // First project remains completely intact.
    const firstPersisted = loadProjectState('browser-default', localStorage);
    expect(firstPersisted.scenes['scene-1'].contractPrompt).toBe('secret first project prompt');
    expect(firstPersisted.scenes['scene-1'].bars).toBe(16);
    expect(firstPersisted.scenes['scene-1'].timeSignature).toBe('7/8');

    // Second project's storage entry contains only its own clean scene-1.
    const secondPersisted = loadProjectState(second.projectId!, localStorage);
    expect(Object.keys(secondPersisted.scenes)).toEqual(['scene-1']);
    expect(secondPersisted.scenes['scene-1'].contractPrompt).toBeUndefined();
    expect(secondPersisted.scenes.legacy_scene).toBeUndefined();
  });
});
