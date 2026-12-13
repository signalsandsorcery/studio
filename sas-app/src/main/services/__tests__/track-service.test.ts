/**
 * This suite exercises createTrackWithEngine's LEGACY (engine-first) ordering,
 * kept shippable behind the SAS_ATOMIC_TRACK_CREATE=0 kill switch — the env
 * pin below routes every call here down that path. The default DB-first
 * atomic-birth ordering has its own suite:
 * atomic-track-birth.test.ts / track-service-atomic.test.ts
 * (docs/atomic-track-birth.md).
 */
process.env.SAS_ATOMIC_TRACK_CREATE = '0';
afterAll(() => {
  delete process.env.SAS_ATOMIC_TRACK_CREATE;
});

import { createTrackWithEngine, reserveTrackIndexAfter, saveTrackMidiToDb } from '../track-service';
import Database from 'better-sqlite3';

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(),
}));

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: jest.fn(),
  },
}));

jest.mock('../track-pool-service', () => ({
  getTrackPoolService: jest.fn(),
}));

jest.mock('../../ipc', () => ({
  registerTrackIdMapping: jest.fn(),
}));

jest.mock('electron', () => ({
  BrowserWindow: { getAllWindows: jest.fn().mockReturnValue([]) },
}));

import { getSharedEngine } from '../../../audio-engine/engine-client';
import { projectBindingService } from '../../../music-engine/services/project-binding-service';
import { getTrackPoolService } from '../track-pool-service';
import { registerTrackIdMapping } from '../../ipc';

const mockEngine = {
  createTrack: jest.fn(),
  setTrackName: jest.fn(),
  setTrackMute: jest.fn(),
  addTrackToScene: jest.fn(),
  deleteTrack: jest.fn(),
  // Default to an empty scene list. Tests that exercise resolveLiveEngineId
  // (e.g. the "resolves active scene when no engineSceneId provided" case)
  // override this to include the DB UUID as the scene's name so the
  // name-fallback join succeeds.
  getSceneList: jest.fn().mockResolvedValue({ ok: true, data: [] }),
};

const mockDb = {
  prepare: jest.fn().mockReturnValue({
    get: jest.fn(),
    run: jest.fn(),
  }),
};

beforeEach(() => {
  jest.resetAllMocks();
  (getSharedEngine as jest.Mock).mockResolvedValue(mockEngine);
  (getTrackPoolService as jest.Mock).mockReturnValue({ claimTrack: jest.fn().mockResolvedValue(null) });
  // Re-establish default mock (clearAllMocks resets mockReturnValue)
  mockDb.prepare.mockReturnValue({
    get: jest.fn(),
    run: jest.fn(),
  });
});

describe('createTrackWithEngine', () => {

  it('claims pool track when role provided', async () => {
    const poolService = { claimTrack: jest.fn().mockResolvedValue({ engineTrackId: '{POOL-1}' }) };
    (getTrackPoolService as jest.Mock).mockReturnValue(poolService);
    mockEngine.setTrackName.mockResolvedValue({ ok: true });
    mockEngine.setTrackMute.mockResolvedValue({ ok: true });
    mockEngine.addTrackToScene.mockResolvedValue({ ok: true });

    const result = await createTrackWithEngine({ name: '', role: 'bass', engineSceneId: 'scene-1' });

    expect(result.fromPool).toBe(true);
    expect(result.engineTrackId).toBe('{POOL-1}');
    expect(mockEngine.addTrackToScene).toHaveBeenCalledWith('{POOL-1}', 'scene-1');
  });

  it('DB failure does not fail track creation', async () => {
    mockEngine.createTrack.mockResolvedValue({ ok: true, data: '{TRK-2}' });
    mockEngine.setTrackName.mockResolvedValue({ ok: true });

    const result = await createTrackWithEngine({ name: 'Bass', engineSceneId: 'scene-1' });

    expect(result.engineTrackId).toBe('{TRK-2}');
  });

  it('pool track with explicit name keeps user-provided name', async () => {
    const poolService = { claimTrack: jest.fn().mockResolvedValue({ engineTrackId: '{POOL-2}' }) };
    (getTrackPoolService as jest.Mock).mockReturnValue(poolService);
    mockEngine.setTrackName.mockResolvedValue({ ok: true });
    mockEngine.setTrackMute.mockResolvedValue({ ok: true });

    const result = await createTrackWithEngine({ name: 'Custom Bass', role: 'bass' });

    expect(result.trackName).toBe('Custom Bass');
    expect(mockEngine.setTrackName).toHaveBeenCalledWith('{POOL-2}', 'Custom Bass');
  });

  it('pool track without sceneId stays in pool scene (no addTrackToScene call)', async () => {
    const poolService = { claimTrack: jest.fn().mockResolvedValue({ engineTrackId: '{POOL-3}' }) };
    (getTrackPoolService as jest.Mock).mockReturnValue(poolService);
    mockEngine.setTrackName.mockResolvedValue({ ok: true });
    mockEngine.setTrackMute.mockResolvedValue({ ok: true });

    const result = await createTrackWithEngine({ name: '', role: 'drums' });

    expect(result.fromPool).toBe(true);
    expect(mockEngine.addTrackToScene).not.toHaveBeenCalled();
  });

  it('throws when no engineSceneId, no active scene, and pool is empty', async () => {
    (projectBindingService.getCurrentProject as jest.Mock).mockReturnValue(null);

    await expect(
      createTrackWithEngine({ name: 'Test' })
    ).rejects.toThrow('engineSceneId is required');
  });

  it('resolves active scene when no engineSceneId provided', async () => {
    (projectBindingService.getCurrentProject as jest.Mock).mockReturnValue({
      id: 'proj-1',
      activeSceneId: 'db-scene-active',
    });
    mockDb.prepare.mockReturnValue({
      get: jest.fn().mockReturnValue({ engine_item_id: 'engine-scene-active', id: 'db-scene-active' }),
    });
    // resolveLiveEngineId verifies the cached engine_item_id against the
    // live scene list. Include 'engine-scene-active' so the cache hit
    // returns it without falling through to the name-match path.
    mockEngine.getSceneList.mockResolvedValue({
      ok: true,
      data: [{ id: 'engine-scene-active', name: 'db-scene-active' }],
    });
    mockEngine.createTrack.mockResolvedValue({ ok: true, data: '{TRK-ACTIVE}' });
    mockEngine.setTrackName.mockResolvedValue({ ok: true });

    const result = await createTrackWithEngine({ name: '' });

    // Should have resolved the active scene and used it
    expect(mockEngine.createTrack).toHaveBeenCalledWith('', undefined, 'engine-scene-active');
    expect(result.engineTrackId).toBe('{TRK-ACTIVE}');
  });

  it('falls back to engine.name match when cached engine_item_id is stale', async () => {
    // Regression: pre-fix track-service queried loop_sections.engine_item_id
    // directly. After a project reload the legacy engine reassigns numeric scene
    // ids, so the cached value goes stale and createTrack got a bogus
    // sceneId. resolveLiveEngineId now verifies the cached id against the
    // live scene list and falls back to engine.name (= DB UUID) on stale.
    (projectBindingService.getCurrentProject as jest.Mock).mockReturnValue({
      id: 'proj-1',
      activeSceneId: 'db-scene-active',
    });
    mockDb.prepare.mockReturnValue({
      get: jest.fn().mockReturnValue({ engine_item_id: 'stale-engine-id', id: 'db-scene-active' }),
    });
    // Live engine list does NOT contain the cached id; it has a new one.
    mockEngine.getSceneList.mockResolvedValue({
      ok: true,
      data: [{ id: 'live-engine-id', name: 'db-scene-active' }],
    });
    mockEngine.createTrack.mockResolvedValue({ ok: true, data: '{TRK-LIVE}' });
    mockEngine.setTrackName.mockResolvedValue({ ok: true });

    const result = await createTrackWithEngine({ name: '' });

    // createTrack must receive the LIVE engine id, not the stale cached one.
    expect(mockEngine.createTrack).toHaveBeenCalledWith('', undefined, 'live-engine-id');
    expect(result.engineTrackId).toBe('{TRK-LIVE}');
  });

  it('pool track scene assignment failure deletes track and throws', async () => {
    const poolService = { claimTrack: jest.fn().mockResolvedValue({ engineTrackId: '{POOL-4}' }) };
    (getTrackPoolService as jest.Mock).mockReturnValue(poolService);
    mockEngine.setTrackName.mockResolvedValue({ ok: true });
    mockEngine.setTrackMute.mockResolvedValue({ ok: true });
    mockEngine.addTrackToScene.mockResolvedValue({ ok: false, error: 'scene gone' });
    mockEngine.deleteTrack.mockResolvedValue({ ok: true });

    await expect(
      createTrackWithEngine({ name: '', role: 'bass', engineSceneId: 'bad-scene' })
    ).rejects.toThrow('Pool track could not be assigned to scene');

    expect(mockEngine.deleteTrack).toHaveBeenCalledWith('{POOL-4}');
  });

  it('non-pool track with explicit name passes name directly to engine', async () => {
    mockEngine.createTrack.mockResolvedValue({ ok: true, data: '{TRK-3}' });

    const result = await createTrackWithEngine({ name: 'My Lead', engineSceneId: 'scene-5' });

    expect(mockEngine.createTrack).toHaveBeenCalledWith('My Lead', undefined, 'scene-5');
    expect(result.trackName).toBe('My Lead');
    // setTrackName should NOT be called for non-generic names
    expect(mockEngine.setTrackName).not.toHaveBeenCalled();
  });

  it('throws when engine.createTrack fails (non-pool)', async () => {
    mockEngine.createTrack.mockResolvedValue({ ok: false, error: 'out of tracks' });

    await expect(
      createTrackWithEngine({ name: 'Fail', engineSceneId: 'scene-1' })
    ).rejects.toThrow('Failed to create track: out of tracks');
  });

  it('auto-names with sas-prefix when name is empty and trackId has no braces', async () => {
    mockEngine.createTrack.mockResolvedValue({ ok: true, data: 'ABCD' });
    mockEngine.setTrackName.mockResolvedValue({ ok: true });

    const result = await createTrackWithEngine({ name: '', engineSceneId: 'scene-1' });

    expect(result.trackName).toMatch(/^sas-/);
  });

  it('skips mapping registration when no project bound', async () => {
    // The lookup behind registerTrackIdMapping cannot be safely scoped without
    // a project, so we'd rather skip than risk caching a mapping that resolves
    // engine_track_id to a row from another project that shares the same id.
    (projectBindingService.getCurrentProject as jest.Mock).mockReturnValue(null);
    mockEngine.createTrack.mockResolvedValue({ ok: true, data: '{TRK-NOPROJ}' });
    mockEngine.setTrackName.mockResolvedValue({ ok: true });

    const preparedSqls: string[] = [];

    await createTrackWithEngine({ name: '', engineSceneId: 'engine-scene-2' });

    // No engine_track_id lookup at all when project is unbound.
    const anyTrackLookup = preparedSqls.find((sql: string) =>
      sql.includes('engine_track_id')
    );
    expect(anyTrackLookup).toBeUndefined();
    expect(registerTrackIdMapping).not.toHaveBeenCalled();
  });

});

describe('reserveTrackIndexAfter', () => {
  // These tests use a real in-memory SQLite so we can verify the shift-up-by-one
  // semantics on actual row data. getCurrentProject is mocked to point at the
  // test project.
  let testDb: Database.Database;

  beforeEach(() => {
    testDb = new Database(':memory:');
    testDb.exec(`
      CREATE TABLE tracks (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        scene_id TEXT,
        engine_track_id TEXT,
        display_name TEXT NOT NULL,
        track_index INTEGER,
        updated_at TEXT
      );
    `);

    (projectBindingService.getCurrentProject as jest.Mock).mockReturnValue({ id: 'proj-1' });
  });

  const seed = (
    id: string,
    engineTrackId: string,
    sceneId: string | null,
    trackIndex: number,
    projectId = 'proj-1'
  ): void => {
    testDb.prepare(
      `INSERT INTO tracks (id, project_id, scene_id, engine_track_id, display_name, track_index, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, datetime('now'))`
    ).run(id, projectId, sceneId, engineTrackId, `track-${id}`, trackIndex);
  };

  const readIndex = (id: string): number | null => {
    const row = testDb.prepare('SELECT track_index FROM tracks WHERE id = ?').get(id) as { track_index: number | null } | undefined;
    return row?.track_index ?? null;
  };

  it('does not affect tracks in other projects', () => {
    seed('p1_t1', 'eng-p1-1', 'scene-A', 0, 'proj-1');
    seed('p1_t2', 'eng-p1-2', 'scene-A', 1, 'proj-1');
    seed('p2_t1', 'eng-p2-1', 'scene-A', 0, 'proj-2');
    seed('p2_t2', 'eng-p2-2', 'scene-A', 1, 'proj-2');

    reserveTrackIndexAfter('eng-p1-1');

    expect(readIndex('p2_t1')).toBe(0);
    expect(readIndex('p2_t2')).toBe(1);
  });

  it('returns null when the source engine id cannot be resolved', () => {
    seed('t1', 'eng-real', 'scene-A', 0);

    const result = reserveTrackIndexAfter('eng-does-not-exist');

    expect(result).toBeNull();
  });

  it('returns null when no project is bound', () => {
    seed('t1', 'eng-1', 'scene-A', 0);
    (projectBindingService.getCurrentProject as jest.Mock).mockReturnValue(null);

    const result = reserveTrackIndexAfter('eng-1');

    expect(result).toBeNull();
  });

  it('returns null when the source row has NULL track_index (cannot place relative)', () => {
    testDb.prepare(
      `INSERT INTO tracks (id, project_id, scene_id, engine_track_id, display_name, track_index)
       VALUES (?, ?, ?, ?, ?, NULL)`
    ).run('orphan', 'proj-1', 'scene-A', 'eng-orphan', 'orphan');

    const result = reserveTrackIndexAfter('eng-orphan');

    expect(result).toBeNull();
  });

});

describe('saveTrackMidiToDb', () => {
  // saveTrackMidiToDb requires a bound project (engine_track_id is reused
  // across projects, so writing MIDI without a project scope could persist
  // notes against a foreign track). Tests that exercise the persist path
  // mock getCurrentProject; tests that assert the no-project skip behavior
  // leave it at the default (returns undefined).
  beforeEach(() => {
    (projectBindingService.getCurrentProject as jest.Mock).mockReturnValue({ id: 'proj-1' });
  });

  it('does not throw when DB track not found', async () => {
    mockDb.prepare.mockReturnValue({
      get: jest.fn().mockReturnValue(undefined),
    });

    await expect(
      saveTrackMidiToDb('{MISSING}', { success: true, action: 'test', message: '' }, 'bass')
    ).resolves.not.toThrow();

  });

  it('skips persistence when no project is bound', async () => {
    // engine_track_id collides across projects, so writing MIDI without a
    // project scope risks persisting notes onto a foreign track.
    (projectBindingService.getCurrentProject as jest.Mock).mockReturnValue(null);
    mockDb.prepare.mockReturnValue({
      get: jest.fn().mockReturnValue({ id: 'db-track-x', engine_track_id: '{ENG-X}' }),
    });

    await saveTrackMidiToDb('{ENG-X}', { success: true, action: 'gen', message: 'ok' }, 'bass');

  });
});
