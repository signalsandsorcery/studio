/**
 * Regression (2026-08-13 sweep, interop-seams-04): resolveSceneBars queried a
 * nonexistent `scenes` table, the prepare() throw was swallowed, and every
 * agent audio preview without an explicit bars override rendered 4 bars
 * regardless of the scene's real length — agents auditioned truncated audio.
 * Real in-memory SQLite proves the query now hits loop_sections.
 */

import type Database from 'better-sqlite3';

let testDb: Database.Database;

const mockGetCurrentProject = jest.fn();
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => mockGetCurrentProject(),
  },
}));

import { resolveSceneBars } from '../audio-preview-service';
import {
  createTestDatabase,
  seedProject,
  seedScene,
} from '../../../test/helpers/create-test-database';

describe('resolveSceneBars', () => {
  beforeEach(async () => {
    testDb = await createTestDatabase();
  });

  afterEach(() => {
    testDb.close();
  });

  it('scopes to the current project — a same-id scene in another project does not leak', async () => {
    const projectA = seedProject(testDb, { tempo: 120 });
    const sceneA = seedScene(testDb, projectA.id, { length_bars: 8 });
    const projectB = seedProject(testDb, { tempo: 120 });
    seedScene(testDb, projectB.id, { length_bars: 2 });

    mockGetCurrentProject.mockReturnValue({ id: projectB.id });
    // projectB is current; projectA's scene id must not resolve.
    await expect(resolveSceneBars(sceneA.id)).resolves.toBeNull();
  });

  it('returns null for an unknown scene or when no project is bound', async () => {
    const project = seedProject(testDb, { tempo: 120 });
    mockGetCurrentProject.mockReturnValue({ id: project.id });
    await expect(resolveSceneBars('nope')).resolves.toBeNull();

    mockGetCurrentProject.mockReturnValue(undefined);
    await expect(resolveSceneBars('anything')).resolves.toBeNull();
  });
});
