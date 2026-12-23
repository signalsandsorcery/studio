/** @jest-environment node */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

const PROJECT = 'core:/song.sasproject';
const mockTransport = {
  coreArrangementTarget: jest.fn(() => ({ ok: true, target: { projectId: PROJECT, arrangementId: 'arr' } })),
  cueCoreArrangement: jest.fn(async () => ({ ok: true, data: { cue: 1 } })),
  layersNeedingStems: jest.fn((): { sceneId: string; trackId: string }[] => []),
  renderCoreStems: jest.fn(async (_layers: unknown, _opts: { signal: AbortSignal }) => ({ registered: [{ sceneId: 's', trackId: 't', path: 'p' }], failed: [] as unknown[] })),
};
jest.mock('../core-arrangement-transport', () => mockTransport);
jest.mock('../core-document-runtime', () => ({ activeCoreDocument: () => ({ state: { id: PROJECT } }) }));
let mockKind: string | null = null;
let mockRelease: () => void = () => undefined;
jest.mock('../transition-render-lock', () => ({
  getTransitionRenderLock: () => ({ getActiveKind: () => mockKind, whenReleased: () => new Promise<void>(done => { mockRelease = done; }) }),
}));

import { refreshArrangedLayers, SETTLE_MS, stopRefreshingLayers } from '../core-arrangement-refresh';

const LAYER = [{ sceneId: 's', trackId: 't' }];
let arranging: string | null;
const changed = jest.fn();
const host = { arranging: () => arranging, changed };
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
