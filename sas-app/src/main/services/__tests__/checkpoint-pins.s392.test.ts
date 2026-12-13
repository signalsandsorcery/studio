/**
 * S-392 addendum: pinned checkpoints are exempt from the history TTL prune. Engine + binding mocked (as
 * checkpoint-service.test.ts does). (D-879: the music-DB fixture it built is gone; nothing here read it.)
 */
const mockGetCurrentProject = jest.fn<any>();

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: () => mockGetCurrentProject() },
}));
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: () => Promise.resolve({ getTrackList: () => Promise.resolve({ ok: true, data: [] }) }),
}));

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import {
  registerPinnedCheckpointProvider,
  pinnedCheckpointIds,
  pinnedCheckpointOwners,
  _resetPinnedCheckpointProvidersForTests,
} from '../checkpoint-pins';

describe('pinned checkpoints survive the prune (S-392)', () => {
  beforeEach(async () => {
    _resetPinnedCheckpointProvidersForTests();
  });
  afterEach(() => _resetPinnedCheckpointProvidersForTests());

  it('unregister removes only that exact provider', () => {
    const first = registerPinnedCheckpointProvider('runs', () => ['x']);
    const second = registerPinnedCheckpointProvider('runs', () => ['y']);
    first();
    expect([...(pinnedCheckpointIds('p1') ?? [])]).toEqual(['y']);
    second();
    expect(pinnedCheckpointOwners()).toEqual([]);
  });
});
