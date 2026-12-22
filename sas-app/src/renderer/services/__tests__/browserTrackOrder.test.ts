/**
 * A panel's row order on Web: dragging a row calls `reorderTracks`, and the order is still there after a reload, as on
 * Desktop. It is view state, so it is no Undo step. Through the real shim.
 */
import { describe, expect, it } from '@jest/globals';
import { BrowserPluginStateStore, getBrowserPluginStateStore } from '../browserPluginState';
import { loadBrowserShim } from './loadBrowserShim';

const SYNTH = '@signalsandsorcery/synth-generator';
const BASS = '@signalsandsorcery/bass-generator';

interface Row { id: string; dbId: string; name: string }
interface ShimApi {
  undo: { canUndo(): Promise<boolean>; undo(): Promise<{ label?: string }> };
  pluginHost: { invoke(plugin: string, method: string, args: unknown[], sceneId?: string): Promise<unknown> };
}

function open() {
  // The store outlives a load of the shim, so each test starts it empty.
  const api = loadBrowserShim<ShimApi>(() => getBrowserPluginStateStore().clearTracksAndSceneData());
  const call = (method: string, args: unknown[] = [], plugin = SYNTH, scene = 'scene-1') =>
    api.pluginHost.invoke(plugin, method, args, scene);
  const add = async (name: string, plugin = SYNTH) => (await call('createTrack', [{ name, role: 'lead' }], plugin)) as Row;
  const names = async (plugin = SYNTH, scene = 'scene-1') =>
    ((await call('getPluginTracks', [], plugin, scene)) as Row[]).map(row => row.name);
  return { api, call, add, names };
}

describe('Web: a panel keeps the order its rows were dragged into', () => {
  it('lists the tracks in the saved order, also from a store read again from storage', async () => {
    const { call, add, names } = open();
    const [a, b, c] = [await add('A'), await add('B'), await add('C')];
    expect(await call('reorderTracks', [[c.dbId, a.dbId, b.dbId]])).toBeUndefined();
    expect(await names()).toEqual(['C', 'A', 'B']);
    expect(new BrowserPluginStateStore().getSceneTracks(SYNTH, 'scene-1').map(t => t.name)).toEqual(['C', 'A', 'B']);
  });

  it('puts rows the order does not name last, in the order they were made', async () => {
    const { call, add, names } = open();
    await add('A');
    await add('B');
    const c = await add('C');
    await call('reorderTracks', [[c.dbId]]);
    await add('D');
    expect(await names()).toEqual(['C', 'A', 'B', 'D']);
  });

  it('keeps one order per panel', async () => {
    const { call, add, names } = open();
    const [a, b] = [await add('A'), await add('B')];
    await add('Low', BASS);
    await add('Lower', BASS);
    await call('reorderTracks', [[b.dbId, a.dbId]]);
    expect(await names()).toEqual(['B', 'A']);
    expect(await names(BASS)).toEqual(['Low', 'Lower']);
  });

  it('is no Undo step: Undo takes back the edit before the drag, and a deleted row returns to its place', async () => {
    const { api, call, add, names } = open();
    const [a, b, c] = [await add('A'), await add('B'), await add('C')];
    await call('reorderTracks', [[c.dbId, b.dbId, a.dbId]]);
    await call('deleteTrack', [b.id]);
    expect(await names()).toEqual(['C', 'A']);
    expect(await api.undo.undo()).toMatchObject({ label: 'Delete track' });
    expect(await names()).toEqual(['C', 'B', 'A']);
    expect(await api.undo.undo()).toMatchObject({ label: 'Add track' });
    expect(await names()).toEqual(['B', 'A']);
  });

  it('puts a duplicate right after its source, and a copied scene in the same order', async () => {
    const { call, add, names } = open();
    const [a, b] = [await add('A'), await add('B')];
    await call('reorderTracks', [[b.dbId, a.dbId]]);
    await call('duplicateTrack', [b.id]);
    expect(await names()).toEqual(['B', 'B Copy', 'A']);
    getBrowserPluginStateStore().cloneSceneTracks('scene-1', 'scene-2');
    expect(await names(SYNTH, 'scene-2')).toEqual(['B', 'B Copy', 'A']);
    expect(await names()).toEqual(['B', 'B Copy', 'A']);
  });

  it('refuses an order that is not a list of ids, and changes nothing', async () => {
    const { call, add, names } = open();
    await add('A');
    await add('B');
    for (const order of ['x', undefined, ['x', 1]]) {
      await expect(call('reorderTracks', [order])).rejects.toMatchObject({ name: 'PluginError', code: 'VALIDATION_ERROR' });
    }
    expect(await names()).toEqual(['A', 'B']);
  });
});
