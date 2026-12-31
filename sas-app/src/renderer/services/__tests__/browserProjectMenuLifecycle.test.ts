import * as fs from 'node:fs';
import * as path from 'node:path';
import * as ts from 'typescript';
import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';

interface ShimApi {
  binding: {
    newProject: (p?: Record<string, unknown>) => Promise<{ success: boolean; projectId: string; projectName: string }>;
    saveProject: () => Promise<{ success: boolean; projectId: string; projectName: string; filePath?: string }>;
    saveProjectAs: (id?: string) => Promise<{ success: boolean; projectId?: string; filePath?: string }>;
    removeProject: (id?: string) => Promise<{ success: boolean }>;
    listProjects: () => Promise<{ success: boolean; projects: Array<{ id: string; name: string; fileExists?: boolean }> }>;
  };
  projectBinding: {
    getCurrentProject: () => Promise<{ success: boolean; project: { id: string; scenes: Array<{ id: string; name: string }> } }>;
    createScene: (name?: string, color?: string) => Promise<{ success: boolean; id?: string }>;
  };
  loopProject: {
    updateSceneDisplayName: (sceneId: string, displayName: string | null) => Promise<{ success: boolean }>;
  };
}

function loadFreshShim(): ShimApi {
  const win = window as unknown as Record<string, unknown>;
  delete win.electronAPI;
  delete win.__SAS_PHASE3__;
  win.prompt = (_msg?: string, def?: string) => `${def ?? 'Project'} Copy`;

  const shimPath = path.resolve(__dirname, '../browserElectronApiShim.ts');
  const raw = fs.readFileSync(shimPath, 'utf8');
  const cleaned = raw.replace(/\bimport\.meta\b/g, '({ env: {} })');
  const { outputText } = ts.transpileModule(cleaned, {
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
  new Function('require', 'module', 'exports', outputText)(jestRequire, cjsModule, cjsExports);

  return win.electronAPI as ShimApi;
}

describe('Browser mode Project menu lifecycle (New -> Rename/Add -> Save -> Save As -> Delete)', () => {
  const origPrompt = window.prompt;

  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    const win = window as unknown as Record<string, unknown>;
    delete win.electronAPI;
    delete win.__SAS_PHASE3__;
    window.prompt = origPrompt;
  });

  it('preserves scenes on Save As, returns non-undefined filePath on Save, and cleans up state on removeProject', async () => {
    const api = loadFreshShim();

    // 1. New Project
    const created = await api.binding.newProject({ name: 'Synth Jam' });
    expect(created.success).toBe(true);
    expect(created.projectName).toBe('Synth Jam');

    // 2. Rename Scene 1 -> Intro & Add Scene 2
    await api.loopProject.updateSceneDisplayName('scene-1', 'Intro');
    await api.projectBinding.createScene('', '#10B981');
    const beforeSave = await api.projectBinding.getCurrentProject();
    expect(beforeSave.project.scenes.map((s) => s.name)).toEqual(['Intro', 'Scene 2']);

    // 3. Save -> returns filePath (not undefined)
    const saved = await api.binding.saveProject();
    expect(saved.success).toBe(true);
    expect(saved.filePath).toBe('browser storage');

    // 4. Save As -> clones scenes into new project ID
    const savedAs = await api.binding.saveProjectAs(created.projectId);
    expect(savedAs.success).toBe(true);
    expect(savedAs.projectId).toBeTruthy();
    expect(savedAs.projectId).not.toBe(created.projectId);
    expect(savedAs.filePath).toBe('Synth-Jam-Copy.sasplay');

    const afterSaveAs = await api.projectBinding.getCurrentProject();
    expect(afterSaveAs.project.id).toBe(savedAs.projectId);
    expect(afterSaveAs.project.scenes.map((s) => s.name)).toEqual(['Intro', 'Scene 2']);

    // 5. Delete Save As project -> removes its state key & falls back to Synth Jam
    await api.binding.removeProject(savedAs.projectId);
    const listAfter = await api.binding.listProjects();
    expect(listAfter.projects.some((p) => p.id === savedAs.projectId)).toBe(false);
    // The list of songs greys out every one that does not say it is there.
    expect(listAfter.projects.map((p) => p.fileExists)).toEqual(listAfter.projects.map(() => true));
    expect(listAfter.projects.length).toBeGreaterThan(0);
    const fallbackProject = await api.projectBinding.getCurrentProject();
    expect(fallbackProject.project.id).toBe(created.projectId);
    expect(fallbackProject.project.scenes.map((s) => s.name)).toEqual(['Intro', 'Scene 2']);
  });
});
