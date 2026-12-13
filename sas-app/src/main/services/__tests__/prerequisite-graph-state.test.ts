/**
 * gatherCurrentState — engine-derived scene affiliation (panel-bus Phase 0).
 *
 * A track's `parentId` is its DIRECT parent folder, which stops being the
 * scene once panel-bus submix folders exist. These tests pin the resolution
 * order for the `sceneId` agents see in prerequisite envelopes:
 *
 *   1. scene membership (SceneInfo.trackIds, ancestor-derived engine-side),
 *   2. parentId, but only when it IS a known scene id,
 *   3. legacy raw parentId, only when the scene list was unavailable.
 *
 * Kept separate from prerequisite-graph.test.ts (pure materializeStep /
 * chain tests) because this needs the engine + project-binding modules
 * mocked.
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';

type MockFn = jest.Mock<(...args: never[]) => unknown>;

const mockGetSceneList = jest.fn() as MockFn;
const mockGetTrackList = jest.fn() as MockFn;

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockImplementation(() =>
    Promise.resolve({
      getSceneList: mockGetSceneList,
      getTrackList: mockGetTrackList,
    })
  ),
}));

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: jest.fn().mockReturnValue({
      id: 'p1',
      name: 'Test Project',
      activeSceneId: 'scene-db-1',
    }),
  },
}));

import { gatherCurrentState } from '../prerequisite-graph';

beforeEach(() => {
  mockGetSceneList.mockReset();
  mockGetTrackList.mockReset();
});

describe('gatherCurrentState — track sceneId resolution', () => {
  it('resolves a bussed track to its scene via SceneInfo.trackIds', async () => {
    mockGetSceneList.mockResolvedValue({
      ok: true,
      data: [{ id: 'scene-folder-1', name: 'Verse', muted: false, solo: false, trackIds: ['1025'] }],
    } as never);
    mockGetTrackList.mockResolvedValue({
      ok: true,
      // Direct parent is the panel-bus folder, NOT the scene folder.
      data: [{ id: '1025', name: 'Kick', parentId: 'bus-folder-9', muted: false, solo: false }],
    } as never);

    const state = await gatherCurrentState();

    expect(state.engineReachable).toBe(true);
    expect(state.tracks).toEqual([
      { id: '1025', name: 'Kick', sceneId: 'scene-folder-1', muted: false, solo: false },
    ]);
  });

  it('never reports a non-scene folder id as sceneId when scenes are known', async () => {
    mockGetSceneList.mockResolvedValue({
      ok: true,
      // Scene list known, but this track is a member of nothing (e.g. a
      // deck-level orphan) — its parentId is not a scene id.
      data: [{ id: 'scene-folder-1', name: 'Verse', muted: false, solo: false, trackIds: [] }],
    } as never);
    mockGetTrackList.mockResolvedValue({
      ok: true,
      data: [{ id: '2000', name: 'Stray', parentId: 'deck-folder-a', muted: false, solo: false }],
    } as never);

    const state = await gatherCurrentState();

    expect(state.tracks).toHaveLength(1);
    expect(state.tracks?.[0]).not.toHaveProperty('sceneId');
  });

  it('keeps direct parentId for flat scenes (membership and parent agree)', async () => {
    mockGetSceneList.mockResolvedValue({
      ok: true,
      data: [{ id: 'scene-folder-1', name: 'Verse', muted: false, solo: false, trackIds: ['1025'] }],
    } as never);
    mockGetTrackList.mockResolvedValue({
      ok: true,
      data: [{ id: '1025', name: 'Bass', parentId: 'scene-folder-1', muted: false, solo: false }],
    } as never);

    const state = await gatherCurrentState();
    expect(state.tracks?.[0]).toMatchObject({ id: '1025', sceneId: 'scene-folder-1' });
  });

  it('falls back to raw parentId when the scene list is unavailable (legacy behavior)', async () => {
    mockGetSceneList.mockResolvedValue({ ok: false, error: 'engine busy' } as never);
    mockGetTrackList.mockResolvedValue({
      ok: true,
      data: [{ id: '1025', name: 'Bass', parentId: 'scene-folder-1', muted: false, solo: false }],
    } as never);

    const state = await gatherCurrentState();
    expect(state.tracks?.[0]).toMatchObject({ id: '1025', sceneId: 'scene-folder-1' });
  });
});
