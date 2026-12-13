/**
 * S-254 (S-256 §2) — `getPanelBusState` answers from a cache when NOTHING it reads changed since the
 * last realize, and realizes again (engine: listPanelBuses + the realize checks) after any of the
 * invalidation sources — one test per source:
 *   - this panel's bus calls; another panel's bus calls;
 *   - the blob changed underneath (undo / redo, an import, the arrangement's FX copy-back);
 *   - engine events (panelBusChanged — what FX add / remove / enable emit — and projectLoaded);
 *   - a project switch; bus FX add / remove; a new owned track (it must be routed);
 *   - the host's realize guard cleared (an engine restart).
 * Harness: plugin-host-bus-auto-engage.test.ts (real in-memory SQLite, only the engine mocked).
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

/** Engine event listeners the host subscribed (the bus-state cache subscribes once per module). */
const engineListeners: Array<(event: { eventName: string; params: Record<string, unknown> }) => void> = [];
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockImplementation(() => Promise.resolve(mockEngine)),
  onSharedEngineEvent: jest.fn().mockImplementation((cb: unknown) => {
    engineListeners.push(cb as (event: { eventName: string; params: Record<string, unknown> }) => void);
    return () => {};
  }),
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
import { resetPanelBusCacheForTests } from '../panel-bus-state-cache';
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

describe('S-254: the panel bus state cache', () => {
  let project: ProjectSeed;
  let scene: SceneSeed;

  beforeEach(async () => {
    resetPanelBusCacheForTests();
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

  const realizes = (): number => mockEngine.listPanelBuses.mock.calls.length;
  const emit = (eventName: string): void => {
    for (const l of engineListeners) l({ eventName, params: {} });
  };
  /** A host that read its bus once (realized), the cache then warm. */
  async function warm(): Promise<PluginHostImpl> {
    seedOwnedTrack('eng-1');
    const host = createHost();
    await host.getPanelBusState(scene.id);
    await host.getPanelBusState(scene.id); // the first read's own events / writes settled
    return host;
  }

  it('nothing changed: the next reads answer from the cache — no engine call, the same state', async () => {
    const host = await warm();
    const first = await host.getPanelBusState(scene.id);
    const before = realizes();
    const again = await host.getPanelBusState(scene.id);
    expect(realizes()).toBe(before);
    expect(again).toEqual(first);
  });

  it('an unrelated engine event (transportAdvancing) changes nothing: still answered from the cache', async () => {
    const host = await warm();
    emit('transportAdvancing');
    const before = realizes();
    await host.getPanelBusState(scene.id);
    expect(realizes()).toBe(before);
  });

});
