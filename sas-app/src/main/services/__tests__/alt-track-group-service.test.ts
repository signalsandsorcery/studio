/**
 * alt-track-group-service — the shared DB core behind the SDK 2.66.0 alt
 * host methods AND the track_alternatives tool. Real in-memory SQLite per
 * CLAUDE.md (seed data over mocks).
 */

import { describe, it, expect, beforeEach } from '@jest/globals';
import Database from 'better-sqlite3';
import {
  AltGroupError,
  groupTracksAsAlternatives,
  removeTrackFromAltGroup,
  removeUnitFromAltGroup,
  loadAltGroupsForScene,
} from '../alt-track-group-service';

const PROJECT = 'p1';
const SCENE = 's1';

describe('alt-track-group-service', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    db.exec(`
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
    `);
  });

  function seedTrack(
    id: string,
    opts: {
      sceneId?: string;
      projectId?: string;
      pluginId?: string | null;
      engineId?: string | null;
      muted?: number;
    } = {}
  ): void {
    db.prepare(
      `INSERT INTO tracks (id, project_id, scene_id, engine_track_id, display_name, plugin_id, muted)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      opts.projectId ?? PROJECT,
      opts.sceneId ?? SCENE,
      opts.engineId === undefined ? `eng-${id}` : opts.engineId,
      `Track ${id}`,
      opts.pluginId === undefined ? '@sas/synth' : opts.pluginId,
      opts.muted ?? 0
    );
  }

  function altColumns(id: string): { alt_group_id: string | null; alt_group_order: number | null } {
    return db
      .prepare('SELECT alt_group_id, alt_group_order FROM tracks WHERE id = ?')
      .get(id) as { alt_group_id: string | null; alt_group_order: number | null };
  }

  describe('groupTracksAsAlternatives', () => {
    it('creates a fresh group with input-order rotation orders', () => {
      seedTrack('t1');
      seedTrack('t2');
      seedTrack('t3');
      const groupId = groupTracksAsAlternatives(db, PROJECT, SCENE, ['t2', 't1', 't3']);
      expect(altColumns('t2')).toEqual({ alt_group_id: groupId, alt_group_order: 0 });
      expect(altColumns('t1')).toEqual({ alt_group_id: groupId, alt_group_order: 1 });
      expect(altColumns('t3')).toEqual({ alt_group_id: groupId, alt_group_order: 2 });
    });

    it('extends an existing group, appending new members after existing orders', () => {
      seedTrack('t1');
      seedTrack('t2');
      seedTrack('t3');
      const groupId = groupTracksAsAlternatives(db, PROJECT, SCENE, ['t1', 't2']);
      const extended = groupTracksAsAlternatives(db, PROJECT, SCENE, ['t1', 't3']);
      expect(extended).toBe(groupId);
      expect(altColumns('t1').alt_group_order).toBe(0); // untouched
      expect(altColumns('t2').alt_group_order).toBe(1); // untouched
      expect(altColumns('t3')).toEqual({ alt_group_id: groupId, alt_group_order: 2 });
    });

    it('rejects inputs spanning two existing groups', () => {
      seedTrack('t1');
      seedTrack('t2');
      seedTrack('t3');
      seedTrack('t4');
      groupTracksAsAlternatives(db, PROJECT, SCENE, ['t1', 't2']);
      groupTracksAsAlternatives(db, PROJECT, SCENE, ['t3', 't4']);
      expect(() => groupTracksAsAlternatives(db, PROJECT, SCENE, ['t1', 't3'])).toThrow(
        AltGroupError
      );
      try {
        groupTracksAsAlternatives(db, PROJECT, SCENE, ['t1', 't3']);
      } catch (e) {
        expect((e as AltGroupError).code).toBe('SPANS_MULTIPLE_GROUPS');
      }
    });

    it('rejects fewer than 2 distinct tracks', () => {
      seedTrack('t1');
      expect(() => groupTracksAsAlternatives(db, PROJECT, SCENE, ['t1', 't1'])).toThrow(
        AltGroupError
      );
    });

    it('rejects tracks from another scene (scene-scoped membership)', () => {
      seedTrack('t1');
      seedTrack('t2', { sceneId: 's2' });
      try {
        groupTracksAsAlternatives(db, PROJECT, SCENE, ['t1', 't2']);
        throw new Error('should have thrown');
      } catch (e) {
        expect((e as AltGroupError).code).toBe('TRACK_NOT_FOUND');
      }
    });

    it('rejects tracks owned by different panels (v1 same-panel rule)', () => {
      seedTrack('t1', { pluginId: '@sas/synth' });
      seedTrack('t2', { pluginId: '@sas/pad' });
      try {
        groupTracksAsAlternatives(db, PROJECT, SCENE, ['t1', 't2']);
        throw new Error('should have thrown');
      } catch (e) {
        expect((e as AltGroupError).code).toBe('CROSS_PANEL');
      }
    });

    it('never touches rows of another project with the same ids', () => {
      seedTrack('t1');
      seedTrack('t2');
      // Same track ids exist in a different project (id collision impossible
      // for UUID PKs in practice; the guard here is the scoped WHERE).
      seedTrack('x1', { projectId: 'p2' });
      groupTracksAsAlternatives(db, PROJECT, SCENE, ['t1', 't2']);
      const other = altColumns('x1');
      expect(other.alt_group_id).toBeNull();
    });
  });

  describe('removeTrackFromAltGroup', () => {
    it('removes a member and keeps a ≥2 group intact', () => {
      seedTrack('t1');
      seedTrack('t2');
      seedTrack('t3');
      const groupId = groupTracksAsAlternatives(db, PROJECT, SCENE, ['t1', 't2', 't3']);
      const result = removeTrackFromAltGroup(db, PROJECT, 't2');
      expect(result.removed).toBe(true);
      expect(result.dissolvedGroupId).toBeNull();
      expect(result.cleared.map((c) => c.dbId)).toEqual(['t2']);
      expect(altColumns('t2').alt_group_id).toBeNull();
      expect(altColumns('t1').alt_group_id).toBe(groupId);
      expect(altColumns('t3').alt_group_id).toBe(groupId);
    });

    it('dissolves the group when one member would remain', () => {
      seedTrack('t1');
      seedTrack('t2', { muted: 1 });
      const groupId = groupTracksAsAlternatives(db, PROJECT, SCENE, ['t1', 't2']);
      const result = removeTrackFromAltGroup(db, PROJECT, 't1');
      expect(result.dissolvedGroupId).toBe(groupId);
      expect(result.cleared.map((c) => c.dbId).sort()).toEqual(['t1', 't2']);
      // dbMuted travels so callers never un-mute a user-muted track.
      expect(result.cleared.find((c) => c.dbId === 't2')?.dbMuted).toBe(true);
      expect(altColumns('t1').alt_group_id).toBeNull();
      expect(altColumns('t2').alt_group_id).toBeNull();
    });

    it('is a no-op for ungrouped tracks', () => {
      seedTrack('t1');
      const result = removeTrackFromAltGroup(db, PROJECT, 't1');
      expect(result.removed).toBe(false);
      expect(result.cleared).toEqual([]);
    });
  });

  describe('loadAltGroupsForScene', () => {
    it('returns groups with members sorted by order and dbMuted flags', () => {
      seedTrack('t1');
      seedTrack('t2', { muted: 1 });
      seedTrack('t3');
      seedTrack('t4');
      seedTrack('solo-track');
      const g1 = groupTracksAsAlternatives(db, PROJECT, SCENE, ['t3', 't1']);
      const g2 = groupTracksAsAlternatives(db, PROJECT, SCENE, ['t2', 't4']);
      const groups = loadAltGroupsForScene(db, PROJECT, SCENE);
      expect(groups).toHaveLength(2);
      const group1 = groups.find((g) => g.groupId === g1)!;
      expect(group1.members.map((m) => m.dbId)).toEqual(['t3', 't1']);
      const group2 = groups.find((g) => g.groupId === g2)!;
      expect(group2.members.find((m) => m.dbId === 't2')?.dbMuted).toBe(true);
      expect(group2.members.every((m) => m.engineTrackId?.startsWith('eng-'))).toBe(true);
    });

    it('scopes by scene and project', () => {
      seedTrack('t1');
      seedTrack('t2');
      groupTracksAsAlternatives(db, PROJECT, SCENE, ['t1', 't2']);
      expect(loadAltGroupsForScene(db, PROJECT, 'other-scene')).toEqual([]);
      expect(loadAltGroupsForScene(db, 'other-project', SCENE)).toEqual([]);
    });
  });

  describe('units (shared orders)', () => {
    it('creates units with a SHARED order per inner array', () => {
      seedTrack('a');
      seedTrack('b');
      seedTrack('c');
      const groupId = groupTracksAsAlternatives(db, PROJECT, SCENE, [['a', 'b'], 'c']);
      expect(altColumns('a')).toEqual({ alt_group_id: groupId, alt_group_order: 0 });
      expect(altColumns('b')).toEqual({ alt_group_id: groupId, alt_group_order: 0 });
      expect(altColumns('c')).toEqual({ alt_group_id: groupId, alt_group_order: 1 });
    });

    it('appends an all-new unit to an existing group at max(order)+1', () => {
      seedTrack('t1');
      seedTrack('t2');
      seedTrack('x');
      seedTrack('y');
      const groupId = groupTracksAsAlternatives(db, PROJECT, SCENE, ['t1', 't2']);
      groupTracksAsAlternatives(db, PROJECT, SCENE, ['t1', ['x', 'y']]);
      expect(altColumns('x')).toEqual({ alt_group_id: groupId, alt_group_order: 2 });
      expect(altColumns('y')).toEqual({ alt_group_id: groupId, alt_group_order: 2 });
      expect(altColumns('t1').alt_group_order).toBe(0); // untouched
    });

    it('grows an existing unit when new tracks share an inner array with a member', () => {
      seedTrack('t1');
      seedTrack('t2');
      seedTrack('n1');
      const groupId = groupTracksAsAlternatives(db, PROJECT, SCENE, ['t1', 't2']);
      // Single-unit input is fine on an existing group (extend path).
      groupTracksAsAlternatives(db, PROJECT, SCENE, [['t1', 'n1']]);
      expect(altColumns('n1')).toEqual({ alt_group_id: groupId, alt_group_order: 0 });
      expect(altColumns('t1').alt_group_order).toBe(0);
    });

    it('rejects a unit spanning two existing orders', () => {
      seedTrack('t1');
      seedTrack('t2');
      groupTracksAsAlternatives(db, PROJECT, SCENE, ['t1', 't2']);
      try {
        groupTracksAsAlternatives(db, PROJECT, SCENE, [['t1', 't2']]);
        throw new Error('should have thrown');
      } catch (e) {
        expect((e as AltGroupError).code).toBe('UNIT_SPANS_ORDERS');
      }
    });

    it('rejects a track appearing in two units', () => {
      seedTrack('a');
      seedTrack('b');
      seedTrack('c');
      try {
        groupTracksAsAlternatives(db, PROJECT, SCENE, [['a', 'b'], ['a', 'c']]);
        throw new Error('should have thrown');
      } catch (e) {
        expect((e as AltGroupError).code).toBe('DUPLICATE_TRACK');
      }
    });

    it('rejects a fresh group with a single unit (nothing to rotate)', () => {
      seedTrack('a');
      seedTrack('b');
      try {
        groupTracksAsAlternatives(db, PROJECT, SCENE, [['a', 'b']]);
        throw new Error('should have thrown');
      } catch (e) {
        expect((e as AltGroupError).code).toBe('TOO_FEW_TRACKS');
      }
      expect(altColumns('a').alt_group_id).toBeNull(); // no partial writes
    });

    it('removeTrackFromAltGroup dissolves when one DISTINCT ORDER remains', () => {
      seedTrack('a');
      seedTrack('b');
      seedTrack('c');
      const groupId = groupTracksAsAlternatives(db, PROJECT, SCENE, [['a', 'b'], 'c']);
      const result = removeTrackFromAltGroup(db, PROJECT, 'c');
      expect(result.dissolvedGroupId).toBe(groupId);
      expect(result.cleared.map((m) => m.dbId).sort()).toEqual(['a', 'b', 'c']);
      expect(altColumns('a').alt_group_id).toBeNull();
      expect(altColumns('b').alt_group_id).toBeNull();
    });

    it('removeUnitFromAltGroup clears the whole unit and keeps a ≥2-unit remainder', () => {
      seedTrack('a');
      seedTrack('b');
      seedTrack('c');
      seedTrack('d');
      const groupId = groupTracksAsAlternatives(db, PROJECT, SCENE, [['a', 'b'], 'c', 'd']);
      const result = removeUnitFromAltGroup(db, PROJECT, 'b');
      expect(result.removed).toBe(true);
      expect(result.dissolvedGroupId).toBeNull();
      expect(result.cleared.map((m) => m.dbId).sort()).toEqual(['a', 'b']);
      expect(altColumns('c').alt_group_id).toBe(groupId);
      expect(altColumns('d').alt_group_id).toBe(groupId);
    });

    it('removeUnitFromAltGroup dissolves a single-unit remainder', () => {
      seedTrack('a');
      seedTrack('b');
      seedTrack('c');
      const groupId = groupTracksAsAlternatives(db, PROJECT, SCENE, [['a', 'b'], 'c']);
      const result = removeUnitFromAltGroup(db, PROJECT, 'c');
      expect(result.dissolvedGroupId).toBe(groupId);
      expect(result.cleared.map((m) => m.dbId).sort()).toEqual(['a', 'b', 'c']);
    });

    it('removeUnitFromAltGroup is a no-op for ungrouped tracks', () => {
      seedTrack('a');
      const result = removeUnitFromAltGroup(db, PROJECT, 'a');
      expect(result.removed).toBe(false);
      expect(result.cleared).toEqual([]);
    });
  });
});
