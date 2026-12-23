import { describe, expect, it } from '@jest/globals';
import { changeSceneData, inTurn, keepChangedSince } from '../scene-record';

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
