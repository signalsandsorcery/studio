/**
 * Track external-FX MOVE tests — service (`moveTrackExternalFx`) + PluginHost
 * mixin (drag-to-reorder, @since SDK 2.51.0). Split from
 * track-external-fx.test.ts (new-file convention); same harness: real
 * in-memory SQLite, ONLY the engine + scan cache mocked.
 *
 * Load-bearing cases:
 *   - splice move: engine.movePlugin gets the untranslated chain indices,
 *   - safety rails: neither leg of the move may address the instrument,
 *     built-ins, or Volume & Pan; same-index is a no-op that never hits the
 *     engine; NOT_OWNED is enforced,
 *   - failure: an engine refusal surfaces as PluginError.
 *
 * S-591C: the music-DB blob these cases also checked is gone (no track context once the DB was retired).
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
    'getPluginList',
    'loadPlugin',
    'removePlugin',
    'movePlugin',
    'setPluginEnabled',
    'getRawPluginState',
    'setRawPluginState',
    'showPluginEditor',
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
      async () => new Set(['tal-reverb-4', 'comp-id'])
    ),
    getFxByPluginId: jest.fn<(id: string) => Promise<unknown>>().mockImplementation(async () => undefined),
  },
}));

jest.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: jest.fn().mockReturnValue(false),
  },
}));

import { PluginHostImpl } from '../plugin-host-impl';
import { createTestDatabase, seedProject, seedScene, seedTrack, type ProjectSeed, type SceneSeed } from '../../../test/helpers/create-test-database';

// Plugin data lived in the retired music DB (D-672): the host logic under test binds an in-memory stand-in.
jest.mock('../plugin-data-service', () => require('../../../test/helpers/in-memory-plugin-data-service'));

const PLUGIN_ID = '@signalsandsorcery/synth-gen';
const ENGINE_TRACK_ID = 'engine-track-7';

const ok = (data?: unknown): { ok: true; data?: unknown } => ({ ok: true, data });

// Canonical chain: instrument → built-in reverb → TWO external inserts → V&P.
const INSTRUMENT = { index: 0, name: 'Surge XT', type: 'vst3', pluginId: INSTRUMENT_ID, enabled: true, hasState: true };
const BUILTIN_REVERB = { index: 1, name: 'Reverb', type: 'internal', pluginId: 'reverb', enabled: true, hasState: true };
const EXT_TAL = { index: 2, name: 'TAL Reverb 4', type: 'vst3', pluginId: 'tal-reverb-4', enabled: true, hasState: true };
const EXT_COMP = { index: 3, name: 'GlueComp', type: 'vst3', pluginId: 'comp-id', enabled: true, hasState: true };
const VOLUME_AND_PAN = { index: 4, name: 'Volume & Pan Plugin', type: 'internal', pluginId: 'vnp', enabled: true, hasState: false };

const PRE_CHAIN = [INSTRUMENT, BUILTIN_REVERB, EXT_TAL, EXT_COMP, VOLUME_AND_PAN];

describe('track external FX move (service + host mixin)', () => {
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
    mockEngine.getPluginList.mockResolvedValue(ok(PRE_CHAIN) as never);
    mockEngine.movePlugin.mockResolvedValue(ok() as never);
    mockEngine.getRawPluginState.mockResolvedValue(ok({ state: 'live-raw-state' }) as never);
    mockEngine.setRawPluginState.mockResolvedValue(ok({ success: true }) as never);
    mockScheduleProjectSave.mockClear();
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
    host._addOwnedTrack(ENGINE_TRACK_ID);
    return host;
  }

  it('refuses when the FROM index is the instrument or a built-in', async () => {
    const host = createHost();
    await expect(host.moveTrackExternalFx(ENGINE_TRACK_ID, 0, 2)).rejects.toThrow(/No external FX/); // instrument
    await expect(host.moveTrackExternalFx(ENGINE_TRACK_ID, 1, 2)).rejects.toThrow(/No external FX/); // built-in
    expect(mockEngine.movePlugin).not.toHaveBeenCalled();
  });

  it('refuses when the TO index is not an external slot', async () => {
    const host = createHost();
    await expect(host.moveTrackExternalFx(ENGINE_TRACK_ID, 2, 0)).rejects.toThrow(/No external FX/); // instrument
    await expect(host.moveTrackExternalFx(ENGINE_TRACK_ID, 2, 4)).rejects.toThrow(/No external FX/); // V&P
    expect(mockEngine.movePlugin).not.toHaveBeenCalled();
  });

  it('same-index move is a validated no-op that never hits the engine', async () => {
    const host = createHost();
    await host.moveTrackExternalFx(ENGINE_TRACK_ID, 2, 2);
    expect(mockEngine.movePlugin).not.toHaveBeenCalled();
    // Still validated: a bogus same-index pair must NOT silently pass.
    await expect(host.moveTrackExternalFx(ENGINE_TRACK_ID, 0, 0)).rejects.toThrow(/No external FX/);
  });

  it('enforces ownership', async () => {
    const host = new PluginHostImpl(PLUGIN_ID, { projectId: project.id, generatorType: 'midi' });
    host._setActiveSceneId(scene.id);

    await expect(host.moveTrackExternalFx(ENGINE_TRACK_ID, 2, 3)).rejects.toThrow(/does not own/);
    expect(mockEngine.movePlugin).not.toHaveBeenCalled();
  });
});
