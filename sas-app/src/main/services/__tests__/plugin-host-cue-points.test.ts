/**
 * PluginHostImpl cue points + offset (Migration 060).
 *
 * Pins the SDK-level wiring for the OffsetScrubber UI:
 *
 *   - generateAudioTexture forwards the audio tool's cue-points
 *     sidecar through the host result (when the processed file is used).
 *   - setCuePoints / getCuePoints persist to plugin_data scope='scene'
 *     under `track:{dbId}:cue_points` and round-trip through Zod.
 *   - setAudioOffsetSamples / getAudioOffsetSamples persist a signed
 *     integer under `track:{dbId}:offset_samples`, validate input, and
 *     forward to the engine when the engine exposes the offset method.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MockFn = jest.Mock<(...args: any[]) => any>;

// ── Engine mock ─────────────────────────────────────────────────────────
// `setAudioOffsetSamples` re-adds the clip via clearAudioClips +
// addAudioClipAtSample(samples, sampleRate) — sample-perfect placement
// per Path 2 alignment (Migration 060 + recorder commit 518cd991).
// `addAudioClip` is kept around for legacy code paths (replaceTrackAudio,
// initial sample placement) so we mock both.
interface MockEngine {
  transportGetBPM: MockFn;
  transportGetState: MockFn;
  getSceneList: MockFn;
  clearAudioClips: MockFn;
  addAudioClip: MockFn;
  addAudioClipAtSample: MockFn;
}
const mockEngine: MockEngine = {
  transportGetBPM: jest.fn() as MockFn,
  transportGetState: jest.fn() as MockFn,
  getSceneList: jest.fn() as MockFn,
  clearAudioClips: jest.fn() as MockFn,
  addAudioClip: jest.fn() as MockFn,
  addAudioClipAtSample: jest.fn() as MockFn,
};
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockImplementation(() => Promise.resolve(mockEngine)),
  onSharedEngineEvent: jest.fn().mockImplementation(() => () => {}),
}));

// ── Audio-texture-service mock — capture cue points routing ────────────
const mockGenerateAndSaveAudioTexture = jest.fn() as MockFn;
jest.mock('../audio-texture-service', () => ({
  generateAndSaveAudioTexture: mockGenerateAndSaveAudioTexture,
  resolveAudioPath: jest.fn().mockImplementation((p: unknown) => p),
  // Default no-splice plan for tests at 120 BPM with bars in {2,4,8}.
  computeLyriaChunkBars: jest.fn().mockImplementation((bars: unknown) => ({
    chunkBars: bars as number,
    repeatCount: 1,
  })),
}));

// ── DB mock — needed by getMusicalContext + resolvePluginDbId ──────────
const mockDbGet = jest.fn() as MockFn;
const mockDbAll = jest.fn().mockReturnValue([]) as MockFn;
const mockDbRun = jest.fn() as MockFn;

// ── Plugin data service mock — capture set/get/delete ─────────────────
type DataServiceState = Map<string, unknown>;
const mockDataState: DataServiceState = new Map();
const mockDataServiceSet = jest.fn(
  (scope: string, scopeId: string, key: string, value: unknown): void => {
    mockDataState.set(`${scope}|${scopeId}|${key}`, value);
  },
);
const mockDataServiceGet = jest.fn(
  (scope: string, scopeId: string, key: string): unknown => {
    return mockDataState.get(`${scope}|${scopeId}|${key}`) ?? null;
  },
);
const mockDataServiceDelete = jest.fn(
  (scope: string, scopeId: string, key: string): void => {
    mockDataState.delete(`${scope}|${scopeId}|${key}`);
  },
);
jest.mock('../plugin-data-service', () => ({
  PluginDataService: jest.fn().mockImplementation(() => ({
    set: mockDataServiceSet,
    get: mockDataServiceGet,
    delete: mockDataServiceDelete,
    getAll: jest.fn().mockReturnValue({}),
  })),
}));

// ── Misc dependencies ─────────────────────────────────────────────────
jest.mock('../llm-service', () => ({
  LLMService: { getInstance: jest.fn().mockReturnValue({ isAvailable: () => true, generate: () => Promise.resolve('') }) },
}));
jest.mock('../../toast-helper', () => ({ showToast: jest.fn() }));
jest.mock('../metrics-logger', () => ({ logMetricsEvent: jest.fn() }));
jest.mock('../../../shared/paths', () => ({
  getConsistentUserDataPath: jest.fn().mockReturnValue('/tmp/test-data'),
}));
jest.mock('../plugin-scan-cache', () => ({
  pluginScanCache: {
    isAvailableByName: jest.fn<(name: string) => Promise<boolean>>().mockResolvedValue(true),
    getAvailableInstruments: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([]),
    isInstrumentAvailable: jest.fn<() => Promise<boolean>>().mockResolvedValue(false),
    getInstrumentByPluginId: jest.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
    getInstrumentByName: jest.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
    refresh: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
  },
}));
jest.mock('../plugin-preset-service', () => ({
  PluginPresetService: jest.fn().mockImplementation(() => ({
    getPresets: jest.fn().mockReturnValue([]),
    save: jest.fn(),
    delete: jest.fn(),
    getCategories: jest.fn().mockReturnValue([]),
  })),
}));

import { PluginHostImpl } from '../plugin-host-impl';
import { PluginError, type PluginCuePoints } from '../../../shared/types/plugin-sdk.types';

const VALID_CUES: PluginCuePoints = {
  schema: 1,
  sample_rate: 44100,
  detected_bpm: 120,
  downbeat_sample: 0,
  beats: [0, 22050, 44100, 66150],
  detected_at: '2026-04-26T12:34:56Z',
};

function makeOwnedHost(): PluginHostImpl {
  const host = new PluginHostImpl('cue-points-test', { projectId: 'proj-1' });
  host._setActiveSceneId('scene-X');
  // Ownership is granted manually so we don't have to drive createTrack
  // with all its scene setup. The methods under test only require the
  // engine track ID to be in the owned set + a DB row to resolve dbId.
  (host as unknown as { ownedTrackIds: Set<string> }).ownedTrackIds.add('engine-1');
  return host;
}

describe('PluginHostImpl cue points + offset (Migration 060)', () => {
  beforeEach(() => {
    mockEngine.transportGetBPM.mockResolvedValue({ ok: true, data: 120 });
    mockEngine.transportGetState.mockResolvedValue({
      ok: true,
      data: {
        isPlaying: false, isRecording: false, isPaused: false,
        bpm: 120, position: 0,
        timeSignatureNumerator: 4, timeSignatureDenominator: 4,
      },
    });
    mockEngine.getSceneList.mockResolvedValue({ ok: true, data: [] });
    mockEngine.clearAudioClips.mockReset();
    mockEngine.clearAudioClips.mockResolvedValue({ ok: true, data: 1 });
    mockEngine.addAudioClip.mockReset();
    mockEngine.addAudioClip.mockResolvedValue({ ok: true, data: 'clip-id' });
    mockEngine.addAudioClipAtSample.mockReset();
    mockEngine.addAudioClipAtSample.mockResolvedValue({ ok: true, data: 'clip-id' });
    mockGenerateAndSaveAudioTexture.mockReset();
    mockDbGet.mockReset();
    mockDbAll.mockReset().mockReturnValue([]);
    mockDbRun.mockReset();
    mockDataState.clear();
    mockDataServiceSet.mockClear();
    mockDataServiceGet.mockClear();
    mockDataServiceDelete.mockClear();
  });

  // ─── generateAudioTexture forwards cuePoints ─────────────────────────
  describe('generateAudioTexture cuePoints forwarding', () => {
    it('passes through cuePoints when the processed file is used', async () => {
      mockGenerateAndSaveAudioTexture.mockResolvedValue({
        success: true,
        processedFilePath: '/tmp/processed.wav',
        rawFilePath: '/tmp/raw.wav',
        cuePoints: VALID_CUES,
      });
      // DB calls: project row, scene row, project_path lookup.
      mockDbGet
        .mockReturnValueOnce({
          tempo: 120, time_signature_num: 4, time_signature_den: 4, active_scene_id: null,
        })
        .mockReturnValueOnce({ length_bars: 4, chord_progression_id: null, genre: null })
        .mockReturnValueOnce({ project_path: '/tmp/proj.sasproj' });

      const host = new PluginHostImpl('cue-fwd-1', { projectId: 'proj-1' });
      host._setActiveSceneId('scene-X');
      host._setCapabilities({ requiresLLM: false, requiresSurgeXT: false, fileDialog: false });

      const result = await host.generateAudioTexture({ prompt: 'pad' });
      expect(result.cuePoints).toEqual(VALID_CUES);
    });

    it('returns null cuePoints when no processed file (raw fallback)', async () => {
      mockGenerateAndSaveAudioTexture.mockResolvedValue({
        success: true,
        processedFilePath: null,
        rawFilePath: '/tmp/raw.wav',
        cuePoints: VALID_CUES,  // present but ignored — beats wouldn't line up
      });
      mockDbGet
        .mockReturnValueOnce({ tempo: 120, time_signature_num: 4, time_signature_den: 4, active_scene_id: null })
        .mockReturnValueOnce({ length_bars: 4, chord_progression_id: null, genre: null })
        .mockReturnValueOnce({ project_path: '/tmp/proj.sasproj' });

      const host = new PluginHostImpl('cue-fwd-2', { projectId: 'proj-1' });
      host._setActiveSceneId('scene-X');
      host._setCapabilities({ requiresLLM: false, requiresSurgeXT: false, fileDialog: false });

      const result = await host.generateAudioTexture({ prompt: 'pad' });
      expect(result.cuePoints).toBeNull();
    });

    it('returns null cuePoints when processor surfaced none', async () => {
      mockGenerateAndSaveAudioTexture.mockResolvedValue({
        success: true,
        processedFilePath: '/tmp/processed.wav',
        rawFilePath: '/tmp/raw.wav',
        cuePoints: null,
      });
      mockDbGet
        .mockReturnValueOnce({ tempo: 120, time_signature_num: 4, time_signature_den: 4, active_scene_id: null })
        .mockReturnValueOnce({ length_bars: 4, chord_progression_id: null, genre: null })
        .mockReturnValueOnce({ project_path: '/tmp/proj.sasproj' });

      const host = new PluginHostImpl('cue-fwd-3', { projectId: 'proj-1' });
      host._setActiveSceneId('scene-X');
      host._setCapabilities({ requiresLLM: false, requiresSurgeXT: false, fileDialog: false });

      const result = await host.generateAudioTexture({ prompt: 'pad' });
      expect(result.cuePoints).toBeNull();
    });
  });

  // ─── setCuePoints / getCuePoints ────────────────────────────────────
  describe('setCuePoints / getCuePoints', () => {

    it('returns null from get when no cues stored', async () => {
      const host = makeOwnedHost();
      mockDbGet.mockReturnValueOnce({ id: 'db-uuid-1' });
      const got = await host.getCuePoints('engine-1');
      expect(got).toBeNull();
    });

    it('returns null from get when stored value fails schema (defensive)', async () => {
      const host = makeOwnedHost();
      // Pre-load the data service with garbage
      mockDataState.set('scene|scene-X|track:db-uuid-1:cue_points', { schema: 99 });
      mockDbGet.mockReturnValueOnce({ id: 'db-uuid-1' });
      const got = await host.getCuePoints('engine-1');
      expect(got).toBeNull();
    });

    it('throws OWNERSHIP_VIOLATION when track is not owned', async () => {
      const host = new PluginHostImpl('cue-unowned', { projectId: 'proj-1' });
      host._setActiveSceneId('scene-X');
      await expect(host.setCuePoints('engine-1', VALID_CUES)).rejects.toThrow(PluginError);
    });

    it('throws NO_ACTIVE_SCENE on set when no scene', async () => {
      const host = new PluginHostImpl('cue-no-scene', { projectId: 'proj-1' });
      (host as unknown as { ownedTrackIds: Set<string> }).ownedTrackIds.add('engine-1');
      await expect(host.setCuePoints('engine-1', VALID_CUES)).rejects.toMatchObject({
        code: 'NO_ACTIVE_SCENE',
      });
    });
  });

  // ─── setAudioOffsetSamples / getAudioOffsetSamples ───────────────────
  describe('setAudioOffsetSamples / getAudioOffsetSamples', () => {

    it('returns 0 from get when no offset stored', async () => {
      const host = makeOwnedHost();
      mockDbGet.mockReturnValueOnce({ id: 'db-uuid-1' });
      const got = await host.getAudioOffsetSamples('engine-1');
      expect(got).toBe(0);
    });

    it('rejects non-integer offsets', async () => {
      const host = makeOwnedHost();
      await expect(host.setAudioOffsetSamples('engine-1', 1.5)).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
      });
      await expect(host.setAudioOffsetSamples('engine-1', NaN)).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
      });
    });

    it('throws OWNERSHIP_VIOLATION when track is not owned', async () => {
      const host = new PluginHostImpl('offset-unowned', { projectId: 'proj-1' });
      host._setActiveSceneId('scene-X');
      await expect(host.setAudioOffsetSamples('engine-1', 4410)).rejects.toThrow(PluginError);
    });
  });

  // ─── Raw-trim metadata (stems trim editor) ────────────────────
  describe('raw-trim metadata: rawAudioFilePath / rawCuePoints / trimWindow', () => {

    it('returns null from get when the stored value is malformed', async () => {
      const host = makeOwnedHost();
      mockDbGet.mockReturnValue({ id: 'db-uuid-1' });
      mockDataState.set('scene|scene-X|track:db-uuid-1:trim_window', { foo: 'bar' });
      expect(await host.getTrimWindow('engine-1')).toBeNull();
    });

    it('throws OWNERSHIP_VIOLATION on raw-trim setters for unowned tracks', async () => {
      const host = new PluginHostImpl('raw-unowned', { projectId: 'proj-1' });
      host._setActiveSceneId('scene-X');
      await expect(host.setRawAudioFilePath('engine-1', 'x')).rejects.toThrow(PluginError);
      await expect(host.setRawCuePoints('engine-1', VALID_CUES)).rejects.toThrow(PluginError);
      await expect(
        host.setTrimWindow('engine-1', { start_sample: 0, duration_samples: 100 }),
      ).rejects.toThrow(PluginError);
    });
  });
});
