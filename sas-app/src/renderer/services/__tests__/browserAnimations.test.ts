/** Animate on Web through the real shim: what a scene keeps, what each track gets, the refusals, Undo, copies and an agent. */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { AnimateState, AnimationSpec } from '../../../shared/types/plugin-sdk.types';
import { animationsOnCopy, hitsOf, trackAnimations } from '../browserAnimations';
import { getBrowserPluginStateStore } from '../browserPluginState';
import { loadProjectState } from '../browserProjectPersistence';
import { buildSasplayZip } from '../browserSasplayExport';
import { loadBrowserShim } from './loadBrowserShim';

const ANIMATE = '@signalsandsorcery/animate';
const PADS = '@signalsandsorcery/pad-generator';
const DRUMS = '@signalsandsorcery/drum-generator';
type Reply = { success: boolean; message: string; error?: string; changes?: { id?: string; animations?: unknown[] } };
interface ShimApi {
  pluginHost: { invoke(plugin: string, method: string, args?: unknown[], scene?: string | null, step?: string): Promise<unknown> };
  tools: { execute(name: string, params?: object): Promise<Reply> };
  undo: { undo(): Promise<{ ok: boolean }>; redo(): Promise<{ ok: boolean }>; canUndo(): Promise<boolean> };
  mutations: { onToolExecuted(heard: (e: { action: string }) => void): () => void };
}
const note = (startBeat: number) => ({ pitch: 36, velocity: 100, startBeat, durationBeats: 0.5 });
const spec = (over: Partial<AnimationSpec>): AnimationSpec =>
  ({ id: 'one', type: 'pumper', enabled: true, targets: [], params: { amount: 0.5 }, ...over });
const SHAPE = { barQn: 4, loopLengthQn: 16, bpm: 120 };

beforeEach(() => {
  localStorage.clear();
  getBrowserPluginStateStore().clearTracksAndSceneData();
});

async function open() {
  const api = loadBrowserShim<ShimApi>();
  const add = async (plugin: string, name: string, role: string, at: number[]) => {
    const track = await api.pluginHost.invoke(plugin, 'createTrack', [{ name, role }]) as { id: string; sceneId: string };
    await api.pluginHost.invoke(plugin, 'writeMidiClip', [track.id, { notes: at.map(note) }]);
    return track;
  };
  const { id: pad, sceneId } = await add(PADS, 'Warm pad', 'pads', [0]);
  const { id: kick } = await add(DRUMS, 'Kick', 'kicks', [0, 2]);
  const call = <T = AnimateState>(method: string, ...args: unknown[]) => api.pluginHost.invoke(ANIMATE, method, args) as Promise<T>;
  return { api, pad, kick, sceneId, set: (over: Partial<AnimationSpec>) => call('setAnimation', sceneId, spec(over)), get: () => call('getAnimateState', sceneId), call };
}
const types = ({ animations }: AnimateState) => animations.map(a => a.spec.type);

describe('Web: what an animation does to a track', () => {
  const parts = new Map([['a', { notes: [note(0), note(1.5)], loopQn: 8 }], ['b', { notes: [], loopQn: 16 }]]);
  it('ducks to every hit of the tracks it listens to, repeated as they repeat', () => {
    const duck = trackAnimations([spec({ type: 'duck', targets: ['b'], listen: { sources: ['a'], derive: 'midi-onsets' } })], parts, SHAPE).get('b')?.duck;
    expect(duck).toEqual({ amount: 0.5, presetId: 'classic', onsets: [0, 1.5, 8, 9.5], velocities: [], lengthQn: 0 });
    expect(hitsOf([{ notes: [note(0), note(0.0005)], loopQn: 16 }], 16)).toEqual([0]);
  });
  it('puts a pump, a pan and a fade on one track, and follows the tempo with the fade', () => {
    const specs = [spec({ targets: ['a'] }), spec({ id: 'two', type: 'autopan', targets: ['a', 'gone'] }), spec({ id: 'three', type: 'fade-out', targets: ['a'], params: { amount: 1, lengthBars: 1 } })];
    const got = trackAnimations(specs, parts, SHAPE).get('a')!;
    expect(got.duck?.onsets).toHaveLength(16);
    expect(got.motion).toMatchObject({ target: 'pan', rateQn: 4, barQn: 4, phase01: 0 });
    expect([got.lane![0], got.lane!.at(-1)!].map(p => p.time)).toEqual([6, 8]);
    expect(trackAnimations(specs, parts, { ...SHAPE, bpm: 60 }).get('a')!.lane!.at(-1)!.time).toBe(16);
  });
  it('leaves out what is off, and what aims at no track of the scene', () => {
    expect(trackAnimations([spec({ targets: ['a'], enabled: false }), spec({ targets: ['gone'] })], parts, SHAPE).size).toBe(0);
  });
});

describe('Web: a scene\'s animations', () => {
  it('are added, changed, removed and undone', async () => {
    const { api, pad, kick, set, get, call, sceneId } = await open();
    expect((await set({ type: 'duck', targets: [pad], listen: { sources: [kick], derive: 'midi-onsets' } })).animations[0])
      .toMatchObject({ targets: [{ name: 'Warm pad', missing: false }], sources: [{ name: 'Kick' }], onsetCount: 8 });
    await set({ type: 'duck', targets: [pad], params: { amount: 0.9 }, listen: { sources: [kick], derive: 'midi-onsets' } });
    await api.undo.undo();
    expect((await get()).animations[0].spec.params.amount).toBe(0.5);
    await call('removeAnimation', sceneId, 'one');
    expect(types(await get())).toEqual([]);
    await api.undo.undo();
    expect(types(await get())).toEqual(['duck']);
    await api.undo.undo();
    expect(types(await get())).toEqual([]);
    await api.undo.redo();
    expect(types(await get())).toEqual(['duck']);
  });

  it('refuse what Desktop refuses, and change nothing', async () => {
    const { api, pad, set, get, call } = await open();
    await set({ targets: [pad] });
    const bad: Array<[Partial<AnimationSpec>, string]> = [
      [{ id: 'x', targets: ['nobody'] }, 'targets not found'], [{ id: 'x', type: 'washout', targets: [pad] }, 'not available yet'],
      [{ id: 'x', targets: [pad] }, 'conflicts with the enabled \'pumper\' animation on "Warm pad"'],
      [{ id: 'x', type: 'duck', targets: [pad], listen: { sources: [], derive: 'midi-onsets' } }, 'pick at least one'],
      [{ id: 'x', type: 'duck', targets: [pad], listen: { sources: ['nobody'], derive: 'midi-onsets' } }, 'sources not found'],
    ];
    for (const [over, words] of bad) await expect(set(over)).rejects.toMatchObject({ code: 'VALIDATION_ERROR', message: expect.stringContaining(words) });
    await expect(call('setAnimation', 'other-scene', spec({ targets: [pad] }))).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await api.pluginHost.invoke(PADS, 'setTrackVolumeAutomation', [pad, [{ time: 0, db: -6 }]]);
    await expect(set({ id: 'x', type: 'fade-in', targets: [pad] })).rejects.toMatchObject({ details: { reason: 'LANE_OWNED_BY_USER' } });
    expect(types(await get())).toEqual(['pumper']);
  });

  it('go to a copy of the scene on the copied tracks, and stay out of the song file', async () => {
    const { pad, kick, set, sceneId } = await open();
    await set({ type: 'duck', targets: [pad], listen: { sources: [kick], derive: 'midi-onsets' } });
    const key = Object.keys(localStorage).find(k => localStorage.getItem(k)?.includes('"animations"'))!;
    const { projectId } = JSON.parse(localStorage.getItem(key)!) as { projectId: string };
    const { scenes } = loadProjectState(projectId);
    const [copy] = animationsOnCopy(scenes[sceneId].animations, new Map([[pad, 'pad2'], [kick, 'kick2']]), () => 'new');
    expect(copy).toMatchObject({ id: 'new', targets: ['pad2'], listen: { sources: ['kick2'] } });
    expect(animationsOnCopy(scenes[sceneId].animations, new Map([[kick, 'kick2']]), () => 'new')).toEqual([]);
    const { bytes } = buildSasplayZip({ projectId, projectName: 'P', bpm: 120, scenes: Object.values(scenes).map(s => ({ ...s })) });
    expect(new TextDecoder().decode(bytes)).toContain(sceneId);
    expect(new TextDecoder().decode(bytes)).not.toContain('animations');
  });

  it('are an agent\'s too, by track name, and an open panel hears of it', async () => {
    const { api, get } = await open();
    const heard: string[] = [];
    api.mutations.onToolExecuted(({ action }) => heard.push(action));
    const added = await api.tools.execute('dsl_animate_add', { type: 'duck', targets: 'warm pad', derive: 'ghost-four-floor', amount: 0.4 });
    expect(added).toMatchObject({ success: true, changes: { type: 'duck', targets: ['Warm pad'], onsetCount: 16 } });
    expect(await api.tools.execute('dsl_animate_add', { type: 'tremolo', targets: 'tuba' })).toMatchObject({ success: false, error: 'track_not_found' });
    expect(await api.tools.execute('dsl_animate_update', { type: 'duck', amount: 0.8 })).toMatchObject({ success: true });
    expect((await get()).animations[0].spec.params.amount).toBe(0.8);
    expect((await api.tools.execute('dsl_animate_list')).changes?.animations).toHaveLength(1);
    expect(await api.tools.execute('dsl_animate_remove', { type: 'duck' })).toMatchObject({ success: true });
    expect(types(await get())).toEqual([]);
    expect(heard.filter(a => a.startsWith('dsl_'))).toEqual(['dsl_animate_add', 'dsl_animate_update', 'dsl_animate_remove']);
  });
});

it('keeps every one of the edits made in one moment', async () => {
  // As in a browser, an edit waits for its turn, and each name has its own: the shared stand-in runs it at once.
  const turns = new Map<string, Promise<unknown>>();
  const request = jest.spyOn(navigator.locks, 'request').mockImplementation(((name: string, ...rest: unknown[]) => {
    const mine = (turns.get(name) ?? Promise.resolve()).then(rest.at(-1) as () => unknown);
    turns.set(name, mine.catch(() => undefined));
    return mine;
  }) as never);
  const { api, pad, sceneId, set, get, call } = await open();
  const fade = { type: 'fade-out' as const, params: { amount: 1, lengthBars: 1 } };
  const names = async () => (await get()).animations.map(({ spec: { id, params } }) => [id, params.amount]);
  await Promise.all([set({ id: 'one', targets: [pad] }), set({ id: 'two', targets: [pad], ...fade })]);
  expect(await names()).toEqual([['one', 0.5], ['two', 1]]);
  await Promise.all([set({ id: 'one', targets: [pad], params: { amount: 0.2 } }), set({ id: 'two', targets: [pad], ...fade, params: { amount: 0.4, lengthBars: 1 } })]);
  expect(await names()).toEqual([['one', 0.2], ['two', 0.4]]);
  // The second is refused by what the first left, not by what was there when both were sent.
  const both = await Promise.allSettled([set({ id: 'three', type: 'autopan', targets: [pad] }), set({ id: 'four', type: 'autopan', targets: [pad] })]);
  expect(both.map(({ status }) => status)).toEqual(['fulfilled', 'rejected']);
  await Promise.all(['one', 'two', 'three'].map((id) => call('removeAnimation', sceneId, id)));
  expect(await names()).toEqual([]);
  await api.undo.undo();
  expect(await names()).toEqual([['three', 0.5]]);
  request.mockRestore();
});
