// Regression test for Chrome 158 Round 14 bug:
// LoopWorkstation.tsx:3294 calls projectBinding.saveTempo(newBpm, project?.id)
// (matching preload/index.ts:693), which previously hit reversed (projectId, bpm)
// args in browserElectronApiShim.ts and left browser-default stuck at 120 BPM.

import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { loadProjectState } from '../browserProjectPersistence';

interface ShimApi {
  contractPrompt: {
    generate: (params: { prompt: string; bars?: 2 | 4 | 8 | 16; timeSignature?: string }) => Promise<{
      success: boolean;
      offlineFallback?: boolean;
      parameters?: { bpm: number; key: { tonic: string; mode: string } };
      chords?: string[];
    }>;
  };
  deck: {
    getBpmLockStatus: () => Promise<{
      success: boolean;
      lockStatus: { isLocked: boolean };
      locked: boolean;
      bpm: number;
    }>;
    setGlobalBPM: (bpm: number) => Promise<{ success: boolean; bpm: number }>;
  };
  projectBinding: {
    getCurrentProject: () => Promise<{ success: boolean; project: { id: string; tempo?: number } }>;
    saveTempo: (tempo: number, projectId?: string) => Promise<{ success: boolean; bpm?: number }>;
  };
  engineState: {
    getState: () => Promise<{
      project: { id: string; tempo?: number } | null;
      transport: { bpm: number };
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

describe('browser offline contract BPM 140 application (Round 14 regression)', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    const win = window as unknown as Record<string, unknown>;
    delete win.electronAPI;
    delete win.__SAS_PHASE3__;
  });

  it('applies BPM 140, key C minor, and beat-chords for "dark dubstep 140 bpm" without sticking at 120', async () => {
    const api = loadFreshShim();
    const { project } = await api.projectBinding.getCurrentProject();
    expect(project.id).toBe('browser-default');

    const generated = await api.contractPrompt.generate({
      prompt: 'dark dubstep 140 bpm',
      bars: 4,
      timeSignature: '4/4',
    });
    expect(generated.success).toBe(true);
    expect(generated.offlineFallback).toBe(true);
    expect(generated.parameters?.bpm).toBe(140);
    expect(generated.parameters?.key).toEqual({ tonic: 'C', mode: 'minor' });
    expect(generated.chords?.length).toBe(16);

    const lock = await api.deck.getBpmLockStatus();
    expect(lock.success).toBe(true);
    expect(lock.lockStatus.isLocked).toBe(false);

    const setRes = await api.deck.setGlobalBPM(140);
    expect(setRes).toEqual({ success: true, bpm: 140 });

    // Exact LoopWorkstation.tsx:3294 call order: saveTempo(newBpm, project?.id)
    const saveRes = await api.projectBinding.saveTempo(140, project.id);
    expect(saveRes.success).toBe(true);
    expect(saveRes.bpm).toBe(140);

    // Must persist under browser-default, NEVER under a garbage key "::140".
    expect(localStorage.getItem('sas_browser_project_state::140')).toBeNull();
    expect(loadProjectState('browser-default', localStorage).bpm).toBe(140);

    const st = await api.engineState.getState();
    expect(st.transport.bpm).toBe(140);
  });
});
