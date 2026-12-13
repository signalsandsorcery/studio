/**
 * S-346 F1: an agent's deck load must never let a deck unload delete a REAL scene.
 *
 * deck_load_scene resolved its scene with findSceneBySelector, whose `sceneId` is the scene's ENGINE id, and handed
 * that to the deck loader, which treats it as the DB id. On loop-b (the tool's default deck) the loader recorded it
 * as the assignment's engine folder — the clone to delete on unload — so the next deck_unload (or the next loop-b
 * load of another scene) called `deck.deleteClone(<the real scene's id>)`, and the engine deletes ANY folder by id.
 * The old unit test mocked the selector with `sceneId: 's1'`, which hid it.
 * D-674: Deck B is retired, so loop-b is refused and the tool's default deck is loop-a; the guard is kept on loop-a.
 *
 * Real migrated SQLite, the real selector, deck_load_scene / deck_unload, loadSceneToDeck and the assignment service;
 * ONLY the engine (a fake whose deleteClonedScene really removes the folder) and side services are faked.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import type Database from 'better-sqlite3';

interface FakeFolder {
  id: string;
  name: string;
  muted: boolean;
  solo: boolean;
  trackIds: string[];
}

let mockTestDb: Database.Database;
let mockProject: { id: string; name: string; tempo: number; activeSceneId: string | null } | null = null;
let folders: FakeFolder[] = [];
let nextFolderId = 2001;

const ok = async (): Promise<{ ok: true; data: { success: true } }> => ({ ok: true, data: { success: true } });
const engine = {
  getSceneList: jest.fn(async () => ({ ok: true, data: folders.map((f) => ({ ...f })) })),
  getSceneInfo: jest.fn(async (id: string) => {
    const f = folders.find((x) => x.id === id) ?? folders.find((x) => x.name === id);
    return f ? { ok: true, data: { ...f } } : { ok: false, error: `Scene not found: ${id}` };
  }),
  // Like DeckManager::deleteClonedScene: removes whatever folder has that id.
  deleteClonedScene: jest.fn(async (id: string) => {
    const before = folders.length;
    folders = folders.filter((f) => f.id !== id);
    return { ok: true, data: { success: folders.length < before } };
  }),
  cloneSceneToDeck: jest.fn(async (sceneRef: string) => {
    const source = folders.find((f) => f.id === sceneRef || f.name === sceneRef);
    const id = String(nextFolderId++);
    folders.push({ id, name: `perf_${source?.name ?? sceneRef}`, muted: false, solo: false, trackIds: [] });
    return { ok: true, data: { success: true, clonedSceneId: id } };
  }),
  deckSetGlobalBPM: jest.fn(ok),
  deckSetLoopBars: jest.fn(ok),
  performanceDeckClearQueue: jest.fn(ok),
  performanceDeckLoadFile: jest.fn(async () => ({ ok: true, data: { success: true, durationSeconds: 8 } })),
  performanceDeckSetBPM: jest.fn(ok),
  performanceDeckSetBarCount: jest.fn(ok),
  performanceDeckSetTimeSignature: jest.fn(ok),
  setSceneMute: jest.fn(ok),
  getTrackList: jest.fn(async () => ({ ok: true, data: [] })),
  transportStop: jest.fn(ok),
};

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => mockProject,
  },
}));
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: () => Promise.resolve(engine),
}));
jest.mock('../../services/playback-rule-engine', () => ({
  getPlaybackRuleEngine: () => ({ stopDeck: async () => ({ success: true }) }),
}));
jest.mock('../../services/render-cache-service', () => ({
  getRenderStatus: async () => ({ status: 'fresh', path: '/tmp/s346-cached.wav' }),
}));
jest.mock('../../services/engine-load-guard', () => ({
  waitForEngineReady: async () => undefined,
}));
jest.mock('../../services/metrics-logger', () => ({
  logMetricsEvent: () => undefined,
}));
jest.mock('../../services/engine-sample-rate', () => ({
  getEngineSampleRate: async () => 48000,
  getCachedEngineSampleRate: () => 48000,
}));
jest.mock('../../ipc-handlers/track-id-cache', () => ({
  registerTrackIdMappingIfNeeded: () => undefined,
}));

import { deck_load_scene, deck_unload } from '../deck-load-tools';
import { createTestDatabase, seedProject, seedScene } from '../../../test/helpers/create-test-database';

describe('S-346 F1: deck loads never record, or delete, a real scene as a deck clone', () => {
  let chorusId: string;
  let verseId: string;
  let projectId: string;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockTestDb = await createTestDatabase();
    const project = seedProject(mockTestDb, { tempo: 120 });
    projectId = project.id;
    chorusId = seedScene(mockTestDb, project.id, { display_name: 'Chorus', length_bars: 8 }).id;
    verseId = seedScene(mockTestDb, project.id, { display_name: 'Verse', length_bars: 4 }).id;
    mockTestDb.prepare('UPDATE loop_sections SET name = id').run();
    mockProject = { id: project.id, name: 'Test Project', tempo: 120, activeSceneId: chorusId };
    // Live engine folders are named by the scene's DB id; their ids are engine itemIDs.
    folders = [
      { id: '1035', name: chorusId, muted: false, solo: false, trackIds: ['t-1'] },
      { id: '1036', name: verseId, muted: false, solo: false, trackIds: ['t-2'] },
    ];
    nextFolderId = 2001;
  });

  afterEach(() => {
    mockTestDb.close();
  });

  function assignmentRows(): Array<{ deck_id: string; source_scene_id: string; engine_folder_id: string | null; status: string }> {
    return mockTestDb
      .prepare('SELECT deck_id, source_scene_id, engine_folder_id, status FROM deck_clip_assignments WHERE project_id = ? ORDER BY created_at')
      .all(projectId) as Array<{ deck_id: string; source_scene_id: string; engine_folder_id: string | null; status: string }>;
  }

  it('D-674: a loop-b load or unload (Deck B, the tool\'s old default) is refused and touches nothing', async () => {
    const loaded = await deck_load_scene.handler({ scene: 'Chorus', deck: 'loop-b' });
    expect(loaded).toMatchObject({ success: false, error: 'DECK_B_RETIRED' });
    const unloaded = await deck_unload.handler({ deck: 'loop-b' });
    expect(unloaded).toMatchObject({ success: false, error: 'DECK_B_RETIRED' });

    expect(assignmentRows()).toEqual([]);
    expect(engine.cloneSceneToDeck).not.toHaveBeenCalled();
    expect(engine.deleteClonedScene).not.toHaveBeenCalled();
    expect(folders.map((f) => f.id)).toEqual(['1035', '1036']);
  });

});
