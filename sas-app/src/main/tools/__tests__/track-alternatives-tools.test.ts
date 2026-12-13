/**
 * track_alternatives tool — agent twin of the SDK 2.66.0 alt-group host
 * methods. Real in-memory SQLite (seed data over mocks); only the engine and
 * project binding are mocked.
 */

import Database from 'better-sqlite3';

const mockEngine = {
  getTrackList: jest.fn(),
  setTrackMute: jest.fn(),
};

let testDb: Database.Database;

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockResolvedValue(mockEngine),
  onSharedEngineEvent: jest.fn().mockReturnValue(() => {}),
}));

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn() },
}));

import { track_alternatives } from '../track-alternatives-tools';
import { projectBindingService } from '../../../music-engine/services/project-binding-service';

const PROJECT = 'proj-alt-tool';

function seedDb(): void {
  testDb = new Database(':memory:');
  testDb.exec(`
    CREATE TABLE tracks (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      scene_id TEXT,
      engine_track_id TEXT,
      display_name TEXT NOT NULL,
      plugin_id TEXT,
      muted INTEGER DEFAULT 0,
      alt_group_id TEXT,
      alt_group_order INTEGER,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE audio_tracks (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, scene_id TEXT, engine_track_id TEXT
    );
    CREATE TABLE sample_tracks (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, scene_id TEXT, engine_track_id TEXT
    );
    CREATE TABLE loop_sections (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      position INTEGER DEFAULT 0,
      scene_type TEXT DEFAULT 'scene'
    );
  `);
}

function seedScene(sceneId: string): void {
  testDb
    .prepare(`INSERT INTO loop_sections (id, project_id, position) VALUES (?, ?, 0)`)
    .run(sceneId, PROJECT);
}

function seedTrack(id: string, name: string, sceneId: string, opts: { muted?: number } = {}): void {
  testDb
    .prepare(
      `INSERT INTO tracks (id, project_id, scene_id, engine_track_id, display_name, plugin_id, muted)
       VALUES (?, ?, ?, ?, ?, '@sas/synth', ?)`
    )
    .run(id, PROJECT, sceneId, `eng-${id}`, name, opts.muted ?? 0);
}

function engineTracksFromDb(): Array<{ id: string; name: string }> {
  const rows = testDb
    .prepare(`SELECT engine_track_id, display_name FROM tracks WHERE project_id = ?`)
    .all(PROJECT) as Array<{ engine_track_id: string; display_name: string }>;
  return rows.map((r) => ({ id: r.engine_track_id, name: r.display_name }));
}

describe('track_alternatives', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    seedDb();
    (projectBindingService.getCurrentProject as jest.Mock).mockReturnValue({ id: PROJECT });
    mockEngine.setTrackMute.mockResolvedValue({ ok: true });
    mockEngine.getTrackList.mockImplementation(async () => ({ ok: true, data: engineTracksFromDb() }));
  });

  it('rejects group with fewer than 2 selectors via remediation', async () => {
    const result = await track_alternatives.handler({ action: 'group', tracks: ['Alpha'] });
    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('unsupported_value');
  });

  // Off a core project a track's row and the groups were the retired music DB's (D-672): every action refuses there, after
  // its selector gate, in the handler's caught envelope, touching no engine. On a core project the tool is core-routed
  // (core-alt-tracks.s639, core-alt-rotation.s733).
  it.each([
    [{ action: 'group', tracks: ['Alpha', 'Bravo'] }, 'track_alternatives: row of '],
    [{ action: 'ungroup', track: 'Alpha' }, 'track_alternatives: row of '],
    [{ action: 'pin', track: 'Alpha' }, 'track_alternatives: row of '],
    [{ action: 'status' }, 'track_alternatives: status'],
  ])('off a core project %p refuses (the retired music DB)', async (params, why) => {
    seedScene('s-off');
    seedTrack('t1', 'Alpha', 's-off');
    seedTrack('t2', 'Bravo', 's-off');
    const result = await track_alternatives.handler(params);
    expect(result).toMatchObject({ success: false, message: 'Alt-group operation failed' });
    expect(result.error).toContain(why);
    expect(mockEngine.setTrackMute).not.toHaveBeenCalled();
  });

  it('fails cleanly with no bound project', async () => {
    (projectBindingService.getCurrentProject as jest.Mock).mockReturnValue(null);
    const result = await track_alternatives.handler({ action: 'status' });
    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('no_project_bound');
  });
});
