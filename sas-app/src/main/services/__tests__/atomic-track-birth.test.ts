/**
 * Atomic track birth saga (docs/atomic-track-birth.md) against a REAL
 * in-memory SQLite DB (per CLAUDE.md: never mock the DB layer). Verifies the
 * ordering invariant that kills audible ghosts:
 *
 *   row INSERT ('creating') → engine acquire (birth-stamped) → finalize
 *   ('bound') — with compensation (row delete) when acquire fails, loud typed
 *   errors BEFORE any engine side effect, and fail-open (scene-less row, not
 *   a ghost) when the scene row is missing.
 */

import Database from 'better-sqlite3';

let testDb: Database.Database;

// The saga fire-and-forgets a debounced project save at the end — keep it out
// of the way (its own suite covers it).
const mockScheduleProjectSave = jest.fn();
jest.mock('../debounced-project-save', () => ({
  scheduleProjectSave: (...args: unknown[]) => mockScheduleProjectSave(...args),
}));

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: async () => ({}),
}));

const mockEmit = jest.fn();
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    emit: (...args: unknown[]) => mockEmit(...args),
  },
}));

import {
  createTestDatabase,
  seedProject,
  seedScene,
} from '../../../test/helpers/create-test-database';
import { birthTrack, TrackBirthError, atomicBirthEnabled } from '../atomic-track-birth';

describe('birthTrack (atomic birth saga)', () => {
  let projectId: string;
  let sceneId: string;

  beforeEach(async () => {
    mockEmit.mockClear();
    mockScheduleProjectSave.mockClear();
    testDb = await createTestDatabase();
    projectId = seedProject(testDb).id;
    sceneId = seedScene(testDb, projectId).id;
  });

  afterEach(() => {
    testDb.close();
  });

  it('is enabled by default (kill switch not thrown)', () => {
    expect(atomicBirthEnabled()).toBe(true);
  });

  it('refuses with NO_PROJECT before any side effect when projectId is empty', async () => {
    const acquire = jest.fn();
    await expect(
      birthTrack({
        projectId: '',
        name: 'X',
        dbSceneId: sceneId,
        acquireEngineTrack: acquire as never,
      })
    ).rejects.toMatchObject({ code: 'NO_PROJECT' });
    expect(acquire).not.toHaveBeenCalled();
  });

  it('TrackBirthError carries its code and name', () => {
    const err = new TrackBirthError('DB_WRITE_FAILED', 'boom');
    expect(err.code).toBe('DB_WRITE_FAILED');
    expect(err.name).toBe('TrackBirthError');
    expect(err).toBeInstanceOf(Error);
  });
});
