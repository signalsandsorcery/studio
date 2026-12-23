/**
 * Alternatives on Web: several tracks of one panel of which one plays per loop. The first part runs the same cases
 * through Web's rules and Desktop's (core-alt-groups.ts): the same writes, or the same refusal in the same words. The
 * second part is the panel host's calls through the real shim: saved, one Undo step each, and pins for the session only.
 */
import { describe, expect, it } from '@jest/globals';
import type { CoreScene } from '../../../main/services/core-document';
import { planCoreAltGroup, planCoreAltRemoval, type CoreAltWrite } from '../../../main/services/core-alt-groups';
import { planAltGroup, planAltRemoval } from '../browserAltGroups';
import { BrowserPluginStateStore, getBrowserPluginStateStore, type AltMembershipWrite, type BrowserPluginTrack } from '../browserPluginState';
import { loadBrowserShim } from './loadBrowserShim';

const SYNTH = '@signalsandsorcery/synth-generator';
const BASS = '@signalsandsorcery/bass-generator';

type Spec = { id: string; panel?: string; group?: [string, number]; sample?: boolean };
const track = ({ id, panel = SYNTH, group, sample }: Spec) => ({
  id, pluginId: panel, sceneId: 's', name: id, contentType: sample ? 'sample' : 'midi', muted: false,
  altGroupId: group?.[0] ?? null, altGroupOrder: group?.[1] ?? null,
}) as BrowserPluginTrack;
const coreScene = (specs: Spec[]) => ({
  tracks: specs.map(({ id, panel = SYNTH, group, sample }) => ({
    id, name: id, muted: false, meta: { 'app.owner': panel, ...(sample ? { 'app.sample': { sampleId: 'x' } } : {}) },
    ...(group ? { altGroupId: group[0], altOrder: group[1] } : {}),
  })),
}) as unknown as CoreScene;

type Outcome = { writes: [string, string | null, number | null][] } | { code: string; message: string };
function outcome(run: () => [string, string | null, number | null][]): Outcome {
  try { return { writes: run() }; }
  catch (error) {
    const e = error as { code: string; message: string; details?: { code?: string } };
    return { code: e.details?.code ?? e.code, message: e.message };
  }
}
const web = (writes: AltMembershipWrite[]) =>
  writes.map(w => [w.trackId, w.altGroupId, w.altGroupOrder] as [string, string | null, number | null]);
const core = (writes: CoreAltWrite[]) =>
  writes.map(w => [w.trackId, w.membership?.groupId ?? null, w.membership?.order ?? null] as [string, string | null, number | null]);

const free: Spec[] = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }];
const pair: Spec[] = [{ id: 'a', group: ['g', 0] }, { id: 'b', group: ['g', 1] }, { id: 'c' }, { id: 'd' }];
const fills: Spec[] = [
  { id: 'a', group: ['g', 0] }, { id: 'b', group: ['g', 0] }, { id: 'c', group: ['g', 1] }, { id: 'd', group: ['g', 4] }, { id: 'e' },
];
const full = Array.from({ length: 32 }, (_, i): Spec[] => [
  { id: `x${i}`, group: [`g${i}`, 0] }, { id: `y${i}`, group: [`g${i}`, 1] },
]).flat();

describe('Web and Desktop group alternatives by the same rules', () => {
  const groupings: [string, Spec[], (string | string[])[], string?][] = [
    ['a new group in the given order', free, ['c', 'a', 'b']],
    ['units of several tracks', free, [['a', 'b'], ['c', 'd']]],
    ['a track named twice by itself', free, ['a', 'a', 'b']],
    ['an empty unit', free, [[], 'a', 'b']],
    ['a new track joins a group', pair, ['a', 'c']],
    ['a new unit joins a group with a gap in its orders', fills, ['a', 'e']],
    ['a unit grows', fills, [['c', 'e']]],
    ['members only: nothing to write', pair, ['a', 'b']],
    ['one track', free, ['a', 'a'], 'TOO_FEW_TRACKS'],
    ['one unit', free, [['a', 'b']], 'TOO_FEW_TRACKS'],
    ['only empty units', free, [[], []], 'TOO_FEW_TRACKS'],
    ['a track in two units', free, [['a', 'b'], ['b', 'c']], 'DUPLICATE_TRACK'],
    ['a track alone and in a unit', free, ['a', ['a', 'b']], 'DUPLICATE_TRACK'],
    ['an unknown track', free, ['a', 'zz'], 'TRACK_NOT_FOUND'],
    ['a sample of the Loops panel', [{ id: 'a' }, { id: 'b', sample: true }], ['a', 'b'], 'TRACK_NOT_FOUND'],
    ['two panels', [{ id: 'a' }, { id: 'b', panel: BASS }], ['a', 'b'], 'CROSS_PANEL'],
    ['two groups', [...pair, { id: 'e', group: ['h', 0] }], ['a', 'e'], 'SPANS_MULTIPLE_GROUPS'],
    ['a unit over two alternatives', fills, [['a', 'c']], 'UNIT_SPANS_ORDERS'],
    ['a 33rd group', [...full, { id: 'a' }, { id: 'b' }], ['a', 'b'], 'TOO_MANY_GROUPS'],
    ['an order past the last', [{ id: 'a', group: ['g', 1023] }, { id: 'b' }], ['a', 'b'], 'ORDER_LIMIT'],
  ];
  it.each(groupings)('grouping: %s', (...row) => {
    // Named parameters would make Jest pass its `done` callback for a row without a refusal.
    const [, scene, members, refusal] = row;
    const mine = outcome(() => web(planAltGroup(scene.map(track), members, () => 'new')));
    expect(mine).toEqual(outcome(() => core(planCoreAltGroup(coreScene(scene), members, () => 'new').writes)));
    if (refusal) expect(mine).toMatchObject({ code: refusal });
    else expect(mine).toHaveProperty('writes');
  });

  const removals: [string, Spec[], string, boolean][] = [
    ['a pair dissolves', pair, 'a', false],
    ['one track of a unit', fills, 'a', false],
    ['a whole unit', fills, 'a', true],
    ['one of three alternatives', fills, 'c', false],
    ['the last but one alternative', fills.filter(t => t.id !== 'd'), 'c', false],
    ['a track in no group', pair, 'c', true],
    ['an unknown track', pair, 'zz', false],
  ];
  it.each(removals)('removal: %s', (_name, scene, id, unit) => {
    expect(outcome(() => web(planAltRemoval(scene.map(track), id, unit))))
      .toEqual(outcome(() => core(planCoreAltRemoval(coreScene(scene), id, unit).writes)));
  });
});

interface Row { id: string; name: string; altGroupId: string | null; altGroupOrder: number | null }
interface ShimApi {
  undo: { canUndo(): Promise<boolean>; undo(): Promise<{ label?: string }>; redo(): Promise<{ label?: string }> };
  pluginHost: { invoke(plugin: string, method: string, args: unknown[], sceneId?: string): Promise<unknown> };
}

async function open(names = ['A', 'B', 'C']) {
  const api = loadBrowserShim<ShimApi>(() => getBrowserPluginStateStore().clearTracksAndSceneData());
  const call = (method: string, args: unknown[] = [], plugin = SYNTH) => api.pluginHost.invoke(plugin, method, args, 'scene-1');
  const ids: string[] = [];
  for (const name of names) ids.push(((await call('createTrack', [{ name, role: 'lead' }])) as Row).id);
  const list = async () => (await call('getPluginTracks')) as Row[];
  /** Each row's alternative within its group, or null for a row in none. */
  const orders = async () => (await list()).map(row => (row.altGroupId ? row.altGroupOrder : null));
  return { api, call, ids, list, orders };
}

describe('Web: the panel groups alternatives', () => {
  it('saves a group, and one Undo takes all of it back', async () => {
    const { api, call, ids, orders } = await open();
    expect(await call('groupTrackAlternatives', [ids])).toBeUndefined();
    expect(await orders()).toEqual([0, 1, 2]);
    expect(new BrowserPluginStateStore().getSceneTracks(SYNTH, 'scene-1').map(t => t.altGroupOrder)).toEqual([0, 1, 2]);
    expect(await api.undo.undo()).toMatchObject({ label: 'Group alternatives' });
    expect(await orders()).toEqual([null, null, null]);
    expect(await api.undo.redo()).toMatchObject({ label: 'Group alternatives' });
    expect(await orders()).toEqual([0, 1, 2]);
  });

  it('a removal that dissolves the group is one Undo step, and a removal of a free track is none', async () => {
    const { api, call, ids, orders } = await open();
    await call('groupTrackAlternatives', [[ids[0], ids[1]]]);
    await call('removeTrackAlternative', [ids[2]]);
    await call('removeTrackAlternative', [ids[0]]);
    expect(await orders()).toEqual([null, null, null]);
    expect(await api.undo.undo()).toMatchObject({ label: 'Remove alternative' });
    expect(await orders()).toEqual([0, 1, null]);
    expect(await api.undo.undo()).toMatchObject({ label: 'Group alternatives' });
  });

  it('pins a group for this session: no Undo step, nothing stored, and gone with the group', async () => {
    const { api, call, ids, list } = await open();
    await call('groupTrackAlternatives', [[ids[0], ids[1]]]);
    const groupId = (await list())[0].altGroupId;
    expect(await call('getAltGroupPinStates')).toEqual({});
    const stored = localStorage.getItem.bind(localStorage);
    const before = Object.keys(localStorage).map(stored).join();
    expect(await call('setAltGroupPinned', [groupId, true])).toBeUndefined();
    expect(Object.keys(localStorage).map(stored).join()).toBe(before);
    expect(await call('getAltGroupPinStates')).toEqual({ [String(groupId)]: true });
    await call('setAltGroupPinned', [groupId, false]);
    expect(await call('getAltGroupPinStates')).toEqual({});
    await call('setAltGroupPinned', [groupId, true]);
    expect(await api.undo.undo()).toMatchObject({ label: 'Group alternatives' });
    expect(await call('getAltGroupPinStates')).toEqual({});
  });

  it('refuses with a code, and changes nothing', async () => {
    const { api, call, ids, orders } = await open(['A', 'B']);
    const refusals: [string, unknown[], string, string?][] = [
      ['groupTrackAlternatives', ['x'], 'VALIDATION_ERROR'],
      ['groupTrackAlternatives', [[]], 'VALIDATION_ERROR'],
      ['groupTrackAlternatives', [[ids[0], 7]], 'VALIDATION_ERROR'],
      ['groupTrackAlternatives', [[ids[0]]], 'VALIDATION_ERROR'],
      ['groupTrackAlternatives', [ids], 'NOT_OWNED', BASS],
      ['groupTrackAlternatives', [[ids[0], 'zz']], 'NOT_OWNED'],
      ['removeTrackAlternative', ['zz'], 'NOT_OWNED'],
      ['setAltGroupPinned', ['zz', true], 'VALIDATION_ERROR'],
    ];
    for (const [method, args, code, plugin] of refusals) {
      await expect(call(method, args, plugin)).rejects.toMatchObject({ name: 'PluginError', code });
    }
    expect(await orders()).toEqual([null, null]);
    expect(await api.undo.undo()).toMatchObject({ label: 'Add track' });
  });
});
