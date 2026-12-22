/**
 * @jest-environment jsdom
 */
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

interface ParityShimApi {
  projectBinding: {
    getCurrentProject: () => Promise<{ success: boolean; project: { scenes: Array<{ id: string }> } }>;
    getTracks: () => Promise<{ success: boolean; tracks: unknown[] }>;
    createScene: (name: string) => Promise<{
      success: boolean;
      id?: string;
      name?: string;
      displayName?: string;
      display_name?: string;
    }>;
    switchActiveScene: (sceneId: string) => Promise<boolean>;
    duplicateScene: (sceneId: string) => Promise<{
      success: boolean;
      dbScene?: { id: string; name: string; displayName: string; position: number };
      engineSceneId?: string | null;
      tracksCopied?: number;
      sampleTracksCopied?: number;
      audioTracksCopied?: number;
    }>;
    deleteScene: (sceneId: string) => Promise<{ success: boolean; newActiveSceneId?: string | null }>;
    getSceneFreezeStates: () => Promise<{ success: boolean; states: Record<string, boolean> }>;
  };
}

function mountShim(): ParityShimApi {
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
  return (window as unknown as { electronAPI: ParityShimApi }).electronAPI;
}

describe('browserElectronApiShim projectBinding <-> Electron IPC parity', () => {
  beforeEach(() => {
    localStorage.clear();
    // A new empty profile needs a fresh bridge and editing session too.
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  it('exposes getTracks() and switchActiveScene() returning Electron-compatible shapes', async () => {
    const api = mountShim();
    const proj = await api.projectBinding.getCurrentProject();
    expect(proj.success).toBe(true);

    const tracks = await api.projectBinding.getTracks();
    expect(tracks.success).toBe(true);
    expect(Array.isArray(tracks.tracks)).toBe(true);

    const created = await api.projectBinding.createScene('Chorus');
    expect(created.success).toBe(true);
    expect(created.displayName).toBe('Chorus');
    expect(created.display_name).toBe('Chorus');

    expect(await api.projectBinding.switchActiveScene(created.id!)).toBe(true);
    expect(await api.projectBinding.switchActiveScene('nonexistent-scene')).toBe(false);
    expect(await api.projectBinding.switchActiveScene('')).toBe(false);
  });

  it('duplicateScene() and getSceneFreezeStates() include Electron IPC fields', async () => {
    const api = mountShim();
    const proj = await api.projectBinding.getCurrentProject();
    const firstId = proj.project.scenes[0].id;

    const dup = await api.projectBinding.duplicateScene(firstId);
    expect(dup.success).toBe(true);
    expect(dup.dbScene).toMatchObject({
      id: expect.any(String),
      name: expect.any(String),
      displayName: expect.any(String),
      position: expect.any(Number),
    });
    expect(dup.engineSceneId).toBe(dup.dbScene?.id);
    expect(dup.tracksCopied).toBe(0);
    expect(dup.sampleTracksCopied).toBe(0);
    expect(dup.audioTracksCopied).toBe(0);

    const freezeStates = await api.projectBinding.getSceneFreezeStates();
    expect(freezeStates.success).toBe(true);

    const del = await api.projectBinding.deleteScene(dup.dbScene!.id);
    expect(del.success).toBe(true);
    expect(typeof del.newActiveSceneId).toBe('string');
  });
});
