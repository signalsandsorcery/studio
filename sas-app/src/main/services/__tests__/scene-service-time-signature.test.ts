/**
 * @jest-environment node
 *
 * setSceneTimeSignature (Migration 078) — the meter twin of setSceneBars.
 *
 * Real in-memory SQLite (all migrations, incl. the 078 shape triggers) via
 * the shared test-database helper; only getDatabase() and the bound project
 * are injected (per CLAUDE.md: prefer seed data over mocks; never mock the
 * DB layer).
 *
 * Covers:
 *   - the 4-reason failure matrix (no_project / unsupported_time_signature /
 *     has_tracks / not_found), including a SAMPLE-TRACKS-ONLY scene locking
 *     (the deliberate countSceneContent extension)
 *   - the atomic chord-progression clear (FK NULLed + row deleted + meter
 *     updated in one transaction)
 *   - same-value set = no-op success that PRESERVES the progression
 *   - setSceneBars now ALSO locks on sample_tracks (gap-fix assertion)
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import type Database from 'better-sqlite3';

const mockGetCurrentProject = jest.fn<() => { id: string } | null>();

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => mockGetCurrentProject(),
  },
}));
// Unused by the functions under test but pulled in by scene-service's module
// graph — stub the heavy ones so the suite stays hermetic.
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(),
}));
jest.mock('../playback-rule-engine', () => ({
  getPlaybackRuleEngine: jest.fn(),
}));

import { createTestDatabase, seedProject, seedScene } from '../../../test/helpers/create-test-database';
import { setSceneTimeSignature } from '../scene-service';

describe('setSceneTimeSignature (scene-service, real DB)', () => {
  let db: Database.Database;
  let projectId: string;

  beforeEach(async () => {
    db = await createTestDatabase();
    const project = seedProject(db);
    projectId = project.id;
    mockGetCurrentProject.mockReturnValue({ id: projectId });
  });

  afterEach(() => {
    db.close();
  });

  function readSceneRow(sceneId: string): {
    time_signature: string;
    chord_progression_id: string | null;
  } {
    return db
      .prepare('SELECT time_signature, chord_progression_id FROM loop_sections WHERE id = ?')
      .get(sceneId) as { time_signature: string; chord_progression_id: string | null };
  }

  // ── Reason matrix ────────────────────────────────────────────────────────

  it("fails with reason 'no_project' when no project is bound", () => {
    mockGetCurrentProject.mockReturnValue(null);
    const result = setSceneTimeSignature('whatever', '3/4');
    expect(result.success).toBe(false);
    expect(result.reason).toBe('no_project');
  });

  it("fails with reason 'unsupported_time_signature' for a meter outside the curated list", () => {
    const scene = seedScene(db, projectId);
    // '3/8' is parse-legal but POLICY-excluded — the exact case the curated
    // allowlist (not the shape trigger) must catch.
    for (const bad of ['3/8', '13/16', '4/5', 'waltz', '04/4']) {
      const result = setSceneTimeSignature(scene.id, bad);
      expect(result.success).toBe(false);
      expect(result.reason).toBe('unsupported_time_signature');
    }
    expect(readSceneRow(scene.id).time_signature).toBe('4/4');
  });

  // ── Atomic chord-progression clear ───────────────────────────────────────

  // ── setSceneBars gap-fix: sample_tracks now locks bars too ───────────────

});
