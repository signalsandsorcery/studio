/**
 * Regression tests for persistTrackGenerationError (audit APPM-040).
 *
 * Pre-fix bugs:
 *  1. Queried `tracks.guid`, a column that has never existed post-Migration-033
 *     (engine ids live in engine_track_id) — better-sqlite3 threw at prepare()
 *     and the catch swallowed it, so generation errors never persisted and the
 *     TrackInput error icon never appeared.
 *  2. The display_name fallback was not scoped by project_id, so a name shared
 *     across projects could stamp the error onto the wrong project's track.
 *
 * Real in-memory SQLite with migrations + seed data — no DB mocks, per
 * sas-app/CLAUDE.md "Prefer seed data over mocks".
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { v4 as uuidv4 } from 'uuid';
import type Database from 'better-sqlite3';
import { createTestDatabase, seedProject, seedScene, seedTrack } from '../../../test/helpers/create-test-database';

// The module under test resolves these via dynamic import — jest's module
// registry intercepts both. Bound project + database are swapped per test.
let testDb: Database.Database | null = null;
let boundProjectId: string | undefined;

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => (boundProjectId ? { id: boundProjectId } : null),
  },
}));

import { persistTrackGenerationError } from '../tools-mcp';

const SHARED_ENGINE_ID = 'engine-track-42';
const SHARED_NAME = 'Bass';

describe('persistTrackGenerationError (APPM-040)', () => {
  let projectA: string;
  let projectB: string;
  let trackA: string;
  let trackB: string;

  beforeEach(async () => {
    testDb = await createTestDatabase();

    projectA = uuidv4();
    projectB = uuidv4();
    const sceneA = uuidv4();
    const sceneB = uuidv4();
    trackA = uuidv4();
    trackB = uuidv4();

    seedProject(testDb, { id: projectA, name: 'Project A' });
    seedProject(testDb, { id: projectB, name: 'Project B' });
    seedScene(testDb, projectA, { id: sceneA, name: 'Scene A' });
    seedScene(testDb, projectB, { id: sceneB, name: 'Scene B' });

    // Same engine_track_id AND same display_name in both projects — the
    // exact collision the scoping rule exists for.
    seedTrack(testDb, {
      id: trackA,
      project_id: projectA,
      scene_id: sceneA,
      engine_track_id: SHARED_ENGINE_ID,
      display_name: SHARED_NAME,
    });
    seedTrack(testDb, {
      id: trackB,
      project_id: projectB,
      scene_id: sceneB,
      engine_track_id: SHARED_ENGINE_ID,
      display_name: SHARED_NAME,
    });

    boundProjectId = projectA;
  });

  afterEach(() => {
    testDb?.close();
    testDb = null;
    boundProjectId = undefined;
  });

  function errorMessageOf(trackId: string): string | null {
    return (
      testDb!.prepare('SELECT error_message FROM tracks WHERE id = ?').get(trackId) as {
        error_message: string | null;
      }
    ).error_message;
  }

  // The track's row was the retired music DB's (D-672), whose write threw into a warning: nothing is persisted, by
  // engine id or by name, in any project.
  it('persists nothing (the retired music DB), by engine id or by name', async () => {
    await expect(persistTrackGenerationError({ track: SHARED_NAME, trackGuid: SHARED_ENGINE_ID }, 'gen failed')).resolves.toBeUndefined();
    await expect(persistTrackGenerationError({ track: SHARED_NAME }, 'name path failed')).resolves.toBeUndefined();

    expect(errorMessageOf(trackA)).toBeNull();
    expect(errorMessageOf(trackB)).toBeNull();
  });

  it('is a safe no-op when no project is bound', async () => {
    boundProjectId = undefined;

    await expect(
      persistTrackGenerationError({ track: SHARED_NAME, trackGuid: SHARED_ENGINE_ID }, 'unbound')
    ).resolves.toBeUndefined();

    expect(errorMessageOf(trackA)).toBeNull();
    expect(errorMessageOf(trackB)).toBeNull();
  });

  it('warns (does not throw) when the selector matches nothing in the bound project', async () => {
    await expect(
      persistTrackGenerationError({ track: 'NoSuchTrack' }, 'missing')
    ).resolves.toBeUndefined();

    expect(errorMessageOf(trackA)).toBeNull();
  });
});
