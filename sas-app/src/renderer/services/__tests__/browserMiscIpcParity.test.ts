// Behavioral parity tests for misc browserElectronApiShim namespaces
// (store, appPaths, shell, dialog, system) against Electron main IPC shapes.

import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

interface MiscShimApi {
  store: {
    get: (key: string) => Promise<unknown>;
    set: (key: string, value: unknown) => Promise<void>;
    delete: (key: string) => Promise<void>;
    clear: () => Promise<void>;
  };
  appPaths: {
    getPaths: () => Promise<unknown[]>;
    reveal: (targetPath: string) => Promise<{ success: boolean }>;
    clearAbletonExports: () => Promise<{ success: boolean }>;
  };
  shell: {
    openExternal: (url: string) => Promise<{ success: boolean; error?: string }>;
  };
  dialog: {
    showMessageBox: (options: { message: string; buttons?: string[] }) => Promise<{
      success: boolean;
      response: number;
    }>;
  };
  system: {
    getHomeDir: () => Promise<string>;
    getTransportState: () => Promise<{
      success: boolean;
      isPlaying: boolean;
      isRecording: boolean;
      isPaused: boolean;
      position: number;
      bpm: number;
      measures: number;
      currentMeasure: number;
      timestamp: number;
      playing: boolean;
      positionBeats: number;
      beatsPerBar: number;
    }>;
  };
}

function loadFreshShim(): MiscShimApi {
  localStorage.clear();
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

  return win.electronAPI as MiscShimApi;
}

describe('browserElectronApiShim misc namespace IPC parity', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    const win = window as unknown as Record<string, unknown>;
    delete win.electronAPI;
    jest.restoreAllMocks();
  });

  it('store.clear() removes only shim-prefixed keys and preserves unrelated storage', async () => {
    const api = loadFreshShim();
    localStorage.setItem('unrelated-app-key', 'keep-me');
    await api.store.set('alpha', { count: 1 });
    await api.store.set('beta', 'two');
    expect(await api.store.get('alpha')).toEqual({ count: 1 });

    await api.store.clear();

    expect(await api.store.get('alpha')).toBeNull();
    expect(await api.store.get('beta')).toBeNull();
    expect(localStorage.getItem('unrelated-app-key')).toBe('keep-me');
  });

  it('store.clear() leaves the songs, their tracks and their sounds', async () => {
    const api = loadFreshShim();
    const kept = ['sas-browser-projects', 'sas-browser-active-project', 'sas-web-plugin-state-v1', 'sas-stem-v1:["p","s"]',
      'sas-samples-v1', 'sas-own-samples-v1', 'sas_browser_project_state::p'];
    const held = Object.fromEntries(kept.map((key) => [key, localStorage.getItem(key) ?? '"song"']));
    for (const key of kept) localStorage.setItem(key, held[key]);
    await api.store.set('theme', 'dark');
    await api.store.clear();
    expect(await api.store.get('theme')).toBeNull();
    expect(Object.fromEntries(kept.map((key) => [key, localStorage.getItem(key)]))).toEqual(held);
  });

  it('appPaths.getPaths() returns an array matching AppPathGroup[]', async () => {
    const api = loadFreshShim();
    const groups = await api.appPaths.getPaths();
    expect(Array.isArray(groups)).toBe(true);
    expect(groups).toEqual([]);
  });

  it('shell.openExternal() allows https URLs and rejects non-http(s) schemes', async () => {
    const openSpy = jest.spyOn(window, 'open').mockImplementation(() => null);
    const api = loadFreshShim();

    const ok = await api.shell.openExternal('https://signalsandsorcery.com');
    expect(ok).toEqual({ success: true });
    expect(openSpy).toHaveBeenCalledWith(
      'https://signalsandsorcery.com',
      '_blank',
      'noopener,noreferrer',
    );

    openSpy.mockClear();
    const bad = await api.shell.openExternal('javascript:alert(1)');
    expect(bad.success).toBe(false);
    expect(typeof bad.error).toBe('string');
    expect(openSpy).not.toHaveBeenCalled();

    const fileUrl = await api.shell.openExternal('file:///etc/passwd');
    expect(fileUrl.success).toBe(false);
    expect(openSpy).not.toHaveBeenCalled();
  });

  it('dialog.showMessageBox() returns Electron-compatible { success, response }', async () => {
    const api = loadFreshShim();
    const res = await api.dialog.showMessageBox({ message: 'Test dialog', buttons: ['OK'] });
    expect(res).toEqual({ success: true, response: 0 });
  });

  it('system.getTransportState() returns both Electron IPC fields and browser back-compat fields', async () => {
    const api = loadFreshShim();
    const st = await api.system.getTransportState();
    expect(st.success).toBe(true);
    expect(typeof st.isPlaying).toBe('boolean');
    expect(st.isRecording).toBe(false);
    expect(typeof st.isPaused).toBe('boolean');
    expect(typeof st.position).toBe('number');
    expect(typeof st.bpm).toBe('number');
    expect(typeof st.measures).toBe('number');
    expect(typeof st.currentMeasure).toBe('number');
    expect(typeof st.timestamp).toBe('number');
    expect(st.playing).toBe(st.isPlaying);
    expect(typeof st.positionBeats).toBe('number');
    expect(st.beatsPerBar).toBeGreaterThan(0);
  });
});
