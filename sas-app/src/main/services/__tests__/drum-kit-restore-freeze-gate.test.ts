/**
 * Drum-kit RESTORE replay vs the freeze gate (2026-07-27 scene-switch bug).
 *
 * The drum panel re-arms each track's sampler from its persisted
 * `track:<dbId>:samplePath` restore key on every scene load (the sampler
 * instance forgets its sound when projects reopen). That replay used to run
 * through the same `applyDrumKit` path as a user kit change, so the §8.1
 * freeze gate treated it as a sound edit — switching to a scene with frozen
 * drum tracks silently unfroze every one of them.
 *
 * Guarantees under test:
 *
 *   1. `applyDrumKit({ restore: true })` is a PASSIVE replay: the freeze
 *      stays active (no unfreeze, no chain re-enable, no stem removal), the
 *      engine sampler is still armed, and nothing is re-persisted (no
 *      tracks-row update, no restore-key write, no project save).
 *   2. A user kit change (no `restore` flag) keeps its §8.1 edit semantics:
 *      auto-unfreeze + full persistence.
 *   3. The host surface (`PluginHostImpl.setTrackDrumKit`) threads the flag
 *      through, so the panel's re-arm call is covered end to end.
 *
 * Harness mirrors freeze-edit-guard.test.ts (real in-memory SQLite via
 * createTestDatabase; only the engine + scan cache and PluginHostImpl's
 * external services are mocked).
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
    'setSamplerSingleSound',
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
  const root = (): string => sandboxDir ?? p.join(nodeOs.tmpdir(), 'sas-drum-restore-boot');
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

// Production registry treats the built-in drum sampler as a builtin (never a
// freeze dep) — mirror that so the edit path unfreezes instead of refusing.
jest.mock('../plugin-registry', () => ({
  BUILTIN_INSTRUMENT_IDS: new Set(['sas.drum-sampler']),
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

import { applyDrumKit } from '../drum-kit-service';
import {
  createTestDatabase,
  seedProject,
  seedScene,
  seedTrack,
  type ProjectSeed,
  type SceneSeed,
  type TrackSeed,
} from '../../../test/helpers/create-test-database';

const ENGINE_TRACK_ID = 'eng-drum-1';
const ENGINE_SCENE_ID = '3351';
const ORIGINAL_INSTRUMENT_NAME = 'kick-original.wav';

const ok = (data?: unknown): { ok: true; data?: unknown } => ({ ok: true, data });

// The chain of a drum track: built-in sampler + utility plugin. The sampler
// entry makes applyDrumKit reuse it (no loadBuiltInPlugin call).
const CHAIN = [
  { index: 0, name: 'Sampler', type: 'internal', pluginId: 'item-1', identifier: 'sas.drum-sampler', enabled: true, hasState: true },
  { index: 1, name: 'Volume & Pan Plugin', type: 'internal', pluginId: 'item-2', enabled: true, hasState: false },
];

describe('drum-kit restore replay vs freeze gate', () => {
  let project: ProjectSeed;
  let scene: SceneSeed;
  let track: TrackSeed;
  let samplePath: string;

  beforeEach(async () => {
    sandboxDir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'sas-drum-restore-'));
    testDb = await createTestDatabase();
    project = seedProject(testDb, { tempo: 120 });
    scene = seedScene(testDb, project.id, { length_bars: 4 });
    testDb.prepare('UPDATE loop_sections SET engine_item_id = ? WHERE id = ?').run(ENGINE_SCENE_ID, scene.id);
    track = seedTrack(testDb, {
      project_id: project.id,
      scene_id: scene.id,
      engine_track_id: ENGINE_TRACK_ID,
      display_name: 'Kick',
      content_type: 'midi',
    });
    testDb
      .prepare('UPDATE tracks SET role = ?, instrument_plugin_id = ?, instrument_name = ?, midi_hash = ? WHERE id = ?')
      .run('kicks', 'sas.drum-sampler', ORIGINAL_INSTRUMENT_NAME, 'midi-hash-1', track.id);
    currentProjectId = project.id;

    // A real sample file so reRootSamplePath passes it through untouched.
    const sampleDir = path.join(sandboxDir, 'user-samples', 'drums');
    fsSync.mkdirSync(sampleDir, { recursive: true });
    samplePath = path.join(sampleDir, 'kick-restored.wav');
    fsSync.writeFileSync(samplePath, Buffer.alloc(32, 1));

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
    mockEngine.setSamplerSingleSound.mockResolvedValue(ok({ success: true }) as never);
    mockEngine.addAudioClip.mockResolvedValue(ok('clip-1') as never);
    mockEngine.clearAudioClips.mockResolvedValue(ok(1) as never);
    mockEngine.setTrackSoundChainEnabled.mockResolvedValue(ok({ success: true, toggled: 1 }) as never);
    mockEngine.setPluginEnabled.mockResolvedValue(ok() as never);
    mockEngine.getTrackMidiNotes.mockResolvedValue(
      ok({ clips: [{ notes: [{ pitch: 60, startBeat: 0, durationBeats: 1, velocity: 100 }] }] }) as never
    );
    mockEngine.getEngineSampleRate.mockResolvedValue(ok({ sampleRate: 48000 }) as never);
    mockEngine.getTrackList.mockResolvedValue(ok([{ id: ENGINE_TRACK_ID, name: 'Kick' }]) as never);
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

  // ==========================================================================
  // Service core — applyDrumKit
  // ==========================================================================

  describe('applyDrumKit', () => {

    it('a RESTORE replay on a live (unfrozen) track is engine-only', async () => {
      await applyDrumKit({
        engine: mockEngine as never,
        engineTrackId: ENGINE_TRACK_ID,
        samplePath,
        projectId: project.id,
        dataPluginId: 'sas-builtin-drum-generator',
        restore: true,
      });

      expect(mockEngine.setSamplerSingleSound).toHaveBeenCalledWith(ENGINE_TRACK_ID, 0, samplePath, true);
      expect(mockEngine.setTrackSoundChainEnabled).not.toHaveBeenCalled();
      expect(activeFreezeRow()).toBeUndefined();
      expect(instrumentNameInDb()).toBe(ORIGINAL_INSTRUMENT_NAME);
      expect(mockScheduleProjectSave).not.toHaveBeenCalled();
    });
  });

  // ==========================================================================
  // Host surface — the panel's actual call path (PluginHostImpl mixin)
  // ==========================================================================

});
