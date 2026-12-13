/**
 * S-040 (3, path iv): dsl_generate_fill's preset apply (`applyPresetToTrack`)
 * never loads a second Surge XT on a FAILED plugin-chain read (Steve, D-027:
 * "6 other doubling paths (Rec.)"). A failed read returns the typed
 * `chain_unreadable`: the just-created fill track is rolled back (the tool's
 * existing failure path) and nothing was loaded on it.
 *
 * Harness: fill-tools.test.ts's (plugin-utils is the mocked engine boundary).
 */

import Database from 'better-sqlite3';

// ── Real in-memory DB (seeded per-test) ──────────────────────────────────────
let db: Database.Database;

// ── Engine mock ──────────────────────────────────────────────────────────────
const mockEngine = {
  getTrackList: jest.fn(),
  getTrackMidiNotes: jest.fn(),
  createMidiClip: jest.fn(),
  clearMidiClips: jest.fn(),
  transportGetBPM: jest.fn(),
  loadPlugin: jest.fn(),
  setPluginState: jest.fn(),
  deleteTrack: jest.fn(),
};

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockResolvedValue(mockEngine),
}));

// ── project-binding-service mock ─────────────────────────────────────────────
const mockProjectBindingService = {
  getCurrentProject: jest.fn(),
  // listScenesInCurrentProject is referenced by findSceneBySelector; harmless here.
};

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: mockProjectBindingService,
}));

// ── createTrackWithEngine mock (track creation is engine-side) ────────────────
const mockCreateTrackWithEngine = jest.fn();
jest.mock('../../services/track-service', () => ({
  createTrackWithEngine: (...args: unknown[]) => mockCreateTrackWithEngine(...args),
}));

// ── preset service + plugin index mocks ──────────────────────────────────────
const mockGetRandomPreset = jest.fn();
jest.mock('../../../music-engine/services/engine-preset-service', () => ({
  enginePresetService: { getRandomPreset: (...a: unknown[]) => mockGetRandomPreset(...a) },
}));

const mockBuildPresetCategory = jest.fn();
jest.mock('../../../music-engine/services/note-range-analyzer', () => ({
  buildPresetCategory: (...a: unknown[]) => mockBuildPresetCategory(...a),
}));

const mockGetPluginIndexSafe = jest.fn();
jest.mock('../../../audio-engine/plugin-utils', () => ({
  getPluginIndexSafe: (...a: unknown[]) => mockGetPluginIndexSafe(...a),
}));

jest.mock('../../services/debounced-project-save', () => ({
  scheduleProjectSave: jest.fn(),
}));

import { dsl_generate_fill } from '../fill-tools';
import { RPC_TIMEOUT } from '../../../audio-engine/bridge-interface';

// ── DB seed helpers ──────────────────────────────────────────────────────────
function freshDb(): void {
  db = new Database(':memory:');
  db.exec(`
    CREATE TABLE tracks (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      scene_id TEXT,
      engine_track_id TEXT,
      display_name TEXT,
      role TEXT,
      plugin_id TEXT,
      binding_status TEXT DEFAULT 'active'
    );
    CREATE TABLE plugin_data (
      id TEXT PRIMARY KEY,
      plugin_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      key TEXT NOT NULL,
      value TEXT,
      updated_at INTEGER,
      UNIQUE(plugin_id, project_id, scope, scope_id, key)
    );
  `);
}

describe('S-040: dsl_generate_fill never loads Surge XT on a failed chain read', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    freshDb();
    mockProjectBindingService.getCurrentProject.mockReturnValue({ id: 'project-uuid', name: 'Test', activeSceneId: 'scene-uuid' });
    mockEngine.transportGetBPM.mockResolvedValue({ ok: true, data: 120 });
    mockEngine.createMidiClip.mockResolvedValue({ ok: true, data: 8 });
    mockEngine.loadPlugin.mockResolvedValue({ ok: true, data: 0 });
    mockEngine.setPluginState.mockResolvedValue({ ok: true });
    mockEngine.deleteTrack.mockResolvedValue({ ok: true });
    mockBuildPresetCategory.mockReturnValue('snares');
    mockGetRandomPreset.mockResolvedValue({ name: 'Punchy Snare', category: 'snares', state: 'base64-state' });
    mockCreateTrackWithEngine.mockResolvedValue({
      trackId: 'db-fill-1',
      engineTrackId: 'engine-fill-2002',
      trackName: 'Fill (snare-roll)',
      fromPool: false,
    });
  });

  afterEach(() => {
    db.close();
  });

  it('a timed-out read (retried once) → error chain_unreadable, retryable; no load, no preset, the fill track rolled back', async () => {
    mockGetPluginIndexSafe.mockResolvedValue({
      found: false,
      pluginIndex: -1,
      error: 'Failed to get plugin list for track engine-fill-2002: timed out',
      readFailed: true,
      errorCode: RPC_TIMEOUT,
    });

    const res = await dsl_generate_fill.handler({ family: 'snare-roll', density: 'dense', bars: 4 });

    expect(res.success).toBe(false);
    expect(res.error).toBe('chain_unreadable');
    expect(res.remediation).toMatchObject({ category: 'engine_unreachable', retryable: true });
    expect((res.remediation as { reason: string }).reason).toMatch(/so Surge XT was not loaded/);
    expect(mockGetPluginIndexSafe).toHaveBeenCalledTimes(2);
    expect(mockEngine.loadPlugin).not.toHaveBeenCalled();
    expect(mockEngine.setPluginState).not.toHaveBeenCalled();
    expect(mockEngine.createMidiClip).not.toHaveBeenCalled();
    expect(mockEngine.deleteTrack).toHaveBeenCalledWith('engine-fill-2002');
  });

  it('a SUCCESSFUL read listing no Surge XT still loads it (the legitimate empty chain)', async () => {
    mockGetPluginIndexSafe
      .mockResolvedValueOnce({ found: false, pluginIndex: -1, error: 'Plugin "Surge XT" not found' })
      .mockResolvedValueOnce({ found: true, pluginIndex: 0, pluginInfo: { name: 'Surge XT' } });

    const res = await dsl_generate_fill.handler({ family: 'snare-roll', density: 'dense', bars: 4 });

    expect(res.success).toBe(true);
    expect(mockEngine.loadPlugin).toHaveBeenCalledTimes(1);
  });
});
