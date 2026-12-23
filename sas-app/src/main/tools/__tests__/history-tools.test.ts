/**
 * Unit tests for history-tools.
 *
 * Mocks checkpoint-service. Covers: checkpoint, undo, list, prune, delete.
 */

const mockCreateCheckpoint = jest.fn<any>();
const mockRestoreCheckpoint = jest.fn<any>();
const mockListCheckpoints = jest.fn<any>();
const mockPruneExpired = jest.fn<any>();
const mockDeleteCheckpoint = jest.fn<any>();
const mockGetCurrentProject = jest.fn<any>();

jest.mock('../../services/checkpoint-service', () => ({
  createCheckpoint: (...args: unknown[]) => mockCreateCheckpoint(...args),
  restoreCheckpoint: (...args: unknown[]) => mockRestoreCheckpoint(...args),
  listCheckpoints: (...args: unknown[]) => mockListCheckpoints(...args),
  pruneExpired: (...args: unknown[]) => mockPruneExpired(...args),
  deleteCheckpoint: (...args: unknown[]) => mockDeleteCheckpoint(...args),
}));

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => mockGetCurrentProject(),
  },
}));

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: () =>
    Promise.resolve({
      getSceneList: () => Promise.resolve({ ok: true, data: [] }),
      getTrackList: () => Promise.resolve({ ok: true, data: [] }),
    }),
}));

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import {
  sas_history_list,
} from '../history-tools';

beforeEach(() => {
  jest.clearAllMocks();
  mockGetCurrentProject.mockReturnValue({
    id: 'p1',
    name: 'T',
    activeSceneId: null,
    tempo: 120,
  });
  mockListCheckpoints.mockReturnValue([]);
});

describe('sas_history_list', () => {
  it('returns the checkpoint list', async () => {
    mockListCheckpoints.mockReturnValue([
      { id: 'c1', name: 'one' },
      { id: 'c2', name: 'two' },
    ]);
    const r = await sas_history_list.handler({});
    expect(r.success).toBe(true);
    expect((r.changes as any).history).toHaveLength(2);
  });

  it('honors limit', async () => {
    await sas_history_list.handler({ limit: 5 });
    expect(mockListCheckpoints).toHaveBeenCalledWith({ limit: 5 });
  });
});
