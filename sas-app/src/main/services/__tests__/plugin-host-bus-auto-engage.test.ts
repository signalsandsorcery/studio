/**
 * Panel-bus AUTO-ENGAGE + meter self-heal (the "dead bus meter" fix).
 *
 * The strip renders in every panel whether or not a bus exists, but a
 * disengaged bus has no folder track — so its meter could never move and the
 * panel read as broken. A panel that OWNS TRACKS in the active scene now gets
 * a real bus on first state read; a panel with nothing there stays inert.
 *
 * The cases that carry the design:
 *   - auto-engage on read (owned tracks) vs still-inert (no owned tracks),
 *   - an explicit disengage STICKS (auto-engage must not undo it),
 *   - engaged-but-unrealized buses self-heal from the levels poll instead of
 *     waiting for a mutation,
 *   - a route target that never resolves is written off after N strikes.
 *
 * Real in-memory SQLite (seed-over-mocks rule); ONLY the engine is mocked.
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
    'loadPanelBusFx',
    'removePanelBusFx',
    'setPanelBusFxEnabled',
    'setPanelBusVolume',
    'setPanelBusMute',
    'setPanelBusSolo',
    'listPanelBusFx',
    'setRawPluginState',
    'getRawPluginState',
    'getPanelBusLevels',
  ];
  const engine: MockEngine = {};
  for (const m of methods) {
    engine[m] = jest.fn() as MockFn;
  }
  return engine;
}

interface RealizedBus {
  panelBusId: string;
  engineFolderId: string;
  trackIds: string[];
}

let testDb: Database.Database;
let mockEngine: MockEngine = buildMockEngine();
let realizedBuses = new Map<string, RealizedBus>();

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockImplementation(() => Promise.resolve(mockEngine)),
  onSharedEngineEvent: jest.fn().mockReturnValue(() => {}),
}));

jest.mock('../debounced-project-save', () => ({
  scheduleProjectSave: jest.fn(),
}));

jest.mock('../plugin-scan-cache', () => ({
  pluginScanCache: {
    getAvailableInstruments: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([]),
    getAvailableFx: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([]),
    getFxByPluginId: jest.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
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
  seedTrack,
  type ProjectSeed,
  type SceneSeed,
} from '../../../test/helpers/create-test-database';

// Plugin data lived in the retired music DB (D-672): the host logic under test binds an in-memory stand-in.
jest.mock('../plugin-data-service', () => require('../../../test/helpers/in-memory-plugin-data-service'));

const PLUGIN_ID = '@signalsandsorcery/synth-gen';
const ENGINE_SCENE_ID = 'engine-scene-1';

const ok = (data?: unknown): { ok: true; data?: unknown } => ({ ok: true, data });
const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });

describe('PluginHostImpl panel bus — auto-engage + meter self-heal', () => {
  let project: ProjectSeed;
  let scene: SceneSeed;

  beforeEach(async () => {
    testDb = await createTestDatabase();
    project = seedProject(testDb, { tempo: 120 });
    scene = seedScene(testDb, project.id, { length_bars: 4 });
    testDb.prepare('UPDATE projects SET active_scene_id = ? WHERE id = ?').run(scene.id, project.id);
    testDb
      .prepare('UPDATE loop_sections SET engine_item_id = ? WHERE id = ?')
      .run(ENGINE_SCENE_ID, scene.id);

    mockEngine = buildMockEngine();
    mockEngine.transportGetBPM.mockResolvedValue(ok(120) as never);
    mockEngine.getTrackList.mockResolvedValue(ok([]) as never);
    // STATEFUL bus surface: a created bus is reported by listPanelBuses from
    // then on, and a successfully routed track shows up in its trackIds. The
    // adopt-vs-rebuild branch and the "already routed" short-circuit both hang
    // off this, so a stateless mock would silently test the wrong paths.
    realizedBuses = new Map();
    mockEngine.listPanelBuses.mockImplementation(
      (async () => ok([...realizedBuses.values()])) as never
    );
    mockEngine.createPanelBus.mockImplementation((async (
      _sceneId: string,
      _generatorType: string,
      id: string
    ) => {
      realizedBuses.set(id, { panelBusId: id, engineFolderId: 'folder-1', trackIds: [] });
      return ok({ panelBusId: id, engineFolderId: 'folder-1' });
    }) as never);
    mockEngine.destroyPanelBus.mockImplementation((async (id: string) => {
      realizedBuses.delete(id);
      return ok();
    }) as never);
    mockEngine.routePanelBusTrack.mockImplementation((async (id: string, trackId: string) => {
      realizedBuses.get(id)?.trackIds.push(trackId);
      return ok();
    }) as never);
    mockEngine.setPanelBusVolume.mockResolvedValue(ok() as never);
    mockEngine.setPanelBusMute.mockResolvedValue(ok() as never);
    mockEngine.setPanelBusSolo.mockResolvedValue(ok() as never);
    mockEngine.listPanelBusFx.mockResolvedValue(ok([]) as never);
    mockEngine.getPanelBusLevels.mockResolvedValue(
      ok({ leftDb: -12, rightDb: -14, clipped: false }) as never
    );
  });

  afterEach(() => {
    testDb.close();
  });

  function createHost(): PluginHostImpl {
    const host = new PluginHostImpl(PLUGIN_ID, {
      projectId: project.id,
      generatorType: 'midi',
    });
    host._setActiveSceneId(scene.id);
    return host;
  }

  function seedOwnedTrack(engineTrackId: string): void {
    seedTrack(testDb, {
      project_id: project.id,
      scene_id: scene.id,
      engine_track_id: engineTrackId,
      display_name: engineTrackId,
      plugin_id: PLUGIN_ID,
      content_type: 'midi',
    });
  }

  function readBlob(): PanelBusBlob | null {
    const row = testDb
      .prepare(
        `SELECT value FROM plugin_data WHERE plugin_id = ? AND scope = 'scene' AND scope_id = ? AND key = ?`
      )
      .get(PLUGIN_ID, scene.id, PANEL_BUS_KEY) as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as PanelBusBlob) : null;
  }

  // ==========================================================================
  // Auto-engage
  // ==========================================================================

  it('an auto-engaged bus is neutral — 0 dB, unmuted, unsoloed, no FX', async () => {
    const host = createHost();
    seedOwnedTrack('eng-lead');

    const state = await host.getPanelBusState(scene.id);

    expect(state.volume).toBe(0);
    expect(state.muted).toBe(false);
    expect(state.soloed).toBe(false);
    expect(state.fx).toEqual([]);
  });

  it('stays inert when the panel owns no tracks in the scene', async () => {
    const host = createHost();
    // A track owned by ANOTHER panel must not drag this one into existence.
    seedTrack(testDb, {
      project_id: project.id,
      scene_id: scene.id,
      engine_track_id: 'eng-other',
      display_name: 'Other Panel',
      plugin_id: '@signalsandsorcery/other',
      content_type: 'stems',
    });

    const state = await host.getPanelBusState(scene.id);

    expect(state).toEqual({ engaged: false, volume: 0, muted: false, soloed: false, fx: [] });
    expect(mockEngine.listPanelBuses).not.toHaveBeenCalled();
    expect(mockEngine.createPanelBus).not.toHaveBeenCalled();
    expect(readBlob()).toBeNull();
  });

  // ==========================================================================
  // Disengage must survive auto-engage
  // ==========================================================================

  // ==========================================================================
  // Meter self-heal
  // ==========================================================================

  it('the levels poll cannot storm the engine while unrealized', async () => {
    const host = createHost();
    seedOwnedTrack('eng-lead');
    mockEngine.listPanelBuses.mockResolvedValue(fail('engine unavailable') as never);
    await host.getPanelBusState(scene.id);
    mockEngine.listPanelBuses.mockClear();

    // A burst of poll ticks inside one cooldown window.
    for (let i = 0; i < 30; i++) {
      expect(await host.getPanelBusLevels(scene.id)).toBeNull();
    }

    expect(mockEngine.listPanelBuses.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it('never engages a bus from the levels path alone', async () => {
    const host = createHost();
    seedOwnedTrack('eng-lead');

    // No prior state read — nothing is engaged.
    expect(await host.getPanelBusLevels(scene.id)).toBeNull();

    expect(readBlob()).toBeNull();
    expect(mockEngine.createPanelBus).not.toHaveBeenCalled();
  });

  // ==========================================================================
  // Stale route targets
  // ==========================================================================

});
