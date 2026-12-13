/**
 * scene:setBars and scene:getBars IPC handler logic.
 *
 * Pattern: extract the body of the handler into a pure function and exercise
 * it against a real in-memory SQLite (the final v1 schema, applyV1Schema) plus a
 * stubbed projectBindingService. Mirrors the way ipc-transition-getById.test
 * does it, and matches the project's seed-data-not-mocks rule.
 */

import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { applyV1Schema } from '../services/convert/__tests__/helpers/v1-schema/apply-v1-schema';

interface BarsResult {
  success: boolean;
  bars?: number;
  chordProgressionCleared?: boolean;
  error?: string;
}

/**
 * Extracted from src/main/ipc.ts — keep this in lock-step with the live
 * handler. If the production handler grows checks, mirror them here so
 * regressions are caught.
 */
function makeHandlers(args: {
  db: Database.Database;
  currentProjectId: string | null;
}) {
  const { db, currentProjectId } = args;

  async function setBars(sceneId: string, bars: number): Promise<BarsResult> {
    if (!currentProjectId) return { success: false, error: 'No active project' };
    if (![2, 4, 8, 16].includes(bars)) {
      return { success: false, error: 'bars must be 2, 4, 8, or 16' };
    }

    const trackCount = db
      .prepare(
        'SELECT COUNT(*) as n FROM tracks WHERE scene_id = ? AND project_id = ?'
      )
      .get(sceneId, currentProjectId) as { n: number };
    const audioCount = db
      .prepare(
        'SELECT COUNT(*) as n FROM audio_tracks WHERE scene_id = ? AND project_id = ?'
      )
      .get(sceneId, currentProjectId) as { n: number };
    if ((trackCount?.n ?? 0) + (audioCount?.n ?? 0) > 0) {
      return {
        success: false,
        error: 'Cannot change bars on a scene that already has tracks',
      };
    }

    const existing = db
      .prepare(
        'SELECT length_bars, chord_progression_id FROM loop_sections WHERE id = ? AND project_id = ?'
      )
      .get(sceneId, currentProjectId) as
      | { length_bars: number; chord_progression_id: string | null }
      | undefined;
    if (!existing) {
      return { success: false, error: 'Scene not found in current project' };
    }

    const txn = db.transaction(() => {
      if (existing.length_bars !== bars && existing.chord_progression_id) {
        // NULL the FK before DELETE — FK constraint refuses otherwise.
        db.prepare(
          'UPDATE loop_sections SET chord_progression_id = NULL WHERE id = ? AND project_id = ?'
        ).run(sceneId, currentProjectId);
        db.prepare(
          'DELETE FROM chord_progressions WHERE id = ? AND project_id = ?'
        ).run(existing.chord_progression_id, currentProjectId);
      }
      return db
        .prepare(
          'UPDATE loop_sections SET length_bars = ? WHERE id = ? AND project_id = ?'
        )
        .run(bars, sceneId, currentProjectId).changes;
    });
    const changes = txn();
    if (changes === 0) {
      return { success: false, error: 'Scene not found in current project' };
    }
    return {
      success: true,
      bars,
      chordProgressionCleared:
        existing.length_bars !== bars && !!existing.chord_progression_id,
    };
  }

  async function getBars(sceneId: string): Promise<BarsResult> {
    if (!currentProjectId) return { success: false, error: 'No active project' };
    const row = db
      .prepare(
        'SELECT length_bars FROM loop_sections WHERE id = ? AND project_id = ?'
      )
      .get(sceneId, currentProjectId) as { length_bars: number } | undefined;
    if (!row) return { success: false, error: 'Scene not found in current project' };
    return { success: true, bars: row.length_bars };
  }

  return { setBars, getBars };
}

describe('scene:setBars / scene:getBars IPC handler logic', () => {
  let db: Database.Database;
  let tempPath: string;

  beforeEach(() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ipc-scene-bars-'));
    tempPath = path.join(dir, 't.db');
    db = new Database(tempPath);
    applyV1Schema(db); // the final v1 schema (the frozen snapshot; was a partial 001..061 chain)

    db.prepare('INSERT INTO projects (id, name) VALUES (?, ?)').run('proj-A', 'A');
    db.prepare('INSERT INTO projects (id, name) VALUES (?, ?)').run('proj-B', 'B');

    // proj-A scenes
    db.prepare(
      `INSERT INTO loop_sections (id, project_id, name, length_bars) VALUES (?, ?, ?, ?)`
    ).run('sceneA1', 'proj-A', 'A1', 4);
    db.prepare(
      `INSERT INTO loop_sections (id, project_id, name, length_bars) VALUES (?, ?, ?, ?)`
    ).run('sceneA2', 'proj-A', 'A2', 4);
    // proj-B scene with the same id label as proj-A's first
    db.prepare(
      `INSERT INTO loop_sections (id, project_id, name, length_bars) VALUES (?, ?, ?, ?)`
    ).run('sceneB1', 'proj-B', 'B1', 4);
  });

  afterEach(() => {
    db.close();
    if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
  });

  describe('setBars happy paths', () => {
    it.each([2, 4, 8, 16] as const)('accepts %i', async bars => {
      const { setBars } = makeHandlers({ db, currentProjectId: 'proj-A' });
      const r = await setBars('sceneA1', bars);
      expect(r.success).toBe(true);
      expect(r.bars).toBe(bars);
    });

    it('persists to DB', async () => {
      const { setBars, getBars } = makeHandlers({
        db,
        currentProjectId: 'proj-A',
      });
      await setBars('sceneA1', 8);
      const r = await getBars('sceneA1');
      expect(r.success).toBe(true);
      expect(r.bars).toBe(8);
    });
  });

  describe('setBars rejects invalid input', () => {
    it.each([1, 3, 5, 12, 32, 0, -2])('rejects %i', async bars => {
      const { setBars } = makeHandlers({ db, currentProjectId: 'proj-A' });
      const r = await setBars('sceneA1', bars);
      expect(r.success).toBe(false);
      expect(r.error).toMatch(/bars must be 2, 4, 8, or 16/);
    });

    it('rejects with "No active project" when no project bound', async () => {
      const { setBars } = makeHandlers({ db, currentProjectId: null });
      const r = await setBars('sceneA1', 4);
      expect(r.success).toBe(false);
      expect(r.error).toMatch(/No active project/);
    });

    it('refuses when the scene has tracks', async () => {
      // Seed a track on sceneA1. Tracks table has display_name (NOT NULL),
      // no `name` column; scene_id is added by migration 005.
      db.prepare(
        `INSERT INTO tracks (id, project_id, display_name, scene_id) VALUES (?, ?, ?, ?)`
      ).run('t1', 'proj-A', 't1', 'sceneA1');

      const { setBars } = makeHandlers({ db, currentProjectId: 'proj-A' });
      const r = await setBars('sceneA1', 8);
      expect(r.success).toBe(false);
      expect(r.error).toMatch(/already has tracks/);

      // length_bars unchanged
      const row = db
        .prepare('SELECT length_bars FROM loop_sections WHERE id = ?')
        .get('sceneA1') as { length_bars: number };
      expect(row.length_bars).toBe(4);
    });

    it('refuses when the scene has audio tracks', async () => {
      db.prepare(
        `INSERT INTO audio_tracks (id, project_id, display_name, scene_id) VALUES (?, ?, ?, ?)`
      ).run('at1', 'proj-A', 'at1', 'sceneA1');

      const { setBars } = makeHandlers({ db, currentProjectId: 'proj-A' });
      const r = await setBars('sceneA1', 8);
      expect(r.success).toBe(false);
      expect(r.error).toMatch(/already has tracks/);
    });
  });

  describe('setBars project scoping', () => {
    it('cannot update a scene from a different project', async () => {
      const { setBars } = makeHandlers({ db, currentProjectId: 'proj-A' });
      const r = await setBars('sceneB1', 8); // sceneB1 belongs to proj-B
      expect(r.success).toBe(false);
      expect(r.error).toMatch(/not found in current project/);

      // Verify sceneB1 untouched.
      const row = db
        .prepare('SELECT length_bars FROM loop_sections WHERE id = ?')
        .get('sceneB1') as { length_bars: number };
      expect(row.length_bars).toBe(4);
    });
  });

  describe('chord-progression cleanup on bars change', () => {
    function attachCp(sceneId: string, projectId: string): string {
      const cpId = `cp-${sceneId}`;
      db.prepare(
        `INSERT INTO chord_progressions (id, project_id, key_tonic, key_mode, chords, bars_per_chord, locked, seed) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(cpId, projectId, 'C', 'major', '[]', 1, 0, null);
      db.prepare(
        `UPDATE loop_sections SET chord_progression_id = ? WHERE id = ? AND project_id = ?`
      ).run(cpId, sceneId, projectId);
      return cpId;
    }

    it('changing bars from 4 → 8 deletes the existing chord_progression and nulls the FK', async () => {
      const cpId = attachCp('sceneA1', 'proj-A');
      const { setBars } = makeHandlers({ db, currentProjectId: 'proj-A' });
      const r = await setBars('sceneA1', 8);
      expect(r.success).toBe(true);
      expect(r.bars).toBe(8);
      expect(r.chordProgressionCleared).toBe(true);

      const cpRow = db
        .prepare('SELECT id FROM chord_progressions WHERE id = ?')
        .get(cpId);
      expect(cpRow).toBeUndefined();

      const sceneRow = db
        .prepare(
          'SELECT length_bars, chord_progression_id FROM loop_sections WHERE id = ?'
        )
        .get('sceneA1') as {
        length_bars: number;
        chord_progression_id: string | null;
      };
      expect(sceneRow.length_bars).toBe(8);
      expect(sceneRow.chord_progression_id).toBeNull();
    });

    it('setting bars to the SAME value does not delete the chord_progression', async () => {
      const cpId = attachCp('sceneA1', 'proj-A');
      const { setBars } = makeHandlers({ db, currentProjectId: 'proj-A' });
      const r = await setBars('sceneA1', 4); // already 4
      expect(r.success).toBe(true);
      expect(r.chordProgressionCleared).toBe(false);

      const cpRow = db
        .prepare('SELECT id FROM chord_progressions WHERE id = ?')
        .get(cpId);
      expect(cpRow).toBeDefined();
    });

    it('changing bars on a scene with no chord_progression is a no-op for cp', async () => {
      const { setBars } = makeHandlers({ db, currentProjectId: 'proj-A' });
      const r = await setBars('sceneA1', 8); // no cp attached
      expect(r.success).toBe(true);
      expect(r.chordProgressionCleared).toBe(false);
    });

    it('does not touch chord_progressions of other scenes', async () => {
      const cp1 = attachCp('sceneA1', 'proj-A');
      const cp2 = attachCp('sceneA2', 'proj-A');
      const { setBars } = makeHandlers({ db, currentProjectId: 'proj-A' });
      await setBars('sceneA1', 8);

      // sceneA1's cp gone
      expect(
        db.prepare('SELECT id FROM chord_progressions WHERE id = ?').get(cp1)
      ).toBeUndefined();
      // sceneA2's cp untouched
      expect(
        db.prepare('SELECT id FROM chord_progressions WHERE id = ?').get(cp2)
      ).toBeDefined();
    });
  });

  describe('getBars', () => {
    it('returns the current value', async () => {
      const { getBars } = makeHandlers({ db, currentProjectId: 'proj-A' });
      const r = await getBars('sceneA1');
      expect(r.success).toBe(true);
      expect(r.bars).toBe(4);
    });

    it('refuses to read across projects', async () => {
      const { getBars } = makeHandlers({ db, currentProjectId: 'proj-A' });
      const r = await getBars('sceneB1');
      expect(r.success).toBe(false);
      expect(r.error).toMatch(/not found/);
    });

    it('returns "No active project" when no project bound', async () => {
      const { getBars } = makeHandlers({ db, currentProjectId: null });
      const r = await getBars('sceneA1');
      expect(r.success).toBe(false);
      expect(r.error).toMatch(/No active project/);
    });
  });
});
