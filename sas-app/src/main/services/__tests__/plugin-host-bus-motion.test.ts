/**
 * Panel-bus MOTION host mixin tests (tempo-locked filter wobble/sweep).
 *
 * Real in-memory SQLite (seed-over-mocks rule); ONLY the engine is mocked.
 * Load-bearing cases:
 *   - inert read: getPanelBusMotion never engages the bus or touches the
 *     engine, and reports musical defaults when unconfigured,
 *   - set engages + pushes: blob.motion persists the knobs; the engine push
 *     carries the FULL config with barQn + loopLengthQn freshly derived from
 *     the scene's bars + meter (never persisted),
 *   - merge semantics: an amount-only update preserves the stored shape,
 *   - validation: enum fields reject, numeric fields clamp, oversized
 *     patterns reject, an empty pattern clears,
 *   - refresh re-derives scene shape (bars change → new loopLengthQn) and is
 *     a strict no-op when unconfigured,
 *   - ensure ADOPT (reopen) re-pushes the motion once per session,
 *   - the Motion Filter chain entry stays hidden from fx lists AND blob.fx
 *     (so the .sasproj REBUILD path never re-loads it as an external plugin).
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
    'setPanelBusMotion',
    'getPanelBusMotion',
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

const BASS_PLUGIN = '@signalsandsorcery/bass-generator';
const ENGINE_SCENE_ID = 'engine-scene-1';

const ok = (data?: unknown): { ok: true; data?: unknown } => ({ ok: true, data });

const VOLUME_AND_PAN = { index: 2, name: 'Volume & Pan Plugin', type: 'internal', pluginId: 'vnp', enabled: true, hasState: false };
const LEVEL_METER = { index: 3, name: 'Level Meter', type: 'internal', pluginId: 'meter', enabled: true, hasState: false };

describe('PluginHostImpl panel bus motion', () => {
  let project: ProjectSeed;
  let scene: SceneSeed;

  beforeEach(async () => {
    testDb = await createTestDatabase();
    project = seedProject(testDb, { tempo: 140 });
    scene = seedScene(testDb, project.id, { length_bars: 4 });
    testDb.prepare('UPDATE projects SET active_scene_id = ? WHERE id = ?').run(scene.id, project.id);
    testDb.prepare('UPDATE loop_sections SET engine_item_id = ? WHERE id = ?').run(ENGINE_SCENE_ID, scene.id);

    mockEngine = buildMockEngine();
    mockEngine.transportGetBPM.mockResolvedValue(ok(140) as never);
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
    mockEngine.setPanelBusMotion.mockResolvedValue(ok() as never);
    mockEngine.getPanelBusMotion.mockResolvedValue(ok({ present: false }) as never);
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

  function readBlob(): PanelBusBlob | null {
    const row = testDb
      .prepare(`SELECT value FROM plugin_data WHERE plugin_id = ? AND scope = 'scene' AND scope_id = ? AND key = ?`)
      .get(BASS_PLUGIN, scene.id, PANEL_BUS_KEY) as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as PanelBusBlob) : null;
  }

  // ==========================================================================

  it('inert read: reports defaults without engaging the bus or touching the engine', async () => {
    const host = createHost();

    const state = await host.getPanelBusMotion(scene.id);

    expect(state).toMatchObject({
      engaged: false,
      amount: 0,
      mode: 'lfo',
      filter: 'lp',
      shape: 'sine',
      rateQn: 0.5,
      patternQn: [],
    });
    expect(readBlob()).toBeNull();
    expect(mockEngine.listPanelBuses).not.toHaveBeenCalled();
    expect(mockEngine.createPanelBus).not.toHaveBeenCalled();
    expect(mockEngine.setPanelBusMotion).not.toHaveBeenCalled();
  });

});
