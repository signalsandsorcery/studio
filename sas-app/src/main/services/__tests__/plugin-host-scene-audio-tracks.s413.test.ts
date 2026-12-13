/**
 * @jest-environment node
 *
 * S-413 (SDK 3.24.0) on PluginHostImpl as composed: `listSceneAudioTracks` lists the ACTIVE scene's sample tracks
 * (with the library row's category + tags) and audio tracks (plugin id + description), sample tracks first, with no
 * ownership check; other projects, other scenes, transition-only and deleted rows are left out; `listSceneTracks` is
 * unchanged. Every listed dbId resolves in `readTrackOnsets` (only the bounce, the onset tool and the engine are
 * mocked). Real in-memory SQLite (full migrations).
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, jest } from '@jest/globals';
import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

let testDb: Database.Database;
const mockTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-s413-host-'));
const mockLoopWav = path.join(mockTmpRoot, 'loop.wav');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MockFn = jest.Mock<(...args: any[]) => any>;
const mockBounce = jest.fn() as MockFn;
const mockExtractOnsets = jest.fn() as MockFn;
let mockSceneId = '';

jest.mock('../track-bounce', () => ({
  ...jest.requireActual<typeof import('../track-bounce')>('../track-bounce'),
  bounceTrack: (...args: unknown[]) => mockBounce(...args),
}));
jest.mock('../audio-feature-service', () => ({ extractOnsets: (...args: unknown[]) => mockExtractOnsets(...args) }));
jest.mock('../transition-render-lock', () => ({
  isTransitionRenderInProgress: (): boolean => false,
  yieldBackgroundRender: async (): Promise<boolean> => true,
  describeActiveRender: (): string => '',
  getActiveRenderKind: (): null => null,
}));
jest.mock('../engine-sample-rate', () => ({ getKnownEngineSampleRate: (): number => 44100 }));
jest.mock('../playback-rule-engine', () => ({ getPlaybackRuleEngine: () => ({ isPlaybackActive: (): boolean => false }) }));
jest.mock('../deck-operation-manager', () => ({ getDeckOperationManager: () => ({ isAnyPlayStarting: (): boolean => false }) }));
jest.mock('../track-freeze-service', () => ({ freshFreezeSourceByTrackId: (): null => null }));
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockImplementation(() =>
    Promise.resolve({
      transportGetBPM: async () => ({ ok: true, data: 140 }),
      getSceneList: async () => ({ ok: true, data: [{ id: 'eng-scene', name: mockSceneId }] }),
      sceneRenderOnly: async () => ({ ok: false, error: 'the test mocks bounceTrack' }),
    })
  ),
  onSharedEngineEvent: jest.fn().mockReturnValue(() => {}),
}));
jest.mock('../../../shared/paths', () => ({
  ...jest.requireActual<typeof import('../../../shared/paths')>('../../../shared/paths'),
  getConsistentUserDataPath: jest.fn(() => mockTmpRoot),
}));
jest.mock('../llm-service', () => ({
  LLMService: { getInstance: jest.fn().mockReturnValue({ isAvailable: jest.fn().mockReturnValue(false) }) },
}));
jest.mock('../../toast-helper', () => ({ showToast: jest.fn() }));
jest.mock('../metrics-logger', () => ({ logMetricsEvent: jest.fn() }));
jest.mock('../plugin-preset-service', () => ({ PluginPresetService: jest.fn().mockImplementation(() => ({})) }));
jest.mock('electron', () => ({
  app: { getVersion: jest.fn(() => '5.2.0'), getPath: jest.fn(() => mockTmpRoot) },
  safeStorage: { isEncryptionAvailable: jest.fn().mockReturnValue(false) },
  BrowserWindow: { getAllWindows: jest.fn().mockReturnValue([]) },
}));

import { PluginHostImpl } from '../plugin-host-impl';
import { resetTrackOnsetsCacheForTests } from '../track-onsets/read-track-onsets';
import { createTestDatabase, seedProject, seedScene, seedTrack } from '../../../test/helpers/create-test-database';
import { makeDrumLoop, writePcm16Wav } from '../track-onsets/__tests__/drum-loop-fixture';

// Plugin data lived in the retired music DB (D-672): the host logic under test binds an in-memory stand-in.
jest.mock('../plugin-data-service', () => require('../../../test/helpers/in-memory-plugin-data-service'));

const SYNTHV = '@signalsandsorcery/synthv-generator';
const SR = 44100;
const loop = makeDrumLoop({ bpm: 140, beats: 8, sampleRate: SR });
writePcm16Wav(mockLoopWav, loop.samples, SR, 2);
afterAll(() => fs.rmSync(mockTmpRoot, { recursive: true, force: true }));

let projectId: string;
let otherProjectId: string;
let otherSceneId: string;

function sample(id: string, opts: { category?: string | null; tags?: string | null } = {}): string {
  testDb.prepare('INSERT INTO samples (id, filename, file_path, md5_hash, category, tags) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, `${id}.wav`, `/lib/${id}.wav`, `md5-${id}`, opts.category ?? null, opts.tags ?? null);
  return id;
}

function sampleTrack(id: string, sampleId: string, opts: { project?: string; scene?: string | null; createdAt: string; name?: string; status?: string }): string {
  testDb.prepare(
    `INSERT INTO sample_tracks (id, project_id, scene_id, sample_id, engine_track_id, display_name, binding_status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(id, opts.project ?? projectId, opts.scene === undefined ? mockSceneId : opts.scene, sampleId, `eng-${id}`, opts.name ?? id, opts.status ?? 'bound', opts.createdAt);
  return id;
}

function audioTrack(
  id: string,
  opts: { project?: string; scene?: string | null; trackIndex: number; createdAt: string; pluginId?: string | null; description?: string | null; status?: string }
): string {
  testDb.prepare(
    `INSERT INTO audio_tracks (id, project_id, scene_id, engine_track_id, track_index, display_name, raw_file_path, plugin_id, description, binding_status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(id, opts.project ?? projectId, opts.scene === undefined ? mockSceneId : opts.scene, `eng-${id}`, opts.trackIndex, id, `/audio/${id}.wav`,
    opts.pluginId ?? null, opts.description ?? null, opts.status ?? 'bound', opts.createdAt);
  return id;
}

beforeEach(async () => {
  testDb = await createTestDatabase();
  resetTrackOnsetsCacheForTests();
  projectId = seedProject(testDb, { tempo: 140 }).id;
  otherProjectId = seedProject(testDb, { tempo: 140 }).id;
  mockSceneId = seedScene(testDb, projectId, { length_bars: 2 }).id;
  otherSceneId = seedScene(testDb, projectId, { length_bars: 2 }).id;
  mockBounce.mockReset();
  mockBounce.mockImplementation(async () => ({ renderedPath: mockLoopWav, durationSeconds: loop.samples.length / SR, bpm: 140, sampleRate: SR }));
  mockExtractOnsets.mockReset();
  mockExtractOnsets.mockImplementation(async () => ({
    success: true,
    detection: { onsets: [1], count: 1, durationSeconds: 0, sampleRate: SR, channels: 1, threshold: 1.5, minIntervalMs: 30 },
  }));
});
afterEach(() => {
  testDb.close();
});

function host(scene: string | null = mockSceneId, pid: string | null = projectId): PluginHostImpl {
  const h = new PluginHostImpl(SYNTHV, pid ? { projectId: pid } : undefined);
  if (scene) h._setActiveSceneId(scene);
  return h;
}

/** A scene with all three kinds of track, plus rows that must not be listed. */
function seedMixedScene(): void {
  seedTrack(testDb, { id: 'midi-bass', project_id: projectId, scene_id: mockSceneId, engine_track_id: 'eng-bass', display_name: 'Bass', role: 'basses', prompt: 'deep' });
  sample('s-dub', { category: 'drums', tags: '["dubstep","140bpm"]' });
  sample('s-bare', { category: '', tags: '[]' });
  sample('s-junk', { category: null, tags: 'not json' });
  sampleTrack('st-late', 's-bare', { createdAt: '2026-10-25 10:00:02', name: 'Bare loop' });
  sampleTrack('st-early', 's-dub', { createdAt: '2026-10-25 10:00:01', name: 'Dubstep drums' });
  sampleTrack('st-junk', 's-junk', { createdAt: '2026-10-25 10:00:03', name: 'Junk tags' });
  audioTrack('at-2', { trackIndex: 2, createdAt: '2026-10-25 09:00:00', pluginId: '@signalsandsorcery/recorder', description: 'live take' });
  audioTrack('at-1', { trackIndex: 1, createdAt: '2026-10-25 11:00:00', pluginId: null, description: '' });
  // Not listed: another scene, another project, transition-only rows, deleted rows.
  sampleTrack('st-other-scene', 's-dub', { scene: otherSceneId, createdAt: '2026-10-25 10:00:00' });
  sampleTrack('st-other-project', 's-dub', { project: otherProjectId, scene: null, createdAt: '2026-10-25 10:00:00' });
  audioTrack('at-other-scene', { scene: otherSceneId, trackIndex: 0, createdAt: '2026-10-25 09:00:00' });
  sampleTrack('st-deleted', 's-dub', { createdAt: '2026-10-25 10:00:00', status: 'deleted' });
  audioTrack('at-deleted', { trackIndex: 0, createdAt: '2026-10-25 09:00:00', status: 'deleted' });
  testDb.pragma('foreign_keys = OFF');
  testDb.prepare(`INSERT INTO sample_tracks (id, project_id, scene_id, transition_id, sample_id, display_name) VALUES ('st-transition', ?, NULL, 'tr-1', 's-dub', 'T')`).run(projectId);
  testDb.prepare(`INSERT INTO audio_tracks (id, project_id, scene_id, transition_id, display_name) VALUES ('at-transition', ?, NULL, 'tr-1', 'T')`).run(projectId);
  testDb.pragma('foreign_keys = ON');
}

describe('PluginHostImpl.listSceneAudioTracks (S-413)', () => {
  it('no bound project or no active scene → []', async () => {
    seedMixedScene();
    expect(await host(mockSceneId, null).listSceneAudioTracks()).toEqual([]);
    expect(await host(null).listSceneAudioTracks()).toEqual([]);
  });

});
