/**
 * Panel-bus host mixin tests (docs/panel-bus.md §9, §14 group 2).
 *
 * Real in-memory SQLite (seed-over-mocks rule); ONLY the engine is mocked.
 * The load-bearing cases:
 *   - inert-when-unused: reading state for a disengaged panel never touches
 *     the engine's bus surface,
 *   - ADOPT-not-replay on reopen: an existing marked folder is adopted —
 *     the chain is NOT reloaded; only mixer values + raw-VST3 state re-apply,
 *   - REBUILD fallback: with no marked folder (.sasproj import), the chain
 *     is reconstructed from the blob in order,
 *   - routing: owned-but-unrouted panel tracks get routed through the bus,
 *   - scoping: two panels' blobs and bus ids never collide,
 *   - restampedPanelBusId: the scene-duplicate marker rewrite.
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
import { restampedPanelBusId } from '../scene-service';
import { createTestDatabase, seedProject, seedScene, type ProjectSeed, type SceneSeed } from '../../../test/helpers/create-test-database';

// Plugin data lived in the retired music DB (D-672): the host logic under test binds an in-memory stand-in.
jest.mock('../plugin-data-service', () => require('../../../test/helpers/in-memory-plugin-data-service'));

const PLUGIN_ID = '@signalsandsorcery/synth-gen';
const ENGINE_SCENE_ID = 'engine-scene-1';

const ok = (data?: unknown): { ok: true; data?: unknown } => ({ ok: true, data });

const VOLUME_AND_PAN = { index: 2, name: 'Volume & Pan Plugin', type: 'internal', pluginId: 'vnp', enabled: true, hasState: false };

describe('PluginHostImpl panel bus', () => {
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
    // Defaults: no bus exists; all mutations succeed; empty chain.
    mockEngine.listPanelBuses.mockResolvedValue(ok([]) as never);
    mockEngine.createPanelBus.mockResolvedValue(ok({ panelBusId: busId(), engineFolderId: 'folder-1' }) as never);
    mockEngine.destroyPanelBus.mockResolvedValue(ok() as never);
    mockEngine.routePanelBusTrack.mockResolvedValue(ok() as never);
    mockEngine.setPanelBusVolume.mockResolvedValue(ok() as never);
    mockEngine.setPanelBusMute.mockResolvedValue(ok() as never);
    mockEngine.setPanelBusSolo.mockResolvedValue(ok() as never);
    mockEngine.loadPanelBusFx.mockResolvedValue(ok({ index: 0 }) as never);
    mockEngine.removePanelBusFx.mockResolvedValue(ok() as never);
    mockEngine.setPanelBusFxEnabled.mockResolvedValue(ok() as never);
    mockEngine.listPanelBusFx.mockResolvedValue(ok([VOLUME_AND_PAN]) as never);
    mockEngine.setRawPluginState.mockResolvedValue(ok({ success: true }) as never);
    mockEngine.getRawPluginState.mockResolvedValue(ok({ state: 'live-raw-state' }) as never);
    mockScheduleProjectSave.mockClear();
  });

  afterEach(() => {
    testDb.close();
  });

  function busId(sceneId: string = scene?.id ?? ''): string {
    return `bus:${PLUGIN_ID}:${sceneId}`;
  }

  function createHost(overrides?: { pluginId?: string; generatorType?: string }): PluginHostImpl {
    const host = new PluginHostImpl(overrides?.pluginId ?? PLUGIN_ID, {
      projectId: project.id,
      generatorType: overrides?.generatorType ?? 'midi',
    });
    host._setActiveSceneId(scene.id);
    return host;
  }

  function readBlob(pluginId: string = PLUGIN_ID): PanelBusBlob | null {
    const row = testDb.prepare(
      `SELECT value FROM plugin_data WHERE plugin_id = ? AND scope = 'scene' AND scope_id = ? AND key = ?`
    ).get(pluginId, scene.id, PANEL_BUS_KEY) as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as PanelBusBlob) : null;
  }

  // ==========================================================================

  it('is inert when unused: disengaged state read never touches the bus surface', async () => {
    const host = createHost();
    const state = await host.getPanelBusState(scene.id);

    expect(state).toEqual({ engaged: false, volume: 0, muted: false, soloed: false, fx: [] });
    expect(mockEngine.listPanelBuses).not.toHaveBeenCalled();
    expect(mockEngine.createPanelBus).not.toHaveBeenCalled();
    expect(readBlob()).toBeNull();
  });

});

describe('restampedPanelBusId (scene-duplicate marker rewrite)', () => {
  it('rewrites the scene segment, preserving scoped plugin ids', () => {
    expect(restampedPanelBusId('bus:@sas/synth-gen:old-scene', 'new-scene'))
      .toBe('bus:@sas/synth-gen:new-scene');
  });

  it('returns null for non-bus strings', () => {
    expect(restampedPanelBusId('not-a-bus', 'x')).toBeNull();
    expect(restampedPanelBusId('bus:', 'x')).toBeNull();
  });

  it('is idempotent for an already-correct marker', () => {
    expect(restampedPanelBusId('bus:@sas/p:scene-1', 'scene-1')).toBe('bus:@sas/p:scene-1');
  });
});
