/**
 * @jest-environment node
 *
 * (Main-process tools; jsdom lacks setImmediate, which archiver's zip
 * stream requires.)
 *
 * Tier-B "quick win" exclusion flips (2026-07-26):
 *
 *   export_midi_bundle   ← PluginHost.exportTracksAsMidiBundle (dialog-shell)
 *   user_sample_backup   ← user-samples:backup IPC (dialog-shell)
 *   user_sample_restore  ← user-samples:restore IPC (dialog-shell)
 *   track_reorder        ← PluginHost.reorderTracks (panel-ui)
 *   panel_reorder        ← plugin:reorder IPC (stale 'unwired' exclusion)
 *
 * Real in-memory SQLite + real PluginDataService + real SMF/zip writers;
 * engine, registry, sort-order store, and the sample-library service mocked.
 */

import Database from 'better-sqlite3';

let testDb: Database.Database;

const mockEngine = {
  getTrackList: jest.fn(),
  getTrackMidiNotes: jest.fn(),
  transportGetBPM: jest.fn(),
};
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => mockEngine),
}));

const mockProjectBindingService = {
  getCurrentProject: jest.fn(),
};
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: mockProjectBindingService,
}));

const mockBackupToZip = jest.fn();
const mockRestoreFromZip = jest.fn();
jest.mock('../../services/user-sample-library-service', () => ({
  UserSampleLibraryService: {
    backupToZip: (...a: unknown[]) => mockBackupToZip(...a),
    restoreFromZip: (...a: unknown[]) => mockRestoreFromZip(...a),
  },
}));

const mockSetSortOrder = jest.fn();
const mockGetAllPlugins = jest.fn();
jest.mock('../../services/plugin-registry', () => ({
  PluginRegistry: {
    getInstance: () => ({
      getAllPlugins: () => mockGetAllPlugins(),
      setSortOrder: (...a: unknown[]) => mockSetSortOrder(...a),
    }),
  },
}));

const mockSetPersistedSortOrder = jest.fn();
jest.mock('../../services/plugin-sort-order-store', () => ({
  setPersistedSortOrder: (...a: unknown[]) => mockSetPersistedSortOrder(...a),
}));

import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { user_sample_backup, user_sample_restore } from '../user-sample-tools';
import { track_reorder } from '../track-operations';
import { panel_reorder } from '../plugin-management-tools';
import { LegacyDatabaseRetiredError } from '../../../music-engine/legacy-db-retirement';
import {
  createTestDatabase,
  seedProject,
  seedScene,
  seedTrack,
} from '../../../test/helpers/create-test-database';

const SYNTH = '@signalsandsorcery/synth-generator';
const DRUM = '@signalsandsorcery/drum-generator';

let tmpDir: string;

beforeEach(async () => {
  jest.clearAllMocks();
  testDb = await createTestDatabase();
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sas-tier-b-'));
});

afterEach(async () => {
  testDb.close();
  await fs.rm(tmpDir, { recursive: true, force: true });
});

interface World {
  projectId: string;
  sceneId: string;
  kickDbId: string;
  bassDbId: string;
}

function seedWorld(): World {
  const project = seedProject(testDb);
  const scene = seedScene(testDb, project.id, { display_name: 'Verse', length_bars: 4 });
  const kick = seedTrack(testDb, {
    project_id: project.id,
    scene_id: scene.id,
    engine_track_id: 'eng-kick',
    display_name: 'Kick',
    role: 'kicks',
    plugin_id: DRUM,
  });
  const bass = seedTrack(testDb, {
    project_id: project.id,
    scene_id: scene.id,
    engine_track_id: 'eng-bass',
    display_name: 'Bass',
    role: 'bass',
    plugin_id: SYNTH,
  });
  mockProjectBindingService.getCurrentProject.mockReturnValue({
    id: project.id,
    name: project.name,
    activeSceneId: scene.id,
  });
  mockEngine.getTrackList.mockResolvedValue({
    ok: true,
    data: [
      { id: 'eng-kick', name: 'Kick', muted: false, soloed: false },
      { id: 'eng-bass', name: 'Bass', muted: false, soloed: false },
    ],
  });
  return { projectId: project.id, sceneId: scene.id, kickDbId: kick.id, bassDbId: bass.id };
}

// ---------------------------------------------------------------------------
// user_sample_backup / user_sample_restore
// ---------------------------------------------------------------------------

describe('user_sample_backup / user_sample_restore', () => {
  it('backup appends .zip, calls the service with the expanded path, reports bytes', async () => {
    mockBackupToZip.mockResolvedValue({ success: true, bytes: 4242 });
    const out = path.join(tmpDir, 'lib-backup');
    const result = await user_sample_backup.handler({ output: out });
    expect(result.success).toBe(true);
    expect(mockBackupToZip).toHaveBeenCalledWith(`${out}.zip`);
    expect(result.changes).toMatchObject({ outputPath: `${out}.zip`, bytes: 4242 });
  });

  it('backup maps the empty-library service error to a useful suggestion', async () => {
    mockBackupToZip.mockResolvedValue({ success: false, error: 'No imported samples to back up yet.' });
    const result = await user_sample_backup.handler({ output: path.join(tmpDir, 'b.zip') });
    expect(result.success).toBe(false);
    expect(result.suggestion).toMatch(/user_sample_scan/);
  });

  it('restore validates the zip exists before touching the service', async () => {
    const result = await user_sample_restore.handler({
      input: path.join(tmpDir, 'missing.zip'),
    });
    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('fs_path_invalid');
    expect(mockRestoreFromZip).not.toHaveBeenCalled();
  });

  it('restore reports imported/skipped counts', async () => {
    const zip = path.join(tmpDir, 'lib.zip');
    await fs.writeFile(zip, 'PKfake');
    mockRestoreFromZip.mockResolvedValue({ success: true, imported: 3, skipped: 1 });
    const result = await user_sample_restore.handler({ input: zip });
    expect(result.success).toBe(true);
    expect(result.changes).toMatchObject({ imported: 3, skipped: 1 });
  });
});

// ---------------------------------------------------------------------------
// track_reorder
// ---------------------------------------------------------------------------

describe('track_reorder', () => {
  // Off a core project the panel rows were the retired music DB's (D-672): the tool refuses after resolving the tracks.
  // On a core project it is core-routed (core-tool-handlers, core-track-reorder-busid.s509).
  it('off a core project refuses after the selectors resolve', async () => {
    seedWorld();
    await expect(track_reorder.handler({ tracks: ['Bass', 'Kick'] })).rejects.toBeInstanceOf(LegacyDatabaseRetiredError);
  });

  it('rejects fewer than two tracks', async () => {
    seedWorld();
    const result = await track_reorder.handler({ tracks: ['Kick'] });
    expect(result.success).toBe(false);
    expect(result.error).toBe('too few tracks');
  });

});

// ---------------------------------------------------------------------------
// panel_reorder
// ---------------------------------------------------------------------------

describe('panel_reorder', () => {
  const PANELS = [
    { plugin: { id: '@sas/synth', displayName: 'Synth' } },
    { plugin: { id: '@sas/drums', displayName: 'Drums' } },
    { plugin: { id: '@sas/loops', displayName: 'Loops' } },
  ];

  it('mentioned panels lead in given order; the rest keep their relative order; both stores written', async () => {
    mockGetAllPlugins.mockReturnValue(PANELS);
    const result = await panel_reorder.handler({ panels: ['Drums', 'loops'] });
    expect(result.success).toBe(true);
    expect(result.changes).toMatchObject({ order: ['Drums', 'Loops', 'Synth'] });
    expect(mockSetSortOrder.mock.calls).toEqual([
      ['@sas/drums', 0],
      ['@sas/loops', 1],
      ['@sas/synth', 2],
    ]);
    expect(mockSetPersistedSortOrder.mock.calls).toEqual(mockSetSortOrder.mock.calls);
  });

  it('unknown panel name fails with the known-panel list', async () => {
    mockGetAllPlugins.mockReturnValue(PANELS);
    const result = await panel_reorder.handler({ panels: ['Drums', 'Theremin'] });
    expect(result.success).toBe(false);
    expect(result.suggestion).toMatch(/Synth, Drums, Loops/);
    expect(mockSetPersistedSortOrder).not.toHaveBeenCalled();
  });
});
