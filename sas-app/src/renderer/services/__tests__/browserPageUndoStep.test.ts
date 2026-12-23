/**
 * One action by the musician is one Undo, on Web as on Desktop. A contract description is
 * several saves (tempo, length, meter, key with chords and genre, prompt, the scene's first name, the extraction
 * audit); the page names the action with one undo step and passes it with every save. The Web store joins the saves
 * that carry the same step into one recorded step: one Undo restores all of them, one Redo brings all of them back.
 * Through the real shim.
 */
import { describe, expect, it } from '@jest/globals';
import { loadProjectState } from '../browserProjectPersistence';
import { loadBrowserShim } from './loadBrowserShim';

interface Answer { success: boolean; error?: string }
interface Stepped { ok: boolean; success: boolean; label?: string; error?: string }
interface ShimApi {
  undo: {
    canUndo(): Promise<boolean>;
    canRedo(): Promise<boolean>;
    undo(): Promise<Stepped>;
    redo(): Promise<Stepped>;
  };
  deck: { setGlobalBPM(bpm: number, undoStep?: string): Promise<Answer> };
  projectBinding: {
    getCurrentProject(): Promise<{ project: { id: string } }>;
    saveTempo(bpm: number, projectId?: string, revision?: string, undoStep?: string): Promise<Answer>;
    saveSceneChordProgression(params: {
      sceneId: string;
      chordProgression: { key: { tonic: string; mode: string }; chords: string[] };
      genre?: string | null;
      undoStep?: string;
    }): Promise<Answer>;
    saveSceneGenre(sceneId: string, genre: string | null, undoStep?: string): Promise<Answer>;
    saveSceneContractPrompt(sceneId: string, prompt: string | null, undoStep?: string): Promise<Answer>;
    saveSceneExtractionAudit(sceneId: string, audit: Record<string, unknown>, undoStep?: string): Promise<Answer>;
  };
  loopProject: { updateSceneDisplayName(sceneId: string, name: string | null, undoStep?: string): Promise<Answer> };
  scene: {
    setBars(sceneId: string, bars: number, undoStep?: string): Promise<Answer>;
    setTimeSignature(sceneId: string, timeSignature: string, undoStep?: string): Promise<Answer>;
  };
}

const CHORDS = ['D:min', 'A:min', 'G:maj', 'D:min', 'D:min', 'A:min', 'G:maj', 'D:min'];

async function open(): Promise<{ api: ShimApi; read: () => string }> {
  const api = loadBrowserShim<ShimApi>();
  const { project } = await api.projectBinding.getCurrentProject();
  // What one Undo must restore: the tempo and every scene field, as stored.
  const read = (): string => {
    const state = loadProjectState(project.id);
    return JSON.stringify({ bpm: state.bpm, scenes: state.scenes });
  };
  return { api, read };
}

/** The saves LoopWorkstation makes for one contract description, each carrying the description's undo step. */
async function describeScene(api: ShimApi, step: string, prompt: string, bpm: number): Promise<void> {
  const saved: Answer[] = [
    await api.deck.setGlobalBPM(bpm, step),
    await api.projectBinding.saveTempo(bpm, undefined, undefined, step),
    await api.scene.setBars('scene-1', 8, step),
    await api.scene.setTimeSignature('scene-1', '3/4', step),
    await api.projectBinding.saveSceneChordProgression({
      sceneId: 'scene-1',
      chordProgression: { key: { tonic: 'D', mode: 'minor' }, chords: CHORDS },
      genre: 'funk',
      undoStep: step,
    }),
    await api.projectBinding.saveSceneContractPrompt('scene-1', prompt, step),
    await api.loopProject.updateSceneDisplayName('scene-1', 'Minor funk', step),
    await api.projectBinding.saveSceneExtractionAudit('scene-1', { prompt, bpm }, step),
  ];
  for (const answer of saved) expect(answer).toMatchObject({ success: true });
}

describe('Web: the saves that make one action are one Undo step', () => {
  it('one description is one step: one Undo restores every field, one Redo brings every field back', async () => {
    const { api, read } = await open();
    const before = read();
    await describeScene(api, 'plan:page-one', 'minor funk', 97);
    const after = read();
    expect(after).not.toBe(before);
    expect(JSON.parse(after).bpm).toBe(97);

    expect(await api.undo.undo()).toMatchObject({ ok: true, success: true, label: 'Describe scene' });
    expect(read()).toBe(before);
    expect(await api.undo.canUndo()).toBe(false);

    expect(await api.undo.redo()).toMatchObject({ ok: true, success: true, label: 'Describe scene' });
    expect(read()).toBe(after);
    expect(await api.undo.canRedo()).toBe(false);
  });

  it('two descriptions are two steps', async () => {
    const { api, read } = await open();
    const start = read();
    await describeScene(api, 'plan:page-one', 'minor funk', 97);
    const first = read();
    await describeScene(api, 'plan:page-two', 'minor funk, slower', 84);

    expect((await api.undo.undo()).success).toBe(true);
    expect(read()).toBe(first);
    expect((await api.undo.undo()).success).toBe(true);
    expect(read()).toBe(start);
    expect(await api.undo.canUndo()).toBe(false);
  });

  it('a refused prompt leaves nothing to undo', async () => {
    const { api, read } = await open();
    const before = read();
    const refused = await api.projectBinding.saveSceneContractPrompt('no-such-scene', 'minor funk', 'plan:page-one');
    expect(refused.success).toBe(false);
    expect(read()).toBe(before);
    expect(await api.undo.canUndo()).toBe(false);
  });

  it('an edit in between ends the step: a later save of the same action is a step of its own', async () => {
    const { api, read } = await open();
    const start = read();
    expect(await api.scene.setTimeSignature('scene-1', '3/4', 'plan:page-one')).toMatchObject({ success: true });
    const meter = read();
    expect(await api.projectBinding.saveSceneGenre('scene-1', 'house')).toMatchObject({ success: true });
    const genre = read();
    expect(await api.projectBinding.saveSceneContractPrompt('scene-1', 'house in three', 'plan:page-one'))
      .toMatchObject({ success: true });

    expect((await api.undo.undo()).success).toBe(true);
    expect(read()).toBe(genre);
    expect((await api.undo.undo()).success).toBe(true);
    expect(read()).toBe(meter);
    expect((await api.undo.undo()).success).toBe(true);
    expect(read()).toBe(start);
  });

  it('saves without a step, or with a group that is not a page step, stay one step each', async () => {
    const { api } = await open();
    expect(await api.scene.setTimeSignature('scene-1', '3/4')).toMatchObject({ success: true });
    expect(await api.scene.setTimeSignature('scene-1', '5/4')).toMatchObject({ success: true });
    // An agent run's group is never joined by the page's rule.
    expect(await api.scene.setTimeSignature('scene-1', '6/8', 'plan:run-1')).toMatchObject({ success: true });
    expect(await api.scene.setTimeSignature('scene-1', '7/8', 'plan:run-1')).toMatchObject({ success: true });
    let steps = 0;
    while ((await api.undo.undo()).success) steps += 1;
    expect(steps).toBe(4);
  });

  it('a step whose saves come back to where it began leaves nothing to undo', async () => {
    const { api, read } = await open();
    const start = read();
    const genre = () => JSON.parse(read()).scenes['scene-1'].genre as string;
    // One plain edit first, so there is an earlier step that must survive.
    expect(await api.projectBinding.saveSceneGenre('scene-1', 'house')).toMatchObject({ success: true });
    expect(await api.projectBinding.saveSceneGenre('scene-1', 'techno', 'plan:page-one')).toMatchObject({ success: true });
    expect(genre()).toBe('techno');
    // A later stamp than the first save's: the stamp alone must not count as a change.
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await api.projectBinding.saveSceneGenre('scene-1', 'house', 'plan:page-one')).toMatchObject({ success: true });
    expect(genre()).toBe('house');
    // Only the plain edit is left to undo.
    expect((await api.undo.undo()).success).toBe(true);
    expect(read()).toBe(start);
    expect(await api.undo.canUndo()).toBe(false);
  });

  it('a rename is one Undo step; an extraction audit without a step is none', async () => {
    const { api, read } = await open();
    const before = read();
    expect(await api.projectBinding.saveSceneExtractionAudit('scene-1', { prompt: 'x' })).toMatchObject({ success: true });
    expect(await api.undo.canUndo()).toBe(false);
    const audited = read();
    expect(await api.loopProject.updateSceneDisplayName('scene-1', 'Intro')).toMatchObject({ success: true });
    expect(JSON.parse(read()).scenes['scene-1'].name).toBe('Intro');
    expect(await api.undo.undo()).toMatchObject({ ok: true, success: true, label: 'Rename scene' });
    expect(read()).toBe(audited);
    expect(await api.undo.canUndo()).toBe(false);
    expect(await api.undo.redo()).toMatchObject({ ok: true, success: true, label: 'Rename scene' });
    expect(JSON.parse(read()).scenes['scene-1'].name).toBe('Intro');
    expect(before).not.toBe(audited);
  });
});
