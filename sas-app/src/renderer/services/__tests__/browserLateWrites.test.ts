/** @jest-environment jsdom */
import { hasLateWrites, holdLateWrite as hold, pageIsLeaving, restoreLateWrites, type LateWrite, watchPageLeaving } from '../browserLateWrites';

const words = (value: string, more: Partial<LateWrite> = {}): LateWrite =>
  ({ projectId: 'p', pluginId: 'synth', sceneId: 's', method: 'setSceneData', args: ['s', 'track:1:prompt', value], ...more });
const name = (value: string): LateWrite => ({ projectId: 'p', pluginId: '', sceneId: null, method: 'updateSceneDisplayName', args: ['s', value] });

let saved: unknown;
const read = (): unknown => saved;
const restore = (projectId = 'p'): unknown[] => {
  const put: unknown[] = [];
  restoreLateWrites(projectId, read, late => { put.push(late.args.at(-1)); });
  return put;
};
const held: Array<() => void> = [];
const holdLateWrite = (...of: Parameters<typeof hold>): (() => void) => {
  held.push(hold(...of));
  return held.at(-1)!;
};
const leave = (): void => { window.dispatchEvent(new Event('pagehide')); };

watchPageLeaving();

describe('browserLateWrites', () => {
  beforeEach(() => {
    window.dispatchEvent(new Event('pageshow'));
    localStorage.clear();
    saved = 'warm';
  });

  afterEach(() => { for (const done of held.splice(0)) done(); });

  it('notes nothing while the page stays', () => {
    holdLateWrite(words('warm pad'), read);
    expect(hasLateWrites()).toBe(false);
  });

  it('notes a write that waits when the page is left, and one that comes after, and puts each back once', () => {
    holdLateWrite(words('warm pad'), read);
    leave();
    holdLateWrite(name('Evening'), read);
    expect(restore()).toEqual(['warm pad', 'Evening']);
    expect(hasLateWrites()).toBe(false);
  });

  it('forgets the note when the real write was done or refused', () => {
    const done = holdLateWrite(words('warm pad'), read);
    leave();
    done();
    expect(hasLateWrites()).toBe(false);
  });

  it('puts back only the last of several writes of one thing', () => {
    for (const value of ['w', 'wa', 'war']) holdLateWrite(words(value), read);
    leave();
    holdLateWrite(words('warp'), read);
    expect(restore()).toEqual(['warp']);
    expect(hasLateWrites()).toBe(false);
  });

  it('keeps the second write when the first was still done', () => {
    const first = holdLateWrite(words('one'), read);
    holdLateWrite(words('two'), read);
    leave();
    saved = 'one';
    first();
    expect(restore()).toEqual(['two']);
  });

  it('never replaces what was saved since', () => {
    leave();
    holdLateWrite(words('warm pad'), read);
    saved = 'someone else';
    expect(restore()).toEqual([]);
    expect(hasLateWrites()).toBe(false);
  });

  it('keeps another project\'s note, drops a damaged one, and reads a missing value as null', () => {
    saved = undefined;
    leave();
    holdLateWrite(words('warm pad'), read);
    localStorage.setItem(Object.keys(localStorage)[0] + 'x', '{');
    saved = null;
    expect(restore('other')).toEqual([]);
    expect(Object.keys(localStorage)).toHaveLength(1);
    expect(restore()).toEqual(['warm pad']);
  });

  it('reads the note of a page of the version before', () => {
    leave();
    holdLateWrite(words('x'), read);
    localStorage.setItem(Object.keys(localStorage)[0], JSON.stringify({ projectId: 'p', pluginId: 'synth', sceneId: 's', key: 'k', before: 'warm', value: 'warm pad' }));
    expect(restore()).toEqual(['warm pad']);
  });

  it('knows when the page is leaving', () => {
    expect(pageIsLeaving()).toBe(false);
    leave();
    expect(pageIsLeaving()).toBe(true);
    window.dispatchEvent(new Event('pageshow'));
    expect(pageIsLeaving()).toBe(false);
  });
});
