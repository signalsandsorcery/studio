/**
 * @jest-environment node
 *
 * S-391: scoped intent checkpoints on a real SQLite with the frozen v1 schema (applyV1Schema: every legacy migration,
 * the amended 095 included).
 * Capture reads only the scope's rows; restore upserts them back parent-first without firing a cascade; nothing
 * crosses projects; both stores round-trip.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import Database from 'better-sqlite3';
import {
  MemoryIntentCheckpointStore,
  SqliteIntentCheckpointStore,
  captureSceneRow,
  captureSceneSubtree,
  captureTrack,
  commitCheckpoint,
  getIntentCheckpointStore,
  restoreIntentCheckpoint,
  rowCount,
  setIntentCheckpointStore,
  type ScopedCheckpoint,
} from '../intent-checkpoint';
import { applyV1Schema } from '../convert/__tests__/helpers/v1-schema/apply-v1-schema';

let tmpDir: string;
let db: Database.Database;

function seed(d: Database.Database): void {
  d.exec(`
    INSERT INTO projects (id, name, tempo) VALUES ('p1', 'one', 120), ('p2', 'two', 90);
    INSERT INTO chord_progressions (id, project_id, chords) VALUES ('c1', 'p1', '["C:maj","G:maj"]');
    INSERT INTO loop_sections (id, project_id, name, display_name, length_bars, chord_progression_id)
      VALUES ('s1', 'p1', 's1', 'Verse', 4, 'c1'), ('s2', 'p1', 's2', 'Chorus', 8, NULL), ('s9', 'p2', 's9', 'Other', 4, NULL);
    INSERT INTO tracks (id, project_id, scene_id, engine_track_id, display_name, role, midi_data, preset_state)
      VALUES ('t1', 'p1', 's1', '1001', 'Bass', 'bass', '[1,2]', 'PRESET-A'),
             ('t2', 'p1', 's1', '1002', 'Keys', 'keys', '[3]', 'PRESET-B'),
             ('t3', 'p1', 's2', '1003', 'Lead', 'lead', NULL, NULL),
             ('t9', 'p2', 's9', '1001', 'Bass', 'bass', '[9]', NULL);
  `);
}

const one = <T>(sql: string, ...args: unknown[]): T => db.prepare(sql).get(...args) as T;

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 's391-icp-'));
  db = new Database(path.join(tmpDir, 'test.db'));
  db.pragma('foreign_keys = ON');
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  applyV1Schema(db);
  seed(db);
  setIntentCheckpointStore(new MemoryIntentCheckpointStore());
});
afterEach(() => {
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  jest.restoreAllMocks();
});

describe('scoped capture (S-391)', () => {
  it('a track capture holds that one row of that project', () => {
    const cp = captureTrack(db, 'p1', 't1', '1001');
    expect(cp.scope).toEqual({ kind: 'track', id: 't1', engineId: '1001' });
    expect(cp.groups).toHaveLength(1);
    expect(cp.groups[0].rows.map((r) => r.id)).toEqual(['t1']);
    expect(captureTrack(db, 'p2', 't1').groups[0].rows).toEqual([]); // t1 is not p2's
  });

  it('a scene subtree holds its chord progression, its row and only its tracks', () => {
    const cp = captureSceneSubtree(db, 'p1', 's1');
    expect(cp.groups.map((g) => [g.table, g.rows.map((r) => r.id)])).toEqual([
      ['chord_progressions', ['c1']],
      ['loop_sections', ['s1']],
      ['tracks', ['t1', 't2']],
    ]);
    expect(rowCount(cp)).toBe(4);
  });

  it('a scene-row capture holds the row and its chord progression, no tracks', () => {
    expect(captureSceneRow(db, 'p1', 's1').groups.map((g) => g.table)).toEqual(['chord_progressions', 'loop_sections']);
    expect(captureSceneRow(db, 'p1', 's2').groups[0].rows).toEqual([]);
  });
});

describe('restore (S-391)', () => {
  it('rewritten MIDI and preset come back on the one track; the other tracks are untouched', () => {
    const cp = captureTrack(db, 'p1', 't1');
    const id = commitCheckpoint(cp, 'int_1');
    db.prepare(`UPDATE tracks SET midi_data = '[]', preset_state = 'PRESET-Z' WHERE id = 't1' AND project_id = 'p1'`).run();
    db.prepare(`UPDATE tracks SET midi_data = '[7]' WHERE id = 't2' AND project_id = 'p1'`).run();
    const stored = getIntentCheckpointStore().get(id) as ScopedCheckpoint;
    expect(restoreIntentCheckpoint(db, stored)).toEqual({ rows: 1 });
    expect(one<{ midi_data: string; preset_state: string }>(`SELECT midi_data, preset_state FROM tracks WHERE id = 't1' AND project_id = 'p1'`)).toEqual({ midi_data: '[1,2]', preset_state: 'PRESET-A' });
    expect(one<{ midi_data: string }>(`SELECT midi_data FROM tracks WHERE id = 't2' AND project_id = 'p1'`).midi_data).toBe('[7]');
  });

  it('a deleted track is re-inserted verbatim', () => {
    const before = one<Record<string, unknown>>(`SELECT * FROM tracks WHERE id = 't2' AND project_id = 'p1'`);
    const id = commitCheckpoint(captureTrack(db, 'p1', 't2'), 'int_2');
    db.prepare(`DELETE FROM tracks WHERE id = 't2' AND project_id = 'p1'`).run();
    restoreIntentCheckpoint(db, getIntentCheckpointStore().get(id) as ScopedCheckpoint);
    expect(one<Record<string, unknown>>(`SELECT * FROM tracks WHERE id = 't2' AND project_id = 'p1'`)).toEqual(before);
  });

  it('a deleted scene comes back with its chord progression and tracks (FKs on, parent first)', () => {
    const id = commitCheckpoint(captureSceneSubtree(db, 'p1', 's1'), 'int_3');
    db.prepare(`DELETE FROM tracks WHERE scene_id = 's1' AND project_id = 'p1'`).run();
    db.prepare(`DELETE FROM loop_sections WHERE id = 's1' AND project_id = 'p1'`).run();
    db.prepare(`DELETE FROM chord_progressions WHERE id = 'c1' AND project_id = 'p1'`).run();
    expect(restoreIntentCheckpoint(db, getIntentCheckpointStore().get(id) as ScopedCheckpoint)).toEqual({ rows: 4 });
    expect(one<{ chord_progression_id: string; display_name: string }>(`SELECT chord_progression_id, display_name FROM loop_sections WHERE id = 's1' AND project_id = 'p1'`)).toEqual({ chord_progression_id: 'c1', display_name: 'Verse' });
    expect((db.prepare(`SELECT id FROM tracks WHERE scene_id = 's1' AND project_id = 'p1' ORDER BY id`).all() as Array<{ id: string }>).map((r) => r.id)).toEqual(['t1', 't2']);
  });

  it('a cleared chord progression and changed bars come back without touching the scene tracks', () => {
    const id = commitCheckpoint(captureSceneRow(db, 'p1', 's1'), 'int_4');
    db.prepare(`UPDATE loop_sections SET chord_progression_id = NULL, length_bars = 8 WHERE id = 's1' AND project_id = 'p1'`).run();
    db.prepare(`DELETE FROM chord_progressions WHERE id = 'c1' AND project_id = 'p1'`).run();
    restoreIntentCheckpoint(db, getIntentCheckpointStore().get(id) as ScopedCheckpoint);
    expect(one<{ length_bars: number; chord_progression_id: string }>(`SELECT length_bars, chord_progression_id FROM loop_sections WHERE id = 's1' AND project_id = 'p1'`)).toEqual({ length_bars: 4, chord_progression_id: 'c1' });
    expect(one<{ n: number }>(`SELECT COUNT(*) AS n FROM tracks WHERE scene_id = 's1' AND project_id = 'p1'`).n).toBe(2);
  });

  it('never writes a row of another project', () => {
    const cp = commitCheckpoint(captureTrack(db, 'p1', 't1'), 'int_5');
    const stored = getIntentCheckpointStore().get(cp) as ScopedCheckpoint;
    const forged: ScopedCheckpoint = { ...stored, groups: [{ table: 'tracks', rows: [{ ...stored.groups[0].rows[0], id: 't9', project_id: 'p2', midi_data: 'X' }] }] };
    expect(restoreIntentCheckpoint(db, forged)).toEqual({ rows: 0 });
    expect(one<{ midi_data: string }>(`SELECT midi_data FROM tracks WHERE id = 't9' AND project_id = 'p2'`).midi_data).toBe('[9]');
  });
});

describe('stores (S-391)', () => {
  it('the SQLite store round-trips a checkpoint; ids are icp_-prefixed', () => {
    expect(SqliteIntentCheckpointStore.tableExists(db)).toBe(true);
    setIntentCheckpointStore(new SqliteIntentCheckpointStore(db));
    const id = commitCheckpoint(captureSceneSubtree(db, 'p1', 's1', '2001'), 'int_6');
    expect(id).toMatch(/^icp_/);
    const back = getIntentCheckpointStore().get(id);
    expect(back).toMatchObject({ id, projectId: 'p1', intentId: 'int_6', scope: { kind: 'scene', id: 's1', engineId: '2001' } });
    expect(back?.groups.map((g) => g.rows.length)).toEqual([1, 1, 2]);
    expect(getIntentCheckpointStore().get('icp_missing')).toBeUndefined();
  });

  it('deleting a project drops its scoped checkpoints', () => {
    const store = new SqliteIntentCheckpointStore(db);
    setIntentCheckpointStore(store);
    const id = commitCheckpoint(captureTrack(db, 'p2', 't9'), 'int_7');
    db.prepare(`DELETE FROM projects WHERE id = 'p2'`).run();
    expect(store.get(id)).toBeUndefined();
  });

  it('the memory store is a bounded ring', () => {
    const mem = new MemoryIntentCheckpointStore();
    const cp = captureTrack(db, 'p1', 't1');
    for (let i = 0; i < 205; i += 1) mem.save({ id: `icp_${i}`, projectId: 'p1', intentId: `i${i}`, scope: cp.scope, groups: cp.groups, createdAt: 'x' });
    expect(mem.get('icp_0')).toBeUndefined();
    expect(mem.get('icp_204')).toBeDefined();
  });
});
