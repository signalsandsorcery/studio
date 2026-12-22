import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, it, expect, beforeEach } from '@jest/globals';
import { BrowserSamplePackCache, getBrowserSamplePackCache } from '../browserSamplePackCache';
import {
  type BrowserSampleRootsDeps,
  BROWSER_IMPORTS_ROOT,
  BROWSER_PACKS_ROOT,
  getBrowserUserSampleRoots,
  listBrowserAudioFiles,
} from '../browserSampleRoots';

function mountRealShim(): {
  samplePack: {
    getAvailablePacks: () => Promise<unknown>;
    isPackInstalled: (packId: string) => Promise<unknown>;
    checkInstallation: (packId: string) => Promise<unknown>;
    getPackInstallInfo: (packId: string) => Promise<unknown>;
    getStatus: () => Promise<unknown>;
  };
  pluginHost: {
    invoke: (pluginId: string, method: string, args?: unknown[]) => Promise<unknown>;
  };
} {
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

  return win.electronAPI as ReturnType<typeof mountRealShim>;
}

describe('Browser library IPC parity (BrowserSamplePackCache + browserSampleRoots + samplePack)', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('BrowserSamplePackCache rejects unsafe packIds and tracks listCachedPackIds', async () => {
    const cache = new BrowserSamplePackCache();

    expect(await cache.put('', new Uint8Array([1]))).toEqual({ stored: 'rejected' });
    expect(await cache.put('../evil', new Uint8Array([1]))).toEqual({ stored: 'rejected' });
    expect(await cache.put('dir/pack', new Uint8Array([1]))).toEqual({ stored: 'rejected' });
    expect(await cache.get('../evil')).toBeNull();

    const stored = await cache.put('starter-drums-v1', new Uint8Array([10, 20, 30]));
    expect(['memory', 'cache', 'opfs']).toContain(stored.stored);
    expect(cache.listCachedPackIds()).toContain('starter-drums-v1');
    expect(Array.from((await cache.get('starter-drums-v1')) ?? [])).toEqual([10, 20, 30]);

    expect(await cache.listAvailable(async () => ({ packs: [{ id: 'p1' }] }), false)).toEqual([]);
    expect(await cache.listAvailable(async () => ({ packs: [{ id: 'p1' }] }), true)).toEqual([{ id: 'p1' }]);
  });

  it('browserSampleRoots returns OPFS roots and filters audio files safely', () => {
    const deps: BrowserSampleRootsDeps = {
      getCachedPackIds: () => ['pack-alpha'],
      getImportedBlobs: () => [
        { fileName: 'kick_01.wav', sha256: 'a'.repeat(64), uploaded: false, storage: 'local-preview', sizeBytes: 100, peaks: [] },
        { fileName: 'pad.flac', sha256: 'b'.repeat(64), uploaded: false, storage: 'local-preview', sizeBytes: 200, peaks: [] },
      ],
    };

    expect(getBrowserUserSampleRoots('drums', deps)).toEqual([
      BROWSER_PACKS_ROOT,
      BROWSER_IMPORTS_ROOT,
    ]);
    expect(listBrowserAudioFiles(undefined, { role: 'kick' }, deps)).toEqual([
      `${BROWSER_IMPORTS_ROOT}/kick_01.wav`,
    ]);
    expect(listBrowserAudioFiles(BROWSER_PACKS_ROOT, { packId: 'pack-alpha' }, deps)).toEqual([
      `${BROWSER_PACKS_ROOT}/pack-alpha.bin`,
    ]);
    expect(listBrowserAudioFiles(null, { extensions: ['.flac'] }, deps)).toEqual([
      `${BROWSER_IMPORTS_ROOT}/pad.flac`,
    ]);
  });

  it('browserElectronApiShim samplePack matches Electron return shapes', async () => {
    const api = mountRealShim();

    const packs = await api.samplePack.getAvailablePacks();
    expect(Array.isArray(packs)).toBe(true);

    expect(await api.samplePack.isPackInstalled('missing-pack')).toBe(false);
    expect(await api.samplePack.checkInstallation('missing-pack')).toEqual({
      flagInstalled: false,
      dbSampleCount: 0,
      installed: false,
    });
    expect(await api.samplePack.getPackInstallInfo('missing-pack')).toBeNull();
    expect(await api.samplePack.getStatus()).toEqual({ status: 'idle', progress: 0, message: '' });

    await getBrowserSamplePackCache().put('starter-v1', new Uint8Array([1, 2, 3, 4]));
    expect(await api.samplePack.isPackInstalled('starter-v1')).toBe(true);
    expect(await api.samplePack.checkInstallation('starter-v1')).toEqual({
      flagInstalled: true,
      dbSampleCount: 1,
      installed: true,
    });
    expect(await api.samplePack.getPackInstallInfo('starter-v1')).toEqual({
      installed: true,
      sampleCount: 1,
      version: 'browser-web-1.0.0',
    });

    const roots = await api.pluginHost.invoke('drums', 'getUserSampleRoots', ['drums']);
    expect(roots).toEqual([BROWSER_PACKS_ROOT]);
  });
});
