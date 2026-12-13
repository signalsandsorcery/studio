/**
 * Panel-bus SIDECHAIN host mixin tests (kick→bass ducking).
 *
 * Real in-memory SQLite (seed-over-mocks rule); ONLY the engine is mocked.
 * Load-bearing cases:
 *   - inert read: getPanelBusSidechain never engages the bus or touches the
 *     engine (kick census is a pure DB read),
 *   - set engages + pushes: blob.sidechain persists the two knobs; the engine
 *     push carries onsets freshly derived from the scene's kick MIDI and the
 *     scene loop span,
 *   - refresh re-derives: kick MIDI changed between pushes → new onsets,
 *   - no-op refresh when unconfigured,
 *   - ensure ADOPT pushes once per session (reopen path),
 *   - the Sidechain Ducker chain entry stays hidden from fx lists AND
 *     blob.fx (so the .sasproj REBUILD path never re-loads it as an
 *     external plugin).
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import type Database from 'better-sqlite3';

type MockFn = jest.Mock<(...args: never[]) => unknown>;

interface MockEngine {
  [key: string]: MockFn;
}

function buildMockEngine(): MockEngine {
  const methods = [
    'transportGetBPM',
    'getTrackList',
    'listPanelBuses',
    'createPanelBus',
    'destroyPanelBus',
    'routePanelBusTrack',
    'unroutePanelBusTrack',
    'restampPanelBus',
    'loadPanelBusFx',
    'removePanelBusFx',
    'reorderPanelBusFx',
    'setPanelBusFxEnabled',
    'showPanelBusFxEditor',
    'setPanelBusVolume',
    'setPanelBusMute',
    'setPanelBusSolo',
    'listPanelBusFx',
    'setRawPluginState',
    'getRawPluginState',
    'setPanelBusSidechain',
    'getPanelBusSidechain',
  ];
  const engine: MockEngine = {};
  for (const m of methods) {
    engine[m] = jest.fn() as MockFn;
  }
  return engine;
}

let testDb: Database.Database;
let mockEngine: MockEngine = buildMockEngine();

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockImplementation(() => Promise.resolve(mockEngine)),
  onSharedEngineEvent: jest.fn().mockReturnValue(() => {}),
}));

const mockScheduleProjectSave = jest.fn();
jest.mock('../debounced-project-save', () => ({
  scheduleProjectSave: (...args: unknown[]) => mockScheduleProjectSave(...args),
}));

import { PluginHostImpl } from '../plugin-host-impl';
import {
  createTestDatabase,
  seedProject,
  seedScene,
  seedTrack,
  type ProjectSeed,
  type SceneSeed,
} from '../../../test/helpers/create-test-database';

// Plugin data lived in the retired music DB (D-672): the host logic under test binds an in-memory stand-in.
jest.mock('../plugin-data-service', () => require('../../../test/helpers/in-memory-plugin-data-service'));

const BASS_PLUGIN = '@signalsandsorcery/bass-generator';
const DRUM_PLUGIN = '@signalsandsorcery/drum-generator';
const ENGINE_SCENE_ID = 'engine-scene-1';

const ok = (data?: unknown): { ok: true; data?: unknown } => ({ ok: true, data });

const VOLUME_AND_PAN = { index: 2, name: 'Volume & Pan Plugin', type: 'internal', pluginId: 'vnp', enabled: true, hasState: false };
const LEVEL_METER = { index: 3, name: 'Level Meter', type: 'internal', pluginId: 'meter', enabled: true, hasState: false };

describe('PluginHostImpl panel bus sidechain', () => {
  let project: ProjectSeed;
  let scene: SceneSeed;

  beforeEach(async () => {
    testDb = await createTestDatabase();
    project = seedProject(testDb, { tempo: 120 });
    scene = seedScene(testDb, project.id, { length_bars: 4 });
    testDb.prepare('UPDATE projects SET active_scene_id = ? WHERE id = ?').run(scene.id, project.id);
    testDb.prepare('UPDATE loop_sections SET engine_item_id = ? WHERE id = ?').run(ENGINE_SCENE_ID, scene.id);

    mockEngine = buildMockEngine();
    mockEngine.transportGetBPM.mockResolvedValue(ok(120) as never);
    mockEngine.getTrackList.mockResolvedValue(ok([]) as never);
    mockEngine.listPanelBuses.mockResolvedValue(ok([]) as never);
    mockEngine.createPanelBus.mockResolvedValue(ok({ panelBusId: busId(), engineFolderId: 'folder-1' }) as never);
    mockEngine.routePanelBusTrack.mockResolvedValue(ok() as never);
    mockEngine.setPanelBusVolume.mockResolvedValue(ok() as never);
    mockEngine.setPanelBusMute.mockResolvedValue(ok() as never);
    mockEngine.setPanelBusSolo.mockResolvedValue(ok() as never);
    mockEngine.listPanelBusFx.mockResolvedValue(ok([VOLUME_AND_PAN, LEVEL_METER]) as never);
    mockEngine.setRawPluginState.mockResolvedValue(ok({ success: true }) as never);
    mockEngine.getRawPluginState.mockResolvedValue(ok({ state: 'raw' }) as never);
    mockEngine.setPanelBusSidechain.mockResolvedValue(ok({ onsetCount: 0 }) as never);
    mockEngine.getPanelBusSidechain.mockResolvedValue(ok({ present: false }) as never);
    mockScheduleProjectSave.mockClear();
  });

  afterEach(() => {
    testDb.close();
  });

  function busId(sceneId: string = scene?.id ?? ''): string {
    return `bus:${BASS_PLUGIN}:${sceneId}`;
  }

  function createHost(): PluginHostImpl {
    const host = new PluginHostImpl(BASS_PLUGIN, {
      projectId: project.id,
      generatorType: 'midi',
    });
    host._setActiveSceneId(scene.id);
    return host;
  }

  function seedKick(onsets: number[], role = 'kick'): string {
    const track = seedTrack(testDb, {
      project_id: project.id,
      scene_id: scene.id,
      role,
      plugin_id: DRUM_PLUGIN,
    });
    const notes = onsets.map((startTime) => ({ pitch: 60, startTime, duration: 0.25, velocity: 100 }));
    testDb.prepare('UPDATE tracks SET midi_data = ? WHERE id = ?').run(JSON.stringify(notes), track.id);
    return track.id;
  }

  // ==========================================================================

  it('rejects an unknown duck length', async () => {
    seedKick([0]);
    const host = createHost();
    await expect(
      host.setPanelBusSidechain(scene.id, 0.5, 'classic', 'kicks', '1/3' as never)
    ).rejects.toThrow(/Unknown duck length/);
  });

});
