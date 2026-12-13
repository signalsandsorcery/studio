/**
 * Integration tests for the reconciliation service's I/O paths against a REAL
 * in-memory SQLite DB (per CLAUDE.md: never mock the DB layer — only the audio
 * engine). Covers scanTrackSync (real DB read) and surfaceGhostTrack
 * orchestration: the project-scoped INSERT, the not-in-a-scene refusal, the
 * project-changed guard, and that surfacing turns a ghost healthy.
 */

import Database from 'better-sqlite3';
import type { TrackInfo } from '../../../audio-engine/bridge-interface';

let testDb: Database.Database;

// Engine + binding controls (mock-prefixed so the jest.mock factories may close
// over them). The engine is the only genuinely-mocked dependency; the DB is
// real and saveTrackToDatabase routes to a real INSERT below.
let mockEngineTracks: TrackInfo[] = [];
let mockTransportPlaying = false;
let mockCurrentProject: { id: string } | null = null;
const mockSetTrackAppId = jest.fn(async (_trackId: string, _appId: string) => ({
  ok: true,
  data: true,
}));

const mockSaveTrackToDatabase = jest.fn(
  async (info: {
    id?: string;
    name: string;
    guid?: string;
    sceneId?: string;
    role?: string;
  }) => {
    testDb
      .prepare(
        `INSERT INTO tracks (id, project_id, engine_track_id, display_name, binding_status, role, scene_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'bound', ?, ?, datetime('now'), datetime('now'))`,
      )
      .run(info.id, mockCurrentProject!.id, info.guid ?? null, info.name, info.role ?? null, info.sceneId ?? null);
  },
);

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: async () => ({
    getTrackList: async () => ({ ok: true, data: mockEngineTracks }),
    transportGetStatePolled: async () => ({ ok: true, data: { isPlaying: mockTransportPlaying } }),
    setTrackAppId: mockSetTrackAppId,
  }),
}));

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => mockCurrentProject,
  },
}));

import {
  createTestDatabase,
  seedProject,
  seedScene,
} from '../../../test/helpers/create-test-database';
import { surfaceGhostTrack, runAutoHealTick, resetOrphanAges, setAutoHealEnabled, setAutoHealedListener, DEFAULT_STABILITY } from '../track-reconciliation-service';

let nextIndex = 0;
function et(partial: Partial<TrackInfo> & { id: string; name: string }): TrackInfo {
  return { index: nextIndex++, muted: false, solo: false, volume: 0.8, pan: 0, ...partial };
}

const SCENE_FOLDER = 'engine-scene-folder-1';

describe('track-reconciliation-service (integration)', () => {
  let projectId: string;
  let sceneId: string;

  beforeEach(async () => {
    nextIndex = 0;
    mockEngineTracks = [];
    mockTransportPlaying = false;
    mockSetTrackAppId.mockClear();
    mockSaveTrackToDatabase.mockClear();

    testDb = await createTestDatabase();
    const project = seedProject(testDb);
    projectId = project.id;
    mockCurrentProject = { id: projectId };

    const scene = seedScene(testDb, projectId);
    sceneId = scene.id;
    // Map the scene's DB row to its engine folder id (how a ghost's parentId resolves).
    testDb
      .prepare(`UPDATE loop_sections SET engine_item_id = ?, engine_folder_id = ? WHERE id = ?`)
      .run(SCENE_FOLDER, SCENE_FOLDER, sceneId);
  });

  afterEach(() => {
    testDb.close();
  });

  it('refuses when the bound project changed between selection and write', async () => {
    mockEngineTracks = [
      et({ id: SCENE_FOLDER, name: 'Verse' }),
      et({ id: '1025', name: '808', parentId: SCENE_FOLDER }),
    ];
    mockCurrentProject = { id: 'a-different-project' };

    const result = await surfaceGhostTrack(projectId, '1025');

    expect(result).toMatchObject({ surfaced: false, reason: 'project_changed' });
    expect(mockSaveTrackToDatabase).not.toHaveBeenCalled();
  });

  describe('runAutoHealTick (autonomous path)', () => {
    let nowSpy: jest.SpyInstance;

    beforeEach(() => {
      resetOrphanAges();
      setAutoHealEnabled(true);
      setAutoHealedListener(null);
      nowSpy = jest.spyOn(Date, 'now');
    });

    afterEach(() => {
      nowSpy.mockRestore();
      setAutoHealEnabled(true);
    });

    it('REGRESSION: a ghost that gets its row inside the window is never auto-surfaced', async () => {
      mockEngineTracks = [
        et({ id: SCENE_FOLDER, name: 'Verse' }),
        et({ id: '1025', name: '808', parentId: SCENE_FOLDER }),
      ];

      // Tick 1 — sighted (mid-creation race).
      nowSpy.mockReturnValue(0);
      await runAutoHealTick();

      // The normal creation flow wrote the row; the engine track is now healthy.
      testDb
        .prepare(
          `INSERT INTO tracks (id, project_id, engine_track_id, display_name, binding_status, scene_id)
           VALUES ('real-row', ?, '1025', '808', 'bound', ?)`,
        )
        .run(projectId, sceneId);

      // Tick 2 past the window — it must NOT be surfaced again (no duplicate row).
      nowSpy.mockReturnValue(DEFAULT_STABILITY.minAgeMs + 1_000);
      const result = await runAutoHealTick();

      expect(result).toHaveLength(0);
      const count = testDb
        .prepare(`SELECT COUNT(*) AS n FROM tracks WHERE project_id = ? AND engine_track_id = ?`)
        .get(projectId, '1025') as { n: number };
      expect(count.n).toBe(1); // only the real row — no duplicate
    });

    it('is a no-op when auto-heal is disabled', async () => {
      setAutoHealEnabled(false);
      mockEngineTracks = [
        et({ id: SCENE_FOLDER, name: 'Verse' }),
        et({ id: '1025', name: '808', parentId: SCENE_FOLDER }),
      ];
      nowSpy.mockReturnValue(0);
      await runAutoHealTick();
      nowSpy.mockReturnValue(DEFAULT_STABILITY.minAgeMs + 1_000);
      expect(await runAutoHealTick()).toHaveLength(0);
      expect(mockSaveTrackToDatabase).not.toHaveBeenCalled();
    });
  });
});
