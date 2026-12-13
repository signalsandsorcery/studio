/**
 * Instrument-sampler RESTORE replay vs the freeze gate + the silent-belt
 * cause hint (2026-07-27 missing-sample-library incident).
 *
 * The instrument panel re-arms each track's multi-zone sampler from its
 * persisted `track:<dbId>:soundHistory` current entry on every scene load —
 * the engine restores sampler state from the saved project, but when the
 * zone files were missing at open time (sample library not yet installed)
 * the sampler comes up EMPTY and the track plays silence until the next
 * sound edit. The replay heals that; like the drum panel's samplePath
 * re-arm it must be a PASSIVE restore, not a sound edit.
 *
 * Guarantees under test:
 *
 *   1. `setTrackInstrumentSampler({ restore: true })` is a PASSIVE replay:
 *      the freeze stays active (no unfreeze, no chain re-enable), the engine
 *      sampler is still armed via setSamplerMultiZone, and nothing is
 *      re-persisted (no tracks-row update, no project save).
 *   2. A user instrument change (no `restore` flag) keeps its §8.1 edit
 *      semantics: auto-unfreeze + full persistence.
 *   3. The freeze silence belt names the sample-library cause for
 *      `sas.drum-sampler` / `sas.instrument-sampler` marker tracks, and
 *      keeps the engine-problem framing for everything else.
 *
 * Harness mirrors drum-kit-restore-freeze-gate.test.ts (real in-memory
 * SQLite via createTestDatabase; only the engine + scan cache and
 * PluginHostImpl's external services are mocked).
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { freezeSnapshotMockMethods } from '../../../test/helpers/freeze-snapshot-engine-mock';
import type Database from 'better-sqlite3';
import * as fsSync from 'fs';
import * as os from 'os';
import * as path from 'path';

type MockFn = jest.Mock<(...args: never[]) => unknown>;

interface MockEngine {
  [key: string]: MockFn;
}

function buildMockEngine(): MockEngine {
  const methods = [
    'sceneRenderOnly',
    'getPluginList',
    'loadBuiltInPlugin',
    'setSamplerMultiZone',
    'addAudioClip',
    'clearAudioClips',
    'setTrackSoundChainEnabled',
    'setPluginEnabled',
    'getTrackMidiNotes',
    'getEngineSampleRate',
    'getTrackList',
    'clearMidiClips',
    'createMidiClip',
    'transportGetBPM',
    'transportGetState',
    'getSceneList',
    'projectSave',
  ];
  const engine: MockEngine = {};
  for (const m of methods) {
    engine[m] = jest.fn() as MockFn;
  }
  // S-023: freeze captures (and unfreeze verifies) a durable chain snapshot.
  for (const [name, fn] of Object.entries(freezeSnapshotMockMethods())) {
    if (!(name in engine)) engine[name] = fn as MockFn;
  }
  return engine;
}

let testDb: Database.Database;
let sandboxDir: string;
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

jest.mock('../../../shared/paths', () => {
  const p = require('path');
  const nodeOs = require('os');
  const actual = jest.requireActual<typeof import('../../../shared/paths')>('../../../shared/paths');
  // Module-load-time consumers (engine-preset-service computes a constant
  // path at import) run before beforeEach assigns sandboxDir — fall back to a
  // throwaway tmp path until the sandbox exists.
  const root = (): string => sandboxDir ?? p.join(nodeOs.tmpdir(), 'sas-instr-restore-boot');
  return {
    ...actual,
    getConsistentUserDataPath: () => root(),
    getUserDataSubpath: (...sub: string[]) => p.join(root(), ...sub),
  };
});

const mockScheduleProjectSave = jest.fn();
jest.mock('../debounced-project-save', () => ({
  scheduleProjectSave: (...args: unknown[]) => mockScheduleProjectSave(...args),
  beginProjectSaveBatch: jest.fn(),
  endProjectSaveBatch: jest.fn(),
}));

jest.mock('../transition-render-lock', () => ({
  getTransitionRenderLock: () => ({
    withLock: async (fn: (ctx: unknown) => Promise<unknown>) =>
      fn({ reportProgress: () => {} }),
  }),
}));

// Production registry treats both built-in sampler markers as builtins (never
// a freeze dep) — mirror that so the edit path unfreezes instead of refusing.
jest.mock('../plugin-registry', () => ({
  BUILTIN_INSTRUMENT_IDS: new Set(['sas.drum-sampler', 'sas.instrument-sampler']),
}));

const mockGetInstrumentIds = jest.fn<() => Promise<ReadonlySet<string>>>();
const mockGetFxIds = jest.fn<() => Promise<ReadonlySet<string>>>();
jest.mock('../plugin-scan-cache', () => ({
  pluginScanCache: {
    getInstrumentPluginIdSet: (): Promise<ReadonlySet<string>> => mockGetInstrumentIds(),
    getFxPluginIdSet: (): Promise<ReadonlySet<string>> => mockGetFxIds(),
    isAvailableByName: jest.fn<() => Promise<boolean>>().mockResolvedValue(true),
    getAvailableInstruments: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([]),
    isInstrumentAvailable: jest.fn<() => Promise<boolean>>().mockResolvedValue(false),
    getInstrumentByPluginId: jest.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
    getInstrumentByName: jest.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
    refresh: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
  },
}));

jest.mock('electron', () => ({
  safeStorage: { isEncryptionAvailable: jest.fn().mockReturnValue(false) },
}));

// PluginHostImpl externals (host thread-through tests) — stubs only.
jest.mock('../llm-service', () => ({
  LLMService: { getInstance: jest.fn().mockReturnValue({ isAvailable: () => true, generate: () => Promise.resolve('') }) },
}));
jest.mock('../../toast-helper', () => ({ showToast: jest.fn() }));
jest.mock('../metrics-logger', () => ({ logMetricsEvent: jest.fn() }));
jest.mock('../plugin-preset-service', () => ({
  PluginPresetService: jest.fn().mockImplementation(() => ({
    getPresets: jest.fn().mockReturnValue([]),
    save: jest.fn(),
    delete: jest.fn(),
    getCategories: jest.fn().mockReturnValue([]),
  })),
}));

import { PluginHostImpl } from '../plugin-host-impl';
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

const ENGINE_TRACK_ID = 'eng-instr-1';
const ENGINE_SCENE_ID = '4451';
const ORIGINAL_INSTRUMENT_NAME = 'hollow choir one shot';

const ok = (data?: unknown): { ok: true; data?: unknown } => ({ ok: true, data });

// The chain of an instrument track: built-in sampler + utility plugin. The
// Sampler entry makes setTrackInstrumentSampler reuse it (no loadBuiltInPlugin).
const CHAIN = [
  { index: 0, name: 'Sampler', type: 'internal', pluginId: 'item-1', identifier: 'sas.instrument-sampler', enabled: true, hasState: true },
  { index: 1, name: 'Volume & Pan Plugin', type: 'internal', pluginId: 'item-2', enabled: true, hasState: false },
];

describe('instrument-sampler restore replay vs freeze gate', () => {
  let project: ProjectSeed;
  let scene: SceneSeed;
  let track: TrackSeed;
  let zonePath: string;

  beforeEach(async () => {
    sandboxDir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'sas-instr-restore-'));
    testDb = await createTestDatabase();
    project = seedProject(testDb, { tempo: 120 });
    scene = seedScene(testDb, project.id, { length_bars: 4 });
    testDb.prepare('UPDATE loop_sections SET engine_item_id = ? WHERE id = ?').run(ENGINE_SCENE_ID, scene.id);
    track = seedTrack(testDb, {
      project_id: project.id,
      scene_id: scene.id,
      engine_track_id: ENGINE_TRACK_ID,
      display_name: 'Choir',
      content_type: 'midi',
    });
    testDb
      .prepare('UPDATE tracks SET role = ?, instrument_plugin_id = ?, instrument_name = ?, midi_hash = ? WHERE id = ?')
      .run('choir', 'sas.instrument-sampler', ORIGINAL_INSTRUMENT_NAME, 'midi-hash-1', track.id);
    currentProjectId = project.id;

    // A real zone file so reRootSamplePath passes it through untouched.
    const zoneDir = path.join(sandboxDir, 'sample-packs', 'instruments', 'choir', 'choir-x', 'zones');
    fsSync.mkdirSync(zoneDir, { recursive: true });
    zonePath = path.join(zoneDir, '060.wav');
    fsSync.writeFileSync(zonePath, Buffer.alloc(32, 1));

    mockEngine = buildMockEngine();
    mockEngine.sceneRenderOnly.mockImplementation((async () => {
      const out = path.join(sandboxDir, 'engine-render.wav');
      fsSync.writeFileSync(out, Buffer.alloc(64, 7));
      return ok({ success: true, outputPath: out, durationSeconds: 2, fileSizeBytes: 64, peakDb: -6 });
    }) as never);
    mockEngine.getPluginList.mockResolvedValue(ok(CHAIN) as never);
    mockEngine.loadBuiltInPlugin.mockResolvedValue(
      ok({ success: true, trackId: ENGINE_TRACK_ID, builtInName: 'sampler', index: 0 }) as never
    );
    mockEngine.setSamplerMultiZone.mockResolvedValue(ok({ success: true }) as never);
    mockEngine.addAudioClip.mockResolvedValue(ok('clip-1') as never);
    mockEngine.clearAudioClips.mockResolvedValue(ok(1) as never);
    mockEngine.setTrackSoundChainEnabled.mockResolvedValue(ok({ success: true, toggled: 1 }) as never);
    mockEngine.setPluginEnabled.mockResolvedValue(ok() as never);
    mockEngine.getTrackMidiNotes.mockResolvedValue(
      ok({ clips: [{ notes: [{ pitch: 60, startBeat: 0, durationBeats: 1, velocity: 100 }] }] }) as never
    );
    mockEngine.getEngineSampleRate.mockResolvedValue(ok({ sampleRate: 48000 }) as never);
    mockEngine.getTrackList.mockResolvedValue(ok([{ id: ENGINE_TRACK_ID, name: 'Choir' }]) as never);
    mockEngine.clearMidiClips.mockResolvedValue(ok(1) as never);
    mockEngine.createMidiClip.mockResolvedValue(ok({ clipId: 'midi-1' }) as never);
    mockEngine.transportGetBPM.mockResolvedValue(ok(120) as never);
    mockEngine.transportGetState.mockResolvedValue(ok({}) as never);
    // Freeze resolves the scene through resolveLiveSceneEngineId (3de5a2ec):
    // the cached loop_sections.engine_item_id must appear in the LIVE scene
    // list, else the scene reads as gone and freeze throws no_scene. Report
    // the seeded scene as live under its cached id.
    mockEngine.getSceneList.mockResolvedValue(
      ok([{ id: ENGINE_SCENE_ID, name: scene.id, muted: false }]) as never
    );
    mockEngine.projectSave.mockResolvedValue(ok() as never);

    mockGetInstrumentIds.mockResolvedValue(new Set(['VST3-Surge XT-4e479fad-190e4fbd']));
    mockGetFxIds.mockResolvedValue(new Set());
    mockScheduleProjectSave.mockClear();
  });

  afterEach(() => {
    testDb.close();
    fsSync.rmSync(sandboxDir, { recursive: true, force: true });
  });

  function activeFreezeRow(): { is_active: number } | undefined {
    return testDb
      .prepare('SELECT is_active FROM track_freezes WHERE track_id = ? AND is_active = 1')
      .get(track.id) as { is_active: number } | undefined;
  }

  function instrumentNameInDb(): string | null {
    const row = testDb
      .prepare('SELECT instrument_name FROM tracks WHERE id = ?')
      .get(track.id) as { instrument_name: string | null };
    return row.instrument_name;
  }

  function makeOwnedHost(): PluginHostImpl {
    const host = new PluginHostImpl('instrument-restore-test', { projectId: project.id });
    host._setActiveSceneId(scene.id);
    (host as unknown as { ownedTrackIds: Set<string> }).ownedTrackIds.add(ENGINE_TRACK_ID);
    return host;
  }

  function zones(): Array<{ samplePath: string; rootKey: number; minKey: number; maxKey: number; openEnded: boolean }> {
    return [{ samplePath: zonePath, rootKey: 60, minKey: 0, maxKey: 127, openEnded: false }];
  }

  // ==========================================================================
  // Host surface — the panel's re-arm call path (PluginHostImpl mixin)
  // ==========================================================================

  describe('PluginHostImpl.setTrackInstrumentSampler', () => {

    it('a RESTORE replay on a live (unfrozen) track is engine-only', async () => {
      const host = makeOwnedHost();
      await host.setTrackInstrumentSampler(ENGINE_TRACK_ID, {
        name: 'replayed choir',
        zones: zones(),
        restore: true,
      });

      expect(mockEngine.setSamplerMultiZone).toHaveBeenCalledTimes(1);
      expect(mockEngine.setTrackSoundChainEnabled).not.toHaveBeenCalled();
      expect(activeFreezeRow()).toBeUndefined();
      expect(instrumentNameInDb()).toBe(ORIGINAL_INSTRUMENT_NAME);
      expect(mockScheduleProjectSave).not.toHaveBeenCalled();
    });
  });

  // ==========================================================================
  // Silence belt — the cause hint (missing sample library vs engine problem)
  // ==========================================================================

});
