/**
 * Track external-FX tests — service + PluginHost mixin (the track analogue of
 * plugin-host-bus.test.ts).
 *
 * Real in-memory SQLite (seed-over-mocks rule); ONLY the engine + scan cache
 * are mocked. The load-bearing cases:
 *   - classification: instrument / built-ins / Volume & Pan never appear as
 *     external FX; unknown chain-head externals on MIDI tracks count as the
 *     instrument,
 *   - nothing is persisted: the music-DB blob (capture / ADOPT / REBUILD) went with
 *     the retired DB (S-591C; the track context was always null),
 *   - safety rails: instruments can't be added as FX; built-in indexes can't
 *     be removed/bypassed through this surface; NOT_OWNED is enforced.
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
      async () => new Set([INSTRUMENT_ID, 'diva-id'])
    ),
    getFxPluginIdSet: jest.fn<() => Promise<ReadonlySet<string>>>().mockImplementation(
      async () => new Set(['tal-reverb-4', 'comp-id', 'echo-id'])
    ),
    getFxByPluginId: jest.fn<(id: string) => Promise<unknown>>().mockImplementation(async (id: string) =>
      id === 'comp-id'
        ? { pluginId: 'comp-id', name: 'GlueComp', manufacturer: 'Test', type: 'vst3', category: 'Effect' }
        : undefined
    ),
  },
}));

jest.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: jest.fn().mockReturnValue(false),
  },
}));

import { PluginHostImpl } from '../plugin-host-impl';
import {
  TRACK_EXTERNAL_FX_NS,
  trackExternalFxKey,
  type TrackExternalFxBlob,
} from '../track-external-fx-service';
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
const ENGINE_TRACK_ID = 'engine-track-7';

const ok = (data?: unknown): { ok: true; data?: unknown } => ({ ok: true, data });

// Canonical chain: instrument → built-in reverb → external insert → V&P.
const INSTRUMENT = { index: 0, name: 'Surge XT', type: 'vst3', pluginId: INSTRUMENT_ID, enabled: true, hasState: true };
const BUILTIN_REVERB = { index: 1, name: 'Reverb', type: 'internal', pluginId: 'reverb', enabled: true, hasState: true };
const EXT_FX = { index: 2, name: 'TAL Reverb 4', type: 'vst3', pluginId: 'tal-reverb-4', enabled: true, hasState: true };
const VOLUME_AND_PAN = { index: 3, name: 'Volume & Pan Plugin', type: 'internal', pluginId: 'vnp', enabled: true, hasState: false };

describe('track external FX (service + host mixin)', () => {
  let project: ProjectSeed;
  let scene: SceneSeed;
  let track: TrackSeed;

  beforeEach(async () => {
    testDb = await createTestDatabase();
    project = seedProject(testDb, { tempo: 120 });
    scene = seedScene(testDb, project.id, { length_bars: 4 });
    track = seedTrack(testDb, {
      project_id: project.id,
      scene_id: scene.id,
      engine_track_id: ENGINE_TRACK_ID,
      display_name: 'Lead',
      content_type: 'midi',
    });
    currentProjectId = project.id;

    mockEngine = buildMockEngine();
    mockEngine.getPluginList.mockResolvedValue(ok([INSTRUMENT, BUILTIN_REVERB, EXT_FX, VOLUME_AND_PAN]) as never);
    mockEngine.loadPlugin.mockResolvedValue(ok(4) as never);
    mockEngine.removePlugin.mockResolvedValue(ok() as never);
    mockEngine.setPluginEnabled.mockResolvedValue(ok() as never);
    mockEngine.getRawPluginState.mockResolvedValue(ok({ state: 'live-raw-state' }) as never);
    mockEngine.setRawPluginState.mockResolvedValue(ok({ success: true }) as never);
    mockEngine.showPluginEditor.mockResolvedValue(ok({ success: true }) as never);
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

  function readBlob(dbTrackId: string = track.id): TrackExternalFxBlob | null {
    const row = testDb.prepare(
      `SELECT value FROM plugin_data WHERE plugin_id = ? AND scope = 'scene' AND scope_id = ? AND key = ?`
    ).get(TRACK_EXTERNAL_FX_NS, scene.id, trackExternalFxKey(dbTrackId)) as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as TrackExternalFxBlob) : null;
  }

  // ==========================================================================
  // Classification + capture
  // ==========================================================================

  it('lists ONLY external inserts — instrument, built-ins and V&P are filtered', async () => {
    const host = createHost();
    const entries = await host.getTrackExternalFx(ENGINE_TRACK_ID);

    expect(entries).toEqual([
      { index: 2, pluginId: 'tal-reverb-4', name: 'TAL Reverb 4', enabled: true },
    ]);
  });

  it('an unknown external at the chain head of a MIDI track counts as the instrument', async () => {
    const unknownInstrument = { ...INSTRUMENT, pluginId: 'not-in-any-scan-set', name: 'Mystery Synth' };
    mockEngine.getPluginList.mockResolvedValue(ok([unknownInstrument, EXT_FX, VOLUME_AND_PAN]) as never);

    const host = createHost();
    const entries = await host.getTrackExternalFx(ENGINE_TRACK_ID);

    expect(entries.map((e) => e.pluginId)).toEqual(['tal-reverb-4']);
  });

  it('a track with no external FX keeps no blob row', async () => {
    mockEngine.getPluginList.mockResolvedValue(ok([INSTRUMENT, BUILTIN_REVERB, VOLUME_AND_PAN]) as never);
    const host = createHost();
    await host.getTrackExternalFx(ENGINE_TRACK_ID);
    expect(readBlob()).toBeNull();
  });

  // ==========================================================================
  // Reopen ADOPT + import REBUILD
  // ==========================================================================

  // S-023 / D-013 (2026-09-26): this test used to assert that the saved raw
  // state re-applies once per session. That replay WAS the yapyap bug: the
  // blob is stale whenever a patch was dialed in the plugin's own editor, so
  // the first FX-tab view reset Rift to "Default". The engine restores the
  // insert from the edit, and the edit is the truth.

  // ==========================================================================
  // Mutations keep the blob honest
  // ==========================================================================

  it('refuses to add an instrument as a track FX insert', async () => {
    const host = createHost();
    await expect(host.loadTrackExternalFx(ENGINE_TRACK_ID, 'diva-id')).rejects.toThrow(/FX-only/);
    expect(mockEngine.loadPlugin).not.toHaveBeenCalled();
  });

  it('refuses remove/bypass/editor on indexes that are not external inserts', async () => {
    const host = createHost();
    await expect(host.removeTrackExternalFx(ENGINE_TRACK_ID, 0)).rejects.toThrow(/No external FX/); // instrument
    await expect(host.setTrackExternalFxEnabled(ENGINE_TRACK_ID, 1, false)).rejects.toThrow(/No external FX/); // built-in
    await expect(host.showTrackExternalFxEditor(ENGINE_TRACK_ID, 3)).rejects.toThrow(/No external FX/); // V&P
    expect(mockEngine.removePlugin).not.toHaveBeenCalled();
    expect(mockEngine.setPluginEnabled).not.toHaveBeenCalled();
    expect(mockEngine.showPluginEditor).not.toHaveBeenCalled();
  });

  it('showTrackExternalFxEditor opens the native editor for an external insert', async () => {
    const host = createHost();
    await host.showTrackExternalFxEditor(ENGINE_TRACK_ID, 2);
    expect(mockEngine.showPluginEditor).toHaveBeenCalledWith(ENGINE_TRACK_ID, 2);
  });

  // ==========================================================================
  // Scoping + safety
  // ==========================================================================

  it('enforces ownership on every method', async () => {
    const host = new PluginHostImpl(PLUGIN_ID, { projectId: project.id, generatorType: 'midi' });
    host._setActiveSceneId(scene.id);

    await expect(host.getTrackExternalFx(ENGINE_TRACK_ID)).rejects.toThrow(/does not own/);
    await expect(host.loadTrackExternalFx(ENGINE_TRACK_ID, 'comp-id')).rejects.toThrow(/does not own/);
    await expect(host.removeTrackExternalFx(ENGINE_TRACK_ID, 2)).rejects.toThrow(/does not own/);
    await expect(host.setTrackExternalFxEnabled(ENGINE_TRACK_ID, 2, false)).rejects.toThrow(/does not own/);
    await expect(host.showTrackExternalFxEditor(ENGINE_TRACK_ID, 2)).rejects.toThrow(/does not own/);
  });

  it('engine-only tracks (no DB row) still list FX but persist nothing', async () => {
    const host = createHost();
    host._addOwnedTrack('ghost-track');
    mockEngine.getPluginList.mockResolvedValue(ok([EXT_FX, VOLUME_AND_PAN]) as never);

    const entries = await host.getTrackExternalFx('ghost-track');

    expect(entries.map((e) => e.pluginId)).toEqual(['tal-reverb-4']);
    const rows = testDb.prepare('SELECT key FROM plugin_data WHERE plugin_id = ?').all(TRACK_EXTERNAL_FX_NS);
    expect(rows).toEqual([]);
  });

});
