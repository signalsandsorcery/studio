/**
 * S-468 (S-462 / doc 12 R15): loop-b deck clone tracks map to the source scene's DB tracks by identity
 * (the source engine track's sasTrackId), scoped to the project, never by display_name across projects.
 */
import { describe, it, expect, afterEach } from '@jest/globals';
import type Database from 'better-sqlite3';

import {
  loadCloneSourceTracks,
  mapCloneTracksToDb,
  engineRefusalText,
} from '../deck-clone-track-map';
import { createTestDatabase, seedProject, seedScene, seedTrack } from '../../../test/helpers/create-test-database';

describe('S-468: loadCloneSourceTracks is project-scoped', () => {
  let db: Database.Database;
  afterEach(() => {
    db.close();
  });

  it('a scene id that repeats in another project never brings that project\'s tracks', async () => {
    db = await createTestDatabase();
    const a = seedProject(db, { name: 'A' });
    const b = seedProject(db, { name: 'B' });
    const scene = seedScene(db, a.id, { display_name: 'Chorus' });
    const mine = seedTrack(db, { project_id: a.id, scene_id: scene.id, display_name: 'Bass', volume: 0.5 });
    // Same scene id, other project (scene ids repeat across projects: CLAUDE.md).
    db.pragma('foreign_keys = OFF');
    const theirs = seedTrack(db, { project_id: b.id, scene_id: scene.id, display_name: 'Bass', volume: 0.9 });
    expect(theirs.scene_id).toBe(mine.scene_id);
    const rows = loadCloneSourceTracks(db, scene.id, a.id);
    expect(rows.map((r) => r.id)).toEqual([mine.id]);
    expect(rows[0].volume).toBe(0.5);
  });
});

describe('S-468: mapCloneTracksToDb', () => {
  const engineTracks = [
    { id: '10', name: 'Bass', sasTrackId: 'db-bass' },
    { id: '11', name: 'Drums', sasTrackId: 'db-drums' },
    { id: '12', name: 'Pad', sasTrackId: 'db-other-project' },
    { id: '20', name: 'perf_Bass' },
    { id: '21', name: 'perf_Drums' },
    { id: '22', name: 'perf_Pad' },
    { id: '30', name: 'Bass', sasTrackId: 'db-bass-elsewhere' }, // another scene's "Bass"
  ];

  it('maps each clone to its source track\'s sasTrackId, only for DB tracks of this scene', () => {
    const m = mapCloneTracksToDb({
      cloneTrackIds: ['20', '21', '22'],
      sourceTrackIds: ['10', '11', '12'],
      engineTracks,
      dbTrackIds: new Set(['db-bass', 'db-drums']),
    });
    expect([...m.entries()]).toEqual([
      ['20', 'db-bass'],
      ['21', 'db-drums'],
    ]);
  });

  it('two source tracks with one name: neither clone is mapped (no first-match-wins)', () => {
    const m = mapCloneTracksToDb({
      cloneTrackIds: ['20', '23'],
      sourceTrackIds: ['10', '13'],
      engineTracks: [
        { id: '10', name: 'Bass', sasTrackId: 'db-bass' },
        { id: '13', name: 'Bass', sasTrackId: 'db-bass-2' },
        { id: '20', name: 'perf_Bass' },
        { id: '23', name: 'perf_Bass' },
      ],
      dbTrackIds: new Set(['db-bass', 'db-bass-2']),
    });
    expect(m.size).toBe(0);
  });

  it('a source without sasTrackId (legacy track) is not mapped', () => {
    const m = mapCloneTracksToDb({
      cloneTrackIds: ['20'],
      sourceTrackIds: ['10'],
      engineTracks: [{ id: '10', name: 'Bass' }, { id: '20', name: 'perf_Bass' }],
      dbTrackIds: new Set(['Bass']),
    });
    expect(m.size).toBe(0);
  });

  it('a long name reported truncated to 64 characters still maps', () => {
    const long = 'L'.repeat(62);
    const m = mapCloneTracksToDb({
      cloneTrackIds: ['20'],
      sourceTrackIds: ['10'],
      engineTracks: [
        { id: '10', name: long, sasTrackId: 'db-long' },
        { id: '20', name: ('perf_' + long).slice(0, 64) },
      ],
      dbTrackIds: new Set(['db-long']),
    });
    expect(m.get('20')).toBe('db-long');
  });
});

describe('S-468 (S-460 #1): engineRefusalText reads what the engine sends', () => {
  it('errorMessage first, then error, then reason', () => {
    expect(engineRefusalText({ success: false, errorMessage: 'Scene not found: x' })).toBe('Scene not found: x');
    expect(engineRefusalText({ success: false, error: 'e' })).toBe('e');
    expect(engineRefusalText({ success: false, reason: 'r' })).toBe('r');
    expect(engineRefusalText({ success: false })).toBeUndefined();
    expect(engineRefusalText(undefined)).toBeUndefined();
  });
});
