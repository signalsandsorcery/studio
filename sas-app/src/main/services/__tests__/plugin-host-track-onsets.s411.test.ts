/**
 * @jest-environment node
 *
 * S-411 (SDK 3.24.0) on PluginHostImpl as composed: `readTrackOnsets` gates the plugin's input (maxCount), reads the
 * host's OWN bound project, reads any track of it by DB id with no ownership check, and runs the production
 * derivation (track-onsets/read-track-onsets.ts) with the production defaults — only the bounce (`bounceTrack`), the
 * onset tool (`extractOnsets`), the render lock and the engine are mocked. Real in-memory SQLite.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, jest } from '@jest/globals';
import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

let testDb: Database.Database;
const mockTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-s411-host-'));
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
const mockPlayback = { active: false, starting: false };
const mockFreshFreeze = jest.fn((): { wavPath: string } | null => null);
jest.mock('../playback-rule-engine', () => ({ getPlaybackRuleEngine: () => ({ isPlaybackActive: (): boolean => mockPlayback.active }) }));
jest.mock('../deck-operation-manager', () => ({ getDeckOperationManager: () => ({ isAnyPlayStarting: (): boolean => mockPlayback.starting }) }));
jest.mock('../track-freeze-service', () => ({ freshFreezeSourceByTrackId: (...args: unknown[]) => mockFreshFreeze(...(args as [])) }));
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
import { wrapFramesFor } from '../track-onsets/onset-audio';
import { createTestDatabase, seedProject, seedSampleTrack, seedScene } from '../../../test/helpers/create-test-database';
import { makeDrumLoop, writePcm16Wav } from '../track-onsets/__tests__/drum-loop-fixture';

// Plugin data lived in the retired music DB (D-672): the host logic under test binds an in-memory stand-in.
jest.mock('../plugin-data-service', () => require('../../../test/helpers/in-memory-plugin-data-service'));

const SYNTHV = '@signalsandsorcery/synthv-generator';
const LOOPS = '@signalsandsorcery/loops';
const SR = 44100;
const loop = makeDrumLoop({ bpm: 140, beats: 8, sampleRate: SR });
writePcm16Wav(mockLoopWav, loop.samples, SR, 2);
afterAll(() => fs.rmSync(mockTmpRoot, { recursive: true, force: true }));

describe('PluginHostImpl.readTrackOnsets (S-411)', () => {
  let projectId: string;
  let otherProjectId: string;
  let loopTrackId: string;

  beforeEach(async () => {
    testDb = await createTestDatabase();
    resetTrackOnsetsCacheForTests();
    projectId = seedProject(testDb, { tempo: 140 }).id;
    otherProjectId = seedProject(testDb, { tempo: 140 }).id;
    mockSceneId = seedScene(testDb, projectId, { length_bars: 2 }).id;
    const otherScene = seedScene(testDb, otherProjectId, { length_bars: 2 }).id;
    // The loops panel's track — NOT the reading plugin's.
    loopTrackId = seedSampleTrack(testDb, { project_id: projectId, scene_id: mockSceneId, engine_track_id: 'eng-loop' }).id;
    seedSampleTrack(testDb, { project_id: otherProjectId, scene_id: otherScene, engine_track_id: 'eng-loop' }).id;
    testDb.prepare('INSERT INTO plugin_data (id, plugin_id, project_id, scope, scope_id, key, value) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('pd-owner', LOOPS, projectId, 'scene', mockSceneId, `track:${loopTrackId}:owner`, '1');
    mockPlayback.active = false;
    mockPlayback.starting = false;
    mockFreshFreeze.mockReset();
    mockFreshFreeze.mockReturnValue(null);
    mockBounce.mockReset();
    mockBounce.mockImplementation(async () => ({ renderedPath: mockLoopWav, durationSeconds: loop.samples.length / SR, bpm: 140, sampleRate: SR }));
    mockExtractOnsets.mockReset();
    const pad = wrapFramesFor(loop.samples.length, SR);
    const hits = [0, 2, 4, 6];
    mockExtractOnsets.mockImplementation(async () => ({
      success: true,
      detection: {
        onsets: hits.map((b) => (b * 60) / 140 + pad / SR),
        count: hits.length, durationSeconds: 0, sampleRate: SR, channels: 1, threshold: 1.5, minIntervalMs: 30,
      },
    }));
  });
  afterEach(() => {
    testDb.close();
  });

  const host = (pid: string | null = projectId): PluginHostImpl => new PluginHostImpl(SYNTHV, pid ? { projectId: pid } : undefined);

  it('bad maxCount (0, 2.5, 5000, "8") rejects with VALIDATION_ERROR — even with no project bound', async () => {
    for (const maxCount of [0, 2.5, 5000, '8' as unknown as number]) {
      await expect(host().readTrackOnsets(loopTrackId, { maxCount })).rejects.toMatchObject({
        name: 'PluginError',
        code: 'VALIDATION_ERROR',
        message: 'maxCount must be an integer from 1 to 4096',
      });
      await expect(host(null).readTrackOnsets(loopTrackId, { maxCount })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    }
    expect(mockBounce).not.toHaveBeenCalled();
  });

});
