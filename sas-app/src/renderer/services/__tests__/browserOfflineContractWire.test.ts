// Behavioral Jest test verifying contractPrompt.generate in browserElectronApiShim.ts
// uses the deterministic offline fallback + info toast when signed out, and hits
// Gemini AI normally when signed in.

import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

interface ShimApi {
  contractPrompt: {
    generate: (params: { prompt: string; bars?: 2 | 4 | 8 | 16; timeSignature?: string }) => Promise<{
      success: boolean;
      usedDefaults?: boolean;
      offlineFallback?: boolean;
      genre?: string | null;
      effectiveBars?: number;
      effectiveTimeSignature?: string;
      parameters?: { bpm: number; key: { tonic: string; mode: string }; genre: string | null };
      chords?: string[];
    }>;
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

  return win.electronAPI as ShimApi;
}

describe('browserElectronApiShim contractPrompt offline fallback wiring', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    const win = window as unknown as Record<string, unknown>;
    delete win.electronAPI;
    delete win.__SAS_PHASE3__;
    delete win.__SAS_CLERK_GET_TOKEN__;
    jest.restoreAllMocks();
  });

  it('returns parsed contract + emits offline preview toast when signed out', async () => {
    const api = loadFreshShim();
    const toasts: Array<{ type?: string; message?: string }> = [];
    const onToast = (ev: Event) => {
      toasts.push((ev as CustomEvent<{ type?: string; message?: string }>).detail);
    };
    window.addEventListener('sas:plugin-toast', onToast);

    try {
      const dubstep = await api.contractPrompt.generate({ prompt: 'dark dubstep 140 bpm' });
      expect(dubstep).toMatchObject({
        success: true,
        usedDefaults: true,
        offlineFallback: true,
        genre: 'dubstep',
        effectiveBars: 4,
        effectiveTimeSignature: '4/4',
        parameters: { bpm: 140, key: { tonic: 'C', mode: 'minor' }, genre: 'dubstep' },
      });
      expect(dubstep.chords).toHaveLength(16);

      const waltz = await api.contractPrompt.generate({ prompt: 'ambient waltz 3/4' });
      expect(waltz).toMatchObject({
        success: true,
        usedDefaults: true,
        offlineFallback: true,
        genre: 'ambient',
        effectiveTimeSignature: '3/4',
      });

      expect(toasts).toHaveLength(2);
      expect(toasts[0]).toMatchObject({
        type: 'info',
        message: 'Offline preview — sign in for AI generation',
      });
    } finally {
      window.removeEventListener('sas:plugin-toast', onToast);
    }
  });

  it('calls gateway Gemini AI normally when signed in without emitting offline toast', async () => {
    const api = loadFreshShim();
    const win = window as unknown as Record<string, unknown>;
    win.__SAS_CLERK_GET_TOKEN__ = async () => 'jwt-live-test';

    const origFetch = (globalThis as Record<string, unknown>).fetch;
    const mockFetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        choices: [
          {
            message: {
              content:
                '{"bpm":126,"key":{"tonic":"A","mode":"minor"},"style":"deep house","genre":"house","chords":["Am","F","C","G"]}',
            },
          },
        ],
      }),
    }));
    (globalThis as Record<string, unknown>).fetch = mockFetch;

    const toasts: Array<{ message?: string }> = [];
    const onToast = (ev: Event) => {
      toasts.push((ev as CustomEvent<{ message?: string }>).detail);
    };
    window.addEventListener('sas:plugin-toast', onToast);

    try {
      const res = await api.contractPrompt.generate({ prompt: 'deep house groove' });
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(res).toMatchObject({
        success: true,
        usedDefaults: false,
        genre: 'house',
        parameters: { bpm: 126, key: { tonic: 'A', mode: 'minor' }, genre: 'house' },
      });
      expect(res.offlineFallback).toBeUndefined();
      expect(toasts).toHaveLength(0);
    } finally {
      (globalThis as Record<string, unknown>).fetch = origFetch;
      window.removeEventListener('sas:plugin-toast', onToast);
    }
  });
});
