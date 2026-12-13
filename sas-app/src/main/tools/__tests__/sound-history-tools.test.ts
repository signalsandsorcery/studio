/**
 * Tests for the sound-history tools (dsl_sound_history / _restore / _favorite /
 * dsl_import_sound) and the shuffle→history→restore integration.
 *
 * Per CLAUDE.md these run against a REAL in-memory SQLite DB with seed data —
 * only the audio engine + project-binding service are mocked. That exercises the
 * actual plugin_data round-trips (incl. the drum dual-key write) and the real
 * EntityResolver path through findTrackBySelector / findSceneBySelector.
 */

import Database from 'better-sqlite3';

let testDb: Database.Database;

const mockEngine = {
  getTrackList: jest.fn(),
  getSceneList: jest.fn(),
  setPluginState: jest.fn(),
  loadPlugin: jest.fn(),
  loadBuiltInPlugin: jest.fn(),
  setSamplerSingleSound: jest.fn(),
  setSamplerMultiZone: jest.fn(),
};

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => mockEngine),
}));

const mockGetPluginIndexSafe = jest.fn();
const mockGetInstrumentPluginIndexSafe = jest.fn();
jest.mock('../../../audio-engine/plugin-utils', () => ({
  getPluginIndexSafe: (...args: unknown[]) => mockGetPluginIndexSafe(...args),
  getInstrumentPluginIndexSafe: (...args: unknown[]) => mockGetInstrumentPluginIndexSafe(...args),
}));

const mockProjectBindingService = {
  getCurrentProject: jest.fn(),
};
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: mockProjectBindingService,
}));

jest.mock('../../services/debounced-project-save', () => ({
  scheduleProjectSave: jest.fn(),
}));

const mockGetRandomPreset = jest.fn();
jest.mock('../../../music-engine/services/engine-preset-service', () => ({
  EnginePresetService: jest.fn().mockImplementation(() => ({ getRandomPreset: mockGetRandomPreset })),
}));

const mockBuildPresetCategory = jest.fn();
jest.mock('../../../music-engine/services/note-range-analyzer', () => ({
  buildPresetCategory: (...args: unknown[]) => mockBuildPresetCategory(...args),
}));

import {
  dsl_sound_history,
  dsl_sound_restore,
  dsl_sound_favorite,
  dsl_import_sound,
} from '../sound-history-tools';
import {
  createTestDatabase,
  seedProject,
  seedScene,
  seedTrack,
  type ProjectSeed,
  type SceneSeed,
} from '../../../test/helpers/create-test-database';
import { LegacyDatabaseRetiredError } from '../../../music-engine/legacy-db-retirement';

const SYNTH = '@signalsandsorcery/synth-generator';

let project: ProjectSeed;
let scene: SceneSeed;

function setEngineTracks(tracks: Array<{ id: string; name: string }>): void {
  mockEngine.getTrackList.mockResolvedValue({ ok: true, data: tracks });
}

beforeEach(async () => {
  jest.clearAllMocks();
  testDb = await createTestDatabase();
  project = seedProject(testDb, { tempo: 120 });
  scene = seedScene(testDb, project.id, { length_bars: 4 });
  testDb.prepare('UPDATE projects SET active_scene_id = ? WHERE id = ?').run(scene.id, project.id);

  mockProjectBindingService.getCurrentProject.mockReturnValue({ id: project.id, name: project.name, activeSceneId: scene.id });
  mockGetPluginIndexSafe.mockResolvedValue({ found: true, pluginIndex: 0 });
  // Synth applies now resolve the instrument generically (Surge XT or a
  // third-party VST3 like Diva) instead of hardcoding Surge XT.
  mockGetInstrumentPluginIndexSafe.mockResolvedValue({ found: true, pluginIndex: 0 });
  mockEngine.setPluginState.mockResolvedValue({ ok: true });
  mockEngine.loadPlugin.mockResolvedValue({ ok: true });
  mockEngine.loadBuiltInPlugin.mockResolvedValue({ ok: true, data: { index: 0 } });
  mockEngine.setSamplerSingleSound.mockResolvedValue({ ok: true });
  mockEngine.setSamplerMultiZone.mockResolvedValue({ ok: true });
  mockEngine.getSceneList.mockResolvedValue({ ok: true, data: [{ id: scene.id, name: scene.id, muted: false }] });
  setEngineTracks([{ id: 'eng-bass', name: 'Bass' }]);
});

afterEach(() => {
  testDb.close();
});

/** Seed a generator track in the active scene with a stable engine id. */
function seedGenTrack(over: Partial<{ engine_track_id: string; display_name: string; role: string; plugin_id: string }>): { id: string } {
  return seedTrack(testDb, {
    project_id: project.id,
    scene_id: scene.id,
    engine_track_id: 'eng-bass',
    display_name: 'Bass',
    role: 'bass',
    plugin_id: SYNTH,
    ...over,
  });
}

// A core project takes core/core-sound-history-handlers (core-sound-history-handlers.s657.test.ts). On the legacy
// route each tool resolves its project and tracks, then the track's sound context was its retired music-DB row
// (D-672): it answers that refusal.
describe('the legacy route (no core project)', () => {
  function seedSource(opts: { pluginId: string; presetState?: string | null }): { sceneId: string; trackId: string } {
    const srcScene = seedScene(testDb, project.id, { name: 'verse', display_name: 'Verse', length_bars: 4 });
    const srcTrack = seedTrack(testDb, {
      project_id: project.id,
      scene_id: srcScene.id,
      engine_track_id: 'eng-src',
      display_name: 'Lead',
      role: 'lead',
      plugin_id: opts.pluginId,
    });
    const presetState = opts.presetState === undefined ? JSON.stringify({ pluginState: 'SRC_STATE', synth: { name: 'Acid' } }) : opts.presetState;
    testDb.prepare("UPDATE tracks SET preset_state = ?, binding_status = 'bound' WHERE id = ?").run(presetState, srcTrack.id);
    mockEngine.getSceneList.mockResolvedValue({
      ok: true,
      data: [
        { id: scene.id, name: scene.id, muted: false },
        { id: srcScene.id, name: srcScene.id, muted: false },
      ],
    });
    return { sceneId: srcScene.id, trackId: srcTrack.id };
  }
  it.each([
    ['dsl_sound_history', () => dsl_sound_history.handler({ track: 'Bass' })],
    ['dsl_sound_restore', () => dsl_sound_restore.handler({ track: 'Bass', undo: true })],
    ['dsl_sound_favorite', () => dsl_sound_favorite.handler({ track: 'Bass', index: 0 })],
  ])('%s answers the retired music DB refusal once its gates pass', async (_name, call) => {
    seedGenTrack({});
    await expect(call()).rejects.toBeInstanceOf(LegacyDatabaseRetiredError);
  });

  it('dsl_import_sound answers the retired music DB refusal once its gates pass', async () => {
    seedGenTrack({});
    const src = seedSource({ pluginId: SYNTH });
    await expect(
      dsl_import_sound.handler({ sourceSceneId: src.sceneId, sourceTrack: 'Lead', targetTrack: 'Bass' }),
    ).rejects.toBeInstanceOf(LegacyDatabaseRetiredError);
  });

  it('returns no_project_bound when no project is loaded', async () => {
    mockProjectBindingService.getCurrentProject.mockReturnValue(null);
    const r = await dsl_sound_history.handler({ track: 'Bass' });
    expect(r.success).toBe(false);
    expect(r.remediation?.category).toBe('no_project_bound');
  });
});
