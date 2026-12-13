/**
 * S-023 (2026-09-26): the panel-bus FX recipe follows the ENGINE, and a
 * doubtful read can no longer poison it.
 *
 * On yapyap the drum bus's KNOCK recipe became "Default Preset" at 12:50 PDT.
 * Since 09-05 bus FX loaded at defaults (the engine wrote standard base64,
 * and the save never flushed folder tracks), and a recipe refresh captured
 * one of them. The next load's adopt REPLAYED that Default over KNOCK. Now:
 *   - adopt never replays;
 *   - the refresh keeps the stored bytes on a failed or cache-served read;
 *   - native-editor sessions re-capture after each save.
 * Harness copied from plugin-host-bus.test.ts.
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
import { __resetPostSaveBlobRefreshesForTesting } from '../post-save-blob-refresh';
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

describe('S-023: panel-bus FX recipe capture never regresses to a doubtful read', () => {
  let project: ProjectSeed;
  let scene: SceneSeed;

  beforeEach(async () => {
    __resetPostSaveBlobRefreshesForTesting();
    testDb = await createTestDatabase();
    project = seedProject(testDb, { tempo: 120 });
    scene = seedScene(testDb, project.id, { length_bars: 4 });
    testDb.prepare('UPDATE projects SET active_scene_id = ? WHERE id = ?').run(scene.id, project.id);
    testDb.prepare('UPDATE loop_sections SET engine_item_id = ? WHERE id = ?').run(ENGINE_SCENE_ID, scene.id);

    mockEngine = buildMockEngine();
    mockEngine.transportGetBPM.mockResolvedValue(ok(120) as never);
    mockEngine.getTrackList.mockResolvedValue(ok([]) as never);
    mockEngine.routePanelBusTrack.mockResolvedValue(ok() as never);
    mockEngine.setPanelBusVolume.mockResolvedValue(ok() as never);
    mockEngine.setPanelBusMute.mockResolvedValue(ok() as never);
    mockEngine.setPanelBusSolo.mockResolvedValue(ok() as never);
    mockEngine.showPanelBusFxEditor.mockResolvedValue(ok() as never);
    mockEngine.setRawPluginState.mockResolvedValue(ok({ success: true }) as never);
    mockEngine.listPanelBuses.mockResolvedValue(
      ok([{ panelBusId: busId(), engineFolderId: 'folder-reopened', generatorType: 'midi', trackIds: [] }]) as never
    );
    mockEngine.listPanelBusFx.mockResolvedValue(
      ok([
        { index: 0, name: 'KNOCK', type: 'vst3', pluginId: '4467', enabled: true, hasState: true },
        VOLUME_AND_PAN,
      ]) as never
    );
    const blob: PanelBusBlob = {
      version: 1,
      engaged: true,
      volume: 0,
      muted: false,
      soloed: false,
      fx: [{ pluginId: '4467', name: 'KNOCK', enabled: true, rawState: 'knock:snare-hard' }],
    };
    testDb
      .prepare(
        `INSERT INTO plugin_data (id, plugin_id, project_id, scope, scope_id, key, value, created_at, updated_at)
         VALUES ('pd-bus', ?, ?, 'scene', ?, ?, ?, datetime('now'), datetime('now'))`
      )
      .run(PLUGIN_ID, project.id, scene.id, PANEL_BUS_KEY, JSON.stringify(blob));
  });

  afterEach(() => {
    testDb.close();
  });

  function busId(sceneId: string = scene?.id ?? ''): string {
    return `bus:${PLUGIN_ID}:${sceneId}`;
  }

  function createHost(): PluginHostImpl {
    const host = new PluginHostImpl(PLUGIN_ID, { projectId: project.id, generatorType: 'midi' });
    host._setActiveSceneId(scene.id);
    return host;
  }

  function storedKnock(): string | undefined {
    const row = testDb
      .prepare(`SELECT value FROM plugin_data WHERE plugin_id = ? AND scope = 'scene' AND scope_id = ? AND key = ?`)
      .get(PLUGIN_ID, scene.id, PANEL_BUS_KEY) as { value: string };
    return (JSON.parse(row.value) as PanelBusBlob).fx[0].rawState;
  }

  it('a failed live read keeps the stored bytes (a later refresh)', async () => {
    const host = createHost();
    mockEngine.getRawPluginState.mockResolvedValue(ok({ state: 'knock:snare-hard' }) as never);
    await host.getPanelBusState(scene.id); // adopt pass
    mockEngine.getRawPluginState.mockResolvedValue({ ok: false, error: 'child busy' } as never);

    await host.getPanelBusState(scene.id);
    expect(storedKnock()).toBe('knock:snare-hard');
  });

  it('an engine-tagged cached read (source != live) is treated as doubt', async () => {
    const host = createHost();
    mockEngine.getRawPluginState.mockResolvedValue(ok({ state: 'knock:snare-hard' }) as never);
    await host.getPanelBusState(scene.id);
    mockEngine.getRawPluginState.mockResolvedValue(ok({ state: 'knock:DEFAULT', source: 'child-cache' }) as never);

    await host.getPanelBusState(scene.id);
    expect(storedKnock()).toBe('knock:snare-hard');
  });

});
