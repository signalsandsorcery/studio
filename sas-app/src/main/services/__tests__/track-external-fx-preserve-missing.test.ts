/**
 * Stable-identifier classification for the track external-FX list (deep-freeze-and-export.md §8.2 rail 4).
 *
 * Live `pluginId` is the per-instance engine itemID; the scan-stable `identifier` (createIdentifierString) is what
 * the scan sets hold, so the instrument is classified out by it.
 *
 * S-591C: the preserve-missing and adopt cases went with the music-DB blob they guarded (the track context was
 * always null once the DB was retired, so they had become vacuous).
 *
 * Real in-memory SQLite (seed-over-mocks rule); ONLY the engine + scan cache are mocked, with the live chain in the
 * real engine's shape (itemID pluginIds + identifier field).
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import type Database from 'better-sqlite3';

type MockFn = jest.Mock<(...args: never[]) => unknown>;

interface MockEngine {
  [key: string]: MockFn;
}

function buildMockEngine(): MockEngine {
  const methods = [
    'getPluginList',
    'loadPlugin',
    'removePlugin',
    'setPluginEnabled',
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

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockImplementation(() => Promise.resolve(mockEngine)),
  onSharedEngineEvent: jest.fn().mockReturnValue(() => {}),
}));

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => (currentProjectId ? { id: currentProjectId } : null),
  },
}));

jest.mock('../debounced-project-save', () => ({
  scheduleProjectSave: jest.fn(),
}));

const INSTRUMENT_ID = 'VST3-Surge XT-4e479fad-190e4fbd';
const INSTALLED_FX_ID = 'VST3-TAL Reverb 4-aaaa-bbbb';
const OTHER_FX_ID = 'VST3-GlueComp-cccc-dddd';

const mockGetInstrumentIds = jest.fn<() => Promise<ReadonlySet<string>>>();
const mockGetFxIds = jest.fn<() => Promise<ReadonlySet<string>>>();
jest.mock('../plugin-scan-cache', () => ({
  pluginScanCache: {
    getInstrumentPluginIdSet: (): Promise<ReadonlySet<string>> => mockGetInstrumentIds(),
    getFxPluginIdSet: (): Promise<ReadonlySet<string>> => mockGetFxIds(),
    getFxByPluginId: jest.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
  },
}));

jest.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: jest.fn().mockReturnValue(false),
  },
}));

import { refreshTrackExternalFxBlob } from '../track-external-fx-service';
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

const ENGINE_TRACK_ID = 'engine-track-7';

const ok = (data?: unknown): { ok: true; data?: unknown } => ({ ok: true, data });

// Live chain in the REAL engine's shape: pluginId = per-instance itemID,
// identifier = stable scan identity (externals only).
const INSTRUMENT = {
  index: 0, name: 'Surge XT', type: 'vst3',
  pluginId: 'item-1001', identifier: INSTRUMENT_ID, enabled: true, hasState: true,
};
const LIVE_REVERB = {
  index: 1, name: 'TAL Reverb 4', type: 'vst3',
  pluginId: 'item-1003', identifier: INSTALLED_FX_ID, enabled: true, hasState: true,
};
const VOLUME_AND_PAN = {
  index: 2, name: 'Volume & Pan Plugin', type: 'internal',
  pluginId: 'item-1004', enabled: true, hasState: false,
};

describe('track external FX — stable identifier', () => {
  let project: ProjectSeed;
  let scene: SceneSeed;

  beforeEach(async () => {
    testDb = await createTestDatabase();
    project = seedProject(testDb, { tempo: 120 });
    scene = seedScene(testDb, project.id, { length_bars: 4 });
    seedTrack(testDb, {
      project_id: project.id,
      scene_id: scene.id,
      engine_track_id: ENGINE_TRACK_ID,
      display_name: 'Lead',
      content_type: 'midi',
    });
    currentProjectId = project.id;

    mockEngine = buildMockEngine();
    mockEngine.getPluginList.mockResolvedValue(ok([INSTRUMENT, LIVE_REVERB, VOLUME_AND_PAN]) as never);
    mockEngine.loadPlugin.mockResolvedValue(ok(1) as never);
    mockEngine.getRawPluginState.mockResolvedValue(ok({ state: 'live-raw-state' }) as never);
    mockEngine.setRawPluginState.mockResolvedValue(ok({ success: true }) as never);
    mockEngine.setPluginEnabled.mockResolvedValue(ok() as never);

    mockGetInstrumentIds.mockResolvedValue(new Set([INSTRUMENT_ID]));
    mockGetFxIds.mockResolvedValue(new Set([INSTALLED_FX_ID, OTHER_FX_ID]));
  });

  afterEach(() => {
    testDb.close();
  });

  // ==========================================================================
  // Identity capture (F2)
  // ==========================================================================

  it('classifies the instrument out via identifier even though live pluginIds are itemIDs', async () => {
    const entries = await refreshTrackExternalFxBlob(ENGINE_TRACK_ID);
    expect(entries.map((e) => e.pluginId)).toEqual(['item-1003']);
  });
});
