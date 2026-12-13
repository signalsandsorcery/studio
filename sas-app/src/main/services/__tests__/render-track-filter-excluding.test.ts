/**
 * @jest-environment node
 *
 * renderTrackFilterExcluding — keeping tracks OUT of a whole-scene render.
 *
 * The C++ SceneRenderer force-unmutes every track before rendering, so the
 * include-list is the only lever. Guarded here because the Synth V reference
 * mix depends on it: the vocal lanes it owns must not be in the reference it
 * hands to Synth V (2026-09-05 — muting them first changed nothing).
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';

type MockFn = jest.Mock<(...args: never[]) => unknown>;

let mockEngine: { getSceneInfo: MockFn; listPanelBuses: MockFn };
let altExclusions: Set<string>;

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockImplementation(() => Promise.resolve(mockEngine)),
  onSharedEngineEvent: jest.fn().mockReturnValue(() => {}),
}));

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: () => ({ id: 'p1' }) },
}));

jest.mock('../alt-track-playback-service', () => ({
  getAltTrackPlaybackService: () => ({
    computeRenderExclusions: () => altExclusions,
    sceneEngineTrackIdsFromDb: () => ['t1', 't2', 't3'],
  }),
}));

jest.mock('../engine-id-migration-service', () => ({
  resolveLiveSceneEngineId: () => Promise.resolve('2001'),
}));

import { renderTrackFilterExcluding } from '../alt-track-render-filter';

const bus = (folderId: string, trackIds: string[]) => ({
  panelBusId: `bus:${folderId}`,
  engineFolderId: folderId,
  generatorType: 'x',
  trackIds,
});

beforeEach(() => {
  altExclusions = new Set();
  mockEngine = {
    getSceneInfo: jest
      .fn()
      .mockImplementation(() => Promise.resolve({ ok: true, data: { trackIds: ['t1', 't2', 't3'] } })) as MockFn,
    listPanelBuses: jest.fn().mockImplementation(() => Promise.resolve({ ok: true, data: [] })) as MockFn,
  };
});

describe('renderTrackFilterExcluding', () => {
  it('is the plain alt filter when nothing is excluded (no trackIds key without alternatives)', async () => {
    expect(await renderTrackFilterExcluding('s1', [], 'p1')).toEqual({});
    expect(mockEngine.getSceneInfo).not.toHaveBeenCalled();
  });

  it('keeps a panel-bus folder only while one of its leaves survives', async () => {
    mockEngine.listPanelBuses.mockImplementation(() =>
      Promise.resolve({ ok: true, data: [bus('f1', ['t1', 't2']), bus('f2', ['t3'])] })
    );
    expect(await renderTrackFilterExcluding('s1', ['t3'], 'p1')).toEqual({ trackIds: ['t1', 't2', 'f1'] });
    expect(await renderTrackFilterExcluding('s1', ['t1', 't2'], 'p1')).toEqual({ trackIds: ['t3', 'f2'] });
  });

  it('refuses when nothing would be left (an empty list means "everything" to the engine)', async () => {
    await expect(renderTrackFilterExcluding('s1', ['t1', 't2', 't3'], 'p1')).rejects.toThrow(/no track/);
  });

  it('ignores blank ids instead of treating them as exclusions', async () => {
    expect(await renderTrackFilterExcluding('s1', ['', ' '.trim()], 'p1')).toEqual({});
  });
});
