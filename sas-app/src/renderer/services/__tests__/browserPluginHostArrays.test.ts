// Behavioral Jest test ensuring browser pluginHost.invoke returns arrays (never null)
// for getSamples (LoopsPanel sample library probe) and other array-returning host methods.

import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

interface ShimApi {
  pluginHost: {
    invoke: (
      pluginId?: string,
      method?: string,
      args?: unknown[],
      activeSceneId?: string | null,
    ) => Promise<unknown>;
  };
}

function loadFreshShim(): ShimApi {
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

  const install = cjsExports.installBrowserElectronApiShim as (() => void) | undefined;
  if (install) install();
  return win.electronAPI as ShimApi;
}

describe('browserElectronApiShim pluginHost array-returning methods', () => {
  it('returns [] (never null) for getSamples so LoopsPanel sample probe cannot throw', async () => {
    const api = loadFreshShim();
    const samples = await api.pluginHost.invoke('@signalsandsorcery/loops-plugin', 'getSamples', [
      { category: 'loops' },
    ]);
    expect(Array.isArray(samples)).toBe(true);
    expect((samples as unknown[]).length).toBe(0);
  });

  it('returns [] (never null) for other array-returning renderer-plugin-host methods', async () => {
    const api = loadFreshShim();
    const methods = [
      'getTrackPlugins',
      'getAvailableInstruments',
      'getAvailableFx',
      'rescanAvailableFx',
      'getTrackExternalFx',
      'getTrackLevels',
      'getPresetCategories',
      'getPluginPresets',
      'getAudioInputDevices',
      'getUserSampleRoots',
      'listAudioFiles',
      'getSceneList',
    ];
    for (const method of methods) {
      const res = await api.pluginHost.invoke('@signalsandsorcery/loops-plugin', method, []);
      expect(Array.isArray(res)).toBe(true);
    }
  });

  it('returns disengaged SDK-shaped PanelBus defaults (never null) to avoid usePanelBus retry warnings', async () => {
    const api = loadFreshShim();
    const state = await api.pluginHost.invoke('@signalsandsorcery/drum-generator', 'getPanelBusState', [
      'scene-1',
    ]);
    expect(state).toEqual({ engaged: false, volume: 0, muted: false, soloed: false, fx: [] });

    const sidechain = await api.pluginHost.invoke(
      '@signalsandsorcery/drum-generator',
      'getPanelBusSidechain',
      ['scene-1'],
    );
    expect(sidechain).toMatchObject({ engaged: false, amount: 0, presetId: 'classic', source: 'kicks' });

    const motion = await api.pluginHost.invoke('@signalsandsorcery/drum-generator', 'getPanelBusMotion', [
      'scene-1',
    ]);
    expect(motion).toMatchObject({ engaged: false, amount: 0, target: 'filter', mode: 'lfo', patternQn: [] });
  });
});
