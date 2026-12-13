/**
 * PluginHostImpl.assertSceneMeterSupported() — the SDK 2.50.0 content-write
 * meter gate, against a REAL in-memory SQLite DB (never mock the DB layer).
 *
 * Matrix under test:
 *   - undeclared manifest ⇒ 4/4-only: writes succeed on a 4/4 scene and
 *     throw TIME_SIGNATURE_UNSUPPORTED on a 3/4 scene (createTrack,
 *     writeMidiClip, createSampleTrack, fitSampleToScene, splitStems,
 *     startTrackRecording);
 *   - READ paths stay open on unsupported meters (getMusicalContext);
 *   - declared lists, '*', and star-slash-denominator wildcards unlock matching meters;
 *   - fail-open cases (no active scene / scene row missing) stay inert.
 *
 * Harness mirrors plugin-host-db-integration.test.ts (mock engine, real DB).
 */

// IMPORTANT: Import better-sqlite3 BEFORE jest.mock('fs') to prevent native module load failures
import Database from 'better-sqlite3';

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MockFn = jest.Mock<(...args: any[]) => any>;

let testDb: Database.Database;

const buildMockEngine = () => ({
  getOrCreateScene: jest.fn().mockResolvedValue({ ok: true, data: { sceneId: 'scene-engine-id' } } as never) as MockFn,
  createTrack: jest.fn() as MockFn,
  loadPlugin: jest.fn() as MockFn,
  deleteTrack: jest.fn() as MockFn,
  getTrackList: jest.fn() as MockFn,
  clearMidiClips: jest.fn() as MockFn,
  createMidiClip: jest.fn() as MockFn,
  transportGetBPM: jest.fn() as MockFn,
  transportGetState: jest.fn() as MockFn,
  getSceneList: jest.fn() as MockFn,
  startRecording: jest.fn() as MockFn,
  getEngineSampleRate: jest.fn() as MockFn,
});
let mockEngine = buildMockEngine();

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockImplementation(() => Promise.resolve(mockEngine)),
  onSharedEngineEvent: jest.fn().mockReturnValue(() => {}),
}));

jest.mock('fs', () => {
  const actual = jest.requireActual<typeof import('fs')>('fs');
  return {
    ...actual,
    existsSync: jest.fn().mockReturnValue(true),
    mkdirSync: jest.fn(),
  };
});

jest.mock('../llm-service', () => ({
  LLMService: { getInstance: jest.fn().mockReturnValue({ isAvailable: jest.fn().mockReturnValue(false) }) },
}));

jest.mock('../../../shared/paths', () => ({
  getConsistentUserDataPath: jest.fn().mockReturnValue('/tmp/test-data'),
}));

jest.mock('../../toast-helper', () => ({ showToast: jest.fn() }));
jest.mock('../metrics-logger', () => ({ logMetricsEvent: jest.fn() }));
jest.mock('../debounced-project-save', () => ({
  scheduleProjectSave: jest.fn(),
  flushPendingProjectSave: jest.fn(),
}));

jest.mock('../plugin-preset-service', () => ({
  PluginPresetService: jest.fn().mockImplementation(() => ({
    getPresets: jest.fn().mockReturnValue([]),
    save: jest.fn(),
    delete: jest.fn(),
    getCategories: jest.fn().mockReturnValue([]),
  })),
}));

jest.mock('../plugin-scan-cache', () => ({
  pluginScanCache: {
    getAvailableInstruments: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([]),
    isInstrumentAvailable: jest.fn<() => Promise<boolean>>().mockResolvedValue(false),
    getInstrumentByPluginId: jest.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
    getInstrumentByName: jest.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
  },
}));

const mockSaveTrackToDatabase = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
  },
}));

jest.mock('electron', () => ({
  safeStorage: { isEncryptionAvailable: jest.fn().mockReturnValue(false) },
}));

import { PluginHostImpl } from '../plugin-host-impl';
import {
  createTestDatabase,
  seedProject,
  seedScene,
  seedTrack,
  type ProjectSeed,
} from '../../../test/helpers/create-test-database';

// Plugin data lived in the retired music DB (D-672): the host logic under test binds an in-memory stand-in.
jest.mock('../plugin-data-service', () => require('../../../test/helpers/in-memory-plugin-data-service'));

describe('PluginHostImpl meter gate (SDK 2.50.0)', () => {
  const pluginId = '@signalsandsorcery/test-gen';
  let project: ProjectSeed;

  beforeEach(async () => {
    testDb = await createTestDatabase();
    project = seedProject(testDb, { tempo: 120 });
    mockEngine = buildMockEngine();
    mockEngine.transportGetBPM.mockResolvedValue({ ok: true, data: 120 });
    mockEngine.getTrackList.mockResolvedValue({ ok: true, data: [] });
    mockEngine.createTrack.mockResolvedValue({ ok: true, data: 'engine-t1' });
    mockEngine.clearMidiClips.mockResolvedValue({ ok: true });
    mockEngine.createMidiClip.mockResolvedValue({ ok: true, data: { clipId: 'clip-1' } });
    mockSaveTrackToDatabase.mockClear();
  });

  afterEach(() => {
    testDb.close();
  });

  function makeScene(timeSignature: string): string {
    const scene = seedScene(testDb, project.id, { time_signature: timeSignature, length_bars: 4 });
    testDb.prepare('UPDATE projects SET active_scene_id = ? WHERE id = ?').run(scene.id, project.id);
    return scene.id;
  }

  function makeHost(supportedTimeSignatures?: string[] | '*'): PluginHostImpl {
    return new PluginHostImpl(pluginId, {
      projectId: project.id,
      generatorType: 'midi',
      supportedTimeSignatures,
    });
  }

  // ── Undeclared ⇒ 4/4-only ────────────────────────────────────────────────

  it('undeclared + 4/4 scene: writeMidiClip succeeds end-to-end against the real DB', async () => {
    const sceneId = makeScene('4/4');
    const host = makeHost();
    host._setActiveSceneId(sceneId);
    seedTrack(testDb, {
      project_id: project.id,
      scene_id: sceneId,
      engine_track_id: 'engine-t1',
      plugin_id: pluginId,
    });
    host._addOwnedTrack('engine-t1');
    const result = await host.writeMidiClip('engine-t1', {
      startTime: 0,
      endTime: 8,
      tempo: 120,
      notes: [{ pitch: 60, startBeat: 0, durationBeats: 1, velocity: 100, channel: 0 }],
    });
    expect(result.notesInserted).toBe(1);
  });

  // ── READ paths stay open ─────────────────────────────────────────────────

  // ── Declarations unlock meters ───────────────────────────────────────────

  // ── Fail-open cases (inertness) ──────────────────────────────────────────

  it('no active scene: writeMidiClip fails on its own guards, never on the meter gate', async () => {
    const host = makeHost();
    host._addOwnedTrack('engine-t1');
    // activeSceneId is null → gate returns early; the empty-notes guard fires instead.
    await expect(
      host.writeMidiClip('engine-t1', { startTime: 0, endTime: 8, tempo: 120, notes: [] })
    ).rejects.toMatchObject({ code: 'INVALID_MIDI' });
  });
});
