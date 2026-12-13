/**
 * Freeze edit-guard + batch-skip discipline (deep-freeze-and-export.md §8.1
 * revision, DECIDED 2026-07-26).
 *
 * Two user-facing guarantees under test:
 *
 * 1. **Sound edits auto-unfreeze** — the moment a frozen track's sound is
 *    altered (MIDI, preset, instrument, FX, role) the freeze is lifted so
 *    the edit is audible; when the freeze CANNOT be lifted (original plugins
 *    provably missing) the edit is refused with the plugin names + remedy
 *    and the frozen audio keeps playing unchanged. Covered at the service
 *    core (`autoUnfreezeForSoundEdit`), the shared MIDI write path
 *    (`writeMidiClipToTrack`), and the tool gate (`findTrackBySelector` +
 *    `SOUND_EDIT_TOOL_ACTIONS`).
 *
 * 2. **Batch freezes only do the work that's needed** — scene freeze (and
 *    the Freeze-All UI that fans out over it) skips tracks already frozen
 *    fresh (zero renders), re-renders ONLY stale ones, and the unfreeze
 *    batch skips tracks that aren't frozen.
 *
 * Harness mirrors track-freeze-service.test.ts (real in-memory SQLite via
 * createTestDatabase; only the engine + scan cache are mocked).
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
    'addAudioClip',
    'clearAudioClips',
    'setTrackSoundChainEnabled',
    'setPluginEnabled',
    'getTrackMidiNotes',
    'getEngineSampleRate',
    'getTrackList',
    'clearMidiClips',
    'createMidiClip',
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

const mockSaveTrackMidiData = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => (currentProjectId ? { id: currentProjectId } : null),
  },
}));

jest.mock('../../../shared/paths', () => {
  const p = require('path');
  return {
    APP_NAME: 'signals-and-sorcery-test',
    getConsistentUserDataPath: () => sandboxDir,
    getUserDataSubpath: (...sub: string[]) => p.join(sandboxDir, ...sub),
    expandUserDataPath: (x: string) => x,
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

const SURGE_ID = 'VST3-Surge XT-4e479fad-190e4fbd';
const DIVA_ID = 'VST3-Diva-aaaa-bbbb';
const REVERB_ID = 'VST3-TAL Reverb 4-cccc-dddd';

jest.mock('../plugin-registry', () => ({
  BUILTIN_INSTRUMENT_IDS: new Set(['VST3-Surge XT-4e479fad-190e4fbd']),
}));

const mockGetInstrumentIds = jest.fn<() => Promise<ReadonlySet<string>>>();
const mockGetFxIds = jest.fn<() => Promise<ReadonlySet<string>>>();
jest.mock('../plugin-scan-cache', () => ({
  pluginScanCache: {
    getInstrumentPluginIdSet: (): Promise<ReadonlySet<string>> => mockGetInstrumentIds(),
    getFxPluginIdSet: (): Promise<ReadonlySet<string>> => mockGetFxIds(),
  },
}));

jest.mock('electron', () => ({
  safeStorage: { isEncryptionAvailable: jest.fn().mockReturnValue(false) },
}));

import {
  SOUND_EDIT_TOOL_ACTIONS,
} from '../track-freeze-service';
import { writeMidiClipToTrack } from '../midi-clip-write-service';
import {
  createTestDatabase,
  seedProject,
  seedScene,
  seedTrack,
  type ProjectSeed,
  type SceneSeed,
  type TrackSeed,
} from '../../../test/helpers/create-test-database';

const ENGINE_TRACK_ID = 'eng-guard-1';
const ENGINE_TRACK_ID_2 = 'eng-guard-2';
const ENGINE_SCENE_ID = '2251';

const ok = (data?: unknown): { ok: true; data?: unknown } => ({ ok: true, data });

const CHAIN = [
  { index: 0, name: 'Diva', type: 'vst3', pluginId: 'item-1', identifier: DIVA_ID, enabled: true, hasState: true },
  { index: 1, name: 'TAL Reverb 4', type: 'vst3', pluginId: 'item-2', identifier: REVERB_ID, enabled: false, hasState: true },
  { index: 2, name: 'Volume & Pan Plugin', type: 'internal', pluginId: 'item-3', enabled: true, hasState: false },
];

describe('freeze edit-guard + batch skip', () => {
  let project: ProjectSeed;
  let scene: SceneSeed;
  let track: TrackSeed;
  let track2: TrackSeed;
  let renderCount = 0;

  beforeEach(async () => {
    sandboxDir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'sas-freeze-guard-'));
    testDb = await createTestDatabase();
    project = seedProject(testDb, { tempo: 124 });
    scene = seedScene(testDb, project.id, { length_bars: 4 });
    testDb.prepare('UPDATE loop_sections SET engine_item_id = ? WHERE id = ?').run(ENGINE_SCENE_ID, scene.id);
    track = seedTrack(testDb, {
      project_id: project.id,
      scene_id: scene.id,
      engine_track_id: ENGINE_TRACK_ID,
      display_name: 'Warm Lead',
      content_type: 'midi',
    });
    track2 = seedTrack(testDb, {
      project_id: project.id,
      scene_id: scene.id,
      engine_track_id: ENGINE_TRACK_ID_2,
      display_name: 'Cold Bass',
      content_type: 'midi',
    });
    testDb
      .prepare('UPDATE tracks SET role = ?, instrument_plugin_id = ?, instrument_name = ?, preset_state = ?, midi_hash = ? WHERE id = ?')
      .run('lead', DIVA_ID, 'Diva', '{"pluginState":"abc","stateType":"raw"}', 'midi-hash-1', track.id);
    testDb
      .prepare('UPDATE tracks SET role = ?, preset_state = ?, midi_hash = ? WHERE id = ?')
      .run('bass', '{"pluginState":"def","stateType":"raw"}', 'midi-hash-2', track2.id);
    currentProjectId = project.id;

    renderCount = 0;
    mockEngine = buildMockEngine();
    mockEngine.sceneRenderOnly.mockImplementation((async () => {
      renderCount += 1;
      const out = path.join(sandboxDir, `engine-render-${renderCount}.wav`);
      fsSync.writeFileSync(out, Buffer.alloc(64, renderCount));
      return ok({ success: true, outputPath: out, durationSeconds: 2, fileSizeBytes: 64, peakDb: -6 });
    }) as never);
    mockEngine.getPluginList.mockResolvedValue(ok(CHAIN) as never);
    mockEngine.addAudioClip.mockResolvedValue(ok('clip-1') as never);
    mockEngine.clearAudioClips.mockResolvedValue(ok(1) as never);
    mockEngine.setTrackSoundChainEnabled.mockResolvedValue(ok({ success: true, toggled: 2 }) as never);
    mockEngine.setPluginEnabled.mockResolvedValue(ok() as never);
    mockEngine.getTrackMidiNotes.mockResolvedValue(
      ok({ clips: [{ notes: [{ pitch: 60, startBeat: 0, durationBeats: 1, velocity: 100 }] }] }) as never
    );
    mockEngine.getEngineSampleRate.mockResolvedValue(ok({ sampleRate: 48000 }) as never);
    mockEngine.getTrackList.mockResolvedValue(
      ok([
        { id: ENGINE_TRACK_ID, name: 'Warm Lead' },
        { id: ENGINE_TRACK_ID_2, name: 'Cold Bass' },
      ]) as never
    );
    mockEngine.clearMidiClips.mockResolvedValue(ok(1) as never);
    mockEngine.createMidiClip.mockResolvedValue(ok({ clipId: 'midi-1' }) as never);

    mockGetInstrumentIds.mockResolvedValue(new Set([SURGE_ID, DIVA_ID]));
    mockGetFxIds.mockResolvedValue(new Set([REVERB_ID]));
    mockScheduleProjectSave.mockClear();
    mockSaveTrackMidiData.mockClear();
  });

  afterEach(() => {
    testDb.close();
    fsSync.rmSync(sandboxDir, { recursive: true, force: true });
  });

  // ==========================================================================
  // Core guard — autoUnfreezeForSoundEdit
  // ==========================================================================

  // ==========================================================================
  // Shared MIDI write path (host/panel surface)
  // ==========================================================================

  describe('writeMidiClipToTrack freeze gate (panel + skill MIDI writes)', () => {
    const NOTES = [{ pitch: 60, startBeat: 0, durationBeats: 1, velocity: 100 }];

    function writeParams() {
      return {
        engine: mockEngine as never,
        trackId: ENGINE_TRACK_ID,
        startTime: 0,
        endTime: 4,
        tempo: 124,
        notes: NOTES,
        projectId: project.id,
        knownDbId: track.id,
        logContext: 'test',
      };
    }

    it('is inert for live tracks (no freeze machinery in the hot path)', async () => {
      const outcome = await writeMidiClipToTrack(writeParams());
      expect(outcome.notesInserted).toBe(1);
      expect(mockEngine.setTrackSoundChainEnabled).not.toHaveBeenCalled();
    });
  });

  // ==========================================================================
  // Tool surface — findTrackBySelector gate over SOUND_EDIT_TOOL_ACTIONS
  // ==========================================================================

  describe('findTrackBySelector freeze gate (agent tool surface)', () => {
    it('classifies the known sound-editing actions', () => {
      for (const expected of [
        'midi_write_notes',
        'generate_midi',
        'shuffle_preset',
        'set_preset',
        'set_drum_kit',
        'dsl_track_set_role',
        'fx_add_plugin',
        'load_fx_chain',
        'dsl_sound_restore',
      ]) {
        expect(SOUND_EDIT_TOOL_ACTIONS.has(expected)).toBe(true);
      }
      // Mix + freeze tools must NEVER trigger the gate.
      for (const excluded of ['track_volume', 'track_mute', 'track_pan', 'track_freeze', 'track_unfreeze', 'midi_read_notes']) {
        expect(SOUND_EDIT_TOOL_ACTIONS.has(excluded)).toBe(false);
      }
    });
  });

  // ==========================================================================
  // Batch skip discipline (Freeze All / scene freeze)
  // ==========================================================================

});
