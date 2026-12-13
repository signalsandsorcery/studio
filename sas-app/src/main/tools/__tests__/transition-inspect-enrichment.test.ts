/**
 * Inspect-enrichment tests (Phase T): scene_get_all rows carry sceneType /
 * transitionFromSceneId / transitionToSceneId, and sas_inspect_scene attaches
 * the `transition` block (from/to, crossfades, fades, per-family pools with
 * used-once flags) for transition scenes — the agent's "what can I still
 * pair" surface.
 *
 * Real in-memory SQLite with seed data (per sas-app/CLAUDE.md); engine +
 * project-binding + LLM boundaries mocked. Kept separate from
 * inspect-tools.test.ts / scene-operations.test.ts, which use handcrafted DB
 * mocks that would fight the real-DB style here.
 */

import type Database from 'better-sqlite3';

let mockTestDb: Database.Database;

const mockEngine = {
  getSceneList: jest.fn<any>(),
  getSceneInfo: jest.fn<any>(),
  getTrackList: jest.fn<any>(),
};
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn<any>().mockResolvedValue(mockEngine),
  onSharedEngineEvent: jest.fn(() => () => {}),
}));

const mockPBS = {
  getCurrentProject: jest.fn<any>(),
  listScenesInCurrentProject: jest.fn<any>(),
  getSceneMusicalContext: jest.fn<any>(),
  getTrackMidiData: jest.fn<any>(),
};
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: mockPBS,
}));

// The enrichment path never generates — silence the heavy LLM/gateway import
// chain pulled in by the (real) transition-designer-service.
jest.mock('../../services/llm-service', () => ({
  getLLMService: () => ({ isAvailable: () => false, generate: jest.fn() }),
}));
jest.mock('../../services/debounced-project-save', () => ({
  scheduleProjectSave: jest.fn(),
}));
jest.mock('../../services/checkpoint-service', () => ({
  listCheckpoints: jest.fn(() => []),
}));
jest.mock('../../services/prerequisite-graph', () => ({
  gatherCurrentState: jest.fn(async () => ({})),
  getPrerequisiteChain: jest.fn(() => []),
}));

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import {
  createTestDatabase,
  seedProject,
  seedScene,
  seedTrack,
  type ProjectSeed,
  type SceneSeed,
} from '../../../test/helpers/create-test-database';
import { FAMILY_PLUGIN_IDS } from '../../services/transition-designer-service';
import { sas_inspect_scene } from '../inspect-tools';

interface World {
  project: ProjectSeed;
  from: SceneSeed;
  to: SceneSeed;
  transition: SceneSeed;
  fromBassId: string;
  toBassId: string;
  fromLoopId: string;
}

async function setupWorld(): Promise<World> {
  mockTestDb = await createTestDatabase();
  const project = seedProject(mockTestDb, { tempo: 120, active_scene_id: null });

  const from = seedScene(mockTestDb, project.id, {
    name: '11111111-1111-1111-1111-111111111111',
    display_name: 'Verse',
  });
  const to = seedScene(mockTestDb, project.id, {
    name: '22222222-2222-2222-2222-222222222222',
    display_name: 'Drop',
  });
  const transition = seedScene(mockTestDb, project.id, {
    name: '33333333-3333-3333-3333-333333333333',
    display_name: 'Verse → Drop',
  });
  mockTestDb
    .prepare(
      `UPDATE loop_sections SET scene_type = 'transition', transition_from_scene_id = ?, transition_to_scene_id = ? WHERE id = ?`,
    )
    .run(from.id, to.id, transition.id);

  const fromBass = seedTrack(mockTestDb, {
    project_id: project.id,
    scene_id: from.id,
    engine_track_id: 'eng-from-bass',
    display_name: 'Verse Bass',
    role: 'bass',
    plugin_id: FAMILY_PLUGIN_IDS.synth,
    content_type: 'midi',
  });
  const toBass = seedTrack(mockTestDb, {
    project_id: project.id,
    scene_id: to.id,
    engine_track_id: 'eng-to-bass',
    display_name: 'Drop Bass',
    role: 'bass',
    plugin_id: FAMILY_PLUGIN_IDS.synth,
    content_type: 'midi',
  });
  // A loops-family source in the from scene (sample_tracks table).
  const sampleId = 'sample-1';
  mockTestDb
    .prepare(`INSERT INTO samples (id, filename, file_path, md5_hash) VALUES (?, ?, ?, ?)`)
    .run(sampleId, 'break.wav', '/tmp/break.wav', 'md5-1');
  const fromLoopId = 'loop-track-1';
  mockTestDb
    .prepare(
      `INSERT INTO sample_tracks (id, project_id, scene_id, sample_id, engine_track_id, display_name)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(fromLoopId, project.id, from.id, sampleId, 'eng-from-loop', 'Break Loop');

  return { project, from, to, transition, fromBassId: fromBass.id, toBassId: toBass.id, fromLoopId };
}

let currentWorld: World;

beforeEach(async () => {
  jest.clearAllMocks();
  const world = await setupWorld();
  currentWorld = world;

  mockPBS.getCurrentProject.mockReturnValue({
    id: world.project.id,
    name: 'Test Project',
    activeSceneId: world.transition.id,
    tempo: 120,
  });
  mockPBS.listScenesInCurrentProject.mockReturnValue([
    { id: world.from.id, displayName: 'Verse' },
    { id: world.to.id, displayName: 'Drop' },
    { id: world.transition.id, displayName: 'Verse → Drop' },
  ]);
  mockPBS.getSceneMusicalContext.mockResolvedValue({ key: 'C', mode: 'minor', genre: null, chords: null, barsPerChord: null });

  mockEngine.getSceneList.mockResolvedValue({
    ok: true,
    data: [
      { id: 'eng-1', name: world.from.id },
      { id: 'eng-2', name: world.to.id },
      { id: 'eng-3', name: world.transition.id },
    ],
  });
  mockEngine.getSceneInfo.mockResolvedValue({ ok: true, data: { muted: false, solo: false, trackIds: [] } });
  mockEngine.getTrackList.mockResolvedValue({ ok: true, data: [] });
});

describe('sas_inspect_scene transition block', () => {
  it('regular scenes carry NO transition block', async () => {
    const result = await sas_inspect_scene.handler({ sceneId: currentWorld.from.id });
    expect(result.success).toBe(true);
    expect((result.changes as Record<string, unknown>).transition).toBeUndefined();
  });

  // Off a core project the designer surface was the retired music DB's (D-672), whose read was best-effort: a
  // transition scene is inspected without it. On a core project sas_inspect_scene is core-routed (its transition's from/to).
  it('off a core project a transition scene is inspected without the designer block', async () => {
    const result = await sas_inspect_scene.handler({ sceneId: currentWorld.transition.id });
    expect(result.success).toBe(true);
    expect((result.changes as Record<string, unknown>).transition).toBeUndefined();
  });

});

