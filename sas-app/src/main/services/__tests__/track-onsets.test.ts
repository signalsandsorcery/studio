/**
 * deriveTrackOnsets — the animate surface's generalized "listen" derivation
 * (kick-onset-service). New sibling of kick-onset-service.test.ts so the
 * kick-specific coverage stays untouched.
 *
 * Contract: union of note onsets across EXPLICITLY NAMED tracks (by DB id),
 * no role filter, no panel exclusion; scene+project scoped; malformed
 * midi_data skips the track; epsilon dedup; sorted output.
 */

import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import type Database from 'better-sqlite3';
import { deriveTrackOnsets } from '../kick-onset-service';
import {
  createTestDatabase,
  seedProject,
  seedScene,
  seedTrack,
  type ProjectSeed,
  type SceneSeed,
} from '../../../test/helpers/create-test-database';

describe('deriveTrackOnsets', () => {
  let db: Database.Database;
  let project: ProjectSeed;
  let scene: SceneSeed;

  beforeEach(async () => {
    db = await createTestDatabase();
    project = seedProject(db, {});
    scene = seedScene(db, project.id, { length_bars: 4 });
  });

  afterEach(() => {
    db.close();
  });

  let trackCounter = 0;

  function seedMidiTrack(onsets: number[], role = 'pads'): string {
    const track = seedTrack(db, {
      project_id: project.id,
      scene_id: scene.id,
      role,
      display_name: `Track ${++trackCounter}`,
    });
    const notes = onsets.map((startTime) => ({ pitch: 64, startTime, duration: 0.5, velocity: 90 }));
    db.prepare('UPDATE tracks SET midi_data = ? WHERE id = ?').run(JSON.stringify(notes), track.id);
    return track.id;
  }

  it('unions, sorts, and dedups onsets across the named tracks only', () => {
    const a = seedMidiTrack([0, 2, 3]);
    const b = seedMidiTrack([1, 2.0005, 3.5]); // 2.0005 within epsilon of 2
    seedMidiTrack([0.25, 0.75]); // NOT named — must not contribute

    const result = deriveTrackOnsets(db, project.id, scene.id, [a, b]);
    expect(result.onsetsQn).toEqual([0, 1, 2, 3, 3.5]);
    expect(result.kickTrackCount).toBe(2);
  });

  it('no role filter: any role (even non-kick) contributes', () => {
    const lead = seedMidiTrack([0, 4, 8], 'leads');
    const result = deriveTrackOnsets(db, project.id, scene.id, [lead]);
    expect(result.onsetsQn).toEqual([0, 4, 8]);
  });

  it('empty input, unknown ids, and malformed blobs never fail the derivation', () => {
    expect(deriveTrackOnsets(db, project.id, scene.id, [])).toEqual({
      onsetsQn: [],
      onsetVels: [],
      kickTrackCount: 0,
    });
    expect(deriveTrackOnsets(db, project.id, scene.id, ['nope'])).toEqual({
      onsetsQn: [],
      onsetVels: [],
      kickTrackCount: 0,
    });

    const broken = seedMidiTrack([]);
    db.prepare('UPDATE tracks SET midi_data = ? WHERE id = ?').run('{not json', broken);
    const ok = seedMidiTrack([1]);
    const result = deriveTrackOnsets(db, project.id, scene.id, [broken, ok]);
    expect(result.onsetsQn).toEqual([1]);
    expect(result.kickTrackCount).toBe(1);
  });

  it('scene + project scoped: a same-id track in another scene never leaks', () => {
    const otherScene = seedScene(db, project.id, { length_bars: 4 });
    const foreign = seedTrack(db, {
      project_id: project.id,
      scene_id: otherScene.id,
      role: 'pads',
    });
    db.prepare('UPDATE tracks SET midi_data = ? WHERE id = ?').run(
      JSON.stringify([{ pitch: 60, startTime: 0, duration: 1, velocity: 100 }]),
      foreign.id
    );
    const result = deriveTrackOnsets(db, project.id, scene.id, [foreign.id]);
    expect(result.onsetsQn).toEqual([]);
  });

  it('negative and non-finite startTimes are dropped', () => {
    const t = seedMidiTrack([]);
    db.prepare('UPDATE tracks SET midi_data = ? WHERE id = ?').run(
      JSON.stringify([
        { pitch: 60, startTime: -1, duration: 1 },
        { pitch: 60, startTime: Number.NaN, duration: 1 },
        { pitch: 60, startTime: 2, duration: 1 },
      ]),
      t
    );
    const result = deriveTrackOnsets(db, project.id, scene.id, [t]);
    expect(result.onsetsQn).toEqual([2]);
  });
});
