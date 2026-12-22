// Regression test for P0 Round 17 UI apply path after contractPrompt.generate():
// - ensureDefaultBrowserScene() previously hardcoded key='C major' & chords=['C:maj',...]
// - projectBinding.saveSceneChordProgression() was missing from browserElectronApiShim.ts
// Verifies applying 'dark dubstep 140 bpm' updates project/scene/transport to 140 BPM,
// C minor, dubstep, and persists all 16 beat-chords across getCurrentProject/getState re-reads.

import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

interface ShimApi {
  contractPrompt: {
    generate: (params: { prompt: string; bars?: 2 | 4 | 8 | 16; timeSignature?: string }) => Promise<{
      success: boolean;
      offlineFallback?: boolean;
      parameters?: { bpm: number; key: { tonic: string; mode: string }; genre: string | null };
      chords?: string[];
    }>;
  };
  deck: {
    getBpmLockStatus: () => Promise<{ success: boolean; lockStatus: { isLocked: boolean }; bpm: number }>;
    setGlobalBPM: (bpm: number) => Promise<{ success: boolean; bpm: number }>;
  };
  projectBinding: {
    getCurrentProject: () => Promise<{
      success: boolean;
      project: {
        id: string;
        tempo: number;
        scenes: Array<{
          id: string;
          genre: string | null;
          contractPrompt: string | null;
          chordProgression: { key: { tonic: string; mode: string }; chords: string[] };
        }>;
      };
    }>;
    saveTempo: (tempo: number, projectId?: string) => Promise<{ success: boolean; bpm?: number }>;
    saveSceneChordProgression: (params: {
      sceneId?: string;
      chordProgression: {
        key: { tonic: string; mode: string };
        chords: Array<{ root: string; quality: string; position: number }>;
      };
      genre?: string | null;
    }) => Promise<{ success: boolean; sceneId?: string }>;
    saveSceneGenre: (sceneId: string, genre: string | null) => Promise<{ success: boolean }>;
    saveSceneContractPrompt: (sceneId: string, prompt: string | null) => Promise<{ success: boolean }>;
  };
  engineState: {
    getState: () => Promise<{
      transport: { bpm: number };
      scenes: Array<{
        id: string;
        genre: string | null;
        chordProgression: { key: { tonic: string; mode: string }; chords: string[] };
      }>;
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

describe('browser UI apply path after offlineFallback contractPrompt.generate()', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    const win = window as unknown as Record<string, unknown>;
    delete win.electronAPI;
    delete win.__SAS_PHASE3__;
  });

  it('persists and re-reads 140 BPM, C minor, dubstep, and 16 chords instead of reverting to C major / 120 BPM', async () => {
    const api = loadFreshShim();
    const initial = await api.projectBinding.getCurrentProject();
    expect(initial.project.scenes[0].chordProgression.key).toEqual({ tonic: 'C', mode: 'major' });

    const generated = await api.contractPrompt.generate({
      prompt: 'dark dubstep 140 bpm',
      bars: 4,
      timeSignature: '4/4',
    });
    expect(generated.success).toBe(true);
    expect(generated.offlineFallback).toBe(true);
    expect(generated.parameters?.bpm).toBe(140);
    expect(generated.parameters?.key).toEqual({ tonic: 'C', mode: 'minor' });
    expect(generated.parameters?.genre).toBe('dubstep');
    expect(generated.chords).toHaveLength(16);

    const lock = await api.deck.getBpmLockStatus();
    expect(lock.lockStatus.isLocked).toBe(false);

    // Exact apply sequence executed by LoopWorkstation.handleContractPromptSubmit + scene-chord.ts
    await api.deck.setGlobalBPM(generated.parameters!.bpm);
    await api.projectBinding.saveTempo(generated.parameters!.bpm, initial.project.id);
    const formattedChords = generated.chords!.map((chord, index) => {
      const [root, quality] = chord.split(':');
      return { root: root || chord, quality: quality || 'maj', position: index };
    });
    const chordSave = await api.projectBinding.saveSceneChordProgression({
      sceneId: 'scene-1',
      chordProgression: {
        key: generated.parameters!.key,
        chords: formattedChords,
      },
      // #683 row 76: the genre goes in the same save as the key and chords (one undo step).
      genre: generated.parameters!.genre,
    });
    expect(chordSave.success).toBe(true);
    expect((await api.projectBinding.getCurrentProject()).project.scenes[0].genre).toBe('dubstep');
    await api.projectBinding.saveSceneContractPrompt('scene-1', 'dark dubstep 140 bpm');

    // Re-read from both projectBinding and engineState (what VerticalSceneNavigator displays).
    const reloaded = await api.projectBinding.getCurrentProject();
    expect(reloaded.project.tempo).toBe(140);
    expect(reloaded.project.scenes[0].genre).toBe('dubstep');
    expect(reloaded.project.scenes[0].contractPrompt).toBe('dark dubstep 140 bpm');
    expect(reloaded.project.scenes[0].chordProgression.key).toEqual({ tonic: 'C', mode: 'minor' });
    expect(reloaded.project.scenes[0].chordProgression.chords).toHaveLength(16);
    expect(reloaded.project.scenes[0].chordProgression.chords[0]).toBe('C:min');

    const st = await api.engineState.getState();
    expect(st.transport.bpm).toBe(140);
    expect(st.scenes[0].chordProgression.key).toEqual({ tonic: 'C', mode: 'minor' });
  });
});
