/**
 * @jest-environment node
 *
 * S-468 R5 (L5 audit §2 row 6): scene duplicate reads the source and the copy's
 * child track ids from scene.info to map old → new engine ids. A failed or
 * shapeless read used to give an EMPTY map: the copies kept the source's
 * sasTrackIds, so a later adoption was ambiguous and that was saved. Now a bad
 * source read aborts BEFORE the engine clones anything, and a bad copy read
 * aborts before any DB row is written.
 */
import Database from 'better-sqlite3';
import { duplicateSceneWithEngine } from '../scene-service';

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { switchActiveScene: jest.fn() },
}));
jest.mock('../../../audio-engine/engine-client', () => ({ getSharedEngine: jest.fn() }));
jest.mock('../engine-id-migration-service', () => ({ updateSceneEngineItemId: jest.fn() }));
jest.mock('../playback-rule-engine', () => ({ getPlaybackRuleEngine: jest.fn() }));

import { getSharedEngine } from '../../../audio-engine/engine-client';

let db: Database.Database;
const engine = {
  getSceneInfo: jest.fn(),
  duplicateScene: jest.fn(),
  deleteScene: jest.fn(),
};

function count(table: string): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

beforeEach(() => {
  jest.clearAllMocks();
  db = new Database(':memory:');
  db.exec(`CREATE TABLE loop_sections (id TEXT PRIMARY KEY, project_id TEXT, name TEXT, display_name TEXT,
            engine_item_id TEXT, chord_progression_id TEXT, position INTEGER);
           INSERT INTO loop_sections VALUES ('db-verse', 'p1', 'db-verse', 'Verse', '1001', NULL, 0);`);
  (getSharedEngine as jest.Mock).mockResolvedValue(engine);
  engine.duplicateScene.mockResolvedValue({ ok: true, data: { sceneId: '2001' } });
});

describe('duplicateSceneWithEngine needs both child lists (S-468 R5)', () => {

  it('a source scene.info without trackIds aborts before the clone', async () => {
    engine.getSceneInfo.mockResolvedValue({ ok: true, data: { id: '1001' } });
    await expect(duplicateSceneWithEngine('db-verse')).rejects.toThrow();
    expect(engine.duplicateScene).not.toHaveBeenCalled();
  });

  it('a copy whose child count differs from the source aborts (the map would be partial)', async () => {
    engine.getSceneInfo
      .mockResolvedValueOnce({ ok: true, data: { trackIds: ['11', '12'] } })
      .mockResolvedValue({ ok: true, data: { trackIds: ['21'] } });
    await expect(duplicateSceneWithEngine('db-verse')).rejects.toThrow();
    expect(count('loop_sections')).toBe(1);
  });
});
