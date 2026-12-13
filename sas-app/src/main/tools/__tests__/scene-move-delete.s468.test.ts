/**
 * S-468 (R5 + R15, L5 audit §2 row 5 and §3 "pre-existing bugs"):
 *  - scene_move_track resolves its selectors, refuses to add when the engine
 *    did not remove the track from its source scene, puts the track back when
 *    the add fails, and records the new scene in the DB (scoped by project_id);
 *  - scene_delete refuses when it cannot learn the scene's child tracks
 *    (a failed or shapeless scene.info), instead of deleting the DB rows and
 *    leaving the children playing as ghost tracks.
 * Real in-memory SQLite; the engine, selector gates and scene-service DB delete are fakes.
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

import { scene_move_track, scene_delete } from '../scene-operations';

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

describe('scene_move_track (S-468 R15)', () => {
  it('resolves the selectors and moves the resolved engine ids', async () => {
    const res = await scene_move_track.handler({ trackId: 'Bass', targetSceneId: 'Chorus' });
    expect(res.success).toBe(true);
    expect(mockFindTrack).toHaveBeenCalledWith('Bass');
    expect(mockFindScene).toHaveBeenCalledWith('Chorus');
    expect(engine.removeTrackFromScene).toHaveBeenCalledWith('eng-bass');
    expect(engine.addTrackToScene).toHaveBeenCalledWith('eng-bass', 'eng-chorus');
  });

  it('returns the selector clarification when a selector does not resolve (no engine call)', async () => {
    const res = await scene_move_track.handler({ trackId: 'Nope', targetSceneId: 'Chorus' });
    expect(res.success).toBe(false);
    expect(res.error).toBe('track_not_found');
    expect(engine.removeTrackFromScene).not.toHaveBeenCalled();
  });

  // Off a core project the track's row was the retired music DB's (D-672), whose read and write threw into "none": the
  // engine moves the track and no row changes. On a core project scene_move_track is core-routed (the document records it).
  it('off a core project the engine moves the track and no row is written (dbUpdated:false)', async () => {
    const res = await scene_move_track.handler({ trackId: 'Bass', targetSceneId: 'Chorus' });
    expect(res.success).toBe(true);
    expect(res.changes).toMatchObject({ dbUpdated: false });
    expect(sceneOf('row-bass')).toBe('db-verse');
    expect(sceneOf('row-bass-p2')).toBe('db-other');
  });

  it('does not add to the target when the remove failed', async () => {
    engine.removeTrackFromScene.mockResolvedValue({ ok: false, error: 'boom' });
    const res = await scene_move_track.handler({ trackId: 'Bass', targetSceneId: 'Chorus' });
    expect(res.success).toBe(false);
    expect(engine.addTrackToScene).not.toHaveBeenCalled();
    expect(sceneOf('row-bass')).toBe('db-verse');
  });

  it('does not add to the target when the engine answered {success:false} to the remove', async () => {
    engine.removeTrackFromScene.mockResolvedValue({ ok: true, data: { success: false } });
    const res = await scene_move_track.handler({ trackId: 'Bass', targetSceneId: 'Chorus' });
    expect(res.success).toBe(false);
    expect(engine.addTrackToScene).not.toHaveBeenCalled();
  });

  // Off a core project the source scene came from the retired music DB (D-672): a failed add says the track is outside
  // any scene, with no restore attempt.
  it('off a core project a failed add reports the track outside any scene (the source is unknown)', async () => {
    engine.addTrackToScene.mockResolvedValueOnce({ ok: true, data: { success: false } });
    const res = await scene_move_track.handler({ trackId: 'Bass', targetSceneId: 'Chorus' });
    expect(res.success).toBe(false);
    expect(engine.addTrackToScene).toHaveBeenCalledTimes(1);
    expect(res.changes).toMatchObject({ restoredToSourceScene: false, sourceSceneId: null });
    expect(res.message).toMatch(/outside any scene/);
  });
});

describe('scene_delete refuses without the child track list (S-468 R5)', () => {
  it('refuses when scene.info fails: nothing deleted in the DB or the engine', async () => {
    engine.getSceneInfo.mockResolvedValue({ ok: false, error: 'busy' });
    const res = await scene_delete.handler({ sceneId: 'Verse' });
    expect(res.success).toBe(false);
    expect(mockDeleteSceneWithEngine).not.toHaveBeenCalled();
    expect(engine.deleteScene).not.toHaveBeenCalled();
    expect(engine.deleteTrack).not.toHaveBeenCalled();
  });

  it('refuses when scene.info answers without a trackIds array', async () => {
    engine.getSceneInfo.mockResolvedValue({ ok: true, data: { id: 'eng-verse', name: 'db-verse' } });
    const res = await scene_delete.handler({ sceneId: 'Verse' });
    expect(res.success).toBe(false);
    expect(mockDeleteSceneWithEngine).not.toHaveBeenCalled();
    expect(engine.deleteScene).not.toHaveBeenCalled();
  });

  it('refuses when trackIds holds non-string ids', async () => {
    engine.getSceneInfo.mockResolvedValue({ ok: true, data: { trackIds: [1025, 1026] } });
    const res = await scene_delete.handler({ sceneId: 'Verse' });
    expect(res.success).toBe(false);
    expect(mockDeleteSceneWithEngine).not.toHaveBeenCalled();
  });

  it('refuses an empty engine list while the DB still has bound tracks in that scene', async () => {
    engine.getSceneInfo.mockResolvedValue({ ok: true, data: { trackIds: [] } });
    const res = await scene_delete.handler({ sceneId: 'Verse' });
    expect(res.success).toBe(false);
    expect(mockDeleteSceneWithEngine).not.toHaveBeenCalled();
    expect(engine.deleteScene).not.toHaveBeenCalled();
  });

  // Off a core project the scene's bound tracks were counted in the retired music DB (D-672), whose read threw into
  // "could not check": an engine-empty scene is refused rather than guessed. On a core project scene_delete is core-routed.
  it('off a core project an engine-empty scene is refused: its tracks could not be checked', async () => {
    engine.getSceneInfo.mockResolvedValue({ ok: true, data: { trackIds: [] } });
    const res = await scene_delete.handler({ sceneId: 'Chorus' });
    expect(res).toMatchObject({ success: false, error: 'scene_tracks_disagree' });
    expect(res.message).toMatch(/Could not check the tracks/);
    expect(mockDeleteSceneWithEngine).not.toHaveBeenCalled();
    expect(engine.deleteScene).not.toHaveBeenCalled();
  });

  it('still deletes the children first when the list is known', async () => {
    engine.getSceneInfo.mockResolvedValue({ ok: true, data: { trackIds: ['eng-bass'] } });
    const res = await scene_delete.handler({ sceneId: 'Verse' });
    expect(res.success).toBe(true);
    expect(engine.deleteTrack).toHaveBeenCalledWith('eng-bass');
  });
});
