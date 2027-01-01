/** @jest-environment node */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

const PROJECT = 'core:/song.sasproject';
const mockTransport = {
  coreArrangementTarget: jest.fn(() => ({ ok: true, target: { projectId: PROJECT, arrangementId: 'arr' } })),
  cueCoreArrangement: jest.fn(async () => ({ ok: true, data: { cue: 1 } })),
  layersNeedingStems: jest.fn((): { sceneId: string; trackId: string }[] => []),
  coreArrangementPosition: jest.fn(async () => ({ ok: true, data: { positionSeconds: 0, playing: false } })),
  renderCoreStems: jest.fn(async (_layers: unknown, _opts: { signal: AbortSignal }) => ({ registered: [{ sceneId: 's', trackId: 't', path: 'p' }], failed: [] as unknown[] })),
};
jest.mock('../core-arrangement-transport', () => mockTransport);
let mockSong: unknown = null;
jest.mock('../core-arrangement-doc', () => ({ readArrangedSong: async () => mockSong }));
jest.mock('../core-document-runtime', () => ({ activeCoreDocument: () => ({ state: { id: PROJECT } }) }));
let mockKind: string | null = null;
let mockRelease: () => void = () => undefined;
jest.mock('../transition-render-lock', () => ({
  getTransitionRenderLock: () => ({ getActiveKind: () => mockKind, whenReleased: () => new Promise<void>(done => { mockRelease = done; }) }),
}));

import { refreshArrangedLayers, renderTheRest, SETTLE_MS, stopRefreshingLayers } from '../core-arrangement-refresh';

const LAYER = [{ sceneId: 's', trackId: 't' }];
let arranging: string | null;
const changed = jest.fn();
const late = jest.fn();
const host = { arranging: () => arranging, changed, late };
const settle = (ms = SETTLE_MS) => jest.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  mockKind = null;
  arranging = PROJECT;
  mockTransport.layersNeedingStems.mockReturnValue(LAYER);
});
afterEach(() => {
  stopRefreshingLayers();
  jest.useRealTimers();
});

describe('the layers of an open arranger follow the document', () => {
  it('a run of edits renders its layers once, after the last one, and cues them', async () => {
    refreshArrangedLayers(PROJECT, host);
    await settle(SETTLE_MS - 50);
    refreshArrangedLayers(PROJECT, host);
    await settle(SETTLE_MS - 50);
    expect(mockTransport.renderCoreStems).not.toHaveBeenCalled();
    await settle();
    expect(mockTransport.renderCoreStems).toHaveBeenCalledTimes(1);
    expect(mockTransport.renderCoreStems).toHaveBeenCalledWith(LAYER, expect.objectContaining({ projectId: PROJECT }));
    expect(mockTransport.cueCoreArrangement).toHaveBeenCalledTimes(2);
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('renders nothing for a page that composes, for another project, or when no layer changed', async () => {
    refreshArrangedLayers('core:/other.sasproject', host);
    arranging = null;
    refreshArrangedLayers(PROJECT, host);
    await settle();
    expect(mockTransport.cueCoreArrangement).not.toHaveBeenCalled();
    arranging = PROJECT;
    mockTransport.layersNeedingStems.mockReturnValue([]);
    refreshArrangedLayers(PROJECT, host);
    await settle();
    expect(mockTransport.cueCoreArrangement).toHaveBeenCalledTimes(1);
    expect(mockTransport.renderCoreStems).not.toHaveBeenCalled();
  });

  it('an edit made while layers render drops them: they are not cued, and one run follows, never beside them', async () => {
    let done: () => void = () => undefined;
    mockTransport.renderCoreStems.mockImplementationOnce(() => new Promise(resolve => { done = () => resolve({ registered: [{ sceneId: 's', trackId: 't', path: 'old' }], failed: [] }); }));
    refreshArrangedLayers(PROJECT, host);
    await settle();
    for (let i = 0; i < 5; i++) refreshArrangedLayers(PROJECT, host);
    expect(mockTransport.renderCoreStems.mock.calls[0]![1].signal.aborted).toBe(true);
    await settle();
    expect(mockTransport.renderCoreStems).toHaveBeenCalledTimes(1);
    done();
    await settle(0);
    expect(mockTransport.renderCoreStems).toHaveBeenCalledTimes(2);
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('what Play did not wait for comes in the order it is heard, each section cued when it is there, and what is late is said once', async () => {
    const layer = (n: number) => ({ sceneId: `s${n}`, trackId: `t${n}` });
    const variant = (n: number) => ({ variantId: `v${n}`, layers: [{ trackId: `t${n}` }] });
    const section = (n: number) => ({ variantId: `v${n}`, startQn: 16 * n, lengthBars: 4, meter: '4/4' });
    mockSong = { bpm: 120, loop: null, sections: { instances: [0, 1, 2, 3].map(section), variants: [0, 1, 2, 3].map(variant) } };
    mockTransport.layersNeedingStems.mockReturnValue([layer(3), layer(1), layer(2)]);
    mockTransport.coreArrangementPosition.mockResolvedValue({ ok: true, data: { positionSeconds: 9, playing: true } });
    const order: string[] = [];
    mockTransport.cueCoreArrangement.mockImplementation(async () => { order.push('cue'); return { ok: true, data: { cue: 1 } }; });
    mockTransport.renderCoreStems.mockImplementationOnce(async (layers, opts) => {
      const left = [...layers as { trackId: string }[]];
      while (left.length > 0) {
        const one = await (opts as unknown as { next(l: unknown, settled: () => Promise<void>): Promise<{ trackId: string }> }).next(left, async () => { order.push('all there'); });
        order.push(one.trackId);
        left.splice(left.indexOf(one), 1);
      }
      return { registered: [{ sceneId: 's', trackId: 't', path: 'p' }], failed: [] };
    });
    renderTheRest([layer(1), layer(2), layer(3)], host);
    await settle(0);
    // A layer may still be on its way when the next section begins: it is waited for, or the cue would be without it.
    expect(order).toEqual(['cue', 't1', 'all there', 'cue', 't2', 'all there', 'cue', 't3', 'cue']);
    expect(late.mock.calls).toEqual([[PROJECT, [layer(1)]]]);
    mockSong = null;
  });

  it('waits for a render that holds the lock', async () => {
    mockKind = 'track-freeze';
    refreshArrangedLayers(PROJECT, host);
    await settle();
    expect(mockTransport.cueCoreArrangement).not.toHaveBeenCalled();
    mockRelease();
    await settle(0);
    expect(mockTransport.renderCoreStems).toHaveBeenCalledTimes(1);
  });

  it('the page leaves while the edit waits for the lock: nothing is cued or rendered', async () => {
    mockKind = 'track-freeze';
    refreshArrangedLayers(PROJECT, host);
    await settle();
    arranging = null;
    stopRefreshingLayers();
    mockRelease();
    await settle();
    expect(mockTransport.cueCoreArrangement).not.toHaveBeenCalled();
    expect(mockTransport.renderCoreStems).not.toHaveBeenCalled();
  });

  it('stops with the arranger: a render under way ends after its layer', async () => {
    refreshArrangedLayers(PROJECT, host);
    stopRefreshingLayers();
    await settle();
    expect(mockTransport.cueCoreArrangement).not.toHaveBeenCalled();
    mockTransport.renderCoreStems.mockImplementationOnce(() => new Promise(() => undefined));
    refreshArrangedLayers(PROJECT, host);
    await settle();
    stopRefreshingLayers();
    expect(mockTransport.renderCoreStems.mock.calls[0]![1].signal.aborted).toBe(true);
  });
});
