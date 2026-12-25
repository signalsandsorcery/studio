/**
 * Tests for PluginHostImpl
 *
 * Verifies:
 * - Track ownership enforcement
 * - Active scene requirement
 * - Track limit enforcement
 * - MIDI writing (format conversion)
 * - Audio clip file validation
 * - Data directory creation
 * - Status message management
 * - Settings store
 * - Track controls (volume, pan, name, clearMidi)
 * - Plugin/synth operations (load, get, remove, isAvailable)
 * - Track query methods (getPluginTracks, getTrackInfo, adoptSceneTracks)
 * - Scene context (getSceneList, getGenerationContext, getMusicalContext)
 * - postProcessMidi pipeline
 * - Event subscriptions (transport, deckBoundary, sceneChange)
 * - Preset system (categories, classify, random, byName)
 * - Notifications & performance (showToast, logMetric, startTimer, presets)
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';

// Type for mock engine — uses jest.Mock<any> to avoid complex generic inference issues
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MockFn = jest.Mock<(...args: any[]) => any>;

interface MockEngine {
  getOrCreateScene: MockFn;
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
  clearMidiClips: MockFn;
  createMidiClip: MockFn;
  addAudioClip: MockFn;
  setPluginState: MockFn;
  getPluginState: MockFn;
  getPluginStateDigests: MockFn;
  removePlugin: MockFn;
  transportGetBPM: MockFn;
  transportGetState: MockFn;
  getAllTrackLevels: MockFn;
  getSceneList: MockFn;
  projectSave: MockFn;
  getTrackMidiNotes: MockFn;
  showPluginEditor: MockFn;
  hidePluginEditor: MockFn;
  getRawPluginState: MockFn;
  setRawPluginState: MockFn;
}

// Build mock engine inside the factory to avoid hoisting issues
const buildMockEngine = (): MockEngine => ({
  getOrCreateScene: jest.fn().mockResolvedValue({ ok: true, data: { sceneId: 'scene-engine-id' } } as never) as MockFn,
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
  clearMidiClips: jest.fn() as MockFn,
  createMidiClip: jest.fn() as MockFn,
  addAudioClip: jest.fn() as MockFn,
  setPluginState: jest.fn() as MockFn,
  getPluginState: jest.fn() as MockFn,
  getPluginStateDigests: jest.fn() as MockFn,
  removePlugin: jest.fn() as MockFn,
  transportGetBPM: jest.fn() as MockFn,
  transportGetState: jest.fn() as MockFn,
  getAllTrackLevels: jest.fn() as MockFn,
  getSceneList: jest.fn() as MockFn,
  projectSave: jest.fn() as MockFn,
  getTrackMidiNotes: jest.fn() as MockFn,
  showPluginEditor: jest.fn() as MockFn,
  hidePluginEditor: jest.fn() as MockFn,
  getRawPluginState: jest.fn() as MockFn,
  setRawPluginState: jest.fn() as MockFn,
});

// Shared reference that tests can access
let mockEngine: MockEngine = buildMockEngine();

// Capture engine event callbacks for event subscription tests
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let capturedEngineCallbacks: Array<(event: any) => void> = [];

// Mock getSharedEngine
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockImplementation(() => Promise.resolve(mockEngine)),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  onSharedEngineEvent: jest.fn().mockImplementation((cb: any) => {
    capturedEngineCallbacks.push(cb);
    return () => {
      capturedEngineCallbacks = capturedEngineCallbacks.filter(c => c !== cb);
    };
  }),
}));

// Mock fs for audio file validation
jest.mock('fs', () => ({
  existsSync: jest.fn().mockReturnValue(true),
  mkdirSync: jest.fn(),
}));

// Mock the LLM service
jest.mock('../llm-service', () => ({
  LLMService: {
    getInstance: jest.fn().mockReturnValue({
      isAvailable: jest.fn().mockReturnValue(true),
      generate: jest.fn<() => Promise<string>>().mockResolvedValue('test response'),
      generateWithTools: jest.fn<(req: unknown) => Promise<unknown>>().mockResolvedValue({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [{ text: 'mock tool-use response' }],
            },
            finishReason: 'STOP',
            index: 0,
          },
        ],
        usageMetadata: {
          promptTokenCount: 10,
          candidatesTokenCount: 5,
          totalTokenCount: 15,
        },
      }),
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

// Mock paths
jest.mock('../../../shared/paths', () => ({
  getConsistentUserDataPath: jest.fn().mockReturnValue('/tmp/test-data'),
  // The macOS/Windows layout (`<userData>/plugins`); the Linux XDG data folder is tested in plugin-host-data-dir.
  pluginsDirUnder: (_home: string, userData: string): string => `${userData}/plugins`,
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

// Mock audio-texture-service (resolveAudioPath used by writeAudioClip)
jest.mock('../audio-texture-service', () => ({
  resolveAudioPath: jest.fn().mockImplementation((...args: unknown[]) => args[0]),
}));

// Mock preset-categories (used by getPresetCategories)
jest.mock('../../../music-engine/constants/preset-categories', () => ({
  OFFICIAL_PRESET_CATEGORIES: [
    '808s', 'Atmospheres', 'Basses', 'Bells', 'Brass', 'Drones', 'FX',
    'Guitars', 'Hats', 'Keys', 'Kicks', 'Mallets', 'Organs', 'Pads',
    'Percussion', 'Pianos', 'Plucks', 'Rhythms', 'Snares', 'Soundscapes',
    'Strings', 'Synths', 'Vocals', 'Winds',
  ],
}));

// Mock EnginePresetService (used by shufflePreset/duplicateTrack)
jest.mock('../../../music-engine/services/engine-preset-service', () => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  EnginePresetService: jest.fn().mockImplementation(() => ({
    getRandomPreset: (jest.fn() as MockFn)
      .mockResolvedValue({ name: 'Bass Init', category: 'basses-low', state: 'base64presetdata' }),
    getPresetsForCategory: (jest.fn() as MockFn).mockResolvedValue([]),
    getPreset: (jest.fn() as MockFn).mockResolvedValue(null),
  })),
}));

// Mock buildPresetCategory (used by shufflePreset/duplicateTrack)
jest.mock('../../../music-engine/services/note-range-analyzer', () => ({
  buildPresetCategory: jest.fn().mockReturnValue('basses-low'),
}));

// Mock semantic preset retrieval (shufflePreset's semantic-first branch).
// Default null = "no semantic match" so every legacy test falls through to
// the random pick exactly as before.
const mockGetSemanticPreset = (jest.fn() as MockFn).mockResolvedValue(null);
jest.mock('../preset-retrieval-service', () => ({
  semanticPatchesEnabled: jest.fn().mockReturnValue(true),
  getPresetRetrievalService: jest.fn().mockImplementation(() => ({
    getSemanticPreset: mockGetSemanticPreset,
  })),
}));

// Mock plugin-scan-cache: isPluginAvailable() now delegates to this singleton,
// and real scans require a live engine. Return true for the names the tests
// exercise; false otherwise.
jest.mock('../plugin-scan-cache', () => ({
  pluginScanCache: {
    isAvailableByName: jest.fn<(name: string) => Promise<boolean>>()
      .mockImplementation(async (name: string) => name === 'Surge XT'),
    getAvailableInstruments: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([]),
    isInstrumentAvailable: jest.fn<() => Promise<boolean>>().mockResolvedValue(false),
    getInstrumentByPluginId: jest.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
    getInstrumentByName: jest.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
    refresh: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
  },
}));

// Mock saveTrackToDatabase for DB persistence tests
const mockSaveTrackToDatabase = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
// S-329: duplicateTrack persists the clone's sound through saveTrackPresetState.
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
  },
}));

// Build a configurable mock database for DB persistence tests
const mockDbRun = jest.fn() as MockFn;
const mockDbGet = jest.fn() as MockFn;
const mockDbAll = jest.fn().mockReturnValue([]) as MockFn;

// Import after mocks
import { PluginHostImpl } from '../plugin-host-impl';
import { PluginError } from '../../../shared/types/plugin-sdk.types';
import type { PluginMidiNote } from '../../../shared/types/plugin-sdk.types';
import { MidiProcessor } from '../../../services/midi/post-processing/midi-processor';
import { showToast as mainProcessShowToast } from '../../toast-helper';
import { logMetricsEvent } from '../metrics-logger';
import { AiServiceError } from '../ai-refusal';
import { generationSignal } from '../generations';

// Plugin data lived in the retired music DB (D-672): the host logic under test binds an in-memory stand-in.
jest.mock('../plugin-data-service', () => require('../../../test/helpers/in-memory-plugin-data-service'));

describe('PluginHostImpl', () => {
  let host: PluginHostImpl;

  beforeEach(() => {
    // Rebuild mock engine with fresh mocks
    mockEngine = buildMockEngine();
    capturedEngineCallbacks = [];
    mockSaveTrackToDatabase.mockClear();
    mockDbRun.mockClear();
    mockDbGet.mockClear().mockReturnValue(undefined);
    mockDbAll.mockClear().mockReturnValue([]);
    host = new PluginHostImpl('test-plugin', { maxTracks: 3 });
    // Grant all capabilities for general tests
    host._setCapabilities({ requiresLLM: true, requiresSurgeXT: true, fileDialog: true });
    // The atomic birth saga refuses creation with no project id (an unbound
    // creation would mint an unidentifiable ghost) — production hosts always
    // lazy-bind this on IPC dispatch, so tests must set it too.
    host._setProjectId('test-project-id');

    // Set default mock responses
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
    mockEngine.getTrackMidiNotes.mockResolvedValue({
      ok: true,
      data: {
        clips: [{
          startTime: 0,
          endTime: 8,
          notes: [
            { pitch: 36, startBeat: 0, durationBeats: 1, velocity: 100, channel: 0 },
            { pitch: 38, startBeat: 1, durationBeats: 0.5, velocity: 80, channel: 0 },
          ],
        }],
      },
    });
  });

  // --- Active Scene Enforcement ---

  it('createTrack() throws NO_ACTIVE_SCENE when no scene is set', async () => {
    await expect(host.createTrack({ name: 'Test' })).rejects.toThrow(PluginError);
    await expect(host.createTrack({ name: 'Test' })).rejects.toMatchObject({
      code: 'NO_ACTIVE_SCENE',
    });
  });

  // --- Scene FolderTrack Ensured Before Track Creation ---

  it('createTrack() throws ENGINE_ERROR when getOrCreateScene fails', async () => {
    host._setActiveSceneId('scene-1');
    mockEngine.getOrCreateScene.mockResolvedValue({ ok: false, error: 'Scene creation failed' });

    await expect(host.createTrack({ name: 'Test' })).rejects.toThrow(PluginError);
    await expect(host.createTrack({ name: 'Test' })).rejects.toMatchObject({
      code: 'ENGINE_ERROR',
    });

    // createTrack should NOT have been called
    expect(mockEngine.createTrack).not.toHaveBeenCalled();
  });

  // --- Track Ownership Enforcement ---

  it('deleteTrack() throws NOT_OWNED for unowned track', async () => {
    await expect(host.deleteTrack('foreign-track')).rejects.toThrow(PluginError);
    await expect(host.deleteTrack('foreign-track')).rejects.toMatchObject({
      code: 'NOT_OWNED',
    });
  });

  it('setTrackMute() throws NOT_OWNED for unowned track', async () => {
    await expect(host.setTrackMute('foreign', true)).rejects.toMatchObject({
      code: 'NOT_OWNED',
    });
  });

  // --- Track Limit ---

  // --- MIDI Operations ---

  it('writeMidiClip() throws NOT_OWNED for unowned track', async () => {
    await expect(
      host.writeMidiClip('foreign', {
        startTime: 0,
        endTime: 4,
        tempo: 120,
        notes: [{ pitch: 60, startBeat: 0, durationBeats: 1, velocity: 100 }],
      })
    ).rejects.toMatchObject({ code: 'NOT_OWNED' });
  });

  // --- readMidiNotes (piano-roll read-back) ---

  it('readMidiNotes() throws NOT_OWNED for an unowned track', async () => {
    await expect(host.readMidiNotes('foreign')).rejects.toMatchObject({ code: 'NOT_OWNED' });
  });

  // --- Audio Operations ---

  it('writeAudioClip() throws NOT_OWNED for unowned track', async () => {
    await expect(
      host.writeAudioClip('foreign', '/path/to/audio.wav')
    ).rejects.toMatchObject({ code: 'NOT_OWNED' });
  });

  // --- Plugin Operations ---

  it('setPluginState() throws NOT_OWNED for unowned track', async () => {
    await expect(
      host.setPluginState('foreign', 0, 'base64data')
    ).rejects.toMatchObject({ code: 'NOT_OWNED' });
  });

  // --- Status Message ---

  it('setStatusMessage() stores and retrieves the message', () => {
    expect(host._getStatusMessage()).toBeNull();

    host.setStatusMessage('Generating...');
    expect(host._getStatusMessage()).toBe('Generating...');

    host.setStatusMessage(null);
    expect(host._getStatusMessage()).toBeNull();
  });

  // --- Role Taxonomy Accessor ---

  it('getValidRoles() returns canonical LLM_PROMPT_ROLES', async () => {
    const { LLM_PROMPT_ROLES } = await import('../../../music-engine/constants/instrument-classification');
    const roles = host.getValidRoles();
    // Membership equality — order is derived from INSTRUMENT_LABELS keys.
    expect(new Set<string>(roles)).toEqual(new Set<string>(LLM_PROMPT_ROLES));
    // Spot-check: canonical plural forms present, legacy singulars absent.
    expect(roles).toContain('bass');
    expect(roles).toContain('kicks');
    expect(roles).toContain('pads');
    expect(roles).not.toContain('kick');
    expect(roles).not.toContain('pad');
    expect(roles).not.toContain('unclassified');
  });

  // --- Settings Store ---

  it('settings.get() returns default for missing key', () => {
    expect(host.settings.get('missing', 42)).toBe(42);
  });

  it('settings.set() and get() round-trip', () => {
    host.settings.set('myKey', 'myValue');
    expect(host.settings.get('myKey', '')).toBe('myValue');
  });

  it('settings.onChange() fires on set', () => {
    const listener = jest.fn<(key: string, value: unknown) => void>();
    const unsub = host.settings.onChange(listener);

    host.settings.set('key1', 'value1');
    expect(listener).toHaveBeenCalledWith('key1', 'value1');

    unsub();
    host.settings.set('key2', 'value2');
    expect(listener).toHaveBeenCalledTimes(1); // Not called after unsubscribe
  });

  // --- Active Scene ---

  it('getActiveSceneId() returns null initially', () => {
    expect(host.getActiveSceneId()).toBeNull();
  });

  it('_setActiveSceneId() updates the active scene', () => {
    host._setActiveSceneId('scene-42');
    expect(host.getActiveSceneId()).toBe('scene-42');
  });

  it('_setActiveSceneId() preserves adopted tracks in grace set for one scene switch', async () => {
    host._setActiveSceneId('scene-1');
    // Simulate an adopted track (not created via createTrack — only in ownedTrackIds)
    host._addOwnedTrack('adopted-1088');

    // Switch scene — track was adopted (not created), so it's NOT in createdTrackIds,
    // but should be preserved in grace set for in-flight operations
    host._setActiveSceneId('scene-2');

    // In-flight operation should still succeed via grace set
    await expect(host.setTrackMute('adopted-1088', true)).resolves.toBeUndefined();
  });

  it('grace tracks expire after a second scene switch', async () => {
    host._setActiveSceneId('scene-1');
    host._addOwnedTrack('adopted-1088');

    // First switch — grace set preserves the track
    host._setActiveSceneId('scene-2');
    await expect(host.setTrackMute('adopted-1088', true)).resolves.toBeUndefined();

    // Second switch — grace set is replaced, old track expires
    host._setActiveSceneId('scene-3');
    await expect(host.setTrackMute('adopted-1088', true)).rejects.toMatchObject({
      code: 'NOT_OWNED',
    });
  });

  // --- Transport ---

  it('getTransportState() returns engine state', async () => {
    const state = await host.getTransportState();
    expect(state.bpm).toBe(120);
    expect(state.isPlaying).toBe(false);
  });

  // --- Track meters (cosmetic strip meters) ---

  // --- Cleanup ---

  // --- LLM ---

  it('generateWithLLM() returns content', async () => {
    const result = await host.generateWithLLM({
      system: 'You are a test',
      user: 'Hello',
    });

    expect(result.content).toBe('test response');
  });

  it('generateWithLLM() auto-prefixes musical context to user prompt', async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { LLMService } = require('../llm-service') as { LLMService: { getInstance: () => { generate: MockFn; isAvailable: () => boolean } } };
    const mockGenerate = LLMService.getInstance().generate as MockFn;
    mockGenerate.mockClear();

    await host.generateWithLLM({
      system: 'system',
      user: 'My request',
    });

    expect(mockGenerate).toHaveBeenCalledTimes(1);
    const calledWith = mockGenerate.mock.calls[0][0] as { system: string; user: string };
    // User prompt should be prefixed with musical context
    expect(calledWith.user).toContain('Musical Context:');
    expect(calledWith.user).toContain('BPM:');
    expect(calledWith.user).toContain('Key:');
    // Original user prompt should still be present at the end
    expect(calledWith.user).toContain('My request');
  });

  it('generateWithLLM() skips context prefix when skipContextPrefix is true', async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { LLMService } = require('../llm-service') as { LLMService: { getInstance: () => { generate: MockFn; isAvailable: () => boolean } } };
    const mockGenerate = LLMService.getInstance().generate as MockFn;
    mockGenerate.mockClear();

    await host.generateWithLLM({
      system: 'system',
      user: 'Raw prompt',
      skipContextPrefix: true,
    });

    expect(mockGenerate).toHaveBeenCalledTimes(1);
    const calledWith = mockGenerate.mock.calls[0][0] as { system: string; user: string };
    // Should NOT contain context prefix
    expect(calledWith.user).not.toContain('Musical Context:');
    expect(calledWith.user).toBe('Raw prompt');
  });

  it('isLLMAvailable() returns true when service is available', async () => {
    const available = await host.isLLMAvailable();
    expect(available).toBe(true);
  });

  // --- LLM Tool-Use (since SDK 2.4.0) ---

  it('generateWithLLMTools() forwards request to LLMService.generateWithTools', async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { LLMService } = require('../llm-service') as {
      LLMService: { getInstance: () => { generateWithTools: MockFn; isAvailable: () => boolean } };
    };
    const mockGenerateWithTools = LLMService.getInstance().generateWithTools as MockFn;
    mockGenerateWithTools.mockClear();

    const result = await host.generateWithLLMTools({
      model: 'gemini-2.5-flash',
      contents: [{ role: 'user', parts: [{ text: 'Hi' }] }],
      tools: [
        {
          functionDeclarations: [
            {
              name: 'scene_get_tracks',
              description: 'List tracks',
              parameters: { type: 'object', properties: {} },
            },
          ],
        },
      ],
    });

    expect(mockGenerateWithTools).toHaveBeenCalledTimes(1);
    const calledWith = mockGenerateWithTools.mock.calls[0][0] as { model: string; contents: unknown[] };
    expect(calledWith.model).toBe('gemini-2.5-flash');
    expect(calledWith.contents).toHaveLength(1);
    // Returns the SDK's normalized shape
    expect(result.candidates[0].content.parts[0].text).toBe('mock tool-use response');
  });

  it('generateWithLLMTools() runs under the signal it is given: the request that it sends can be cut off', async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { LLMService } = require('../llm-service') as { LLMService: { getInstance: () => { generateWithTools: MockFn } } };
    const stop = new AbortController();
    const seen: unknown[] = [];
    (LLMService.getInstance().generateWithTools as MockFn).mockImplementationOnce(async () => {
      seen.push(generationSignal()?.aborted);
      stop.abort();
      seen.push(generationSignal()?.aborted);
      return { candidates: [] };
    });
    await host.generateWithLLMTools({ model: 'm', contents: [] }, { signal: stop.signal });
    expect(seen).toEqual([false, true]);
  });

  it('generateWithLLMTools() wraps LLM_BUDGET_EXCEEDED for daily quota', async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { LLMService } = require('../llm-service') as {
      LLMService: { getInstance: () => { generateWithTools: MockFn } };
    };
    const mockGenerateWithTools = LLMService.getInstance().generateWithTools as MockFn;
    mockGenerateWithTools.mockRejectedValueOnce(new AiServiceError('DAILY_LIMIT', 'Enough for today.'));

    await expect(
      host.generateWithLLMTools({
        model: 'gemini-2.5-flash',
        contents: [{ role: 'user', parts: [{ text: 'Hi' }] }],
      })
    ).rejects.toMatchObject({ code: 'LLM_BUDGET_EXCEEDED' });
  });

  it('generateWithLLMTools() wraps NOT_AUTHENTICATED for auth failures', async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { LLMService } = require('../llm-service') as {
      LLMService: { getInstance: () => { generateWithTools: MockFn } };
    };
    const mockGenerateWithTools = LLMService.getInstance().generateWithTools as MockFn;
    mockGenerateWithTools.mockRejectedValueOnce(new AiServiceError('SIGNED_OUT', 'Who are you?'));

    await expect(
      host.generateWithLLMTools({
        model: 'gemini-2.5-flash',
        contents: [{ role: 'user', parts: [{ text: 'Hi' }] }],
      })
    ).rejects.toMatchObject({ code: 'NOT_AUTHENTICATED' });
  });

  // --- Data Directory ---

  it('getDataDirectory() returns a path containing the plugin ID', () => {
    const dir = host.getDataDirectory();
    expect(dir).toContain('test-plugin');
    expect(dir).toContain('data');
  });

  // --- setTrackSolo ---

  it('setTrackSolo() throws NOT_OWNED for unowned track', async () => {
    await expect(host.setTrackSolo('unknown-track', true)).rejects.toMatchObject({
      code: 'NOT_OWNED',
    });
  });

  // --- FX operations (ownership enforcement) ---

  it('applyManagedFxPreset() throws NOT_OWNED for unowned track', async () => {
    await expect(host.applyManagedFxPreset('unknown-track', 'safety-limiter')).rejects.toMatchObject({
      code: 'NOT_OWNED',
    });
  });

  // --- onTrackStateChange ---

  it('onTrackStateChange() returns an unsubscribe function', () => {
    const listener = jest.fn();
    const unsub = host.onTrackStateChange(listener);
    expect(typeof unsub).toBe('function');
    unsub();
  });

  // =========================================================================
  // Track Controls — success paths
  // =========================================================================

  describe('Track Controls', () => {

    it('setTrackVolume() throws NOT_OWNED for unowned track', async () => {
      await expect(host.setTrackVolume('foreign', 0.5)).rejects.toMatchObject({
        code: 'NOT_OWNED',
      });
    });

    it('setTrackPan() throws NOT_OWNED for unowned track', async () => {
      await expect(host.setTrackPan('foreign', 0)).rejects.toMatchObject({
        code: 'NOT_OWNED',
      });
    });

    it('setTrackName() throws NOT_OWNED for unowned track', async () => {
      await expect(host.setTrackName('foreign', 'New')).rejects.toMatchObject({
        code: 'NOT_OWNED',
      });
    });

    it('clearMidi() throws NOT_OWNED for unowned track', async () => {
      await expect(host.clearMidi('foreign')).rejects.toMatchObject({
        code: 'NOT_OWNED',
      });
    });

  });

  // =========================================================================
  // Plugin/Synth Operations
  // =========================================================================

  describe('Plugin/Synth Operations', () => {
    it('an empty list of instruments is refused while the plug-ins are still being looked for, so the picker asks again', async () => {
      const { pluginScanCache } = await import('../plugin-scan-cache');
      const cache = pluginScanCache as unknown as { isCacheValid?: boolean };
      cache.isCacheValid = false;
      try {
        await expect(host.getAvailableInstruments()).rejects.toMatchObject({
          message: 'Studio is still looking for plug-ins. Open the list again in a moment.',
          details: { reason: 'PLUGIN_SCAN_IN_PROGRESS', retryable: true },
        });
        cache.isCacheValid = true;
        await expect(host.getAvailableInstruments()).resolves.toEqual([]);
      } finally {
        delete cache.isCacheValid;
      }
    });

    it('loadSynthPlugin() throws NOT_OWNED for unowned track', async () => {
      await expect(host.loadSynthPlugin('foreign', 'Surge XT')).rejects.toMatchObject({
        code: 'NOT_OWNED',
      });
    });

    it('getTrackPlugins() throws NOT_OWNED for unowned track', async () => {
      await expect(host.getTrackPlugins('foreign')).rejects.toMatchObject({
        code: 'NOT_OWNED',
      });
    });

    it('removePlugin() throws NOT_OWNED for unowned track', async () => {
      await expect(host.removePlugin('foreign', 0)).rejects.toMatchObject({
        code: 'NOT_OWNED',
      });
    });

    it('isPluginAvailable() returns true', async () => {
      const result = await host.isPluginAvailable('Surge XT');
      expect(result).toBe(true);
    });
  });

  // =========================================================================
  // Track Query Methods
  // =========================================================================

  describe('Track Query Methods', () => {

    it('getPluginTracks() returns empty array on engine failure', async () => {
      mockEngine.getTrackList.mockResolvedValueOnce({ ok: false, error: 'disconnected' });
      const tracks = await host.getPluginTracks();
      expect(tracks).toEqual([]);
    });

    it('getTrackInfo() throws NOT_OWNED for unowned track', async () => {
      await expect(host.getTrackInfo('foreign')).rejects.toMatchObject({
        code: 'NOT_OWNED',
      });
    });

    it('adoptSceneTracks() throws NO_ACTIVE_SCENE when no scene', async () => {
      await expect(host.adoptSceneTracks()).rejects.toMatchObject({
        code: 'NO_ACTIVE_SCENE',
      });
    });
  });

  // =========================================================================
  // Scene Context
  // =========================================================================

  describe('Scene Context', () => {
    it('getSceneList() success: maps SceneInfo[]', async () => {
      mockEngine.getSceneList.mockResolvedValueOnce({
        ok: true,
        data: [
          { id: 'scene-1', name: 'Intro', muted: false },
          { id: 'scene-2', name: 'Verse', muted: true },
        ],
      });

      const scenes = await host.getSceneList();
      expect(scenes).toEqual([
        { id: 'scene-1', name: 'Intro', isMuted: false },
        { id: 'scene-2', name: 'Verse', isMuted: true },
      ]);
    });

    it('getSceneList() returns [] on engine failure', async () => {
      mockEngine.getSceneList.mockResolvedValueOnce({ ok: false, error: 'fail' });
      const scenes = await host.getSceneList();
      expect(scenes).toEqual([]);
    });

    it('getGenerationContext() returns placeholder context', async () => {
      const ctx = await host.getGenerationContext();
      expect(ctx.chordProgression).toBeDefined();
      expect(ctx.concurrentTracks).toEqual([]);
    });

    it('getMusicalContext() returns engine-only context as fallback', async () => {
      // Host with no projectId → falls back to engine-only context
      const ctx = await host.getMusicalContext();
      expect(ctx.key).toBe('C');
      expect(ctx.mode).toBe('major');
      expect(ctx.bpm).toBe(120);
      expect(ctx.bars).toBe(4);
      expect(ctx.timeSignature).toBe('4/4');
      expect(ctx.chordProgression).toEqual([]);
    });

  });

  // =========================================================================
  // postProcessMidi
  // =========================================================================

  describe('postProcessMidi', () => {
    it('converts PluginMidiNote[] to internal format and calls MidiProcessor', async () => {
      const notes: PluginMidiNote[] = [
        { pitch: 60, startBeat: 0, durationBeats: 1, velocity: 100 },
        { pitch: 64, startBeat: 1, durationBeats: 0.5, velocity: 80 },
      ];

      const result = await host.postProcessMidi(notes, { quantize: true });
      expect(MidiProcessor.processClipSpec).toHaveBeenCalled();
      expect(result).toHaveLength(2);
      expect(result[0].pitch).toBe(60);
    });

    it('passes quantize/swing/humanize options to MidiProcessor', async () => {
      const notes: PluginMidiNote[] = [
        { pitch: 60, startBeat: 0, durationBeats: 1, velocity: 100 },
      ];

      await host.postProcessMidi(notes, {
        quantize: true,
        swing: 0.3,
        humanize: 15,
      });

      expect(MidiProcessor.processClipSpec).toHaveBeenCalledWith(
        expect.objectContaining({
          meta: expect.objectContaining({ swing: 0.3 }),
          constraints: expect.objectContaining({ humanize: 15 }),
        }),
        expect.objectContaining({
          quantize: true,
          swing: 0.3,
          humanize: 15,
        }),
      );
    });

    it('applies clampRegister via MidiProcessor.clampToRegister', async () => {
      const notes: PluginMidiNote[] = [
        { pitch: 60, startBeat: 0, durationBeats: 1, velocity: 100 },
      ];

      await host.postProcessMidi(notes, { clampRegister: [36, 84] });
      expect(MidiProcessor.clampToRegister).toHaveBeenCalledWith(
        expect.anything(),
        36,
        84,
      );
    });

    it('handles empty notes array', async () => {
      const result = await host.postProcessMidi([], {});
      expect(result).toEqual([]);
    });
  });

  // =========================================================================
  // Event Subscriptions
  // =========================================================================

  describe('Event Subscriptions', () => {
    it('onTransportEvent() listener receives TransportEvent on transportStateChanged', () => {
      const listener = jest.fn();
      host.onTransportEvent(listener);

      // Simulate engine event
      for (const cb of capturedEngineCallbacks) {
        cb({
          eventName: 'transportStateChanged',
          params: { isPlaying: true, bpm: 140, position: 2.5 },
        });
      }

      expect(listener).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'play',
          bpm: 140,
          position: 2.5,
          isPlaying: true,
        }),
      );
    });

    it('onDeckBoundary() listener receives DeckBoundaryEvent on deckBoundary', () => {
      const listener = jest.fn();
      host.onDeckBoundary(listener);

      for (const cb of capturedEngineCallbacks) {
        cb({
          eventName: 'deckBoundary',
          params: { deckId: 'loop-a', bar: 4, beat: 1, loopCount: 2 },
        });
      }

      expect(listener).toHaveBeenCalledWith(
        expect.objectContaining({
          deckId: 'loop-a',
          bar: 4,
          beat: 1,
          loopCount: 2,
        }),
      );
    });

    it('onSceneChange() listener fires when _setActiveSceneId() changes scene', () => {
      const listener = jest.fn();
      host.onSceneChange(listener);
      host._setActiveSceneId('new-scene');
      expect(listener).toHaveBeenCalledWith('new-scene');
    });

    it('onSceneChange() listener NOT fired when scene is set to same value', () => {
      host._setActiveSceneId('scene-1');
      const listener = jest.fn();
      host.onSceneChange(listener);
      host._setActiveSceneId('scene-1');
      expect(listener).not.toHaveBeenCalled();
    });

    it('event unsub stops listener from firing', () => {
      const listener = jest.fn();
      const unsub = host.onSceneChange(listener);
      unsub();
      host._setActiveSceneId('scene-2');
      expect(listener).not.toHaveBeenCalled();
    });

    it('_cleanup() preserves IPC-bridge listeners (they survive project switch)', () => {
      const sceneListener = jest.fn();
      host.onSceneChange(sceneListener);
      host._cleanup();
      host._setActiveSceneId('after-cleanup');
      // IPC-bridge listeners are NOT cleared by _cleanup — they survive project switches
      expect(sceneListener).toHaveBeenCalledWith('after-cleanup');
    });

    it('onEngineReady() subscription survives _cleanup (project switch) so renderer panels keep re-adopting', () => {
      // Regression: a same-project reopen runs _cleanup() (project-switch reset)
      // and then reassigns every engine track id. The plugin PANELS re-fetch
      // their ids only when this onEngineReady bridge delivers `projectLoaded`.
      // If _cleanup tore the bridge down (the old bug), the panels would keep PRE-reload engine ids and
      // owned-track ops like shuffle would throw NOT_OWNED. The bridge is an
      // IPC-bridge listener owned by the renderer's lifecycle and must survive a
      // project switch — exactly like onSceneChange above.
      const readyListener = jest.fn();
      host.onEngineReady(readyListener);

      const emitProjectLoaded = (): void => {
        for (const cb of capturedEngineCallbacks) {
          cb({ eventName: 'projectLoaded', params: {} });
        }
      };

      emitProjectLoaded();
      expect(readyListener).toHaveBeenCalledTimes(1);

      host._cleanup();

      emitProjectLoaded();
      // Still wired after the project-switch cleanup — this is what lets the
      // synthetic projectLoaded emitted by switchToProjectById reach the panel.
      expect(readyListener).toHaveBeenCalledTimes(2);
    });

    it("every engine event still reaches the panel in the next project: play, a wrap, a take's file and its end", () => {
      const heard: string[] = [];
      host.onTransportEvent(() => heard.push('transport'));
      host.onDeckBoundary(() => heard.push('wrap'));
      host.onRecordingChunkFinalized(() => heard.push('take'));
      host.onRecordingEnded(() => heard.push('ended'));
      host._cleanup();

      const send = (eventName: string, params: Record<string, unknown>): void => {
        for (const cb of [...capturedEngineCallbacks]) cb({ eventName, params });
      };
      send('transportStateChanged', { isPlaying: true });
      send('deckBoundary', { deckId: 'loop-a' });
      send('recording.chunkFinalized', { filePath: '/take.wav', interrupted: 'deviceLost' });
      expect(heard).toEqual(['transport', 'wrap', 'take', 'ended']);
    });
  });

  // =========================================================================
  // Preset System
  // =========================================================================

  describe('Preset System', () => {
    it('getPresetCategories("Surge XT") returns official preset categories', async () => {
      const categories = await host.getPresetCategories('Surge XT');
      expect(categories).toContain('Kicks');
      expect(categories).toContain('Basses');
      expect(categories).toContain('Synths');
      expect(categories).toContain('Pads');
      expect(categories.length).toBe(24);
    });

    it('getPresetCategories("Other") returns []', async () => {
      const categories = await host.getPresetCategories('Other');
      expect(categories).toEqual([]);
    });

    it('classifyPresetCategory("bass synth") returns Basses', async () => {
      expect(await host.classifyPresetCategory('bass synth')).toBe('Basses');
    });

    it('classifyPresetCategory("ambient pad") returns Pads', async () => {
      expect(await host.classifyPresetCategory('ambient pad')).toBe('Pads');
    });

    it('classifyPresetCategory("drum loop") returns Percussion', async () => {
      expect(await host.classifyPresetCategory('drum loop')).toBe('Percussion');
    });

    it('classifyPresetCategory("kick") returns Kicks', async () => {
      expect(await host.classifyPresetCategory('kick')).toBe('Kicks');
    });

    it('classifyPresetCategory("snare") returns Snares', async () => {
      expect(await host.classifyPresetCategory('snare')).toBe('Snares');
    });

    it('classifyPresetCategory("hi-hat") returns Hats', async () => {
      expect(await host.classifyPresetCategory('hi-hat')).toBe('Hats');
    });

    it('classifyPresetCategory("random text") returns Synths (default)', async () => {
      expect(await host.classifyPresetCategory('random text')).toBe('Synths');
    });

    it('classifyPresetCategory returns Synths for arp/sequence descriptions', async () => {
      expect(await host.classifyPresetCategory('arp synth')).toBe('Synths');
      expect(await host.classifyPresetCategory('sequence pattern')).toBe('Synths');
      expect(await host.classifyPresetCategory('16th note arpeggio')).toBe('Synths');
    });

    it('classifyPresetCategory("808 sub") returns 808s', async () => {
      expect(await host.classifyPresetCategory('808 sub')).toBe('808s');
    });

    it('classifyPresetCategory("piano ballad") returns Pianos', async () => {
      expect(await host.classifyPresetCategory('piano ballad')).toBe('Pianos');
    });

    it('classifyPresetCategory("string ensemble") returns Strings', async () => {
      expect(await host.classifyPresetCategory('string ensemble')).toBe('Strings');
    });

    it('classifyPresetCategory("brass stab") returns Brass', async () => {
      expect(await host.classifyPresetCategory('brass stab')).toBe('Brass');
    });

    it('classifyPresetCategory("vocal chop") returns Vocals', async () => {
      expect(await host.classifyPresetCategory('vocal chop')).toBe('Vocals');
    });

    it('classifyPresetCategory("guitar riff") returns Guitars', async () => {
      expect(await host.classifyPresetCategory('guitar riff')).toBe('Guitars');
    });

    it('classifyPresetCategory("bell chime") returns Bells', async () => {
      expect(await host.classifyPresetCategory('bell chime')).toBe('Bells');
    });

    it('classifyPresetCategory("drone texture") returns Drones', async () => {
      expect(await host.classifyPresetCategory('drone texture')).toBe('Drones');
    });

    it('classifyPresetCategory("organ chord") returns Organs', async () => {
      expect(await host.classifyPresetCategory('organ chord')).toBe('Organs');
    });

    it('classifyPresetCategory("riser sweep") returns FX', async () => {
      expect(await host.classifyPresetCategory('riser sweep')).toBe('FX');
    });

    it('classifyPresetCategory("lead melody") returns Synths', async () => {
      expect(await host.classifyPresetCategory('lead melody')).toBe('Synths');
    });

    it('classifyPresetCategory prioritizes kick over drum', async () => {
      // "kick drum" should return Kicks not Percussion
      expect(await host.classifyPresetCategory('kick drum')).toBe('Kicks');
    });

    it('getPresetCategories returns all OFFICIAL_PRESET_CATEGORIES', async () => {
      const categories = await host.getPresetCategories('Surge XT');
      expect(categories).toContain('808s');
      expect(categories).toContain('Atmospheres');
      expect(categories).toContain('Bells');
      expect(categories).toContain('Brass');
      expect(categories).toContain('Drones');
      expect(categories).toContain('FX');
      expect(categories).toContain('Guitars');
      expect(categories).toContain('Hats');
      expect(categories).toContain('Keys');
      expect(categories).toContain('Kicks');
      expect(categories).toContain('Mallets');
      expect(categories).toContain('Organs');
      expect(categories).toContain('Pads');
      expect(categories).toContain('Percussion');
      expect(categories).toContain('Pianos');
      expect(categories).toContain('Plucks');
      expect(categories).toContain('Rhythms');
      expect(categories).toContain('Snares');
      expect(categories).toContain('Soundscapes');
      expect(categories).toContain('Strings');
      expect(categories).toContain('Synths');
      expect(categories).toContain('Vocals');
      expect(categories).toContain('Winds');
    });

    it('getRandomPreset() and getPresetByName() refuse when no preset library is installed', async () => {
      await expect(host.getRandomPreset('Bass')).rejects.toMatchObject({ details: { reason: 'PRESETS_NOT_INSTALLED' } });
      await expect(host.getPresetByName('Bass', 'Init')).rejects.toMatchObject({ details: { reason: 'PRESETS_NOT_INSTALLED' } });
    });
  });

  // =========================================================================
  // Notifications & Performance
  // =========================================================================

  describe('Notifications & Performance', () => {
    it('showToast() delegates to mainProcessShowToast', () => {
      host.showToast('info', 'Title', 'Body');
      expect(mainProcessShowToast).toHaveBeenCalledWith({
        type: 'info',
        title: 'Title',
        message: 'Body',
      });
    });

    it('logMetric() delegates to logMetricsEvent with prefixed name', () => {
      host.logMetric('render', 42, { component: 'panel' });
      expect(logMetricsEvent).toHaveBeenCalledWith(
        'plugin:test-plugin:render',
        expect.objectContaining({ durationMs: 42, component: 'panel' }),
      );
    });

    it('startTimer() returns stop fn that calls logMetric', () => {
      const stop = host.startTimer('operation');
      expect(typeof stop).toBe('function');
      // Calling stop should trigger logMetric
      stop();
      expect(logMetricsEvent).toHaveBeenCalledWith(
        expect.stringContaining('plugin:test-plugin:operation'),
        expect.objectContaining({ durationMs: expect.any(Number) }),
      );
    });

    it('getPluginPresets() delegates to presetService', async () => {
      const presets = await host.getPluginPresets();
      expect(presets).toEqual([]);
    });

    it('savePluginPreset() delegates to presetService', async () => {
      const result = await host.savePluginPreset({ name: 'Test', data: {} });
      expect(result.id).toBe('preset-1');
    });

    it('deletePluginPreset() throws when presetService.delete returns false', async () => {
      // Override the preset service mock for this test to return false on delete
      const presetServiceModule = await import('../plugin-preset-service');
      (presetServiceModule.PluginPresetService as jest.Mock).mockImplementationOnce(() => ({
        getPresets: jest.fn().mockReturnValue([]),
        save: jest.fn(),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        delete: jest.fn().mockReturnValue(false) as any,
        getCategories: jest.fn().mockReturnValue([]),
      }));
      const hostWithFailDelete = new PluginHostImpl('test-plugin-3');

      await expect(hostWithFailDelete.deletePluginPreset('missing-id')).rejects.toMatchObject({
        code: 'ENGINE_ERROR',
      });
    });
  });

  // =========================================================================
  // auditionNote
  // =========================================================================

  describe('auditionNote', () => {
    it('throws NOT_OWNED for unowned track', async () => {
      await expect(host.auditionNote('foreign', 60, 100, 500)).rejects.toMatchObject({
        code: 'NOT_OWNED',
      });
    });
  });

  // =========================================================================
  // shufflePreset
  // =========================================================================

  describe('shufflePreset', () => {
    it('throws NOT_OWNED for unowned track', async () => {
      await expect(host.shufflePreset('foreign-track')).rejects.toMatchObject({
        code: 'NOT_OWNED',
      });
    });

  });

  // =========================================================================
  // getTrackInfo — DB fallback and state cache seeding
  // =========================================================================

  // =========================================================================
  // duplicateTrack
  // =========================================================================

  describe('duplicateTrack', () => {
    it('throws NOT_OWNED for unowned track', async () => {
      await expect(host.duplicateTrack('foreign-track')).rejects.toMatchObject({
        code: 'NOT_OWNED',
      });
    });

  });

  // =========================================================================
  // S-329 (D-138): the clone's sound is persisted, not left in the engine alone
  // =========================================================================

  // =========================================================================
  // resolveUniqueCopyName — clone-name collision avoidance (copy-a-copy bug)
  //
  // Regression for: copying a track whose `-copy` name already exists in the
  // same (scene, role) tripped the idx_tracks_unique_name_per_scene UNIQUE
  // index. saveTrackToDatabase swallowed the INSERT error, leaving an engine
  // track with no DB row — audible (engine owns it) but invisible
  // (getPluginTracks skips owned tracks with no DB match). The clone name must
  // be unique BEFORE the engine track is created so the row always lands.
  // =========================================================================
  describe('resolveUniqueCopyName (duplicate-name collisions)', () => {
    // Needs a bound project for the helper to consult the DB (no projectId →
    // it short-circuits to `${name}-copy`, exercised in its own case below).
    // Build the host FIRST, then set the mock — the constructor itself may hit
    // the mocked DB, which would otherwise consume a mockReturnValueOnce. We
    // use a persistent mockReturnValue (reset in beforeEach) so call ordering
    // can't make these flaky.
    type Resolver = {
      resolveUniqueCopyName(n: string, s: string, r: string | undefined): Promise<string>;
    };
    function dbHost(): Resolver {
      return new PluginHostImpl('synth-gen', { projectId: 'proj-1', generatorType: 'midi' }) as unknown as Resolver;
    }

    it('returns `${name}-copy` when the name is free in the scene+role', async () => {
      const host = dbHost();
      mockDbAll.mockReturnValue([{ display_name: 'synth-X' }]);
      expect(await host.resolveUniqueCopyName('synth-X', 'scene-1', 'keys')).toBe('synth-X-copy');
    });

    it('chains `-copy-copy` when copying a copy (and that is free)', async () => {
      const host = dbHost();
      mockDbAll.mockReturnValue([
        { display_name: 'synth-X' },
        { display_name: 'synth-X-copy' },
      ]);
      expect(await host.resolveUniqueCopyName('synth-X-copy', 'scene-1', 'keys')).toBe('synth-X-copy-copy');
    });

    it('ignores the DB and returns `${name}-copy` when role is null (index does not apply)', async () => {
      const host = dbHost();
      // Even with a colliding name present, a null role short-circuits before
      // the DB is consulted (the UNIQUE index excludes role IS NULL rows).
      mockDbAll.mockReturnValue([{ display_name: 'synth-X-copy' }]);
      expect(await host.resolveUniqueCopyName('synth-X', 'scene-1', undefined)).toBe('synth-X-copy');
    });

    it('falls back to `${name}-copy` if the DB query throws (never blocks the copy)', async () => {
      const host = dbHost();
      mockDbAll.mockImplementation(() => { throw new Error('db boom'); });
      expect(await host.resolveUniqueCopyName('synth-X', 'scene-1', 'keys')).toBe('synth-X-copy');
    });
  });

  // =========================================================================
  // DB Persistence (createTrack / deleteTrack / adoptSceneTracks)
  // =========================================================================

  describe('DB Persistence', () => {

    // Regression test for the synth-duplicate adoption bug.
    //
    // Reproduces the exact flow observed in output.log:
    //   1. Plugin calls createTrack() → track goes into both ownedTrackIds AND createdTrackIds
    //   2. Plugin calls adoptSceneTracks() → clears ownedTrackIds, re-seeds from createdTrackIds
    //   3. Primary ID match SHOULD succeed because the DB row's engine_track_id matches
    //      an engine track that exists — but the old code rejected the match because the
    //      in-flight track was "already owned" (from the createdTrackIds re-seed).
    //   4. Name fallback then also rejected all candidates for the same reason.
    //   5. Result: Adopted 0/N, engineIdToDbId empty, resolveDataKeyId falls back to
    //      engine IDs, downstream lookups (role/preset/prompt) fail.
    //
    // The fix introduces a local `adoptedEngineIds` set for the "one DB row → one
    // engine track in this pass" invariant, and the primary ID match no longer consults
    // ownedTrackIds (which is authoritative ownership state, not a consumed-this-pass marker).

    // Second half of the regression: verify the fix preserves the "one DB row →
    // one engine track per pass" invariant, even when an in-flight track shares a
    // name with another engine track. The primary ID match must consume the exact
    // engine track referenced by engine_track_id, and the name fallback must NOT
    // double-adopt it on a subsequent row.

    // =====================================================================
    // Load Tests — track adoption under realistic reload scenarios
    // =====================================================================

    it('generatorType defaults to midi', () => {
      const defaultHost = new PluginHostImpl('test', {});
      // Access via adoptSceneTracks query — we verify the constructor default
      // by checking the host was created without error
      expect(defaultHost).toBeDefined();
    });

  });

  // ===========================================================================
  // Instrument Editor Window
  // ===========================================================================

  describe('showInstrumentEditor', () => {
    it('throws for unowned track', async () => {
      await expect(host.showInstrumentEditor('unknown-track')).rejects.toThrow('does not own');
    });

  });

  // emitComposeProgress is the public hook the compose_scene workflow uses
  // to drive the synth panel's spinner + per-track progress bars without
  // having to live inside host.composeScene's closure.
  describe('emitComposeProgress', () => {
    it('delivers events to all onComposeProgress subscribers with sceneId attached', () => {
      const listenerA = jest.fn();
      const listenerB = jest.fn();
      host.onComposeProgress(listenerA);
      host.onComposeProgress(listenerB);

      host.emitComposeProgress('scene-xyz', { phase: 'planning' });

      expect(listenerA).toHaveBeenCalledWith({ phase: 'planning', sceneId: 'scene-xyz' });
      expect(listenerB).toHaveBeenCalledWith({ phase: 'planning', sceneId: 'scene-xyz' });
    });

    it('a throwing listener does not block other listeners or the caller', () => {
      const goodListener = jest.fn();
      host.onComposeProgress(() => { throw new Error('bad listener'); });
      host.onComposeProgress(goodListener);

      expect(() => host.emitComposeProgress('scene-1', { phase: 'complete' })).not.toThrow();
      expect(goodListener).toHaveBeenCalledWith({ phase: 'complete', sceneId: 'scene-1' });
    });

    it('does nothing when there are no subscribers', () => {
      // No throw, no observable side effect — purely smoke.
      expect(() => host.emitComposeProgress('scene-1', { phase: 'planning' })).not.toThrow();
    });
  });

  describe('reportProgress (SDK 2.6.0)', () => {
    it('no-ops safely when called outside a job context', () => {
      // Without an active jobId in AsyncLocalStorage, host.reportProgress
      // must not throw — plugins should be able to call it unconditionally.
      expect(() => host.reportProgress(50, 'half-way')).not.toThrow();
    });

    it('forwards percent + message to JobManager when inside a job workflow', async () => {
      // Drive a synthetic async-job through startAsyncJob so the ALS context
      // is established; then call host.reportProgress from inside the workflow
      // and verify JobManager observed the update.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { startAsyncJob } = require('../async-job-helper') as {
        startAsyncJob: (opts: unknown, workflow: (reportProgress: unknown) => Promise<unknown>) => unknown;
      };
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { JobManager } = require('../job-manager') as { JobManager: { getInstance: () => { getJob: (id: string) => unknown } } };
      // Clear any leaked state from prior tests.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (JobManager.getInstance() as any).jobs.clear();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (JobManager.getInstance() as any).pendingWorkflows.clear();

      let observedPercent: number | undefined;
      let observedMessage: string | undefined;
      let jobIdAtMidpoint: string | undefined;

      const env = startAsyncJob(
        {
          toolName: 'plugin_host_reportprogress_test',
          metadata: {},
          etaSeconds: { min: 1, max: 1 },
          blockingDownstream: [],
        },
        async () => {
          // Inside the workflow — host.reportProgress should reach the
          // active job via ALS.
          host.reportProgress(73, 'plugin-side message');
          // Snapshot the job mid-flight.
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          const { getCurrentJobId } = require('../async-job-helper') as {
            getCurrentJobId: () => string | undefined;
          };
          jobIdAtMidpoint = getCurrentJobId();
          const job = JobManager.getInstance().getJob(jobIdAtMidpoint!) as {
            progress?: number;
            progressMessage?: string;
          };
          observedPercent = job.progress;
          observedMessage = job.progressMessage;
          return { ok: true, data: {} };
        },
      );

      // Wait for the workflow to flush.
      await new Promise((r) => setTimeout(r, 100));

      expect(env).toBeDefined();
      expect(observedPercent).toBe(73);
      expect(observedMessage).toBe('plugin-side message');
      expect(jobIdAtMidpoint).toMatch(/.+/);
    });
  });

  // S-277 (SDK 3.22.0): the engine's verdict on a state write, for the panel's verify-and-retry.
  describe('awaitStateApplied', () => {

    it('throws for an unowned track (ownership, as every host method)', async () => {
      await expect(host.awaitStateApplied('unknown-track')).rejects.toThrow('does not own');
    });

  });
});
