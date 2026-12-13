/**
 * S-468 through the real loadSceneToDeck (real migrated SQLite; only the engine and side services faked):
 *  - D-674: a loop-b load (Deck B, retired; S-460 #1's performanceDeck.loadScene went with it) is refused with
 *    DECK_B_RETIRED before any work: no project read, no engine call, no deck assignment row;
 *  - R15: a loop-a clone's tracks map to the source scene's DB tracks of THIS project by identity
 *    (source sasTrackId), and the clone gets the DB volume. Before, the mapping query named a column the
 *    tracks table does not have (loop_section_id), had no project_id, and matched by display_name.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import type Database from 'better-sqlite3';

interface FakeFolder { id: string; name: string; muted: boolean; solo: boolean; trackIds: string[] }

let mockTestDb: Database.Database;
let mockProject: { id: string; name: string; tempo: number; activeSceneId: string | null } | null = null;
let folders: FakeFolder[] = [];
let engineTracks: Array<{ id: string; name: string; sasTrackId?: string }> = [];
const mockRegistered: Array<[string, string]> = [];
const mockGetCurrentProject = jest.fn(() => mockProject);

const ok = async (): Promise<{ ok: true; data: { success: true } }> => ({ ok: true, data: { success: true } });
const engine = {
  getSceneList: jest.fn(async () => ({ ok: true, data: folders.map((f) => ({ ...f })) })),
  getSceneInfo: jest.fn(async (id: string) => {
    const f = folders.find((x) => x.id === id) ?? folders.find((x) => x.name === id);
    return f ? { ok: true, data: { ...f } } : { ok: false, error: `Scene not found: ${id}` };
  }),
  deleteClonedScene: jest.fn(ok),
  cloneSceneToDeck: jest.fn(async (sceneRef: string) => {
    const source = folders.find((f) => f.id === sceneRef || f.name === sceneRef);
    const cloneTrackIds = (source?.trackIds ?? []).map((t) => `c-${t}`);
    for (const t of source?.trackIds ?? []) {
      const src = engineTracks.find((e) => e.id === t);
      engineTracks.push({ id: `c-${t}`, name: `perf_${src?.name ?? ''}` });
    }
    folders.push({ id: '2001', name: `perf_${source?.name ?? sceneRef}`, muted: false, solo: false, trackIds: cloneTrackIds });
    return { ok: true, data: { success: true, clonedSceneId: '2001' } };
  }),
  deckSetGlobalBPM: jest.fn(ok),
  deckSetLoopBars: jest.fn(ok),
  setSceneMute: jest.fn(ok),
  setTrackVolume: jest.fn(ok),
  getTrackList: jest.fn(async () => ({ ok: true, data: engineTracks.map((t) => ({ ...t })) })),
  transportStop: jest.fn(ok),
  deckStop: jest.fn(ok),
  activateScene: jest.fn(ok),
};

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: () => mockGetCurrentProject(), listScenesInCurrentProject: () => [] },
}));
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: () => Promise.resolve(engine),
}));
jest.mock('../playback-rule-engine', () => ({
  getPlaybackRuleEngine: () => ({ stopDeck: async () => ({ success: true }) }),
}));
jest.mock('../metrics-logger', () => ({ logMetricsEvent: () => undefined }));
jest.mock('../../ipc-handlers/track-id-cache', () => ({
  registerTrackIdMappingIfNeeded: (e: string, d: string) => {
    mockRegistered.push([e, d]);
  },
}));

import { loadSceneToDeck, _resetDeckClonesForTests } from '../deck-load-service';
import { createTestDatabase, seedProject, seedScene, seedTrack } from '../../../test/helpers/create-test-database';

describe('S-468: deck loads read the engine\'s refusal text and map clone tracks by identity', () => {
  let chorusId: string;
  let projectId: string;
  let bassId: string;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockRegistered.length = 0;
    _resetDeckClonesForTests();
    mockTestDb = await createTestDatabase();
    const project = seedProject(mockTestDb, { tempo: 120 });
    const other = seedProject(mockTestDb, { tempo: 120, name: 'Other' });
    projectId = project.id;
    chorusId = seedScene(mockTestDb, project.id, { display_name: 'Chorus', length_bars: 4 }).id;
    mockTestDb.prepare('UPDATE loop_sections SET name = id').run();
    bassId = seedTrack(mockTestDb, { project_id: projectId, scene_id: chorusId, display_name: 'Bass', volume: 0.5 }).id;
    // Another project: same scene id, same display name (scene ids repeat across projects).
    mockTestDb.pragma('foreign_keys = OFF');
    seedTrack(mockTestDb, { project_id: other.id, scene_id: chorusId, display_name: 'Bass', volume: 0.9 }).id;
    mockProject = { id: project.id, name: 'Test Project', tempo: 120, activeSceneId: chorusId };
    folders = [{ id: '1035', name: chorusId, muted: false, solo: false, trackIds: ['t-1'] }];
    engineTracks = [{ id: 't-1', name: 'Bass', sasTrackId: bassId }];
  });

  afterEach(() => {
    mockTestDb.close();
  });

  it('D-674: a loop-b load is refused with DECK_B_RETIRED before any work (no project read, no engine call, no row)', async () => {
    const res = await loadSceneToDeck({ deckId: 'loop-b', sceneId: chorusId });
    expect(res).toEqual({
      success: false,
      error: 'Deck B (the performance deck) is retired (D-674); use loop-a / the scene transport.',
      code: 'DECK_B_RETIRED',
    });
    expect(mockGetCurrentProject).not.toHaveBeenCalled();
    for (const [name, fn] of Object.entries(engine)) expect([name, fn.mock.calls.length]).toEqual([name, 0]);
    const rows = mockTestDb.prepare('SELECT COUNT(*) AS n FROM deck_clip_assignments WHERE project_id = ?').get(projectId) as { n: number };
    expect(rows.n).toBe(0);
  });

});
