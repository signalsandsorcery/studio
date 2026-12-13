/**
 * createTrackWithEngine under the DEFAULT atomic-birth ordering
 * (docs/atomic-track-birth.md) — REAL in-memory SQLite, engine mocked. The
 * legacy engine-first ordering is covered by track-service.test.ts (pinned to
 * SAS_ATOMIC_TRACK_CREATE=0).
 */

import Database from 'better-sqlite3';

let testDb: Database.Database;
let mockCurrentProject: { id: string; activeSceneId?: string } | null = null;
let mockPoolTrack: { engineTrackId: string } | null = null;

const mockEngine = {
  createTrack: jest.fn(),
  setTrackName: jest.fn().mockResolvedValue({ ok: true }),
  setTrackMute: jest.fn().mockResolvedValue({ ok: true }),
  setTrackAppId: jest.fn().mockResolvedValue({ ok: true, data: true }),
  addTrackToScene: jest.fn().mockResolvedValue({ ok: true }),
  deleteTrack: jest.fn().mockResolvedValue({ ok: true }),
  getSceneList: jest.fn().mockResolvedValue({ ok: true, data: [] }),
};

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: async () => mockEngine,
}));

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => mockCurrentProject,
    emit: jest.fn(),
  },
}));

jest.mock('../track-pool-service', () => ({
  getTrackPoolService: () => ({ claimTrack: async () => mockPoolTrack }),
}));

const mockScheduleProjectSave = jest.fn();
jest.mock('../debounced-project-save', () => ({
  scheduleProjectSave: (...args: unknown[]) => mockScheduleProjectSave(...args),
}));

jest.mock('../../ipc', () => ({
  registerTrackIdMapping: jest.fn(),
}));

jest.mock('electron', () => ({
  BrowserWindow: { getAllWindows: jest.fn().mockReturnValue([]) },
}));

import {
  createTestDatabase,
  seedProject,
  seedScene,
} from '../../../test/helpers/create-test-database';
import { createTrackWithEngine } from '../track-service';

describe('createTrackWithEngine (atomic birth path)', () => {
  let projectId: string;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockPoolTrack = null;
    mockEngine.setTrackName.mockResolvedValue({ ok: true });
    mockEngine.setTrackMute.mockResolvedValue({ ok: true });
    mockEngine.setTrackAppId.mockResolvedValue({ ok: true, data: true });
    mockEngine.addTrackToScene.mockResolvedValue({ ok: true });
    mockEngine.deleteTrack.mockResolvedValue({ ok: true });
    mockEngine.getSceneList.mockResolvedValue({ ok: true, data: [] });

    testDb = await createTestDatabase();
    projectId = seedProject(testDb).id;
    mockCurrentProject = { id: projectId };
    seedScene(testDb, projectId).id;
  });

  afterEach(() => {
    testDb.close();
  });

  it('REFUSES with NO_PROJECT when no project is bound (never an engine-only ghost)', async () => {
    mockCurrentProject = null;

    await expect(
      createTrackWithEngine({ name: 'Ghost', engineSceneId: 'engine-scene-1' })
    ).rejects.toMatchObject({ code: 'NO_PROJECT' });
    expect(mockEngine.createTrack).not.toHaveBeenCalled();
  });

});
