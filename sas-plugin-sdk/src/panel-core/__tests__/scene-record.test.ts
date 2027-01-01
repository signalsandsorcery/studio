import { describe, expect, it } from '@jest/globals';
import type { PluginHost } from '../../types/plugin-sdk.types';
import { changeSceneData, inOneEdit, inTurn, keepChangedSince, LoadOrder } from '../scene-record';

/** A scene that answers after a moment, as the app does. */
function scene(first: Record<string, unknown>) {
  const data: Record<string, unknown> = { ...first };
  const later = (): Promise<void> => new Promise((done) => { setTimeout(done, 1); });
  return {
    data,
    getSceneData: async (_scene: string, key: string) => { await later(); return (data[key] ?? null) as never; },
    setSceneData: async (_scene: string, key: string, value: unknown) => { await later(); data[key] = value; },
  };
}

describe('changes of one entry of a scene', () => {
  it('two in the same moment are both kept', async () => {
    const host = scene({ row: { a: 1, b: 1 } });
    const set = (some: object) => changeSceneData(host, 'verse', 'row', (stored) => ({ ...(stored as object), ...some }));
    await Promise.all([set({ a: 2 }), set({ b: 2 })]);
    expect(host.data.row).toEqual({ a: 2, b: 2 });
  });

  it('is read with the host and written with the one of the Undo step it is a part of', async () => {
    const host = { ...scene({ row: { a: 1 } }), onAfterAgentMutation: () => () => {} };
    const step: unknown[] = [];
    await changeSceneData(host, 'verse', 'row', (stored) => ({ ...(stored as object), b: 2 }), { setSceneData: async (_scene, _key, value) => { step.push(value); } });
    expect([step, host.data.row]).toEqual([[{ a: 1, b: 2 }], { a: 1 }]);
  });

  it('one that fails tells who asked, and the next is made all the same', async () => {
    const host = {};
    const done: string[] = [];
    const bad = inTurn(host, 'x', async () => { throw new Error('refused'); });
    const good = inTurn(host, 'x', async () => { done.push('good'); });
    await expect(bad).rejects.toThrow('refused');
    await good;
    expect(done).toEqual(['good']);
  });

  it('another entry does not wait', async () => {
    const host = {};
    void inTurn(host, 'slow', () => new Promise(() => undefined));
    await expect(inTurn(host, 'other', async () => 'done')).resolves.toBe('done');
  });
});

describe('the settings after a run', () => {
  it('has what the run chose, except where the musician chose meanwhile', () => {
    const before = { voices: 2, rate: '1/8', split: 'none' };
    const after = { voices: 3, rate: '1/16', split: 'none' };
    expect(keepChangedSince(null, before, after)).toEqual(after);
    expect(keepChangedSince(before, before, after)).toEqual(after);
    expect(keepChangedSince({ ...before, rate: '1/4' }, before, after)).toEqual({ voices: 3, rate: '1/4', split: 'none' });
  });
});

describe('one change of a panel made with several writes', () => {
  it('two at the same time are written one after the other, each in a step of its own', async () => {
    const written: string[] = [];
    let steps = 0;
    const host = { asOneUndoStep: () => { const step = ++steps; return { setTrackMute: async (id: string) => { await Promise.resolve(); written.push(`${step}:${id}`); } }; } } as unknown as PluginHost;
    await Promise.all(['a', 'b'].map((name) => inOneEdit(host, async (edit) => { await edit.setTrackMute(`${name}1`, true); await edit.setTrackMute(`${name}2`, true); })));
    expect(written).toEqual(['1:a1', '1:a2', '2:b1', '2:b2']);
  });
  it('one that fails lets the next one through', async () => {
    const host = {} as PluginHost;
    const failed = inOneEdit(host, async () => { throw Error('refused'); });
    const next = inOneEdit(host, async (edit) => edit === host);
    await expect(failed).rejects.toThrow('refused');
    await expect(next).resolves.toBe(true);
  });
});

describe('the order of loads', () => {
  it('a load that began before one that is shown is overtaken, and no other', () => {
    const loads = new LoadOrder();
    const [first, second] = [loads.begin(), loads.begin()];
    expect([first.overtaken(), second.overtaken()]).toEqual([false, false]);
    second.shows();
    expect([first.overtaken(), second.overtaken(), loads.begin().overtaken()]).toEqual([true, false, false]);
  });
});
