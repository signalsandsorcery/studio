// The tempo lock through the page API of the Web, as the Contract section uses it.
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { loadProjectState } from '../browserProjectPersistence';

type Reply = { success: boolean; bpm?: number; error?: string; bpmLocked?: boolean; lockStatus?: { sceneCount: number } };
interface Api {
  contractPrompt: { generate(params: { prompt: string }): Promise<{ parameters?: { bpm: number } }> };
  deck: { getBpmLockStatus(): Promise<{ success: boolean; locked: boolean; bpm: number; lockStatus: { isLocked: boolean } }>; setGlobalBPM(bpm: number): Promise<Reply>; setBPM(deck: string, bpm: number): Promise<Reply> };
  engine: { setTempo(bpm: number): Promise<Reply> };
  projectBinding: {
    getCurrentProject(): Promise<{ project: { id: string; activeSceneId: string } }>;
    createScene(name: string): Promise<{ sceneId: string }>;
    deleteScene(id: string): Promise<unknown>;
    saveTempo(bpm: number, project?: string): Promise<Reply>;
  };
  undo: { undo(): Promise<unknown> };
}

function loadFreshShim(): Api {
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

  return win.electronAPI as Api;
}

describe('the tempo of a song with more than one scene', () => {
  afterEach(() => { delete (window as unknown as Record<string, unknown>).electronAPI; });

  it('is that of the first scene until the others are deleted, whatever a description asks for', async () => {
    const api = loadFreshShim();
    const { project } = await api.projectBinding.getCurrentProject();
    const saved = (): number => loadProjectState(project.id, localStorage).bpm ?? 0;
    expect(await api.deck.setGlobalBPM(90)).toEqual({ success: true, bpm: 90 });

    const { sceneId } = await api.projectBinding.createScene('Second');
    const { parameters } = await api.contractPrompt.generate({ prompt: 'drum and bass 174 bpm' });
    expect(parameters?.bpm).toBe(174);
    expect(await api.deck.getBpmLockStatus()).toMatchObject({ success: true, locked: true, bpm: 90, lockStatus: { isLocked: true } });
    for (const refused of [
      await api.deck.setGlobalBPM(174), await api.deck.setBPM('loop-a', 174), await api.engine.setTempo(174),
      await api.projectBinding.saveTempo(174, project.id),
    ]) expect(refused).toMatchObject({ success: false, error: 'BPM is locked with 2 scenes', bpmLocked: true, lockStatus: { sceneCount: 2 } });
    expect(saved()).toBe(90);
    expect((await api.deck.getBpmLockStatus()).bpm).toBe(90);

    await api.projectBinding.deleteScene(sceneId);
    expect((await api.deck.getBpmLockStatus()).locked).toBe(false);
    expect((await api.deck.setGlobalBPM(108)).success).toBe(true);
    expect(saved()).toBe(108);
  });

  it('comes back with Undo also while it is held', async () => {
    const api = loadFreshShim();
    const { project } = await api.projectBinding.getCurrentProject();
    await api.deck.setGlobalBPM(90);
    await api.projectBinding.createScene('Second');
    await api.undo.undo(); // the scene
    await api.undo.undo(); // the tempo
    expect(loadProjectState(project.id, localStorage).bpm).toBe(120);
  });
});
