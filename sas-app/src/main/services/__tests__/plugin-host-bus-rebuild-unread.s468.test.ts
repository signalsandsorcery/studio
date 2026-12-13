/**
 * S-468 (L5 S0, R2/R12): the panel-bus REBUILD (no bus in the engine: a .sasproj import) used to ignore the
 * setRawState and setFxEnabled replies. A refused state left the default patch on the bus, a refused bypass
 * left the FX audible, and the recipe refresh then saved those over the user's recipe. Harness copied from
 * plugin-host-bus-recipe-capture.test.ts.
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

jest.mock('../plugin-scan-cache', () => ({
  pluginScanCache: {
    getAvailableInstruments: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([]),
    getAvailableFx: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([
      { pluginId: 'comp-id', name: 'GlueComp', manufacturer: 'Test', type: 'vst3', category: 'Effect' },
    ]),
    getFxByPluginId: jest.fn<(id: string) => Promise<unknown>>().mockImplementation(async (id: string) =>
      id === 'comp-id'
        ? { pluginId: 'comp-id', name: 'GlueComp', manufacturer: 'Test', type: 'vst3', category: 'Effect' }
        : undefined
    ),
    isInstrumentAvailable: jest.fn<() => Promise<boolean>>().mockResolvedValue(false),
    getInstrumentByPluginId: jest.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
    getInstrumentByName: jest.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
  },
}));

jest.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: jest.fn().mockReturnValue(false),
  },
}));

import { PluginHostImpl } from '../plugin-host-impl';
import { PANEL_BUS_KEY, type PanelBusBlob } from '../plugin-host-mixins/bus';
import {
  createTestDatabase,
  seedProject,
  seedScene,
  type ProjectSeed,
  type SceneSeed,
} from '../../../test/helpers/create-test-database';

// Plugin data lived in the retired music DB (D-672): the host logic under test binds an in-memory stand-in.
jest.mock('../plugin-data-service', () => require('../../../test/helpers/in-memory-plugin-data-service'));

const PLUGIN_ID = '@signalsandsorcery/synth-gen';
const ENGINE_SCENE_ID = 'engine-scene-1';

const ok = (data?: unknown): { ok: true; data?: unknown } => ({ ok: true, data });

const VOLUME_AND_PAN = { index: 2, name: 'Volume & Pan Plugin', type: 'internal', pluginId: 'vnp', enabled: true, hasState: false };

describe('S-468 R2/R12: panel-bus REBUILD reads setRawState / setFxEnabled', () => {
  let project: ProjectSeed;
  let scene: SceneSeed;
  let live: Array<{ index: number; name: string; type: string; pluginId: string; enabled: boolean; hasState: boolean }>;
  const SAVED: PanelBusBlob = {
    version: 1,
    engaged: true,
    volume: 0,
    muted: false,
    soloed: false,
    fx: [{ pluginId: '4467', name: 'KNOCK', enabled: false, rawState: 'knock:snare-hard' }],
  };

  beforeEach(async () => {
    testDb = await createTestDatabase();
    project = seedProject(testDb, { tempo: 120 });
    scene = seedScene(testDb, project.id, { length_bars: 4 });
    testDb.prepare('UPDATE projects SET active_scene_id = ? WHERE id = ?').run(scene.id, project.id);
    testDb.prepare('UPDATE loop_sections SET engine_item_id = ? WHERE id = ?').run(ENGINE_SCENE_ID, scene.id);
    live = [];

    mockEngine = buildMockEngine();
    mockEngine.transportGetBPM.mockResolvedValue(ok(120) as never);
    mockEngine.getTrackList.mockResolvedValue(ok([]) as never);
    mockEngine.routePanelBusTrack.mockResolvedValue(ok() as never);
    mockEngine.setPanelBusVolume.mockResolvedValue(ok() as never);
    mockEngine.setPanelBusMute.mockResolvedValue(ok() as never);
    mockEngine.setPanelBusSolo.mockResolvedValue(ok() as never);
    // No bus in the engine yet: the .sasproj-import REBUILD path.
    mockEngine.listPanelBuses.mockResolvedValue(ok([]) as never);
    mockEngine.createPanelBus.mockResolvedValue(ok({ engineFolderId: 'folder-new' }) as never);
    mockEngine.loadPanelBusFx.mockImplementation((() => {
      live.push({ index: live.length, name: 'KNOCK', type: 'vst3', pluginId: '9001', enabled: true, hasState: true });
      return Promise.resolve(ok({ index: live.length - 1 }));
    }) as never);
    mockEngine.removePanelBusFx.mockImplementation(((_bus: string, index: number) => {
      live.splice(index, 1);
      return Promise.resolve(ok());
    }) as never);
    mockEngine.listPanelBusFx.mockImplementation((() => Promise.resolve(ok([...live, { ...VOLUME_AND_PAN, index: live.length }]))) as never);
    mockEngine.getRawPluginState.mockResolvedValue(ok({ state: 'knock:DEFAULT' }) as never);
    mockEngine.setRawPluginState.mockResolvedValue(ok({ success: true }) as never);
    mockEngine.setPanelBusFxEnabled.mockResolvedValue(ok() as never);
    testDb
      .prepare(
        `INSERT INTO plugin_data (id, plugin_id, project_id, scope, scope_id, key, value, created_at, updated_at)
         VALUES ('pd-bus', ?, ?, 'scene', ?, ?, ?, datetime('now'), datetime('now'))`
      )
      .run(PLUGIN_ID, project.id, scene.id, PANEL_BUS_KEY, JSON.stringify(SAVED));
  });

  afterEach(() => {
    testDb.close();
  });

  function createHost(): PluginHostImpl {
    const host = new PluginHostImpl(PLUGIN_ID, { projectId: project.id, generatorType: 'midi' });
    host._setActiveSceneId(scene.id);
    return host;
  }

  function stored(): PanelBusBlob {
    const row = testDb
      .prepare(`SELECT value FROM plugin_data WHERE plugin_id = ? AND scope = 'scene' AND scope_id = ? AND key = ?`)
      .get(PLUGIN_ID, scene.id, PANEL_BUS_KEY) as { value: string };
    return JSON.parse(row.value) as PanelBusBlob;
  }

  it('a refused bypass keeps enabled:false in the recipe and takes the audible FX out', async () => {
    mockEngine.setPanelBusFxEnabled.mockResolvedValue({ ok: false, error: 'busy' } as never);

    await createHost().getPanelBusState(scene.id);

    expect(stored().fx).toEqual(SAVED.fx);
    expect(live).toEqual([]);
  });

});
