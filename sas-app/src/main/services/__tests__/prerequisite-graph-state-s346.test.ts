/**
 * S-346 F5: the state agents see (sas_inspect_project, project summaries, the plan validator's "does this scene
 * exist") lists this project's scenes only.
 *
 * scene.list also returns deck clones (`perf_<scene uuid>`, parented under a deck folder), the track pool and folders
 * left from other projects: agents saw each clone as an extra scene, counts were inflated, and the plan validator
 * accepted a clone's id as an existing scene. The tracks inside those folders drop out with them.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';

type MockFn = jest.Mock<(...args: never[]) => unknown>;

const mockGetSceneList = jest.fn() as MockFn;
const mockGetTrackList = jest.fn() as MockFn;

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockImplementation(() =>
    Promise.resolve({ getSceneList: mockGetSceneList, getTrackList: mockGetTrackList })
  ),
}));

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: jest.fn().mockReturnValue({ id: 'p1', name: 'Test Project', activeSceneId: 'db-verse' }),
  },
}));

import { gatherCurrentState } from '../prerequisite-graph';

beforeEach(() => {
  mockGetSceneList.mockReset();
  mockGetTrackList.mockReset();
  mockGetSceneList.mockResolvedValue({
    ok: true,
    data: [
      { id: '1035', name: 'db-verse', muted: false, solo: false, trackIds: ['t-1'] },
      { id: '2001', name: 'perf_db-verse', muted: false, solo: false, trackIds: ['clone-1'] },
      { id: '9000', name: '__pool', muted: false, solo: false, trackIds: ['pool-1'] },
      { id: '3000', name: 'another-projects-scene', muted: false, solo: false, trackIds: ['other-1'] },
    ],
  } as never);
  mockGetTrackList.mockResolvedValue({
    ok: true,
    data: [
      { id: 't-1', name: 'Kick', parentId: '1035', muted: false, solo: false },
      { id: 'clone-1', name: 'perf_Kick', parentId: '2001', muted: false, solo: false },
      { id: 'pool-1', name: 'pool track', parentId: '9000', muted: false, solo: false },
      { id: 'other-1', name: 'Bass', parentId: '3000', muted: false, solo: false },
    ],
  } as never);
});

describe('S-346: gatherCurrentState lists this project\'s scenes only', () => {
  // S-591C: the bound project's DB scene ids came from the legacy binding store, which is retired and never read
  // (D-672; this tail runs only under a bound legacy project, which production never has). S-346's rule for unreadable
  // rows stands: the engine list minus deck clones and the pool, and the tracks inside them.
  it('leaves out deck clones and the pool (and their tracks) without asking the legacy binding store', async () => {
    const binding = (await import('../../../music-engine/services/project-binding-service')).projectBindingService as unknown as {
      listScenesInCurrentProject: () => unknown;
    };
    const original = binding.listScenesInCurrentProject;
    let asked = 0;
    binding.listScenesInCurrentProject = (): never => {
      asked++;
      throw new Error('the legacy binding store must not be asked');
    };
    try {
      const state = await gatherCurrentState();
      expect(state.scenes).toEqual([
        { id: '1035', name: 'db-verse' },
        { id: '3000', name: 'another-projects-scene' },
      ]);
      expect(state.tracks?.map((t) => t.id)).toEqual(['t-1', 'other-1']);
      expect(asked).toBe(0);
    } finally {
      binding.listScenesInCurrentProject = original;
    }
  });
});
