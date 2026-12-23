/** @jest-environment jsdom */
import { hasLateWrites, noteLateWrite, pageIsLeaving, restoreLateWrites, type LateWrite, watchPageLeaving } from '../browserLateWrites';

const write: LateWrite = { projectId: 'p', pluginId: 'synth', sceneId: 's', key: 'track:1:prompt', before: 'warm', value: 'warm pad' };
const restore = (projectId: string, saved: unknown): unknown[] => {
  const put: unknown[] = [];
  restoreLateWrites(projectId, () => saved, late => { put.push(late.value); });
  return put;
};

watchPageLeaving();

describe('browserLateWrites', () => {
  beforeEach(() => localStorage.clear());

  it('puts a noted write back once', () => {
    noteLateWrite(write);
    expect(restore('p', 'warm')).toEqual(['warm pad']);
    expect(hasLateWrites()).toBe(false);
  });

  it('forgets the note when the real write was done', () => {
    noteLateWrite(write)();
    expect(hasLateWrites()).toBe(false);
  });

  it('never replaces what was saved since', () => {
    noteLateWrite(write);
    expect(restore('p', 'someone else')).toEqual([]);
    expect(hasLateWrites()).toBe(false);
  });

  it('keeps another project\'s note, drops a damaged one, and reads a missing value as null', () => {
    noteLateWrite({ ...write, before: undefined });
    localStorage.setItem(Object.keys(localStorage)[0] + 'x', '{');
    expect(restore('other', null)).toEqual([]);
    expect(Object.keys(localStorage)).toHaveLength(1);
    expect(restore('p', null)).toEqual(['warm pad']);
  });

  it('knows when the page is leaving', () => {
    expect(pageIsLeaving()).toBe(false);
    window.dispatchEvent(new Event('pagehide'));
    expect(pageIsLeaving()).toBe(true);
    window.dispatchEvent(new Event('pageshow'));
    expect(pageIsLeaving()).toBe(false);
  });
});
