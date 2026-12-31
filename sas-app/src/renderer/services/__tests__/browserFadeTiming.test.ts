/** A fade lasts as long as its scene: its curve goes with the tempo, the scene's length and its meter, in the same Undo step. */
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { laneAtNewLength } from '../../../shared/sasplay/volume-lane';
import { newPageUndoStep } from '../../../shared/utils/page-undo-step';
import { loadBrowserShim } from './loadBrowserShim';

interface Answer { success: boolean; error?: string }
interface Api {
  binding: { newProject(options: { name: string }): Promise<Answer> };
  undo: { undo(): Promise<Answer>; redo(): Promise<Answer>; canUndo(): Promise<boolean> };
  deck: { setGlobalBPM(bpm: number, undoStep?: string): Promise<Answer> };
  scene: { setBars(id: string, bars: number, step?: string): Promise<Answer>; setTimeSignature(id: string, meter: string, step?: string): Promise<Answer> };
  projectBinding: { getCurrentProject(): Promise<{ project: { tempo: number; active_scene_id: string; scenes: { id: string; length_bars: number }[] } }>; createScene(name: string): Promise<{ sceneId: string }>; switchActiveScene(id: string): Promise<boolean> };
  pluginHost: { invoke(plugin: string, method: string, args: unknown[], scene?: string): Promise<unknown> };
}
const SYNTH = '@signalsandsorcery/synth-generator';
/** Four bars of 4/4 at 120 last eight seconds. */
const FADE = [{ time: 0, db: 0 }, { time: 3, db: -3 }, { time: 8, db: -60 }];
const HALF = [{ time: 0, db: 0 }, { time: 4, db: -6 }];

/** The curves as saved, by track name, in the open song. */
const curves = (): Record<string, unknown> => {
  const { tracks } = JSON.parse(localStorage.getItem('sas-web-plugin-state-v1') ?? '{"tracks":[]}') as
    { tracks: { name: string; meta?: { volumeLane?: unknown } }[] };
  return Object.fromEntries(tracks.map((t) => [t.name, t.meta?.volumeLane]));
};
async function setup() {
  const api = loadBrowserShim<Api>();
  await api.binding.newProject({ name: 'Fades' }); // The track store outlives a load of the shim.
  const scene = (await api.projectBinding.getCurrentProject()).project.active_scene_id;
  for (const [name, points] of [['Fade', FADE], ['Half', HALF], ['Plain', []]] as const) {
    const { id } = (await api.pluginHost.invoke(SYNTH, 'createTrack', [{ name }], scene)) as { id: string };
    await api.pluginHost.invoke(SYNTH, 'setTrackVolumeAutomation', [id, points], scene);
  }
  return { api, scene };
}
const ends = (seconds: number) => ({ Fade: FADE.map(({ time, db }) => ({ time: (time * seconds) / 8, db })), Half: HALF, Plain: undefined });

describe('the fades of a scene go with its length', () => {
  afterEach(() => { jest.restoreAllMocks(); });

  it('stretches only a curve that ends with its scene', () => {
    expect(laneAtNewLength(FADE, 8, 16)).toEqual([{ time: 0, db: 0 }, { time: 6, db: -3 }, { time: 16, db: -60 }]);
    expect(laneAtNewLength([{ time: 0, db: 0 }, { time: 7.999, db: -60 }], 8, 4)?.at(-1)).toEqual({ time: 4, db: -60 });
    expect(laneAtNewLength(HALF, 8, 16)).toBeNull();
    expect(laneAtNewLength([{ time: 8, db: 0 }], 8, 16)).toBeNull();
    expect(laneAtNewLength(FADE, 8, 8)).toBeNull();
    for (const now of [0, -1, NaN, Infinity]) expect(laneAtNewLength(FADE, 8, now)).toBeNull();
  });

  it.each<[string, number, (api: Api, id: string) => Promise<unknown>]>([
    ['the tempo', 16, (api: Api) => api.deck.setGlobalBPM(60)],
    ['the length', 4, (api: Api, id: string) => api.scene.setBars(id, 2)],
    ['the meter', 6, (api: Api, id: string) => api.scene.setTimeSignature(id, '3/4')],
  ])('follows %s; one Undo takes back both and one Redo brings both back', async (_what, seconds, change) => {
    const { api, scene } = await setup();
    expect(await change(api, scene)).toMatchObject({ success: true });
    expect(curves()).toEqual(ends(seconds));
    expect(await api.undo.undo()).toMatchObject({ success: true });
    expect(curves()).toEqual(ends(8));
    expect(await api.undo.redo()).toMatchObject({ success: true });
    expect(curves()).toEqual(ends(seconds));
  });

  it('stays as it is when the tempo is refused, because the song has a second scene', async () => {
    const { api, scene } = await setup();
    await api.scene.setBars(scene, 8);
    const other = (await api.projectBinding.createScene('Other')).sceneId;
    await api.projectBinding.switchActiveScene(other);
    const before = curves();
    expect(await api.deck.setGlobalBPM(240)).toMatchObject({ success: false, error: 'BPM is locked with 2 scenes', bpmLocked: true });
    expect(curves()).toEqual(before);
  });

  it('a drag of the tempo is one step, adds up no rounding, and leaves nothing when it ends where it began', async () => {
    const { api } = await setup();
    const step = newPageUndoStep();
    for (let bpm = 121; bpm <= 177; bpm += 1) await api.deck.setGlobalBPM(bpm, step);
    const straight = laneAtNewLength(FADE, 8, (16 * 60) / 177);
    expect(curves().Fade).toEqual(straight);
    await api.undo.undo();
    expect(curves()).toEqual(ends(8));
    const again = newPageUndoStep();
    await api.deck.setGlobalBPM(133, again);
    await api.deck.setGlobalBPM(120, again);
    expect(curves()).toEqual(ends(8));
  });

  it('a refused save changes neither the tempo nor the fade', async () => {
    const { api } = await setup();
    const before = curves();
    const set = Storage.prototype.setItem;
    jest.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
      if (key.includes('sas-web-plugin-state-v1')) throw new DOMException('full', 'QuotaExceededError');
      set.call(this, key, value);
    });
    expect(await api.deck.setGlobalBPM(60)).toMatchObject({ success: false, error: expect.stringContaining('storage is full') });
    jest.restoreAllMocks();
    expect((await api.projectBinding.getCurrentProject()).project.tempo).toBe(120);
    expect(curves()).toEqual(before);
  });
});
