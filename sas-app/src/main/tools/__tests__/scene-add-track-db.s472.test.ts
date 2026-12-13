/**
 * S-472 (S-468 leftover): scene_add_track checked only the bridge `ok` (an engine `{success:false}`
 * counted as added) and never wrote the new scene to the DB, so the track's row kept its old scene and a
 * reload put it back. Now a refusal is a failure, and a confirmed add records the scene (scoped by
 * project_id). Harness: the S-468 scene_move_track one (real in-memory SQLite, fake engine and selectors).
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import Database from 'better-sqlite3';

let db: Database.Database;

type R = { ok: boolean; data?: unknown; error?: string; errorCode?: string };
const engine = {
  removeTrackFromScene: jest.fn<(t: string) => Promise<R>>(),
  addTrackToScene: jest.fn<(t: string, s: string) => Promise<R>>(),
  getSceneInfo: jest.fn<(s: string) => Promise<R>>(),
  deleteTrack: jest.fn<(t: string) => Promise<R>>(),
  deleteScene: jest.fn<(s: string) => Promise<R>>(),
};
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: async (): Promise<typeof engine> => engine,
}));

const mockDeleteSceneWithEngine = jest.fn<(id: string) => Promise<{ success: boolean; newActiveSceneId: string | null }>>();
jest.mock('../../services/scene-service', () => ({
  createSceneWithEngine: jest.fn(),
  deleteSceneWithEngine: (id: string) => mockDeleteSceneWithEngine(id),
  duplicateSceneWithEngine: jest.fn(),
  getSceneBars: jest.fn(),
  setSceneBars: jest.fn(),
  getSceneTimeSignature: jest.fn(),
  setSceneTimeSignature: jest.fn(),
  dbSceneIdFromAnyId: (anyId: string, projectId: string): string | null => {
    const row = db
      .prepare('SELECT id FROM loop_sections WHERE (id = ? OR engine_item_id = ?) AND project_id = ?')
      .get(anyId, anyId, projectId) as { id: string } | undefined;
    return row?.id ?? null;
  },
  ALLOWED_SCENE_BARS: [2, 4, 8, 16],
}));
jest.mock('../../ipc-handlers/loop-bars-sync', () => ({
  resyncSceneTimeSignatureToEngine: jest.fn(),
  setSceneLoopRangeAndSync: jest.fn(),
}));
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: () => ({ id: 'p1', name: 'P', activeSceneId: 'db-verse' }) },
}));
jest.mock('../../services/scene-membership', () => ({
  isTrackInSceneSubtree: jest.fn(async () => false),
}));

// Selector gates: names resolve to engine ids (the resolver itself is tested elsewhere).
const TRACKS: Record<string, string> = { Bass: 'eng-bass' };
const SCENES: Record<string, { sceneId: string; sceneName: string }> = {
  Verse: { sceneId: 'eng-verse', sceneName: 'db-verse' },
  Chorus: { sceneId: 'eng-chorus', sceneName: 'db-chorus' },
};
const mockFindTrack = jest.fn(async (sel: string) =>
  TRACKS[sel] ? { ok: true, trackId: TRACKS[sel], trackName: sel } : { ok: false, errorResult: { success: false, action: 'x', message: `no track ${sel}`, error: 'track_not_found' } }
);
const mockFindScene = jest.fn(async (sel: string) =>
  SCENES[sel] ? { ok: true, ...SCENES[sel], displayName: sel } : { ok: false, errorResult: { success: false, action: 'x', message: `no scene ${sel}`, error: 'scene_not_found' } }
);
jest.mock('../lib/prerequisites', () => ({
  requireProject: jest.fn(() => ({ ok: true })),
  requireActiveSceneAsync: jest.fn(async () => ({ ok: true })),
  findTrackBySelector: (sel: string) => mockFindTrack(sel),
  findSceneBySelector: (sel: string) => mockFindScene(sel),
}));

import { scene_add_track } from '../scene-operations';

function seed(): void {
  db = new Database(':memory:');
  db.exec(`
    CREATE TABLE loop_sections (id TEXT PRIMARY KEY, project_id TEXT, engine_item_id TEXT);
    CREATE TABLE tracks (id TEXT PRIMARY KEY, project_id TEXT, scene_id TEXT, engine_track_id TEXT, binding_status TEXT DEFAULT 'bound');
    CREATE TABLE sample_tracks (id TEXT PRIMARY KEY, project_id TEXT, scene_id TEXT, engine_track_id TEXT, binding_status TEXT DEFAULT 'bound');
    CREATE TABLE audio_tracks (id TEXT PRIMARY KEY, project_id TEXT, scene_id TEXT, engine_track_id TEXT, binding_status TEXT DEFAULT 'bound');
  `);
  const ls = db.prepare('INSERT INTO loop_sections VALUES (?, ?, ?)');
  ls.run('db-verse', 'p1', 'eng-verse');
  ls.run('db-chorus', 'p1', 'eng-chorus');
  ls.run('db-other', 'p2', 'eng-verse'); // another project reuses the engine id
  const t = db.prepare('INSERT INTO tracks (id, project_id, scene_id, engine_track_id) VALUES (?, ?, ?, ?)');
  t.run('row-bass', 'p1', 'db-verse', 'eng-bass');
  t.run('row-bass-p2', 'p2', 'db-other', 'eng-bass'); // same engine id, other project
}

function sceneOf(rowId: string): string | null {
  return (db.prepare('SELECT scene_id FROM tracks WHERE id = ?').get(rowId) as { scene_id: string | null }).scene_id;
}

beforeEach(() => {
  jest.clearAllMocks();
  seed();
  engine.removeTrackFromScene.mockResolvedValue({ ok: true, data: { success: true } });
  engine.addTrackToScene.mockResolvedValue({ ok: true, data: { success: true } });
  engine.deleteTrack.mockResolvedValue({ ok: true, data: true });
  engine.deleteScene.mockResolvedValue({ ok: true });
  mockDeleteSceneWithEngine.mockResolvedValue({ success: true, newActiveSceneId: null });
});

describe('scene_add_track (S-472)', () => {
  // Off a core project the track's row was the retired music DB's (D-672), whose read threw into "none": the engine adds
  // the track and no row is written. On a core project scene_add_track is core-routed (the document records it).
  it('off a core project a confirmed add writes no row (dbUpdated:false), in any track table', async () => {
    const res = await scene_add_track.handler({ sceneId: 'Chorus', trackId: 'Bass' });
    expect(res.success).toBe(true);
    expect(engine.addTrackToScene).toHaveBeenCalledWith('eng-bass', 'eng-chorus');
    expect(sceneOf('row-bass')).toBe('db-verse');
    expect(sceneOf('row-bass-p2')).toBe('db-other');
    expect(res.changes).toMatchObject({ dbUpdated: false });
  });

  it('an engine {success:false} is a failure and leaves the DB alone', async () => {
    engine.addTrackToScene.mockResolvedValue({ ok: true, data: { success: false } });
    const res = await scene_add_track.handler({ sceneId: 'Chorus', trackId: 'Bass' });
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/success:false/);
    expect(sceneOf('row-bass')).toBe('db-verse');
  });

  it('a bridge failure is a failure and leaves the DB alone', async () => {
    engine.addTrackToScene.mockResolvedValue({ ok: false, error: 'boom' });
    const res = await scene_add_track.handler({ sceneId: 'Chorus', trackId: 'Bass' });
    expect(res.success).toBe(false);
    expect(res.error).toBe('boom');
    expect(sceneOf('row-bass')).toBe('db-verse');
  });

  it('a track with no DB row is added in the engine and says dbUpdated:false', async () => {
    db.prepare("DELETE FROM tracks WHERE id = 'row-bass'").run();
    const res = await scene_add_track.handler({ sceneId: 'Chorus', trackId: 'Bass' });
    expect(res.success).toBe(true);
    expect(res.changes).toMatchObject({ dbUpdated: false });
  });

});

