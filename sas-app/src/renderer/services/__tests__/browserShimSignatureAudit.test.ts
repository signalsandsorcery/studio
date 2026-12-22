// Signature-audit regression test verifying browserElectronApiShim matches the
// exact canonical caller signatures from preload/index.ts, LoopWorkstation.tsx,
// and DeckContext.tsx (no shifted phantom projectId parameter).

import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { loadProjectState } from '../browserProjectPersistence';

interface ShimApi {
  deck: {
    setActiveScene: (deckId: string, contentId: string, contentType?: 'scene') => Promise<{
      success: boolean;
      sceneId: string;
    }>;
  };
  projectBinding: {
    getCurrentProject: () => Promise<{ success: boolean; project: { id: string } }>;
    saveSceneGenre: (sceneId: string, genre: string | null) => Promise<{ success: boolean; sceneId?: string }>;
    saveSceneContractPrompt: (sceneId: string, prompt: string | null) => Promise<{ success: boolean; sceneId?: string }>;
    saveSceneExtractionAudit: (
      sceneId: string,
      audit: Record<string, unknown>,
    ) => Promise<{ success: boolean; sceneId?: string }>;
    freezeScene: (sceneId: string, unfreeze?: boolean, operationId?: string) => Promise<{ success: boolean }>;
    getSceneFreezeStates: () => Promise<{ states: Record<string, { frozen: number; freezable: number }> }>;
    anchorMixApply: (params: { targetPeakDb: number; anchorTrackId?: string }) => Promise<{ success: boolean }>;
  };
  loopProject: {
    updateSceneDisplayName: (sceneId: string, displayName: string | null) => Promise<{ success: boolean }>;
  };
  scene: {
    setBars: (sceneId: string, bars: number) => Promise<{ success: boolean }>;
    setTimeSignature: (sceneId: string, timeSignature: string) => Promise<{ success: boolean }>;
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

describe('browserElectronApiShim canonical signature audit', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    const win = window as unknown as Record<string, unknown>;
    delete win.electronAPI;
    delete win.__SAS_PHASE3__;
  });

  it('persists projectBinding, loopProject, scene, and deck calls using exact preload param order', async () => {
    const api = loadFreshShim();
    await api.projectBinding.getCurrentProject();

    // projectBinding.* canonical 2-arg / 1-arg signatures (LoopWorkstation.tsx)
    expect(await api.projectBinding.saveSceneGenre('scene-1', 'dubstep')).toMatchObject({
      success: true,
      sceneId: 'scene-1',
    });
    expect(await api.projectBinding.saveSceneContractPrompt('scene-1', 'dark dubstep 140 bpm')).toMatchObject({
      success: true,
      sceneId: 'scene-1',
    });
    expect(await api.projectBinding.saveSceneExtractionAudit('scene-1', { tempo: 140 })).toMatchObject({
      success: true,
      sceneId: 'scene-1',
    });

    // freezeScene(sceneId, unfreeze?, operationId?)
    for (const unfreeze of [false, true]) {
      expect(await api.projectBinding.freezeScene('scene-1', unfreeze, 'op-1'))
        .toMatchObject({ success: false, error: expect.any(String) });
      expect((await api.projectBinding.getSceneFreezeStates()).states['scene-1']).toEqual({ frozen: 0, freezable: 0 });
    }

    // anchorMixApply({ targetPeakDb, anchorTrackId })
    expect(await api.projectBinding.anchorMixApply({ targetPeakDb: -6, anchorTrackId: 'trk-kick' })).toMatchObject({
      success: true,
    });

    // loopProject.* and scene.*
    expect(await api.loopProject.updateSceneDisplayName('scene-1', 'Intro')).toMatchObject({ success: true });
    expect(await api.scene.setBars('scene-1', 8)).toMatchObject({ success: true });
    expect(await api.scene.setTimeSignature('scene-1', '3/4')).toMatchObject({ success: true });

    // deck.setActiveScene(deckId, contentId, 'scene') — must NOT store 'loop-a' as sceneId!
    const deckRes = await api.deck.setActiveScene('loop-a', 'scene-1', 'scene');
    expect(deckRes).toEqual({ success: true, sceneId: 'scene-1' });

    const persisted = loadProjectState('browser-default', localStorage);
    expect(Object.keys(persisted.scenes)).toEqual(['scene-1']);
    expect(persisted.scenes['scene-1'].frozen).toBeUndefined();
    expect(persisted.scenes['scene-1']).toMatchObject({
      id: 'scene-1',
      name: 'Intro',
      genre: 'dubstep',
      contractPrompt: 'dark dubstep 140 bpm',
      extractionAudit: { tempo: 140 },
      anchorMix: { targetPeakDb: -6, anchorTrackId: 'trk-kick' },
      bars: 8,
      timeSignature: '3/4',
    });
  });
});
