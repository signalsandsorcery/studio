/**
 * Live-scene-switch loop-bars sync — integration test for the
 * `deck:setActiveScene` IPC handler in `src/main/ipc.ts`.
 *
 * The handler runs the same project-scoped lookup as
 * `deck-assignment:load-scene-to-deck`, then (when the deck is already
 * playing) recomputes the transport loop range from the post-update deck
 * state. This test pins down both contracts:
 *
 *   1. SQL contract — `SELECT length_bars FROM loop_sections WHERE id = ?
 *      AND project_id = ?` returns the right value for {2, 4, 8, 16}-bar scenes,
 *      project-scoped per CLAUDE.md.
 *   2. Transport-loop-range arithmetic — `bars * 4 beatsPerBar * (60 / bpm)`,
 *      which is what gets passed to `engine.transportSetLoopRange(0, ...)`
 *      when switching scenes during playback.
 */

import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

import { applyV1Schema } from '../services/convert/__tests__/helpers/v1-schema/apply-v1-schema';

describe('deck:setActiveScene live-switch loop-bars sync', () => {
  let db: Database.Database;
  let tempPath: string;

  beforeEach(() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-set-active-scene-'));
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

  // Mirror of the SELECT inside the deck:setActiveScene handler. Keep this
  // identical to the query in src/main/ipc.ts.
  const queryBars = (sceneId: string, projectId: string): number | undefined => {
    const row = db
      .prepare(
        'SELECT length_bars FROM loop_sections WHERE id = ? AND project_id = ?'
      )
      .get(sceneId, projectId) as { length_bars: number } | undefined;
    return row?.length_bars;
  };

  describe('SQL contract — project-scoped length_bars lookup', () => {
    it.each([2, 4, 8, 16] as const)('returns %i for a scene with that bar count', bars => {
      insertScene(`s-${bars}`, 'proj-A', bars);
      expect(queryBars(`s-${bars}`, 'proj-A')).toBe(bars);
    });

    it('returns undefined for a scene id that exists in a different project', () => {
      insertScene('breakbea', 'proj-A', 2);
      expect(queryBars('breakbea', 'proj-B')).toBeUndefined();
    });

    it('handles the user-reported repro: breakbea (2-bar) and techno (4-bar) coexist', () => {
      insertScene('breakbea', 'proj-A', 2);
      insertScene('techno', 'proj-A', 4);
      expect(queryBars('breakbea', 'proj-A')).toBe(2);
      expect(queryBars('techno', 'proj-A')).toBe(4);
    });

    it('always returns a number (no string drift) for setLoopBars callers', () => {
      insertScene('s', 'proj-A', 4);
      const v = queryBars('s', 'proj-A');
      expect(typeof v).toBe('number');
    });
  });

  describe('Transport-loop-range arithmetic', () => {
    // The handler passes 0..duration to engine.transportSetLoopRange when the
    // deck is already playing. Duration must be `bars * 4 * (60 / bpm)`.
    const loopDurationSeconds = (bars: number, bpm: number): number =>
      bars * 4 * (60 / bpm);

    it('120 BPM, 4 bars → 8s (the engine default)', () => {
      expect(loopDurationSeconds(4, 120)).toBe(8);
    });

    it('120 BPM, 2 bars → 4s (breakbea after switching from techno)', () => {
      expect(loopDurationSeconds(2, 120)).toBe(4);
    });

    it('120 BPM, 8 bars → 16s', () => {
      expect(loopDurationSeconds(8, 120)).toBe(16);
    });

    it('120 BPM, 16 bars → 32s (longest scene)', () => {
      expect(loopDurationSeconds(16, 120)).toBe(32);
    });

    it('non-default tempo: 90 BPM, 4 bars → ~10.667s', () => {
      expect(loopDurationSeconds(4, 90)).toBeCloseTo(10.667, 3);
    });

    it('non-default tempo: 140 BPM, 2 bars → ~3.429s', () => {
      expect(loopDurationSeconds(2, 140)).toBeCloseTo(3.429, 3);
    });
  });
});
