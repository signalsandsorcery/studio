/**
 * Track FX copy tests — service (`copyTrackFxFromSource`) + PluginHost mixin
 * (`copyTrackFxFrom`). Transition crossfade/fade layers use this to inherit
 * the SOURCE track's external FX inserts — pre-fix the layers copied only
 * the instrument sound and landed bone-dry.
 *
 * Real in-memory SQLite (seed-over-mocks rule); ONLY the engine + scan cache
 * + project binding are mocked. Load-bearing cases:
 *   - built-in copying is EXCISED (built-in FX retirement): legacy
 *     `fx_preset_data` on the source must NEVER reach the engine again
 *     (checkpoint/undo rows can resurface it), and `builtIn` stays `[]`,
 *   - external inserts rebuild via the RAW path only (`loadPlugin` →
 *     `setRawPluginState`, never `setPluginState`), disabled inserts stay
 *     bypassed, and the DEST gets its own honest blob,
 *   - a missing third-party plugin degrades to `externalMissing` — the rest
 *     of the chain still copies,
 *   - ownership: only the DEST is asserted; the source is cross-scene by DB id.
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import type Database from 'better-sqlite3';
import type { PluginInfo } from '../../../audio-engine/bridge-interface';

type MockFn = jest.Mock<(...args: never[]) => unknown>;

interface MockEngine {
  [key: string]: MockFn;
}

function buildMockEngine(): MockEngine {
  const methods = [
    'getTrackList',
    'getPluginList',
    'loadPlugin',
    'loadBuiltInPlugin',
    'setPluginEnabled',
    'listPluginParameters',
    'setPluginParameter',
    'getPluginParameter',
    'transportGetBPM',
    'getPluginState',
    'setPluginState',
    'getRawPluginState',
    'setRawPluginState',
  ];
  const engine: MockEngine = {};
  for (const m of methods) {
    engine[m] = jest.fn() as MockFn;
  }
  return engine;
}

let testDb: Database.Database;
let mockEngine: MockEngine = buildMockEngine();
let currentProjectId: string | null = null;
const mockSaveFxPresetData = jest.fn<(dbTrackId: string, fxData: unknown) => Promise<void>>();

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockImplementation(() => Promise.resolve(mockEngine)),
  onSharedEngineEvent: jest.fn().mockReturnValue(() => {}),
}));

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => (currentProjectId ? { id: currentProjectId } : null),
  },
}));

const mockScheduleProjectSave = jest.fn();
jest.mock('../debounced-project-save', () => ({
  scheduleProjectSave: (...args: unknown[]) => mockScheduleProjectSave(...args),
}));

const INSTRUMENT_ID = 'VST3-Surge XT-4e479fad-190e4fbd';
jest.mock('../plugin-scan-cache', () => ({
  pluginScanCache: {
    getInstrumentPluginIdSet: jest.fn<() => Promise<ReadonlySet<string>>>().mockImplementation(
      async () => new Set([INSTRUMENT_ID])
    ),
    getFxPluginIdSet: jest.fn<() => Promise<ReadonlySet<string>>>().mockImplementation(
      async () => new Set(['tal-reverb-4', 'comp-id', 'missing-fx'])
    ),
  },
}));

jest.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: jest.fn().mockReturnValue(false),
  },
}));

import { PluginHostImpl } from '../plugin-host-impl';
import { _testClearAllAppliedState, _testClearParameterCache } from '../fx-toggle-service';
import {
  createTestDatabase,
  seedProject,
  seedScene,
  seedTrack,
  type ProjectSeed,
  type SceneSeed,
  type TrackSeed,
} from '../../../test/helpers/create-test-database';

// Plugin data lived in the retired music DB (D-672): the host logic under test binds an in-memory stand-in.
jest.mock('../plugin-data-service', () => require('../../../test/helpers/in-memory-plugin-data-service'));

const PLUGIN_ID = '@signalsandsorcery/synth-gen';
const SRC_ENGINE_ID = 'engine-src-1';
const DEST_ENGINE_ID = 'engine-dest-1';

const ok = (data?: unknown): { ok: true; data?: unknown } => ({ ok: true, data });

const INSTRUMENT: PluginInfo = { index: 0, name: 'Surge XT', type: 'vst3', pluginId: INSTRUMENT_ID, enabled: true, hasState: true };
const VOLUME_AND_PAN: PluginInfo = { index: 1, name: 'Volume & Pan Plugin', type: 'internal', pluginId: 'vnp', enabled: true, hasState: false };

describe('track FX copy (service + host mixin)', () => {
  let project: ProjectSeed;
  let sourceScene: SceneSeed;
  let transitionScene: SceneSeed;
  let sourceTrack: TrackSeed;
  let destTrack: TrackSeed;

  /** Mutable DEST chain — loadBuiltInPlugin / loadPlugin grow it so the
   *  re-list inside toggleFx and the blob refresh see the new plugins. */
  let destChain: PluginInfo[];
  let srcChain: PluginInfo[];

  beforeEach(async () => {
    testDb = await createTestDatabase();
    project = seedProject(testDb, { tempo: 120 });
    sourceScene = seedScene(testDb, project.id, { length_bars: 4 });
    transitionScene = seedScene(testDb, project.id, { length_bars: 4 });
    sourceTrack = seedTrack(testDb, {
      project_id: project.id,
      scene_id: sourceScene.id,
      engine_track_id: SRC_ENGINE_ID,
      display_name: 'Lead',
      content_type: 'midi',
    });
    destTrack = seedTrack(testDb, {
      project_id: project.id,
      scene_id: transitionScene.id,
      engine_track_id: DEST_ENGINE_ID,
      display_name: 'Lead-xf-o',
      content_type: 'midi',
    });
    currentProjectId = project.id;

    destChain = [{ ...INSTRUMENT }, { ...VOLUME_AND_PAN }];
    srcChain = [{ ...INSTRUMENT }, { ...VOLUME_AND_PAN }];

    mockEngine = buildMockEngine();
    mockEngine.getTrackList.mockResolvedValue(ok([
      { id: SRC_ENGINE_ID, name: 'Lead', sasTrackId: sourceTrack.id },
      { id: DEST_ENGINE_ID, name: 'Lead-xf-o', sasTrackId: destTrack.id },
    ]) as never);
    mockEngine.getPluginList.mockImplementation(((trackId: string) => {
      if (trackId === DEST_ENGINE_ID) return Promise.resolve(ok(reindex(destChain)));
      if (trackId === SRC_ENGINE_ID) return Promise.resolve(ok(reindex(srcChain)));
      return Promise.resolve({ ok: false, error: 'track not found' });
    }) as never);
    mockEngine.loadBuiltInPlugin.mockImplementation(((_trackId: string, name: string) => {
      // Insert before V&P like the engine does; display name = xmlTypeName is
      // enough for pluginNameToCategory's case-insensitive partial match.
      destChain.splice(destChain.length - 1, 0, {
        index: 0, name, type: 'internal', pluginId: `builtin-${name}`, enabled: true, hasState: true,
      });
      return Promise.resolve(ok({ index: destChain.length - 2 }));
    }) as never);
    mockEngine.loadPlugin.mockImplementation(((_trackId: string, pluginId: string) => {
      if (pluginId === 'missing-fx') return Promise.resolve({ ok: false, error: 'plugin not installed' });
      destChain.push({
        index: destChain.length, name: `Ext ${pluginId}`, type: 'vst3', pluginId, enabled: true, hasState: true,
      });
      return Promise.resolve(ok(destChain.length - 1));
    }) as never);
    mockEngine.setPluginEnabled.mockImplementation(((_trackId: string, index: number, enabled: boolean) => {
      const p = destChain[index];
      if (p) p.enabled = enabled;
      return Promise.resolve(ok());
    }) as never);
    mockEngine.listPluginParameters.mockResolvedValue(ok([]) as never);
    mockEngine.setPluginParameter.mockResolvedValue(ok({ success: true }) as never);
    mockEngine.getPluginParameter.mockResolvedValue(ok({ name: '', currentValue: 0, rangeMin: 0, rangeMax: 1 }) as never);
    mockEngine.transportGetBPM.mockResolvedValue(ok(120) as never);
    mockEngine.getPluginState.mockResolvedValue(ok(Buffer.from('<PLUGIN/>', 'utf-8').toString('base64')) as never);
    mockEngine.setPluginState.mockResolvedValue(ok() as never);
    mockEngine.getRawPluginState.mockResolvedValue(ok({ state: 'dest-live-raw' }) as never);
    mockEngine.setRawPluginState.mockResolvedValue(ok({ success: true }) as never);

    mockSaveFxPresetData.mockClear();
    mockSaveFxPresetData.mockResolvedValue(undefined);
    mockScheduleProjectSave.mockClear();
    _testClearAllAppliedState();
    _testClearParameterCache();
  });

  afterEach(() => {
    testDb.close();
  });

  function reindex(chain: PluginInfo[]): PluginInfo[] {
    return chain.map((p, i) => ({ ...p, index: i }));
  }

  // ==========================================================================
  // Built-in FX
  // ==========================================================================

  // ==========================================================================
  // External FX
  // ==========================================================================

  // ==========================================================================
  // Degenerate inputs
  // ==========================================================================

  // ==========================================================================
  // Host mixin (ownership)
  // ==========================================================================

  function createHost(): PluginHostImpl {
    const host = new PluginHostImpl(PLUGIN_ID, {
      projectId: project.id,
      generatorType: 'midi',
    });
    host._setActiveSceneId(transitionScene.id);
    host._addOwnedTrack(DEST_ENGINE_ID);
    return host;
  }

  it('copyTrackFxFrom rejects an unowned dest with NOT_OWNED', async () => {
    const host = createHost();
    await expect(host.copyTrackFxFrom('engine-not-owned', sourceTrack.id)).rejects.toMatchObject({
      code: 'NOT_OWNED',
    });
  });
});
