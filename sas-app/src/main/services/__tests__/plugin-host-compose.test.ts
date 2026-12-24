/**
 * Tests for PluginHostImpl composeScene / onComposeProgress / onEngineReady
 *
 * Validates:
 * - composeScene() active scene requirement
 * - composeScene() builds BulkAddRequest from musical context
 * - composeScene() returns ComposeSceneResult with tracksCreated
 * - composeScene() emits progress events to onComposeProgress listeners
 * - composeScene() maps auth errors to PluginError('NOT_AUTHENTICATED')
 * - composeScene() maps token limit errors to PluginError('LLM_BUDGET_EXCEEDED')
 * - onComposeProgress() unsub function removes the listener
 * - onEngineReady() fires when engine emits projectLoaded
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MockFn = jest.Mock<(...args: any[]) => any>;

// ── Mock engine ───────────────────────────────────────────────────────

interface MockEngine {
  transportGetBPM: MockFn;
  transportGetState: MockFn;
  getSceneList: MockFn;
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
  removePlugin: MockFn;
  projectSave: MockFn;
  getTrackMidiNotes: MockFn;
}

const buildMockEngine = (): MockEngine => ({
  transportGetBPM: jest.fn() as MockFn,
  transportGetState: jest.fn() as MockFn,
  getSceneList: jest.fn() as MockFn,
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
  removePlugin: jest.fn() as MockFn,
  projectSave: jest.fn() as MockFn,
  getTrackMidiNotes: jest.fn() as MockFn,
});

let mockEngine: MockEngine = buildMockEngine();

// Capture engine event callbacks for onEngineReady tests
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let capturedEngineCallbacks: Array<(event: any) => void> = [];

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

// ── Mock executeBulkAdd ───────────────────────────────────────────────

const mockExecuteBulkAdd = jest.fn() as MockFn;

jest.mock('../bulk-add-service', () => ({
  executeBulkAdd: (...args: unknown[]) => mockExecuteBulkAdd(...args),
}));

// ── Other mocks (same pattern as plugin-host-impl.test.ts) ───────────

jest.mock('fs', () => ({
  existsSync: jest.fn().mockReturnValue(true),
  mkdirSync: jest.fn(),
}));

jest.mock('../llm-service', () => ({
  LLMService: {
    getInstance: jest.fn().mockReturnValue({
      isAvailable: jest.fn().mockReturnValue(true),
      generate: jest.fn<() => Promise<string>>().mockResolvedValue('test response'),
    }),
  },
}));

jest.mock('../../../services/midi/post-processing/midi-processor', () => ({
  MidiProcessor: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    processClipSpec: jest.fn().mockImplementation((spec: any) => spec),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    clampToRegister: jest.fn().mockImplementation((spec: any) => spec),
  },
}));

jest.mock('../../../shared/paths', () => ({
  getConsistentUserDataPath: jest.fn().mockReturnValue('/tmp/test-data'),
}));

jest.mock('../../toast-helper', () => ({
  showToast: jest.fn(),
}));

jest.mock('../plugin-preset-service', () => ({
  PluginPresetService: jest.fn().mockImplementation(() => ({
    getPresets: jest.fn().mockReturnValue([]),
    save: jest.fn().mockReturnValue({ id: 'preset-1', name: 'Test', category: null, isBuiltIn: false, data: {} }),
    delete: jest.fn().mockReturnValue(true),
    getCategories: jest.fn().mockReturnValue([]),
  })),
}));

jest.mock('../metrics-logger', () => ({
  logMetricsEvent: jest.fn(),
}));

jest.mock('../../../music-engine/services/engine-preset-service', () => ({
  EnginePresetService: jest.fn().mockImplementation(() => ({
    getRandomPreset: (jest.fn() as MockFn).mockResolvedValue(null),
    getPresetsForCategory: (jest.fn() as MockFn).mockResolvedValue([]),
    getPreset: (jest.fn() as MockFn).mockResolvedValue(null),
  })),
}));

jest.mock('../../../music-engine/services/note-range-analyzer', () => ({
  buildPresetCategory: jest.fn().mockReturnValue('basses-low'),
}));

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
  },
}));

// Mock database — getMusicalContext uses DB when projectId is set,
// but for these tests we run without projectId so it falls through to defaults.
const mockDbAll = jest.fn().mockReturnValue([]) as MockFn;
const mockDbGet = jest.fn() as MockFn;

// ── Import after mocks ───────────────────────────────────────────────

import { PluginHostImpl } from '../plugin-host-impl';
import { AiServiceError } from '../ai-refusal';
import { PluginError } from '../../../shared/types/plugin-sdk.types';
import type { ComposeProgressEvent } from '../../../shared/types/plugin-sdk.types';

// ── Tests ─────────────────────────────────────────────────────────────

describe('PluginHostImpl — composeScene / onComposeProgress / onEngineReady', () => {
  let host: PluginHostImpl;

  beforeEach(() => {
    mockEngine = buildMockEngine();
    capturedEngineCallbacks = [];
    mockExecuteBulkAdd.mockReset();
    mockDbGet.mockReset().mockReturnValue(undefined);
    mockDbAll.mockReset().mockReturnValue([]);

    host = new PluginHostImpl('compose-test-plugin', { maxTracks: 16 });

    // Default engine responses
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
    mockEngine.createTrack.mockResolvedValue({ ok: true, data: 'track-guid-1' });
    mockEngine.addTrackToScene.mockResolvedValue({ ok: true });
    mockEngine.loadPlugin.mockResolvedValue({ ok: true });
    mockEngine.getTrackList.mockResolvedValue({ ok: true, data: [] });
    mockEngine.getPluginList.mockResolvedValue({ ok: true, data: [] });
    mockEngine.projectSave.mockResolvedValue({ ok: true });
    mockEngine.getTrackMidiNotes.mockResolvedValue({
      ok: true,
      data: { clips: [{ startTime: 0, endTime: 8, notes: [] }] },
    });
  });

  // ── composeScene ──────────────────────────────────────────────────

  it('throws NO_ACTIVE_SCENE when no scene is active', async () => {
    await expect(
      host.composeScene({ contractPrompt: 'Make a beat' })
    ).rejects.toThrow(PluginError);

    await expect(
      host.composeScene({ contractPrompt: 'Make a beat' })
    ).rejects.toMatchObject({ code: 'NO_ACTIVE_SCENE' });
  });

  it('calls executeBulkAdd with correct params from musical context', async () => {
    host._setActiveSceneId('scene-42');

    mockExecuteBulkAdd.mockResolvedValueOnce({
      success: true,
      tracksCreated: 3,
      tracksFailed: 0,
      errors: [],
    });

    await host.composeScene({ contractPrompt: 'Funky bass line', genre: 'funk' });

    expect(mockExecuteBulkAdd).toHaveBeenCalledTimes(1);
    const [request] = mockExecuteBulkAdd.mock.calls[0] as [Record<string, unknown>];
    expect(request).toMatchObject({
      sceneId: 'scene-42',
      contractPrompt: 'Funky bass line',
      genre: 'funk',
      bpm: 120,
    });
  });

  it('returns ComposeSceneResult with tracksCreated count', async () => {
    host._setActiveSceneId('scene-1');

    mockExecuteBulkAdd.mockResolvedValueOnce({
      success: true,
      tracksCreated: 5,
      tracksFailed: 0,
      errors: [],
    });

    const result = await host.composeScene({ contractPrompt: 'Ambient pads' });

    expect(result).toEqual({
      success: true,
      tracksCreated: 5,
      error: undefined,
    });
  });

  it('emits progress events to onComposeProgress listeners', async () => {
    host._setActiveSceneId('scene-1');

    const progressEvents: ComposeProgressEvent[] = [];
    host.onComposeProgress((event: ComposeProgressEvent) => {
      progressEvents.push(event);
    });

    // Mock executeBulkAdd to invoke the callbacks so progress events fire
    mockExecuteBulkAdd.mockImplementationOnce(
      async (_req: unknown, callbacks: { onProgress: (p: { phase: string; message: string }) => void }) => {
        callbacks.onProgress({ phase: 'creating', message: 'Creating tracks...' });
        return { success: true, tracksCreated: 2, tracksFailed: 0, errors: [] };
      }
    );

    await host.composeScene({ contractPrompt: 'Jazz trio' });

    // Should have at least 'planning' (emitted before executeBulkAdd) and 'complete'
    const phases = progressEvents.map((e: ComposeProgressEvent) => e.phase);
    expect(phases).toContain('planning');
    expect(phases).toContain('complete');
  });

  it('handles auth errors and throws PluginError(NOT_AUTHENTICATED)', async () => {
    host._setActiveSceneId('scene-1');

    mockExecuteBulkAdd.mockRejectedValueOnce(new AiServiceError('SIGNED_OUT', 'Who are you?'));

    await expect(
      host.composeScene({ contractPrompt: 'Tech house' })
    ).rejects.toMatchObject({ code: 'NOT_AUTHENTICATED' });
  });

  it('handles token limit errors and throws PluginError(LLM_BUDGET_EXCEEDED)', async () => {
    host._setActiveSceneId('scene-1');

    mockExecuteBulkAdd.mockRejectedValueOnce(new AiServiceError('MONTHLY_LIMIT', 'Enough for this month.'));

    await expect(
      host.composeScene({ contractPrompt: 'Drum and bass' })
    ).rejects.toMatchObject({ code: 'LLM_BUDGET_EXCEEDED' });
  });

  it('returns error result for non-auth/non-budget errors instead of throwing', async () => {
    host._setActiveSceneId('scene-1');

    mockExecuteBulkAdd.mockRejectedValueOnce(new Error('Network timeout'));

    const result = await host.composeScene({ contractPrompt: 'Lo-fi beats' });

    expect(result).toEqual({
      success: false,
      tracksCreated: 0,
      error: 'Network timeout',
    });
  });

  it('emits progress events with correct sceneId on all phases', async () => {
    host._setActiveSceneId('scene-reggae');

    const progressEvents: ComposeProgressEvent[] = [];
    host.onComposeProgress((event: ComposeProgressEvent) => {
      progressEvents.push(event);
    });

    // Mock executeBulkAdd to invoke callbacks triggering all phase transitions
    mockExecuteBulkAdd.mockImplementationOnce(
      async (_req: unknown, callbacks: { onProgress: (p: { phase: string; message: string }) => void }) => {
        callbacks.onProgress({ phase: 'creating', message: 'Creating tracks...' });
        return { success: true, tracksCreated: 2, tracksFailed: 0, errors: [] };
      }
    );

    await host.composeScene({ contractPrompt: 'Reggae vibes' });

    // ALL events must include the sceneId that was active when compose started
    expect(progressEvents.length).toBeGreaterThan(0);
    for (const event of progressEvents) {
      expect(event.sceneId).toBe('scene-reggae');
    }
  });

  it('sceneId on progress events reflects composing scene, not switched scene', async () => {
    host._setActiveSceneId('scene-A');

    const progressEvents: ComposeProgressEvent[] = [];
    host.onComposeProgress((event: ComposeProgressEvent) => {
      progressEvents.push(event);
    });

    // Switch scene mid-compose via the onProgress callback
    mockExecuteBulkAdd.mockImplementationOnce(
      async (_req: unknown, callbacks: { onProgress: (p: { phase: string; message: string }) => void }) => {
        // Scene switches while bulk add is running
        host._setActiveSceneId('scene-B');
        callbacks.onProgress({ phase: 'creating', message: 'Creating tracks...' });
        return { success: true, tracksCreated: 1, tracksFailed: 0, errors: [] };
      }
    );

    await host.composeScene({ contractPrompt: 'Test' });

    // ALL events should still have scene-A (captured at compose start), not scene-B
    for (const event of progressEvents) {
      expect(event.sceneId).toBe('scene-A');
    }
  });

  // ── onComposeProgress ─────────────────────────────────────────────

  it('onComposeProgress returns an unsub function that removes the listener', async () => {
    host._setActiveSceneId('scene-1');

    const events: ComposeProgressEvent[] = [];
    const unsub = host.onComposeProgress((event: ComposeProgressEvent) => {
      events.push(event);
    });

    // First compose — listener active
    mockExecuteBulkAdd.mockResolvedValueOnce({
      success: true, tracksCreated: 1, tracksFailed: 0, errors: [],
    });
    await host.composeScene({ contractPrompt: 'First' });
    const countAfterFirst = events.length;
    expect(countAfterFirst).toBeGreaterThan(0);

    // Unsubscribe
    unsub();

    // Second compose — listener removed, events should not grow
    mockExecuteBulkAdd.mockResolvedValueOnce({
      success: true, tracksCreated: 1, tracksFailed: 0, errors: [],
    });
    await host.composeScene({ contractPrompt: 'Second' });
    expect(events.length).toBe(countAfterFirst);
  });

  // ── onEngineReady ─────────────────────────────────────────────────

  it('onEngineReady fires when engine emits projectLoaded', () => {
    const listener = jest.fn();
    host.onEngineReady(listener);

    // Simulate engine projectLoaded event
    for (const cb of capturedEngineCallbacks) {
      cb({ eventName: 'projectLoaded', params: {} });
    }

    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('onEngineReady does NOT fire for other engine events', () => {
    const listener = jest.fn();
    host.onEngineReady(listener);

    // Simulate a different engine event
    for (const cb of capturedEngineCallbacks) {
      cb({ eventName: 'transportStateChanged', params: { isPlaying: true } });
    }

    expect(listener).not.toHaveBeenCalled();
  });

  it('onEngineReady unsub stops further notifications', () => {
    const listener = jest.fn();
    const unsub = host.onEngineReady(listener);

    // First event — should fire
    for (const cb of capturedEngineCallbacks) {
      cb({ eventName: 'projectLoaded', params: {} });
    }
    expect(listener).toHaveBeenCalledTimes(1);

    // Unsubscribe
    unsub();

    // Second event — should NOT fire
    for (const cb of capturedEngineCallbacks) {
      cb({ eventName: 'projectLoaded', params: {} });
    }
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
