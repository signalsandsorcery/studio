// Behavioral Jest test for browser-mode Undo/Redo stack across tempo, bars, and contract prompt edits.

import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { loadProjectState } from '../browserProjectPersistence';

interface ShimApi {
  undo: {
    canUndo: () => Promise<boolean>;
    canRedo: () => Promise<boolean>;
    undo: () => Promise<{ ok: boolean; success: boolean; label?: string; error?: string }>;
    redo: () => Promise<{ ok: boolean; success: boolean; label?: string; error?: string }>;
  };
  engineState: {
    getState: () => Promise<{ transport: { bpm: number } }>;
  };
  projectBinding: {
    saveTempo: (bpm: number) => Promise<{ success: boolean }>;
    saveSceneContractPrompt: (sceneId: string, prompt: string) => Promise<{ success: boolean }>;
  };
  scene: {
    setBars: (sceneId: string, bars: number) => Promise<{ success: boolean }>;
  };
}

function loadFreshShim(preload?: object): ShimApi {
  localStorage.clear();
  const win = window as unknown as Record<string, unknown>;
  delete win.electronAPI;
  delete win.__SAS_PHASE3__;
  delete win.__SAS_CLERK_GET_TOKEN__;
  if (preload) win.electronAPI = preload;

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

  const install = cjsExports.installBrowserElectronApiShim as (() => void) | undefined;
  if (install) install();
  return win.electronAPI as ShimApi;
}

describe('browserElectronApiShim Undo/Redo stack', () => {
  it('leaves the Electron preload in charge without installing Web storage or playback hooks', () => {
    const preload = Object.freeze({ undo: Object.freeze({ canUndo: jest.fn() }) });
    const listen = jest.spyOn(window, 'addEventListener');
    const write = jest.spyOn(Storage.prototype, 'setItem');
    try {
      jest.isolateModules(() => {
        expect(loadFreshShim(preload)).toBe(preload);
      });
      expect(window).not.toHaveProperty('__SAS_PHASE3__');
      expect(write).not.toHaveBeenCalled();
      expect(listen).not.toHaveBeenCalled();
    } finally {
      listen.mockRestore();
      write.mockRestore();
      delete (window as unknown as Record<string, unknown>).electronAPI;
    }
  });

  it('supports undo/redo across tempo, bars, and contract prompt edits with edit:undo-changed events', async () => {
    const api = loadFreshShim();
    let changedEvents = 0;
    const onChanged = () => {
      changedEvents += 1;
    };
    window.addEventListener('edit:undo-changed', onChanged);

    try {
      expect(await api.undo.canUndo()).toBe(false);
      expect(await api.undo.canRedo()).toBe(false);
      expect((await api.undo.undo()).success).toBe(false);

      // Baseline tempo & scene
      await api.projectBinding.saveTempo(140);
      await api.scene.setBars('scene-1', 8);
      await api.projectBinding.saveSceneContractPrompt('scene-1', 'dark dubstep 140 bpm');

      expect(await api.undo.canUndo()).toBe(true);
      expect(await api.undo.canRedo()).toBe(false);
      expect(loadProjectState('browser-default').bpm).toBe(140);
      expect(loadProjectState('browser-default').scenes['scene-1']?.bars).toBe(8);
      expect(loadProjectState('browser-default').scenes['scene-1']?.contractPrompt).toBe(
        'dark dubstep 140 bpm',
      );

      // Undo contract prompt
      const u1 = await api.undo.undo();
      expect(u1).toMatchObject({ ok: true, success: true, label: 'Edit contract prompt' });
      expect(await api.undo.canRedo()).toBe(true);
      expect(loadProjectState('browser-default').scenes['scene-1']?.contractPrompt).not.toBe(
        'dark dubstep 140 bpm',
      );

      // Undo bars
      const u2 = await api.undo.undo();
      expect(u2).toMatchObject({ ok: true, success: true, label: 'Change scene bars' });
      expect(loadProjectState('browser-default').scenes['scene-1']?.bars).toBe(4);

      // Undo tempo
      const u3 = await api.undo.undo();
      expect(u3).toMatchObject({ ok: true, success: true, label: 'Change tempo' });
      expect(await api.undo.canUndo()).toBe(false);
      expect((await api.undo.undo()).success).toBe(false);

      // Redo all three
      expect(await api.undo.redo()).toMatchObject({ ok: true, success: true, label: 'Change tempo' });
      expect(loadProjectState('browser-default').bpm).toBe(140);
      expect((await api.engineState.getState()).transport.bpm).toBe(140);

      expect(await api.undo.redo()).toMatchObject({
        ok: true,
        success: true,
        label: 'Change scene bars',
      });
      expect(loadProjectState('browser-default').scenes['scene-1']?.bars).toBe(8);

      // New edit after partial undo clears redo stack
      await api.projectBinding.saveTempo(128);
      expect(await api.undo.canRedo()).toBe(false);
      expect((await api.undo.redo()).success).toBe(false);
      expect(changedEvents).toBeGreaterThanOrEqual(8);
    } finally {
      window.removeEventListener('edit:undo-changed', onChanged);
    }
  });
});
