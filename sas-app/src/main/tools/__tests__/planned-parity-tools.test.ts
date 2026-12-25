/**
 * Tests for the four planned host-ledger parity tools (2026-07 flip):
 *
 *   dsl_track_set_role          ← PluginHost.setTrackRole
 *   list_instruments            ← PluginHost.getAvailableInstruments
 *   dsl_set_instrument_sampler  ← PluginHost.setTrackInstrumentSampler
 *   export_track_audio          ← PluginHost.exportTrackAudio
 *
 * Per CLAUDE.md these run against a REAL in-memory SQLite DB with seed data —
 * only the audio engine, project binding, scan cache, render lock, and
 * sample-rate probe are mocked. findTrackBySelector runs for real against the
 * mocked engine track list.
 */

import Database from 'better-sqlite3';

let testDb: Database.Database;

const mockEngine = {
  getTrackList: jest.fn(),
  getSceneList: jest.fn(),
  loadBuiltInPlugin: jest.fn(),
  setSamplerMultiZone: jest.fn(),
  sceneRenderOnly: jest.fn(),
  transportGetBPM: jest.fn(),
};

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => mockEngine),
}));

const mockGetPluginIndexSafe = jest.fn();
jest.mock('../../../audio-engine/plugin-utils', () => ({
  getPluginIndexSafe: (...args: unknown[]) => mockGetPluginIndexSafe(...args),
  getInstrumentPluginIndexSafe: jest.fn(),
}));

const mockProjectBindingService = {
  getCurrentProject: jest.fn(),
};
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: mockProjectBindingService,
}));

jest.mock('../../services/debounced-project-save', () => ({
  scheduleProjectSave: jest.fn(),
}));

const mockGetAvailableInstruments = jest.fn();
let mockLooked = true;
jest.mock('../../services/plugin-scan-cache', () => ({
  pluginScanCache: {
    getAvailableInstruments: (...args: unknown[]) => mockGetAvailableInstruments(...args),
    get isCacheValid() { return mockLooked; },
  },
}));

// Render lock: execute the critical section inline; record the kind.
const mockWithLock = jest.fn(
  async (fn: () => Promise<unknown>, _opts?: unknown): Promise<unknown> => fn(),
);
jest.mock('../../services/transition-render-lock', () => ({
  getTransitionRenderLock: () => ({ withLock: mockWithLock }),
}));

jest.mock('../../services/engine-sample-rate', () => ({
  getEngineSampleRate: jest.fn(async () => 48000),
}));

import { dsl_track_set_role } from '../track-operations';
import { list_instruments, dsl_set_instrument_sampler } from '../rack-operations';
import {
  createTestDatabase,
  seedProject,
  seedScene,
  seedTrack,
} from '../../../test/helpers/create-test-database';
import { LLM_PROMPT_ROLES } from '../../../music-engine/constants/instrument-classification';
import { LegacyDatabaseRetiredError } from '../../../music-engine/legacy-db-retirement';

const SYNTH = '@signalsandsorcery/synth-generator';

interface SeededWorld {
  projectId: string;
  sceneId: string;
  trackDbId: string;
  engineTrackId: string;
}

function seedWorld(): SeededWorld {
  const project = seedProject(testDb);
  const scene = seedScene(testDb, project.id, { display_name: 'Verse', length_bars: 4 });
  const track = seedTrack(testDb, {
    project_id: project.id,
    scene_id: scene.id,
    engine_track_id: 'engine-track-1',
    display_name: 'Bass',
    role: 'bass',
    plugin_id: SYNTH,
  });
  mockProjectBindingService.getCurrentProject.mockReturnValue({ id: project.id, name: project.name });
  mockEngine.getTrackList.mockResolvedValue({
    ok: true,
    data: [{ id: 'engine-track-1', name: 'Bass', muted: false, soloed: false }],
  });
  return {
    projectId: project.id,
    sceneId: scene.id,
    trackDbId: track.id,
    engineTrackId: 'engine-track-1',
  };
}

beforeEach(async () => {
  jest.clearAllMocks();
  testDb = await createTestDatabase();
});

afterEach(() => {
  testDb.close();
});

// ---------------------------------------------------------------------------
// dsl_track_set_role
// ---------------------------------------------------------------------------

describe('dsl_track_set_role', () => {
  // Off a core project the generator row was the retired music DB's (D-672): the tool refuses after its gates. On a core
  // project it is core-routed (core-revise-role-sample.s639).
  it('off a core project refuses after the role and track gates, writing nothing', async () => {
    const w = seedWorld();
    await expect(dsl_track_set_role.handler({ track: 'Bass', role: 'pads' })).rejects.toBeInstanceOf(LegacyDatabaseRetiredError);
    const row = testDb.prepare('SELECT role FROM tracks WHERE id = ? AND project_id = ?').get(w.trackDbId, w.projectId) as { role: string };
    expect(row.role).toBe('bass');
  });

  it('rejects a non-canonical role with unsupported_value and the allowed list', async () => {
    seedWorld();
    const result = await dsl_track_set_role.handler({ track: 'Bass', role: 'kick' });
    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('unsupported_value');
    // The fix names the canonical vocabulary (plural forms).
    expect(result.remediation?.fix).toContain('kicks');
    expect(LLM_PROMPT_ROLES).not.toContain('kick');
  });

  it('fails with no_project_bound when nothing is bound', async () => {
    mockProjectBindingService.getCurrentProject.mockReturnValue(null);
    const result = await dsl_track_set_role.handler({ track: 'Bass', role: 'bass' });
    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('no_project_bound');
  });
});

// ---------------------------------------------------------------------------
// list_instruments
// ---------------------------------------------------------------------------

describe('list_instruments', () => {
  const DESCRIPTORS = [
    { pluginId: 'vst3:serum', name: 'Serum', manufacturer: 'Xfer', type: 'vst3', category: 'Synth' },
    { pluginId: 'au:pianoteq', name: 'Pianoteq 8', manufacturer: 'Modartt', type: 'au', category: 'Piano' },
  ];

  it('lists instruments with trimmed descriptor fields', async () => {
    mockGetAvailableInstruments.mockResolvedValue(DESCRIPTORS);
    const result = await list_instruments.handler({});
    expect(result.success).toBe(true);
    expect(result.changes).toMatchObject({ count: 2, total: 2 });
    expect((result.changes as { instruments: unknown[] }).instruments[0]).toEqual({
      pluginId: 'vst3:serum',
      name: 'Serum',
      manufacturer: 'Xfer',
      type: 'vst3',
    });
    expect(result.nextSteps?.[0].mcp?.tool).toBe('rack_set_instrument');
  });

  it('filters by query across name and manufacturer, case-insensitive', async () => {
    mockGetAvailableInstruments.mockResolvedValue(DESCRIPTORS);
    const result = await list_instruments.handler({ query: 'modartt' });
    expect(result.success).toBe(true);
    expect(result.changes).toMatchObject({ count: 1, total: 2 });
  });

  it('an empty list says that the plug-ins are still being looked for, and only then', async () => {
    mockGetAvailableInstruments.mockResolvedValue([]);
    mockLooked = false;
    try {
      for (const params of [{}, { query: 'serum' }]) {
        const early = await list_instruments.handler(params);
        expect(early).toMatchObject({ success: true, message: expect.stringContaining('still looking for plug-ins'), changes: { count: 0, notReady: true } });
      }
    } finally {
      mockLooked = true;
    }
    expect(await list_instruments.handler({})).toMatchObject({ message: 'No instrument plugins found in the scan cache', changes: { notReady: false } });
  });

  it('empty scan cache is a success with count 0, never a failure', async () => {
    mockGetAvailableInstruments.mockResolvedValue([]);
    const result = await list_instruments.handler({});
    expect(result.success).toBe(true);
    expect(result.changes).toMatchObject({ count: 0, total: 0 });
  });
});

// ---------------------------------------------------------------------------
// dsl_set_instrument_sampler
// ---------------------------------------------------------------------------

describe('dsl_set_instrument_sampler', () => {
  const ZONES = [
    { samplePath: '/samples/C3.wav', rootKey: 48, minKey: 0, maxKey: 59 },
    { samplePath: '/samples/C4.wav', rootKey: 60, minKey: 60, maxKey: 127 },
  ];

  function armEngineHappyPath(): void {
    // No existing Sampler → load one at index 0, then accept the zones.
    mockGetPluginIndexSafe.mockResolvedValue({ found: false });
    mockEngine.loadBuiltInPlugin.mockResolvedValue({ ok: true, data: { index: 0 } });
    mockEngine.setSamplerMultiZone.mockResolvedValue({ ok: true });
  }

  it('off a core project refuses after validation, before touching the engine (the core route applies zones)', async () => {
    seedWorld();
    armEngineHappyPath();
    await expect(
      dsl_set_instrument_sampler.handler({ track: 'Bass', name: 'Soft Piano', zones: ZONES }),
    ).rejects.toBeInstanceOf(LegacyDatabaseRetiredError);
    expect(mockEngine.setSamplerMultiZone).not.toHaveBeenCalled();
    expect(mockEngine.loadBuiltInPlugin).not.toHaveBeenCalled();
  });

  it('rejects overlapping zones with validation_failed before touching the engine', async () => {
    seedWorld();
    const result = await dsl_set_instrument_sampler.handler({
      track: 'Bass',
      name: 'Bad',
      zones: [
        { samplePath: '/a.wav', rootKey: 48, minKey: 0, maxKey: 64 },
        { samplePath: '/b.wav', rootKey: 60, minKey: 60, maxKey: 127 },
      ],
    });
    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('validation_failed');
    expect(mockEngine.setSamplerMultiZone).not.toHaveBeenCalled();
  });

  it('rejects out-of-range keys', async () => {
    seedWorld();
    const result = await dsl_set_instrument_sampler.handler({
      track: 'Bass',
      name: 'Bad',
      zones: [{ samplePath: '/a.wav', rootKey: 200, minKey: 0, maxKey: 127 }],
    });
    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('validation_failed');
  });
});

// ---------------------------------------------------------------------------
// export_track_audio
// ---------------------------------------------------------------------------
