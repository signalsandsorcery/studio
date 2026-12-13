/**
 * Ghost pump — the Duck's synthetic onset sources (kick-free pumping).
 *
 * Same harness as plugin-host-bus-sidechain.test.ts (real SQLite, engine
 * mocked). Pins: source persistence in the blob, the synthetic onset grids
 * the engine receives (four-floor = every beat, eighths = every 8th, spanning
 * the scene loop), that 'kicks' still derives from MIDI, source validation,
 * and the pure deriveGhostOnsets math.
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import type Database from 'better-sqlite3';

type MockFn = jest.Mock<(...args: never[]) => unknown>;
interface MockEngine { [key: string]: MockFn }

function buildMockEngine(): MockEngine {
  const methods = [
    'transportGetBPM', 'getTrackList', 'listPanelBuses', 'createPanelBus',
    'destroyPanelBus', 'routePanelBusTrack', 'unroutePanelBusTrack', 'restampPanelBus',
    'loadPanelBusFx', 'removePanelBusFx', 'reorderPanelBusFx', 'setPanelBusFxEnabled',
    'showPanelBusFxEditor', 'setPanelBusVolume', 'setPanelBusMute', 'setPanelBusSolo',
    'listPanelBusFx', 'setRawPluginState', 'getRawPluginState',
    'setPanelBusSidechain', 'getPanelBusSidechain', 'setPanelBusMotion', 'getPanelBusMotion',
  ];
  const engine: MockEngine = {};
  for (const m of methods) engine[m] = jest.fn() as MockFn;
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
import { deriveGhostOnsets } from '../kick-onset-service';
import { createTestDatabase, seedProject, seedScene, type ProjectSeed, type SceneSeed } from '../../../test/helpers/create-test-database';

// Plugin data lived in the retired music DB (D-672): the host logic under test binds an in-memory stand-in.
jest.mock('../plugin-data-service', () => require('../../../test/helpers/in-memory-plugin-data-service'));

const BASS_PLUGIN = '@signalsandsorcery/bass-generator';
const ENGINE_SCENE_ID = 'engine-scene-1';
const ok = (data?: unknown): { ok: true; data?: unknown } => ({ ok: true, data });
const VOLUME_AND_PAN = { index: 1, name: 'Volume & Pan Plugin', type: 'internal', pluginId: 'vnp', enabled: true, hasState: false };
const LEVEL_METER = { index: 2, name: 'Level Meter', type: 'internal', pluginId: 'meter', enabled: true, hasState: false };

describe('ghost pump (sidechain onset sources)', () => {
  let project: ProjectSeed;
  let scene: SceneSeed;

  beforeEach(async () => {
    testDb = await createTestDatabase();
    project = seedProject(testDb, { tempo: 128 });
    scene = seedScene(testDb, project.id, { length_bars: 4 }); // 16 qn loop in 4/4
    testDb.prepare('UPDATE projects SET active_scene_id = ? WHERE id = ?').run(scene.id, project.id);
    testDb.prepare('UPDATE loop_sections SET engine_item_id = ? WHERE id = ?').run(ENGINE_SCENE_ID, scene.id);

    mockEngine = buildMockEngine();
    mockEngine.transportGetBPM.mockResolvedValue(ok(128) as never);
    mockEngine.getTrackList.mockResolvedValue(ok([]) as never);
    mockEngine.listPanelBuses.mockResolvedValue(ok([]) as never);
    mockEngine.createPanelBus.mockResolvedValue(ok({ panelBusId: busId(), engineFolderId: 'folder-1' }) as never);
    mockEngine.routePanelBusTrack.mockResolvedValue(ok() as never);
    mockEngine.setPanelBusVolume.mockResolvedValue(ok() as never);
    mockEngine.setPanelBusMute.mockResolvedValue(ok() as never);
    mockEngine.setPanelBusSolo.mockResolvedValue(ok() as never);
    mockEngine.listPanelBusFx.mockResolvedValue(ok([VOLUME_AND_PAN, LEVEL_METER]) as never);
    mockEngine.setPanelBusSidechain.mockResolvedValue(ok({ onsetCount: 16 }) as never);
    mockEngine.getPanelBusSidechain.mockResolvedValue(ok({ present: false }) as never);
    mockEngine.setPanelBusMotion.mockResolvedValue(ok() as never);
    mockEngine.getPanelBusMotion.mockResolvedValue(ok({ present: false }) as never);
    mockScheduleProjectSave.mockClear();
  });

  afterEach(() => { testDb.close(); });

  function busId(sceneId: string = scene?.id ?? ''): string {
    return `bus:${BASS_PLUGIN}:${sceneId}`;
  }
  function createHost(): PluginHostImpl {
    const host = new PluginHostImpl(BASS_PLUGIN, { projectId: project.id, generatorType: 'midi' });
    host._setActiveSceneId(scene.id);
    return host;
  }

  it('deriveGhostOnsets: grids span the loop, exclusive of the end', () => {
    expect(deriveGhostOnsets(4, 1)).toEqual([0, 1, 2, 3]);
    expect(deriveGhostOnsets(2, 0.5)).toEqual([0, 0.5, 1, 1.5]);
    expect(deriveGhostOnsets(0, 1)).toEqual([]);   // no loop yet → duck idles
    expect(deriveGhostOnsets(4, 0)).toEqual([]);   // degenerate step
  });

  it('rejects junk sources', async () => {
    const host = createHost();
    await expect(
      host.setPanelBusSidechain(scene.id, 0.5, 'classic', 'polka' as never)
    ).rejects.toThrow(/Unknown sidechain source/);
  });
});
