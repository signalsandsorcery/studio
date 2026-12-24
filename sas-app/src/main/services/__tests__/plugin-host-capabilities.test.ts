/**
 * Tests for PluginHostImpl Phase 2 capabilities
 *
 * Verifies:
 * - httpRequest capability gating (network allowedHosts)
 * - Secrets (storeSecret, getSecret, deleteSecret, plugin scoping)
 * - File system (importFile, downloadFile)
 * - Sample library (getSamples, getSampleById, importSamples, createSampleTrack, deleteSampleTrack, getPluginSampleTracks)
 * - Audio generation (generateAudioTexture)
 * - auditionNote ownership
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';

// Type for mock engine — uses jest.Mock<any> to avoid complex generic inference issues
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MockFn = jest.Mock<(...args: any[]) => any>;

interface MockEngine {
  createTrack: MockFn;
  addTrackToScene: MockFn;
  loadPlugin: MockFn;
  deleteTrack: MockFn;
  getTrackList: MockFn;
  getPluginList: MockFn;
  setTrackMute: MockFn;
  setTrackSolo: MockFn;
  setTrackVolume: MockFn;
  setTrackPan: MockFn;
  setTrackName: MockFn;
  setTrackAppId: MockFn;
  clearMidiClips: MockFn;
  createMidiClip: MockFn;
  addAudioClip: MockFn;
  setPluginState: MockFn;
  getPluginState: MockFn;
  removePlugin: MockFn;
  transportGetBPM: MockFn;
  transportGetState: MockFn;
  getSceneList: MockFn;
  getOrCreateScene: MockFn;
  projectSave: MockFn;
  // SDK 2.1.0 — recorder
  listInputDevices: MockFn;
  startRecording: MockFn;
  markRecordingChunkBoundary: MockFn;
  stopRecording: MockFn;
  // SDK 2.2.0 — platform-owned input device + latency
  getCurrentAudioInputDevice: MockFn;
  getRecordingLatencyOffsetSamples: MockFn;
  // SDK 2.3.0 — input level + clip indicator (Phase 8.10)
  getRecordingInputLevel: MockFn;
  clearRecordingInputClipIndicator: MockFn;
}

// Build mock engine inside the factory to avoid hoisting issues
const buildMockEngine = (): MockEngine => ({
  createTrack: jest.fn() as MockFn,
  addTrackToScene: jest.fn() as MockFn,
  loadPlugin: jest.fn() as MockFn,
  deleteTrack: jest.fn() as MockFn,
  getTrackList: jest.fn() as MockFn,
  getPluginList: jest.fn() as MockFn,
  setTrackMute: jest.fn() as MockFn,
  setTrackSolo: jest.fn() as MockFn,
  setTrackVolume: jest.fn() as MockFn,
  setTrackPan: jest.fn() as MockFn,
  setTrackName: jest.fn() as MockFn,
  setTrackAppId: jest.fn() as MockFn,
  clearMidiClips: jest.fn() as MockFn,
  createMidiClip: jest.fn() as MockFn,
  addAudioClip: jest.fn() as MockFn,
  setPluginState: jest.fn() as MockFn,
  getPluginState: jest.fn() as MockFn,
  removePlugin: jest.fn() as MockFn,
  transportGetBPM: jest.fn() as MockFn,
  transportGetState: jest.fn() as MockFn,
  getSceneList: jest.fn() as MockFn,
  getOrCreateScene: jest.fn() as MockFn,
  projectSave: jest.fn() as MockFn,
  // SDK 2.1.0 — recorder
  listInputDevices: jest.fn() as MockFn,
  startRecording: jest.fn() as MockFn,
  markRecordingChunkBoundary: jest.fn() as MockFn,
  stopRecording: jest.fn() as MockFn,
  // SDK 2.2.0 — platform-owned input device + latency
  getCurrentAudioInputDevice: jest.fn() as MockFn,
  getRecordingLatencyOffsetSamples: jest.fn() as MockFn,
  // SDK 2.3.0 — input level + clip indicator (Phase 8.10)
  getRecordingInputLevel: jest.fn() as MockFn,
  clearRecordingInputClipIndicator: jest.fn() as MockFn,
});

// Shared reference that tests can access
let mockEngine: MockEngine = buildMockEngine();

// Mock getSharedEngine
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockImplementation(() => Promise.resolve(mockEngine)),
  onSharedEngineEvent: jest.fn().mockImplementation(() => {
    return () => { /* noop unsub */ };
  }),
}));

// Mock fs for file validation
jest.mock('fs', () => ({
  existsSync: jest.fn().mockReturnValue(true),
  mkdirSync: jest.fn(),
}));

// Mock fs/promises
jest.mock('fs/promises', () => ({
  writeFile: (jest.fn() as MockFn).mockResolvedValue(undefined),
  copyFile: (jest.fn() as MockFn).mockResolvedValue(undefined),
  mkdir: (jest.fn() as MockFn).mockResolvedValue(undefined),
}));

// Mock the LLM service
jest.mock('../llm-service', () => ({
  LLMService: {
    getInstance: jest.fn().mockReturnValue({
      isAvailable: jest.fn().mockReturnValue(true),
      generate: jest.fn<() => Promise<string>>().mockResolvedValue('test response'),
    }),
  },
}));

// Mock MidiProcessor
jest.mock('../../../services/midi/post-processing/midi-processor', () => ({
  MidiProcessor: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    processClipSpec: jest.fn().mockImplementation((spec: any) => spec),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    clampToRegister: jest.fn().mockImplementation((spec: any) => spec),
  },
}));

// Mock paths — keep the real pure helpers (toPosixPath etc.), pin only the
// data dir.
jest.mock('../../../shared/paths', () => ({
  ...jest.requireActual<typeof import('../../../shared/paths')>('../../../shared/paths'),
  getConsistentUserDataPath: jest.fn().mockReturnValue('/tmp/test-data'),
}));

// Mock ipc for registerSampleTrackIdMapping / clearSingleSampleTrackIdMapping
jest.mock('../../ipc', () => ({
  registerSampleTrackIdMapping: jest.fn(),
  clearSingleSampleTrackIdMapping: jest.fn(),
}));

// Mock toast-helper
jest.mock('../../toast-helper', () => ({
  showToast: jest.fn(),
}));

// Mock plugin-preset-service
jest.mock('../plugin-preset-service', () => ({
  PluginPresetService: jest.fn().mockImplementation(() => ({
    getPresets: jest.fn().mockReturnValue([]),
    save: jest.fn().mockReturnValue({ id: 'preset-1', name: 'Test', category: null, isBuiltIn: false, data: {} }),
    delete: jest.fn().mockReturnValue(true),
    getCategories: jest.fn().mockReturnValue([]),
  })),
}));

// Mock metrics-logger
jest.mock('../metrics-logger', () => ({
  logMetricsEvent: jest.fn(),
}));

// Plugin secrets (PluginDataService and secrets)
// Plugin secrets live in the settings store (pluginSecrets: plugin id → name → { value, method }); D-672 retired the DB
const settingsData: Record<string, unknown> = {};
jest.mock('../../config-store', () => ({
  store: {
    get: (key: string): unknown => settingsData[key],
    set: (key: string, value: unknown): void => { settingsData[key] = value; },
  },
}));
function storedSecret(pluginId: string, key: string): { value: string; method: string } | undefined {
  return ((settingsData.pluginSecrets ?? {}) as Record<string, Record<string, { value: string; method: string }>>)[pluginId]?.[key];
}

// Mock uuid
jest.mock('uuid', () => ({
  v4: jest.fn().mockReturnValue('test-uuid'),
}));

// Mock electron (for safeStorage in secrets — not available in test, falls back to base64)
jest.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: jest.fn().mockReturnValue(false),
  },
  BrowserWindow: {
    getAllWindows: jest.fn().mockReturnValue([]),
  },
  dialog: {},
}));

// --- Sample library service mock ---
const mockSampleLibraryService = {
  getAllSamples: jest.fn() as MockFn,
  getFilteredSamples: jest.fn() as MockFn,
  getSampleById: jest.fn() as MockFn,
  getSampleTrackById: jest.fn() as MockFn,
  createSampleTrack: jest.fn() as MockFn,
  updateSampleTrack: jest.fn() as MockFn,
  deleteSampleTrack: jest.fn() as MockFn,
  getSampleTracksForScene: jest.fn() as MockFn,
};

jest.mock('../sample-library-service', () => ({
  getSampleLibraryService: jest.fn().mockReturnValue(mockSampleLibraryService),
}));

// --- Sample ingestion service mock ---
const mockSampleIngestionService = {
  importSingleFile: jest.fn() as MockFn,
};

jest.mock('../sample-ingestion-service', () => ({
  getSampleIngestionService: jest.fn().mockReturnValue(mockSampleIngestionService),
}));

// --- Audio texture service mock ---
const mockGenerateAndSaveAudioTexture = jest.fn() as MockFn;
jest.mock('../audio-texture-service', () => ({
  generateAndSaveAudioTexture: mockGenerateAndSaveAudioTexture,
  // Default no-splice plan — tests use scenes that fit Lyria in one chunk.
  computeLyriaChunkBars: jest.fn().mockImplementation((bars: unknown) => ({
    chunkBars: bars as number,
    repeatCount: 1,
  })),
}));

// Import after mocks
import * as projectSamples from '../core-project-samples';
import { PluginHostImpl } from '../plugin-host-impl';
import { PluginError } from '../../../shared/types/plugin-sdk.types';

// Plugin data lived in the retired music DB (D-672): the host logic under test binds an in-memory stand-in.
jest.mock('../plugin-data-service', () => require('../../../test/helpers/in-memory-plugin-data-service'));

describe('PluginHostImpl Phase 2 Capabilities', () => {
  let host: PluginHostImpl;

  beforeEach(() => {
    mockEngine = buildMockEngine();
    host = new PluginHostImpl('test-plugin', { maxTracks: 16 });
    // The atomic birth saga refuses creation with no project id (production
    // hosts lazy-bind this on IPC dispatch).
    host._setProjectId('test-project-id');

    // Set default mock responses for engine
    mockEngine.createTrack.mockResolvedValue({ ok: true, data: 'track-guid-123' });
    mockEngine.addTrackToScene.mockResolvedValue({ ok: true });
    mockEngine.loadPlugin.mockResolvedValue({ ok: true });
    mockEngine.deleteTrack.mockResolvedValue({ ok: true });
    mockEngine.getTrackList.mockResolvedValue({ ok: true, data: [] });
    mockEngine.getPluginList.mockResolvedValue({ ok: true, data: [] });
    mockEngine.setTrackMute.mockResolvedValue({ ok: true });
    mockEngine.setTrackSolo.mockResolvedValue({ ok: true });
    mockEngine.setTrackVolume.mockResolvedValue({ ok: true });
    mockEngine.projectSave.mockResolvedValue({ ok: true });
    mockEngine.setTrackPan.mockResolvedValue({ ok: true });
    mockEngine.setTrackName.mockResolvedValue({ ok: true });
    mockEngine.setTrackAppId.mockResolvedValue({ ok: true });
    mockEngine.clearMidiClips.mockResolvedValue({ ok: true });
    mockEngine.createMidiClip.mockResolvedValue({ ok: true });
    mockEngine.addAudioClip.mockResolvedValue({ ok: true });
    mockEngine.setPluginState.mockResolvedValue({ ok: true });
    mockEngine.getPluginState.mockResolvedValue({ ok: true, data: 'base64state' });
    mockEngine.removePlugin.mockResolvedValue({ ok: true });
    mockEngine.transportGetBPM.mockResolvedValue({ ok: true, data: 120 });
    mockEngine.transportGetState.mockResolvedValue({
      ok: true,
      data: {
        isPlaying: false,
        isRecording: false,
        isPaused: false,
        bpm: 120,
        position: 0,
        timeSignatureNumerator: 4,
        timeSignatureDenominator: 4,
      },
    });
    mockEngine.getSceneList.mockResolvedValue({ ok: true, data: [] });
    mockEngine.getOrCreateScene.mockResolvedValue({ ok: true, data: { sceneId: 'engine-scene-1', created: false } });

    // Reset global.fetch mock
    global.fetch = jest.fn() as MockFn;

    // Reset sample library mocks
    mockSampleLibraryService.getAllSamples.mockReturnValue([]);
    mockSampleLibraryService.getFilteredSamples.mockReturnValue([]);
    mockSampleLibraryService.getSampleById.mockReturnValue(null);
    mockSampleLibraryService.createSampleTrack.mockReturnValue({ id: 'st-1', displayName: 'kick.wav', sampleId: 'sample-1' });
    mockSampleLibraryService.getSampleTrackById.mockReturnValue(null);
    mockSampleLibraryService.deleteSampleTrack.mockReturnValue(undefined);
    mockSampleLibraryService.getSampleTracksForScene.mockReturnValue([]);

    // Reset sample ingestion mocks
    mockSampleIngestionService.importSingleFile.mockResolvedValue({ id: 'imported-1' });

    // Reset audio texture mock
    mockGenerateAndSaveAudioTexture.mockResolvedValue({
      success: true,
      rawFilePath: '/tmp/raw.wav',
      processedFilePath: '/tmp/processed.wav',
    });
  });

  // =========================================================================
  // I. httpRequest — capability gating
  // =========================================================================

  describe('httpRequest', () => {
    it('throws CAPABILITY_DENIED when no network capabilities', async () => {
      // Don't set any capabilities
      await expect(
        host.httpRequest({ url: 'https://example.com' })
      ).rejects.toMatchObject({ code: 'CAPABILITY_DENIED' });
    });

    it('throws CAPABILITY_DENIED when hostname not in allowedHosts', async () => {
      host._setCapabilities({ network: { allowedHosts: ['api.example.com'] } });
      await expect(
        host.httpRequest({ url: 'https://evil.com/data' })
      ).rejects.toMatchObject({ code: 'CAPABILITY_DENIED' });
    });

    it('GET request success', async () => {
      host._setCapabilities({ network: { allowedHosts: ['api.example.com'] } });

      const mockHeaders = {
        forEach: jest.fn((cb: (value: string, key: string) => void) => {
          cb('application/json', 'content-type');
        }),
      };

      (global.fetch as MockFn).mockResolvedValueOnce({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: mockHeaders,
        text: () => Promise.resolve('{"ok":true}'),
      });

      const resp = await host.httpRequest({ url: 'https://api.example.com/data' });
      expect(resp.status).toBe(200);
      expect(resp.body).toBe('{"ok":true}');
      expect(resp.headers['content-type']).toBe('application/json');
    });

    it('POST request sends body', async () => {
      host._setCapabilities({ network: { allowedHosts: ['api.example.com'] } });

      const mockHeaders = {
        forEach: jest.fn(),
      };

      (global.fetch as MockFn).mockResolvedValueOnce({
        ok: true,
        status: 201,
        statusText: 'Created',
        headers: mockHeaders,
        text: () => Promise.resolve('created'),
      });

      await host.httpRequest({
        url: 'https://api.example.com/data',
        method: 'POST',
        body: '{"x":1}',
      });

      expect(global.fetch).toHaveBeenCalledWith(
        'https://api.example.com/data',
        expect.objectContaining({ method: 'POST', body: '{"x":1}' })
      );
    });

    it('TIMEOUT error on abort', async () => {
      host._setCapabilities({ network: { allowedHosts: ['api.example.com'] } });
      (global.fetch as MockFn).mockRejectedValueOnce(
        new Error('The operation was aborted')
      );

      await expect(
        host.httpRequest({ url: 'https://api.example.com/data', timeoutMs: 1 })
      ).rejects.toMatchObject({ code: 'TIMEOUT' });
    });

    it('ENGINE_ERROR on network failure', async () => {
      host._setCapabilities({ network: { allowedHosts: ['api.example.com'] } });
      (global.fetch as MockFn).mockRejectedValueOnce(new Error('ECONNREFUSED'));

      await expect(
        host.httpRequest({ url: 'https://api.example.com/data' })
      ).rejects.toMatchObject({ code: 'ENGINE_ERROR' });
    });
  });

  // =========================================================================
  // J. Secrets
  // =========================================================================

  describe('Secrets', () => {
    it('storeSecret() inserts with base64 encoding (safeStorage not available)', async () => {
      await host.storeSecret('api-key', 'my-secret-value');

      // Kept in the settings store (the legacy DB is retired, D-672)
      const stored = storedSecret('test-plugin', 'api-key');
      expect(stored).toBeDefined();
      expect(stored?.method).toBe('base64');
      expect(stored?.value).toBe(Buffer.from('my-secret-value').toString('base64'));
    });

    it('getSecret() retrieves and decodes', async () => {
      await host.storeSecret('api-key', 'my-secret-value');
      const value = await host.getSecret('api-key');
      expect(value).toBe('my-secret-value');
    });

    it('getSecret() returns null for missing key', async () => {
      const value = await host.getSecret('nonexistent');
      expect(value).toBeNull();
    });

    it('deleteSecret() removes from store', async () => {
      await host.storeSecret('temp-key', 'temp-value');
      expect(storedSecret('test-plugin', 'temp-key')).toBeDefined();

      await host.deleteSecret('temp-key');
      expect(storedSecret('test-plugin', 'temp-key')).toBeUndefined();
    });

    it('secrets are plugin-scoped (plugin A cannot read plugin B secrets)', async () => {
      const hostA = new PluginHostImpl('plugin-a');
      const hostB = new PluginHostImpl('plugin-b');

      await hostA.storeSecret('shared-key', 'value-from-a');
      await hostB.storeSecret('shared-key', 'value-from-b');

      // Each plugin reads its own scoped value
      const valueA = await hostA.getSecret('shared-key');
      const valueB = await hostB.getSecret('shared-key');

      expect(valueA).toBe('value-from-a');
      expect(valueB).toBe('value-from-b');
    });
  });

  // =========================================================================
  // K. File System
  // =========================================================================

  describe('File System', () => {
    it('importFile() throws FILE_NOT_FOUND when source does not exist', async () => {
      const fsModule = await import('fs');
      (fsModule.existsSync as jest.Mock).mockReturnValueOnce(false);

      await expect(
        host.importFile('/nonexistent/file.wav', 'file.wav')
      ).rejects.toMatchObject({ code: 'FILE_NOT_FOUND' });
    });

    it('importFile() success: copies file to data dir', async () => {
      const fsModule = await import('fs');
      (fsModule.existsSync as jest.Mock).mockReturnValueOnce(true);

      const fsPromises = await import('fs/promises');
      const result = await host.importFile('/source/audio.wav', 'audio.wav');

      expect(fsPromises.copyFile).toHaveBeenCalledWith(
        '/source/audio.wav',
        expect.stringContaining('audio.wav')
      );
      expect(result).toContain('audio.wav');
    });

    // SDK 3.7.0: downloadFile is gated by network.allowedHosts like
    // httpRequest, refuses to clobber existing files unless overwrite, and
    // honors headers. Full matrix (traversal, subdirs, headers, timeout)
    // lives in plugin-host-credentials.test.ts.
    it('downloadFile() success: calls fetch and writes to data dir', async () => {
      host._setCapabilities({ network: { allowedHosts: ['example.com'] } });
      const fsModule = await import('fs');
      // First existsSync = getDataDirectory's dir check; second = dest check.
      (fsModule.existsSync as jest.Mock)
        .mockReturnValueOnce(true)
        .mockReturnValueOnce(false);

      const mockArrayBuffer = new ArrayBuffer(8);
      (global.fetch as MockFn).mockResolvedValueOnce({
        ok: true,
        status: 200,
        arrayBuffer: () => Promise.resolve(mockArrayBuffer),
      });

      const fsPromises = await import('fs/promises');
      const result = await host.downloadFile('https://example.com/file.wav', 'downloaded.wav');

      expect(global.fetch).toHaveBeenCalledWith(
        'https://example.com/file.wav',
        expect.objectContaining({ signal: expect.anything() })
      );
      expect(fsPromises.writeFile).toHaveBeenCalledWith(
        expect.stringContaining('downloaded.wav'),
        expect.any(Buffer)
      );
      expect(result).toContain('downloaded.wav');
    });

    it('downloadFile() throws CAPABILITY_DENIED without network capability', async () => {
      await expect(
        host.downloadFile('https://example.com/file.wav', 'file.wav')
      ).rejects.toMatchObject({ code: 'CAPABILITY_DENIED' });
    });

    it('downloadFile() throws ENGINE_ERROR on HTTP error', async () => {
      host._setCapabilities({ network: { allowedHosts: ['example.com'] } });
      const fsModule = await import('fs');
      (fsModule.existsSync as jest.Mock)
        .mockReturnValueOnce(true)
        .mockReturnValueOnce(false);

      (global.fetch as MockFn).mockResolvedValueOnce({
        ok: false,
        status: 404,
        statusText: 'Not Found',
      });

      await expect(
        host.downloadFile('https://example.com/missing.wav', 'missing.wav')
      ).rejects.toMatchObject({ code: 'ENGINE_ERROR' });
    });
  });

  // =========================================================================
  // L. Sample Library
  // =========================================================================

  describe('Sample Library', () => {
    const sampleFixture = {
      id: 'sample-1',
      filename: 'kick.wav',
      filePath: '/samples/kick.wav',
      category: 'drums',
      bpm: 120,
      keyTonic: 'C',
      keyMode: 'major',
      durationSeconds: 0.5,
      fileSizeBytes: 44100,
      tags: ['kick', 'drum'],
    };

    it('getSamples() no filter delegates to getAllSamples', async () => {
      mockSampleLibraryService.getAllSamples.mockReturnValue([sampleFixture]);

      const samples = await host.getSamples();
      expect(mockSampleLibraryService.getAllSamples).toHaveBeenCalled();
      expect(samples).toHaveLength(1);
      expect(samples[0].id).toBe('sample-1');
    });

    it('getSamples() lists the files brought into the project after the library', async () => {
      mockSampleLibraryService.getAllSamples.mockReturnValue([sampleFixture]);
      const listed = jest.spyOn(projectSamples, 'projectSamplesListed').mockResolvedValue([{ ...sampleFixture, id: 'core-sample:a', filename: 'mine.flac', origin: 'import' }]);
      try {
        expect((await host.getSamples()).map(({ id }) => id)).toEqual(['sample-1', 'core-sample:a']);
      } finally { listed.mockRestore(); }
    });

    it('getSamples() with filter delegates to getFilteredSamples', async () => {
      mockSampleLibraryService.getFilteredSamples.mockReturnValue([sampleFixture]);

      const filter = { category: 'drums' };
      const samples = await host.getSamples(filter);
      expect(mockSampleLibraryService.getFilteredSamples).toHaveBeenCalledWith(filter);
      expect(samples).toHaveLength(1);
    });

    it('getSampleById() found returns sample', async () => {
      mockSampleLibraryService.getSampleById.mockReturnValue(sampleFixture);

      const sample = await host.getSampleById('sample-1');
      expect(sample).not.toBeNull();
      expect(sample!.id).toBe('sample-1');
      expect(sample!.filename).toBe('kick.wav');
    });

    it('getSampleById() not found returns null', async () => {
      mockSampleLibraryService.getSampleById.mockReturnValue(null);

      const sample = await host.getSampleById('nonexistent');
      expect(sample).toBeNull();
    });

    it('importSamples() counts imported/skipped/errors', async () => {
      mockSampleIngestionService.importSingleFile
        .mockResolvedValueOnce({ id: 'imported-1' })  // imported
        .mockResolvedValueOnce(null)                    // skipped (duplicate)
        .mockRejectedValueOnce(new Error('Bad format')); // error

      const result = await host.importSamples([
        '/samples/a.wav',
        '/samples/b.wav',
        '/samples/c.txt',
      ]);

      expect(result.imported).toBe(1);
      expect(result.skipped).toBe(1);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toContain('Bad format');
    });

    it('createSampleTrack() throws NO_ACTIVE_SCENE when no scene', async () => {
      await expect(
        host.createSampleTrack('sample-1')
      ).rejects.toMatchObject({ code: 'NO_ACTIVE_SCENE' });
    });

    it('createSampleTrack() throws FILE_NOT_FOUND for missing sample', async () => {
      host._setActiveSceneId('scene-1');
      mockSampleLibraryService.getSampleById.mockReturnValue(null);

      await expect(
        host.createSampleTrack('missing-sample')
      ).rejects.toMatchObject({ code: 'FILE_NOT_FOUND' });
    });

    it('createSampleTrack() returns engine track ID as handle.id', async () => {
      host._setActiveSceneId('scene-1');
      mockSampleLibraryService.getSampleById.mockReturnValue(sampleFixture);
      mockSampleLibraryService.createSampleTrack.mockReturnValue({
        id: 'st-1',
        displayName: 'kick.wav',
        sampleId: 'sample-1',
        volume: 0.75,
      });

      const handle = await host.createSampleTrack('sample-1');
      // handle.id must be the engine track ID, not the DB UUID
      expect(handle.id).toBe('track-guid-123');
      expect(handle.dbId).toBe('st-1');
    });

    it('deleteSampleTrack() deletes from engine then DB', async () => {
      host._setActiveSceneId('scene-1');
      mockSampleLibraryService.getSampleById.mockReturnValue(sampleFixture);
      mockSampleLibraryService.createSampleTrack.mockReturnValue({
        id: 'st-1',
        displayName: 'kick.wav',
        sampleId: 'sample-1',
        volume: 0.75,
      });

      // Create a sample track (adds to ownership with engine ID)
      const handle = await host.createSampleTrack('sample-1');

      // Mock getSampleTrackById to return track with engine ID
      mockSampleLibraryService.getSampleTrackById.mockReturnValue({
        id: 'st-1',
        engineTrackId: 'track-guid-123',
      });

      // Delete using engine track ID (from handle.id)
      await host.deleteSampleTrack(handle.id);
      expect(mockEngine.deleteTrack).toHaveBeenCalledWith('track-guid-123');
      expect(mockSampleLibraryService.deleteSampleTrack).toHaveBeenCalledWith('st-1');
    });

    it('deleteSampleTrack() re-resolves a NULL stored engine id by display_name, then deletes', async () => {
      host._setActiveSceneId('scene-1');
      // DB row lost its engine id after a project reload.
      mockSampleLibraryService.getSampleTrackById.mockReturnValue({
        id: 'st-1',
        engineTrackId: null,
        displayName: 'loop.wav',
      });
      // The reloaded engine has the track under a fresh id, matched by name.
      mockEngine.getTrackList.mockResolvedValue({ ok: true, data: [{ id: '1104', name: 'loop.wav' }] });

      await host.deleteSampleTrack('st-1');

      expect(mockEngine.deleteTrack).toHaveBeenCalledWith('1104');
      expect(mockSampleLibraryService.updateSampleTrack).toHaveBeenCalledWith('st-1', { engineTrackId: '1104' });
      expect(mockSampleLibraryService.deleteSampleTrack).toHaveBeenCalledWith('st-1');
    });

    it('deleteSampleTrack() retries with a re-resolved id when the engine reports the stored id not found', async () => {
      host._setActiveSceneId('scene-1');
      mockSampleLibraryService.getSampleTrackById.mockReturnValue({
        id: 'st-1',
        engineTrackId: '1032', // stale id from before the reload
        displayName: 'loop.wav',
      });
      mockEngine.getTrackList.mockResolvedValue({ ok: true, data: [{ id: '1104', name: 'loop.wav' }] });
      // First delete (stale id) fails not-found; retry (re-resolved id) succeeds.
      mockEngine.deleteTrack
        .mockResolvedValueOnce({ ok: false, error: 'No.', errorCode: 'TRACK_NOT_FOUND' })
        .mockResolvedValueOnce({ ok: true });

      await host.deleteSampleTrack('st-1');

      expect(mockEngine.deleteTrack).toHaveBeenNthCalledWith(1, '1032');
      expect(mockEngine.deleteTrack).toHaveBeenNthCalledWith(2, '1104');
      expect(mockSampleLibraryService.deleteSampleTrack).toHaveBeenCalledWith('st-1');
    });

    it('deleteSampleTrack() throws ENGINE_ERROR when no live engine track matches the name', async () => {
      host._setActiveSceneId('scene-1');
      mockSampleLibraryService.getSampleTrackById.mockReturnValue({
        id: 'st-1',
        engineTrackId: '1032',
        displayName: 'loop.wav',
      });
      mockEngine.getTrackList.mockResolvedValue({ ok: true, data: [{ id: '1104', name: 'something-else.wav' }] });
      mockEngine.deleteTrack.mockResolvedValue({
        ok: false,
        error: 'Track 1032 not found in audio engine or deletion failed',
      });
      // mockSampleLibraryService is module-scoped (call history not auto-cleared
      // between tests); clear so the not-called assertion reflects only this test.
      mockSampleLibraryService.deleteSampleTrack.mockClear();

      await expect(host.deleteSampleTrack('st-1')).rejects.toThrow(PluginError);
      // DB row must NOT be deleted when the engine delete never succeeded.
      expect(mockSampleLibraryService.deleteSampleTrack).not.toHaveBeenCalled();
    });

    it('getPluginSampleTracks() uses engine ID as handle.id', async () => {
      host._setProjectId('proj-1');
      host._setActiveSceneId('scene-1');

      mockSampleLibraryService.getSampleTracksForScene.mockReturnValue([
        { id: 'st-1', displayName: 'kick.wav', sampleId: 'sample-1', engineTrackId: 'engine-st-1', volume: 0.8, pan: -0.2 },
      ]);
      mockSampleLibraryService.getSampleById.mockReturnValue(sampleFixture);

      const tracks = await host.getPluginSampleTracks();
      expect(tracks).toHaveLength(1);
      expect(tracks[0].track.id).toBe('engine-st-1');
      expect(tracks[0].track.dbId).toBe('st-1');
      expect(tracks[0].sample.id).toBe('sample-1');
      expect(tracks[0].volume).toBe(0.8);
      expect(tracks[0].pan).toBe(-0.2);
      expect(mockSampleLibraryService.getSampleTracksForScene).toHaveBeenCalledWith('scene-1', 'proj-1');
    });

    it('getPluginSampleTracks() skips tracks with no engine ID', async () => {
      host._setProjectId('proj-1');
      host._setActiveSceneId('scene-1');

      mockSampleLibraryService.getSampleTracksForScene.mockReturnValue([
        { id: 'st-1', displayName: 'kick.wav', sampleId: 'sample-1', engineTrackId: null, volume: 0.8, pan: 0 },
      ]);
      mockSampleLibraryService.getSampleById.mockReturnValue(sampleFixture);

      const tracks = await host.getPluginSampleTracks();
      expect(tracks).toHaveLength(0);
    });

    it('getPluginSampleTracks() recovers a NULL engine id by display_name from the live engine', async () => {
      host._setProjectId('proj-1');
      host._setActiveSceneId('scene-1');

      mockSampleLibraryService.getSampleTracksForScene.mockReturnValue([
        { id: 'st-1', displayName: 'kick.wav', sampleId: 'sample-1', engineTrackId: null, volume: 0.8, pan: 0 },
      ]);
      mockSampleLibraryService.getSampleById.mockReturnValue(sampleFixture);
      // The track IS in the engine (it plays) under a fresh id, matched by name.
      mockEngine.getTrackList.mockResolvedValue({ ok: true, data: [{ id: '1124', name: 'kick.wav' }] });

      const tracks = await host.getPluginSampleTracks();

      expect(tracks).toHaveLength(1);
      expect(tracks[0].track.id).toBe('1124');
      expect(tracks[0].track.dbId).toBe('st-1');
      // Recovered id is persisted so subsequent reads don't need to self-heal.
      expect(mockSampleLibraryService.updateSampleTrack).toHaveBeenCalledWith('st-1', { engineTrackId: '1124' });
    });

    it('getPluginSampleTracks() recovers a loop whose long name the engine truncated to 64 chars (the reported bug)', async () => {
      host._setProjectId('proj-1');
      host._setActiveSceneId('scene-1');

      // 92-char filename stored as display_name; the legacy engine reports it truncated to 64.
      const fullName = 'section_three-drum-1-778f543f-a141-4154-a00a-02bc5d15ec21_stretched_105bpm_fit_4b_105bpm.wav';
      const truncated = fullName.slice(0, 64);
      mockSampleLibraryService.getSampleTracksForScene.mockReturnValue([
        { id: 'st-1', displayName: fullName, sampleId: 'sample-1', engineTrackId: null, volume: 0.74, pan: 0 },
      ]);
      mockSampleLibraryService.getSampleById.mockReturnValue(sampleFixture);
      // The audible-but-unmatched ghost (legacy, no sasTrackId) + a sibling that must NOT be picked.
      mockEngine.getTrackList.mockResolvedValue({
        ok: true,
        data: [
          { id: '1110', name: truncated },
          { id: '1091', name: 'synth-1779993546776' },
        ],
      });

      const tracks = await host.getPluginSampleTracks();

      expect(tracks).toHaveLength(1); // NOT skipped — this was the bug
      expect(tracks[0].track.id).toBe('1110');
      expect(tracks[0].track.dbId).toBe('st-1');
      expect(mockSampleLibraryService.updateSampleTrack).toHaveBeenCalledWith('st-1', { engineTrackId: '1110' });
      // Migrated onto the stable app id so the next open re-links by id, not name.
      expect(mockEngine.setTrackAppId).toHaveBeenCalledWith('1110', 'st-1');
    });

    it('getPluginSampleTracks() matches by stable sasTrackId regardless of the engine name', async () => {
      host._setProjectId('proj-1');
      host._setActiveSceneId('scene-1');

      mockSampleLibraryService.getSampleTracksForScene.mockReturnValue([
        { id: 'st-1', displayName: 'whatever the db says', sampleId: 'sample-1', engineTrackId: null, volume: 0.74, pan: 0 },
      ]);
      mockSampleLibraryService.getSampleById.mockReturnValue(sampleFixture);
      // Engine track carries the stable app id; its name is unrelated to the DB name.
      mockEngine.getTrackList.mockResolvedValue({ ok: true, data: [{ id: '1200', name: 'unrelated-name', sasTrackId: 'st-1' }] });

      const tracks = await host.getPluginSampleTracks();

      expect(tracks).toHaveLength(1);
      expect(tracks[0].track.id).toBe('1200');
      // Already stamped — no migration write needed.
      expect(mockEngine.setTrackAppId).not.toHaveBeenCalled();
    });

    it('setTrackMute() works for sample tracks via engine ID', async () => {
      host._setActiveSceneId('scene-1');
      mockSampleLibraryService.getSampleById.mockReturnValue(sampleFixture);
      mockSampleLibraryService.createSampleTrack.mockReturnValue({
        id: 'st-1',
        displayName: 'kick.wav',
        sampleId: 'sample-1',
        volume: 0.75,
      });

      const handle = await host.createSampleTrack('sample-1');
      await host.setTrackMute(handle.id, true);
      expect(mockEngine.setTrackMute).toHaveBeenCalledWith('track-guid-123', true);
    });

    it('setTrackSolo() works for sample tracks via engine ID', async () => {
      host._setActiveSceneId('scene-1');
      mockSampleLibraryService.getSampleById.mockReturnValue(sampleFixture);
      mockSampleLibraryService.createSampleTrack.mockReturnValue({
        id: 'st-1',
        displayName: 'kick.wav',
        sampleId: 'sample-1',
        volume: 0.75,
      });

      const handle = await host.createSampleTrack('sample-1');
      await host.setTrackSolo(handle.id, true);
      expect(mockEngine.setTrackSolo).toHaveBeenCalledWith('track-guid-123', true);
    });

    it('setTrackVolume() works for sample tracks via engine ID', async () => {
      host._setActiveSceneId('scene-1');
      mockSampleLibraryService.getSampleById.mockReturnValue(sampleFixture);
      mockSampleLibraryService.createSampleTrack.mockReturnValue({
        id: 'st-1',
        displayName: 'kick.wav',
        sampleId: 'sample-1',
        volume: 0.75,
      });

      const handle = await host.createSampleTrack('sample-1');
      await host.setTrackVolume(handle.id, 0.5);
      // Engine receives the engine track ID, not DB UUID
      expect(mockEngine.setTrackVolume).toHaveBeenCalledWith('track-guid-123', expect.any(Number));
    });
  });

  // =========================================================================
  // M. Audio Generation
  // =========================================================================

  describe('Audio Generation', () => {
    it('generateAudioTexture() success: returns filePath and duration', async () => {
      mockGenerateAndSaveAudioTexture.mockResolvedValue({
        success: true,
        rawFilePath: '/tmp/raw.wav',
        processedFilePath: '/tmp/processed.wav',
      });

      const result = await host.generateAudioTexture({
        prompt: 'ambient pad texture',
        durationSeconds: 8,
      });

      expect(result.filePath).toBe('/tmp/processed.wav');
      expect(typeof result.durationSeconds).toBe('number');
      expect(mockGenerateAndSaveAudioTexture).toHaveBeenCalledWith(
        expect.objectContaining({
          description: 'ambient pad texture',
        }),
        null,               // projectPath
        'test-project-id',  // projectId (set in beforeEach — required by atomic birth)
        undefined,          // sceneId (null coerced to undefined via ?? undefined)
        expect.any(Number), // targetBars (scene bar length, used for splice planning)
      );
    });

    it('generateAudioTexture() wraps errors in ENGINE_ERROR', async () => {
      mockGenerateAndSaveAudioTexture.mockResolvedValue({
        success: false,
        error: 'GPU out of memory',
      });

      await expect(
        host.generateAudioTexture({ prompt: 'failing texture' })
      ).rejects.toMatchObject({ code: 'ENGINE_ERROR' });
    });

  });

  // =========================================================================
  // N. auditionNote
  // =========================================================================

  describe('auditionNote', () => {
    it('throws NOT_OWNED for unowned track', async () => {
      await expect(
        host.auditionNote('foreign-track', 60, 100, 500)
      ).rejects.toMatchObject({ code: 'NOT_OWNED' });
    });
  });

  // =========================================================================
  // O. Capability enforcement for LLM, SurgeXT, and fileDialog
  // =========================================================================

  describe('capability enforcement', () => {
    it('generateWithLLM throws CAPABILITY_DENIED without requiresLLM', async () => {
      // No capabilities set
      await expect(
        host.generateWithLLM({ system: 'test', user: 'test' })
      ).rejects.toMatchObject({ code: 'CAPABILITY_DENIED' });
    });

    it('generateWithLLM succeeds with requiresLLM capability', async () => {
      host._setCapabilities({ requiresLLM: true });
      const result = await host.generateWithLLM({ system: 'test', user: 'test' });
      expect(result.content).toBeDefined();
    });

    it('showOpenDialog throws CAPABILITY_DENIED without fileDialog', async () => {
      await expect(
        host.showOpenDialog({ title: 'Open' })
      ).rejects.toMatchObject({ code: 'CAPABILITY_DENIED' });
    });

    it('showSaveDialog throws CAPABILITY_DENIED without fileDialog', async () => {
      await expect(
        host.showSaveDialog({ title: 'Save' })
      ).rejects.toMatchObject({ code: 'CAPABILITY_DENIED' });
    });
  });

  // ===========================================================================
  // Audio Recording (SDK 2.1.0) — recorder plugin
  // ===========================================================================

  describe('Audio recording (SDK 2.1.0)', () => {
    it('getAudioInputDevices throws CAPABILITY_DENIED without audioCapture', async () => {
      await expect(host.getAudioInputDevices()).rejects.toMatchObject({
        code: 'CAPABILITY_DENIED',
      });
    });

    it('startTrackRecording throws CAPABILITY_DENIED without audioCapture', async () => {
      await expect(host.startTrackRecording('mic-1')).rejects.toMatchObject({
        code: 'CAPABILITY_DENIED',
      });
    });

    it('markRecordingChunkBoundary throws CAPABILITY_DENIED without audioCapture', async () => {
      await expect(host.markRecordingChunkBoundary()).rejects.toMatchObject({
        code: 'CAPABILITY_DENIED',
      });
    });

    it('stopTrackRecording throws CAPABILITY_DENIED without audioCapture', async () => {
      await expect(host.stopTrackRecording()).rejects.toMatchObject({
        code: 'CAPABILITY_DENIED',
      });
    });

    it('getAudioInputDevices proxies to engine.listInputDevices and returns the device list', async () => {
      host._setCapabilities({ audioCapture: true });
      mockEngine.listInputDevices.mockResolvedValue({
        ok: true,
        data: {
          devices: [
            { deviceId: 'mic-1', label: 'USB Mic', isDefault: true, channelCount: 1 },
            { deviceId: 'mic-2', label: 'Aggregate', isDefault: false, channelCount: 2 },
          ],
        },
      });

      const devices = await host.getAudioInputDevices();
      expect(mockEngine.listInputDevices).toHaveBeenCalledTimes(1);
      expect(devices).toHaveLength(2);
      expect(devices[0]).toMatchObject({
        deviceId: 'mic-1',
        label: 'USB Mic',
        isDefault: true,
        channelCount: 1,
      });
    });

    it('getAudioInputDevices throws AUDIO_CAPTURE_DENIED when engine refuses', async () => {
      host._setCapabilities({ audioCapture: true });
      mockEngine.listInputDevices.mockResolvedValue({ ok: false, error: 'Permission denied' });

      await expect(host.getAudioInputDevices()).rejects.toMatchObject({
        code: 'AUDIO_CAPTURE_DENIED',
      });
    });

    it('getRecordingTargetInfo returns sceneId, isRenderLocked, bpm, bars', async () => {
      host._setCapabilities({ audioCapture: true });
      host._setActiveSceneId('scene-1');

      const info = await host.getRecordingTargetInfo();
      expect(info).toMatchObject({
        engineSampleRate: expect.any(Number),
        sceneId: 'scene-1',
        isRenderLocked: false,
      });
      expect(typeof info.bpm).toBe('number');
    });

    it('startTrackRecording proxies to engine.startRecording with the plugin data dir', async () => {
      host._setCapabilities({ audioCapture: true });
      mockEngine.startRecording.mockResolvedValue({ ok: true, data: { success: true } });

      await host.startTrackRecording('mic-1');

      expect(mockEngine.startRecording).toHaveBeenCalledTimes(1);
      const [deviceId, outputDir, opts] = mockEngine.startRecording.mock.calls[0];
      expect(deviceId).toBe('mic-1');
      expect(typeof outputDir).toBe('string');
      expect(outputDir.length).toBeGreaterThan(0);
      expect(opts).toMatchObject({
        channels: 1,
        bitDepth: 16,
        sampleRate: 48000,
      });
    });

    it('startTrackRecording throws AUDIO_CAPTURE_DENIED when engine refuses', async () => {
      host._setCapabilities({ audioCapture: true });
      mockEngine.startRecording.mockResolvedValue({
        ok: false,
        error: 'Failed to open input device',
      });

      await expect(host.startTrackRecording('mic-1')).rejects.toMatchObject({
        code: 'AUDIO_CAPTURE_DENIED',
      });
    });

    it('markRecordingChunkBoundary proxies to engine and surfaces engine errors', async () => {
      host._setCapabilities({ audioCapture: true });

      mockEngine.markRecordingChunkBoundary.mockResolvedValue({ ok: true, data: { success: true } });
      await host.markRecordingChunkBoundary();
      expect(mockEngine.markRecordingChunkBoundary).toHaveBeenCalledTimes(1);

      mockEngine.markRecordingChunkBoundary.mockResolvedValue({ ok: false, error: 'no session' });
      await expect(host.markRecordingChunkBoundary()).rejects.toMatchObject({
        code: 'ENGINE_ERROR',
      });
    });

    it('stopTrackRecording returns finalChunkPath and durationMs from the engine', async () => {
      host._setCapabilities({ audioCapture: true });
      mockEngine.stopRecording.mockResolvedValue({
        ok: true,
        data: {
          finalChunkPath: '/tmp/take-001.wav',
          chunkIndex: 0,
          durationMs: 1234,
          sampleRate: 48000,
          channels: 1,
        },
      });

      const result = await host.stopTrackRecording();
      expect(result).toEqual({
        finalChunkPath: '/tmp/take-001.wav',
        durationMs: 1234,
      });
    });

    it('startTrackRecording without deviceId passes empty string to the engine', async () => {
      host._setCapabilities({ audioCapture: true });
      mockEngine.startRecording.mockResolvedValue({ ok: true, data: { success: true } });

      await host.startTrackRecording();

      expect(mockEngine.startRecording).toHaveBeenCalledTimes(1);
      const [deviceId] = mockEngine.startRecording.mock.calls[0];
      // SDK 2.2.0 contract: undefined → empty string → engine reads
      // its platform-configured input.
      expect(deviceId).toBe('');
    });
  });

  // ===========================================================================
  // Audio recording — SDK 2.2.0 (platform-owned input device + latency)
  // ===========================================================================

  describe('Audio recording (SDK 2.2.0 platform accessors)', () => {
    it('getCurrentInputDevice returns null when no platform input is configured', async () => {
      mockEngine.getCurrentAudioInputDevice.mockResolvedValue({
        ok: true,
        data: { deviceId: null, label: null },
      });

      const device = await host.getCurrentInputDevice();
      expect(device).toBeNull();
    });

    it('getCurrentInputDevice returns the platform-configured device shape', async () => {
      mockEngine.getCurrentAudioInputDevice.mockResolvedValue({
        ok: true,
        data: { deviceId: 'usb-mic', label: 'USB Mic' },
      });

      const device = await host.getCurrentInputDevice();
      expect(device).toMatchObject({
        deviceId: 'usb-mic',
        label: 'USB Mic',
      });
    });

    it('getCurrentInputDevice returns null when the engine refuses', async () => {
      mockEngine.getCurrentAudioInputDevice.mockResolvedValue({
        ok: false,
        error: 'engine offline',
      });

      const device = await host.getCurrentInputDevice();
      expect(device).toBeNull();
    });

    it('getRecordingLatencyOffsetSamples returns the engine-stored value', async () => {
      mockEngine.getRecordingLatencyOffsetSamples.mockResolvedValue({
        ok: true,
        data: { samples: 480 },
      });

      const samples = await host.getRecordingLatencyOffsetSamples();
      expect(samples).toBe(480);
    });

    it('getRecordingLatencyOffsetSamples falls back to 0 when engine refuses', async () => {
      mockEngine.getRecordingLatencyOffsetSamples.mockResolvedValue({
        ok: false,
        error: 'unavailable',
      });

      const samples = await host.getRecordingLatencyOffsetSamples();
      expect(samples).toBe(0);
    });

    it('getCurrentInputDevice does NOT require audioCapture capability (informational read)', async () => {
      // host has no capabilities set
      mockEngine.getCurrentAudioInputDevice.mockResolvedValue({
        ok: true,
        data: { deviceId: 'mic', label: 'Mic' },
      });

      // Should not throw CAPABILITY_DENIED.
      await expect(host.getCurrentInputDevice()).resolves.toMatchObject({ deviceId: 'mic' });
    });

    it('getRecordingLatencyOffsetSamples does NOT require audioCapture capability', async () => {
      mockEngine.getRecordingLatencyOffsetSamples.mockResolvedValue({
        ok: true,
        data: { samples: 100 },
      });

      // Should not throw CAPABILITY_DENIED.
      await expect(host.getRecordingLatencyOffsetSamples()).resolves.toBe(100);
    });
  });

  // ===========================================================================
  // Audio recording — SDK 2.3.0 (input level + clip indicator)
  // ===========================================================================

  describe('Audio recording (SDK 2.3.0 input level + clip)', () => {
    it('getRecordingInputLevel returns the engine-provided snapshot', async () => {
      mockEngine.getRecordingInputLevel.mockResolvedValue({
        ok: true,
        data: { peakDb: -8.5, peakLinear: 0.376, clipped: false, active: true },
      });

      const level = await host.getRecordingInputLevel();
      expect(level.peakDb).toBeCloseTo(-8.5, 5);
      expect(level.peakLinear).toBeCloseTo(0.376, 3);
      expect(level.clipped).toBe(false);
      expect(level.active).toBe(true);
    });

    it('getRecordingInputLevel returns floor when engine refuses', async () => {
      mockEngine.getRecordingInputLevel.mockResolvedValue({
        ok: false,
        error: 'engine offline',
      });

      const level = await host.getRecordingInputLevel();
      expect(level.peakDb).toBe(-120);
      expect(level.peakLinear).toBe(0);
      expect(level.clipped).toBe(false);
      expect(level.active).toBe(false);
    });

    it('clearRecordingInputClipIndicator proxies to the engine', async () => {
      mockEngine.clearRecordingInputClipIndicator.mockResolvedValue({
        ok: true,
        data: { success: true },
      });

      await host.clearRecordingInputClipIndicator();
      expect(mockEngine.clearRecordingInputClipIndicator).toHaveBeenCalledTimes(1);
    });

    it('getRecordingInputLevel does NOT require audioCapture capability', async () => {
      // Read-only informational accessor — no gating.
      mockEngine.getRecordingInputLevel.mockResolvedValue({
        ok: true,
        data: { peakDb: -20, peakLinear: 0.1, clipped: false, active: true },
      });

      await expect(host.getRecordingInputLevel()).resolves.toMatchObject({
        peakDb: -20,
        active: true,
      });
    });
  });
});
