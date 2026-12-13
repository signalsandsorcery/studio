/**
 * Phase 4 — deck auto-sync wiring integration test.
 *
 * The `deck-assignment:load-scene-to-deck` IPC handler now reads
 * `loop_sections.length_bars` and calls `engine.deckSetLoopBars(deckId, bars)`
 * before cloning the scene. This test verifies the SQL contract that the
 * handler depends on: the exact `SELECT length_bars FROM loop_sections WHERE id
 * = ? AND project_id = ?` query (project-scoped per CLAUDE.md), with the right
 * column name, returns the right value for {2, 4, 8, 16}-bar scenes.
 *
 * The IPC handler integration path itself (engine spawning, sample loading,
 * scene cloning) is exercised by manual e2e + the existing scene-load tests;
 * here we focus on the new wire-up — the lookup → `setLoopBars` arg.
 */

import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

import { applyV1Schema } from '../services/convert/__tests__/helpers/v1-schema/apply-v1-schema';

describe('deck-assignment scene-bars lookup (per-scene loopBars sync)', () => {
  let db: Database.Database;
  let tempPath: string;

  beforeEach(() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-sync-test-'));
    tempPath = path.join(dir, 't.db');
    db = new Database(tempPath);
    applyV1Schema(db); // the final v1 schema (the frozen snapshot; was a partial 001..061 chain)

    db.prepare('INSERT INTO projects (id, name) VALUES (?, ?)')
      .run('proj-A', 'A');
    db.prepare('INSERT INTO projects (id, name) VALUES (?, ?)')
      .run('proj-B', 'B');
  });

  afterEach(() => {
    db.close();
    if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
  });

  const insertScene = (sceneId: string, projectId: string, bars: number): void => {
    db.prepare(
      `INSERT INTO loop_sections (id, project_id, name, length_bars) VALUES (?, ?, ?, ?)`
    ).run(sceneId, projectId, sceneId, bars);
  };

  // The handler's exact query — keep these in lock-step with setup-handlers.ts.
  const queryBars = (sceneId: string, projectId: string): number | undefined => {
    const row = db
      .prepare(
        'SELECT length_bars FROM loop_sections WHERE id = ? AND project_id = ?'
      )
      .get(sceneId, projectId) as { length_bars: number } | undefined;
    return row?.length_bars;
  };

  describe.each([2, 4, 8, 16] as const)('scene with bars=%i', bars => {
    it(`returns ${bars} from the project-scoped SELECT`, () => {
      insertScene(`s-${bars}`, 'proj-A', bars);
      expect(queryBars(`s-${bars}`, 'proj-A')).toBe(bars);
    });

    it(`is project-scoped — same scene id under wrong project returns undefined`, () => {
      insertScene(`s-${bars}`, 'proj-A', bars);
      expect(queryBars(`s-${bars}`, 'proj-B')).toBeUndefined();
    });
  });

  it('four scenes in same project can have different bar lengths simultaneously', () => {
    insertScene('verse', 'proj-A', 2);
    insertScene('chorus', 'proj-A', 4);
    insertScene('bridge', 'proj-A', 8);
    insertScene('outro', 'proj-A', 16);
    expect(queryBars('verse', 'proj-A')).toBe(2);
    expect(queryBars('chorus', 'proj-A')).toBe(4);
    expect(queryBars('bridge', 'proj-A')).toBe(8);
    expect(queryBars('outro', 'proj-A')).toBe(16);
  });

  it('refuses inserting a scene with disallowed bar count (defense-in-depth)', () => {
    expect(() => insertScene('bad', 'proj-A', 5)).toThrow(
      /length_bars must be 2, 4, 8, or 16/
    );
  });

  it('returned bar values are exactly what setLoopBars would receive', () => {
    insertScene('verse', 'proj-A', 2);
    insertScene('chorus', 'proj-A', 4);
    insertScene('bridge', 'proj-A', 8);
    insertScene('outro', 'proj-A', 16);

    // Replicate the handler's contract: the value is read here, then passed
    // verbatim to engine.deckSetLoopBars(deckId, bars). If the SELECT returned
    // a string, e.g. "2" instead of 2, the engine would silently NaN this.
    for (const sceneId of ['verse', 'chorus', 'bridge', 'outro']) {
      const v = queryBars(sceneId, 'proj-A');
      expect(typeof v).toBe('number');
      expect([2, 4, 8, 16]).toContain(v);
    }
  });
});
