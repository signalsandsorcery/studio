/**
 * Tests for audio-routing-tools — Phase 5 surface + the Phase 4
 * (chat/UI parity) additions: device capabilities, full routing apply,
 * system-default snap, and the audible test tone.
 *
 * Mocks engine + projectBindingService + the electron-store behind
 * src/main/index + engine-sample-rate cache + master-monitor channel sync.
 * audio-routing-service is left REAL so the apply tool's store-first
 * ordering and post-apply steps are asserted through the mocks.
 */

const mockGetCurrentProject = jest.fn<any>();
const mockListAudioDevices = jest.fn<any>();
const mockListInputDevices = jest.fn<any>();
const mockGetCurrentAudioDevice = jest.fn<any>();
const mockSetAudioOutputDevice = jest.fn<any>();
const mockSetAudioInputDevice = jest.fn<any>();
const mockSetInputGain = jest.fn<any>();
const mockSyncMonitorChannels = jest.fn<any>();
const mockStoreSet = jest.fn<any>();
const mockStoreGet = jest.fn<any>();
const mockGetAudioDeviceCapabilities = jest.fn<any>();
const mockApplyAudioRoutingConfig = jest.fn<any>();
const mockUseSystemDefaultAudioDevice = jest.fn<any>();
const mockTestTone = jest.fn<any>();
const mockInvalidateEngineSampleRateCache = jest.fn<any>();

let mockCoreProject: { id: string; openedAt: number; openEpoch: number } | null = null;
jest.mock('../../services/core-project-state', () => ({
  getCurrentCoreProject: () => mockCoreProject,
  isCoreProjectOpen: () => mockCoreProject !== null,
  isCoreProjectClosing: () => false,
  isCoreProjectOpening: () => false,
}));

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => mockGetCurrentProject(),
  },
}));

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: async () => ({
    listAudioDevices: (...args: unknown[]) => mockListAudioDevices(...args),
    listInputDevices: (...args: unknown[]) => mockListInputDevices(...args),
    getCurrentAudioDevice: (...args: unknown[]) => mockGetCurrentAudioDevice(...args),
    setAudioOutputDevice: (...args: unknown[]) => mockSetAudioOutputDevice(...args),
    setAudioInputDevice: (...args: unknown[]) => mockSetAudioInputDevice(...args),
    // S-468: the real wrapper (the tool used to look up a non-existent engine.setInputGain).
    setRecordingInputGainDb: (...args: unknown[]) => mockSetInputGain(...args),
    getAudioDeviceCapabilities: (...args: unknown[]) => mockGetAudioDeviceCapabilities(...args),
    applyAudioRoutingConfig: (...args: unknown[]) => mockApplyAudioRoutingConfig(...args),
    useSystemDefaultAudioDevice: (...args: unknown[]) => mockUseSystemDefaultAudioDevice(...args),
    testTone: (...args: unknown[]) => mockTestTone(...args),
    getSceneList: async () => ({ ok: false }),
    getTrackList: async () => ({ ok: false }),
  }),
}));

jest.mock('../../services/master-monitor-service', () => ({
  syncMonitorChannels: (...args: unknown[]) => mockSyncMonitorChannels(...args),
}));

// audio-routing-service reads/writes the shared electron-store exported by
// src/main/index (lazy import — index.ts has boot side effects).
jest.mock('../../index', () => ({
  store: {
    set: (...args: unknown[]) => mockStoreSet(...args),
    get: (...args: unknown[]) => mockStoreGet(...args),
  },
}));

jest.mock('../../services/engine-sample-rate', () => ({
  invalidateEngineSampleRateCache: (...args: unknown[]) =>
    mockInvalidateEngineSampleRateCache(...args),
}));

// audio_set_buffer_size lazily `await import('electron-store')` and
// `new Store()`. A plain function
// constructor returning a stub avoids touching the real config.json.
jest.mock('electron-store', () => ({
  __esModule: true,
  default: function MockStore() {
    return {
      set: (...args: unknown[]) => mockStoreSet(...args),
      get: (...args: unknown[]) => mockStoreGet(...args),
    };
  },
}));

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import {
  audio_list_devices,
  audio_list_input_devices,
  audio_get_current_device,
  audio_set_output_device,
  audio_set_input_device,
  audio_set_input_gain,
  audio_set_buffer_size,
  audio_get_routing_config,
  audio_get_device_capabilities,
  audio_apply_routing_config,
  audio_use_system_default_device,
  audio_test_tone,
  audioRoutingTools,
} from '../audio-routing-tools';
import type { AudioRoutingConfig } from '../../../shared/types/audio-routing.types';

const PROJECT = { id: 'p1', name: 'Test', activeSceneId: 's1' };

describe('Audio Routing Tools', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockCoreProject = null;
    mockGetCurrentProject.mockReturnValue(PROJECT);
    mockListAudioDevices.mockResolvedValue({
      ok: true,
      data: [{ id: 'default', name: 'Default Output', channels: 2 }],
    });
    mockListInputDevices.mockResolvedValue({
      ok: true,
      data: [{ id: 'mic', name: 'Built-in Microphone', channels: 1 }],
    });
    mockGetCurrentAudioDevice.mockResolvedValue({
      ok: true,
      data: { id: 'default', name: 'Default Output' },
    });
    mockSetAudioOutputDevice.mockResolvedValue({ ok: true, data: { success: true } });
    mockSetAudioInputDevice.mockResolvedValue({ ok: true, data: { success: true } });
    mockSetInputGain.mockResolvedValue({ ok: true });
    mockStoreGet.mockReturnValue(undefined);
    mockSyncMonitorChannels.mockResolvedValue(undefined);
    mockGetAudioDeviceCapabilities.mockResolvedValue({
      ok: true,
      data: {
        deviceId: 'interface',
        name: 'USB Interface',
        channelCount: 4,
        availablePairs: [
          { left: 1, right: 2 },
          { left: 3, right: 4 },
        ],
      },
    });
    mockApplyAudioRoutingConfig.mockResolvedValue({ ok: true, data: { success: true } });
    mockUseSystemDefaultAudioDevice.mockResolvedValue({
      ok: true,
      data: { success: true, switched: true, deviceName: 'MacBook Pro Speakers' },
    });
    mockTestTone.mockResolvedValue({
      success: true,
      trackId: 'track-1',
      frequency: 440,
      level: 0.5,
      message: 'ToneGenerator loaded and playing',
    });
  });

  it('audioRoutingTools registers all 14 surfaces (D-825 added audio_list_output_devices and audio_use_output_device)', () => {
    expect(audioRoutingTools).toHaveLength(14);
  });

  it('audio_list_devices returns devices', async () => {
    const result = await audio_list_devices.handler({});
    expect(result.success).toBe(true);
    expect(result.changes).toEqual({
      devices: [{ id: 'default', name: 'Default Output', channels: 2 }],
    });
  });

  it('audio_list_input_devices returns input devices', async () => {
    mockCoreProject = { id: 'core:test', openedAt: 1, openEpoch: 1 };
    mockListInputDevices.mockResolvedValue({ ok: true, data: { devices: [{ deviceId: 'mic', label: 'Microphone', channelCount: 1, isDefault: true }] } });
    const result = await audio_list_input_devices.handler({});
    expect(result.success).toBe(true);
    expect(result.changes).toEqual({ devices: { devices: [{ deviceId: 'mic', label: 'Microphone', channelCount: 1, isDefault: true }] } });
  });

  it('audio_get_current_device returns current device', async () => {
    const result = await audio_get_current_device.handler({});
    expect(result.success).toBe(true);
    expect(result.changes).toEqual({
      device: { id: 'default', name: 'Default Output' },
    });
  });

  describe('audio_set_output_device', () => {
    it('switches to a valid device', async () => {
      const result = await audio_set_output_device.handler({ deviceId: 'default' });
      expect(result.success).toBe(true);
      expect(mockSetAudioOutputDevice).toHaveBeenCalledWith('default');
    });

    it('returns validation_failed remediation on engine refusal', async () => {
      mockSetAudioOutputDevice.mockResolvedValue({ ok: false, error: 'unknown id' });
      const result = await audio_set_output_device.handler({ deviceId: 'bogus' });
      expect(result.success).toBe(false);
      expect(result.remediation?.category).toBe('validation_failed');
    });

    it('rejects empty deviceId', async () => {
      const result = await audio_set_output_device.handler({ deviceId: '' });
      expect(result.success).toBe(false);
      expect(mockSetAudioOutputDevice).not.toHaveBeenCalled();
    });
  });

  describe('audio_set_input_device', () => {
    it('switches input device', async () => {
      const result = await audio_set_input_device.handler({ deviceId: 'mic' });
      expect(result.success).toBe(true);
      expect(mockSetAudioInputDevice).toHaveBeenCalledWith('mic');
    });
  });

  describe('audio_set_input_gain', () => {
    it('sets gain in range', async () => {
      const result = await audio_set_input_gain.handler({ db: 6 });
      expect(result.success).toBe(true);
      expect(mockSetInputGain).toHaveBeenCalledWith(6);
    });

    it('rejects gain out of range', async () => {
      const result = await audio_set_input_gain.handler({ db: 100 });
      expect(result.success).toBe(false);
      expect(result.remediation?.category).toBe('validation_failed');
      expect(mockSetInputGain).not.toHaveBeenCalled();
    });

    it('rejects non-numeric gain', async () => {
      const result = await audio_set_input_gain.handler({ db: 'loud' });
      expect(result.success).toBe(false);
      expect(result.remediation?.category).toBe('validation_failed');
    });
  });

  describe('audio_set_buffer_size', () => {
    it('persists a valid buffer size and flags restart', async () => {
      const result = await audio_set_buffer_size.handler({ samples: 1024 });
      expect(result.success).toBe(true);
      expect(mockStoreSet).toHaveBeenCalledWith('audioDevice.bufferSizeSamples', 1024);
      expect(result.changes).toMatchObject({ bufferSizeSamples: 1024, restartRequired: true });
    });

    it('accepts the 4096 maximum-headroom size', async () => {
      const result = await audio_set_buffer_size.handler({ samples: 4096 });
      expect(result.success).toBe(true);
      expect(mockStoreSet).toHaveBeenCalledWith('audioDevice.bufferSizeSamples', 4096);
      expect(result.changes).toMatchObject({ bufferSizeSamples: 4096, restartRequired: true });
    });

    it('rejects an unsupported buffer size', async () => {
      const result = await audio_set_buffer_size.handler({ samples: 999 });
      expect(result.success).toBe(false);
      expect(result.remediation?.category).toBe('validation_failed');
      expect(mockStoreSet).not.toHaveBeenCalled();
    });

    it('rejects a non-numeric buffer size', async () => {
      const result = await audio_set_buffer_size.handler({ samples: 'big' });
      expect(result.success).toBe(false);
      expect(result.remediation?.category).toBe('validation_failed');
    });
  });

  describe('audio_get_routing_config', () => {
    it('returns the stored config', async () => {
      mockStoreGet.mockImplementation((key: unknown) =>
        key === 'audioRouting'
          ? {
              outputDeviceId: 'interface',
              outputPair: { left: 3, right: 4 },
              inputDeviceId: '',
              recordingLatencyOffsetSamples: 0,
              recordingInputGainDb: 0,
              followSystemDefault: true,
            }
          : undefined
      );
      const result = await audio_get_routing_config.handler({});
      expect(result.success).toBe(true);
      expect((result.changes as { config: AudioRoutingConfig }).config).toMatchObject({
        outputDeviceId: 'interface',
        outputPair: { left: 3, right: 4 },
      });
      expect(result.message).toContain('3-4');
    });

    it('migrates a legacy cue/main config on read (cue pair wins)', async () => {
      mockStoreGet.mockImplementation((key: unknown) =>
        key === 'audioRouting'
          ? {
              mode: 'audience',
              outputDeviceId: 'interface',
              soloOutputPair: { left: 1, right: 2 },
              cueOutputPair: { left: 1, right: 2 },
              masterOutputPair: { left: 3, right: 4 },
              deckAssignments: { 'loop-a': 'cue', 'loop-b': 'main' },
              inputDeviceId: '',
              recordingLatencyOffsetSamples: 0,
              recordingInputGainDb: 0,
            }
          : undefined
      );
      const result = await audio_get_routing_config.handler({});
      const config = (result.changes as { config: Record<string, unknown> }).config;
      expect(config.outputPair).toEqual({ left: 1, right: 2 });
      expect(config).not.toHaveProperty('mode');
      expect(config).not.toHaveProperty('cueOutputPair');
    });

    it('returns the default config when nothing was stored (no engine call)', async () => {
      const result = await audio_get_routing_config.handler({});
      expect(result.success).toBe(true);
      expect((result.changes as { config: AudioRoutingConfig }).config.outputPair).toEqual({
        left: 1,
        right: 2,
      });
    });
  });

  // ── Phase 4 (chat/UI parity) additions ──────────────────────────────────

  describe('audio_get_device_capabilities', () => {
    beforeEach(() => { mockCoreProject = { id: 'core:test', openedAt: 1, openEpoch: 1 }; });
    it('returns the engine capabilities payload', async () => {
      const result = await audio_get_device_capabilities.handler({ deviceId: 'interface' });
      expect(result.success).toBe(true);
      expect(mockGetAudioDeviceCapabilities).toHaveBeenCalledWith('interface');
      expect((result.changes as { capabilities: { channelCount: number } }).capabilities)
        .toMatchObject({ channelCount: 4 });
    });

    it('rejects a missing deviceId with validation remediation', async () => {
      const result = await audio_get_device_capabilities.handler({});
      expect(result.success).toBe(false);
      expect(result.remediation?.category).toBe('validation_failed');
      expect(mockGetAudioDeviceCapabilities).not.toHaveBeenCalled();
    });

    it('maps explicit INVALID_PARAMS to validation_failed (bad device id)', async () => {
      mockGetAudioDeviceCapabilities.mockResolvedValue({ ok: false, error: 'unknown device', errorCode: 'INVALID_PARAMS' });
      const result = await audio_get_device_capabilities.handler({ deviceId: 'bogus' });
      expect(result.success).toBe(false);
      expect(result.remediation?.category).toBe('validation_failed');
    });
  });

  describe('audio_apply_routing_config', () => {
    const VALID_CONFIG: AudioRoutingConfig = {
      outputDeviceId: 'interface',
      outputPair: { left: 3, right: 4 },
      inputDeviceId: '',
      recordingLatencyOffsetSamples: 0,
      recordingInputGainDb: 0,
      followSystemDefault: true,
    };
    const PREVIOUS_CONFIG: AudioRoutingConfig = {
      ...VALID_CONFIG,
      outputDeviceId: 'speakers',
      outputPair: { left: 1, right: 2 },
    };

    it('persists to the store BEFORE the engine apply, and returns the previous config', async () => {
      mockStoreGet.mockReturnValue(PREVIOUS_CONFIG);
      const result = await audio_apply_routing_config.handler({ config: VALID_CONFIG });

      expect(result.success).toBe(true);
      expect(mockStoreSet).toHaveBeenCalledWith('audioRouting', VALID_CONFIG);
      expect(mockApplyAudioRoutingConfig).toHaveBeenCalledWith(VALID_CONFIG);
      // Store-FIRST ordering — the load-bearing behavior of the IPC handler.
      expect(mockStoreSet.mock.invocationCallOrder[0]).toBeLessThan(
        mockApplyAudioRoutingConfig.mock.invocationCallOrder[0],
      );
      // Rollback affordance.
      expect((result.changes as { previous: unknown }).previous).toEqual(PREVIOUS_CONFIG);
      expect((result.changes as { outputPair: unknown }).outputPair).toEqual({ left: 3, right: 4 });
      expect(result.events?.[0]).toMatchObject({
        type: 'audio-routing:applied',
        payload: { outputPair: { left: 3, right: 4 } },
      });
      expect(result.nextSteps?.[0].mcp).toEqual({ tool: 'audio_get_routing_config', args: {} });
    });

    it('invalidates the sample-rate cache and re-syncs the monitor-chain channels', async () => {
      await audio_apply_routing_config.handler({ config: VALID_CONFIG });
      expect(mockInvalidateEngineSampleRateCache).toHaveBeenCalledTimes(1);
      // The agent path used to skip this; it now shares the IPC handler's service.
      expect(mockSyncMonitorChannels).toHaveBeenCalledTimes(1);
    });

    it('falls back to the default config as previous when nothing was stored', async () => {
      mockStoreGet.mockReturnValue(undefined);
      const result = await audio_apply_routing_config.handler({ config: VALID_CONFIG });
      expect(result.success).toBe(true);
      expect((result.changes as { previous: AudioRoutingConfig }).previous.outputPair).toEqual({
        left: 1,
        right: 2,
      });
    });

    it('accepts the config as a JSON string (CLI transport)', async () => {
      const result = await audio_apply_routing_config.handler({
        config: JSON.stringify(VALID_CONFIG),
      });
      expect(result.success).toBe(true);
      expect(mockApplyAudioRoutingConfig).toHaveBeenCalledWith(VALID_CONFIG);
    });

    it('shape-checks the config and refuses without touching store or engine', async () => {
      const result = await audio_apply_routing_config.handler({
        config: { ...VALID_CONFIG, outputPair: { left: 0 } },
      });
      expect(result.success).toBe(false);
      expect(result.remediation?.category).toBe('validation_failed');
      expect(result.error).toBe('Invalid AudioRoutingConfig');
      expect(mockStoreSet).not.toHaveBeenCalled();
      expect(mockApplyAudioRoutingConfig).not.toHaveBeenCalled();
    });

    it('refuses the retired cue/main shape with an outputPair hint', async () => {
      const result = await audio_apply_routing_config.handler({
        config: {
          mode: 'audience',
          outputDeviceId: 'interface',
          cueOutputPair: { left: 1, right: 2 },
          masterOutputPair: { left: 3, right: 4 },
          inputDeviceId: '',
          recordingLatencyOffsetSamples: 0,
          recordingInputGainDb: 0,
        },
      });
      expect(result.success).toBe(false);
      expect(result.remediation?.reason).toContain('outputPair');
      expect(mockStoreSet).not.toHaveBeenCalled();
    });

    it('drops legacy keys before persisting', async () => {
      await audio_apply_routing_config.handler({
        config: { ...VALID_CONFIG, mode: 'audience', masterOutputPair: { left: 5, right: 6 } },
      });
      expect(mockStoreSet).toHaveBeenCalledWith('audioRouting', VALID_CONFIG);
    });

    it('reports engine failure AFTER persisting (store already updated, previous still returned)', async () => {
      mockStoreGet.mockReturnValue(PREVIOUS_CONFIG);
      mockApplyAudioRoutingConfig.mockResolvedValue({ ok: false, error: 'engine down' });
      const result = await audio_apply_routing_config.handler({ config: VALID_CONFIG });

      expect(result.success).toBe(false);
      expect(mockStoreSet).toHaveBeenCalledWith('audioRouting', VALID_CONFIG);
      expect(result.changes).toEqual({ persisted: true, previous: PREVIOUS_CONFIG });
      expect(result.remediation?.category).toBe('engine_unreachable');
      // Post-apply steps must NOT run when the engine refused.
      expect(mockInvalidateEngineSampleRateCache).not.toHaveBeenCalled();
      expect(mockSyncMonitorChannels).not.toHaveBeenCalled();
    });
  });

  describe('audio_use_system_default_device', () => {
    it('switches and invalidates the sample-rate cache', async () => {
      const result = await audio_use_system_default_device.handler({});
      expect(result.success).toBe(true);
      expect(result.changes).toEqual({ switched: true, deviceName: 'MacBook Pro Speakers' });
      expect(mockInvalidateEngineSampleRateCache).toHaveBeenCalledTimes(1);
      expect(result.events?.[0]).toMatchObject({
        type: 'audio-device:changed',
        payload: { switched: true, deviceName: 'MacBook Pro Speakers' },
      });
    });

    it('reports switched=false without invalidating when already on the default', async () => {
      mockUseSystemDefaultAudioDevice.mockResolvedValue({
        ok: true,
        data: { success: true, switched: false, deviceName: 'MacBook Pro Speakers' },
      });
      const result = await audio_use_system_default_device.handler({});
      expect(result.success).toBe(true);
      expect((result.changes as { switched: boolean }).switched).toBe(false);
      expect(mockInvalidateEngineSampleRateCache).not.toHaveBeenCalled();
    });

    it('surfaces an engine-level refusal', async () => {
      mockUseSystemDefaultAudioDevice.mockResolvedValue({
        ok: true,
        data: { success: false, error: 'virtual device active' },
      });
      const result = await audio_use_system_default_device.handler({});
      expect(result.success).toBe(false);
      expect(result.error).toBe('virtual device active');
    });
  });

  describe('audio_test_tone', () => {
    it('starts the tone with conservative defaults (440 Hz, level 0.5) and points at dsl_stop', async () => {
      const result = await audio_test_tone.handler({});
      expect(result.success).toBe(true);
      expect(mockTestTone).toHaveBeenCalledWith(440, 0.5);
      expect(result.changes).toEqual({ trackId: 'track-1', frequency: 440, level: 0.5 });
      expect(result.events?.[0]).toMatchObject({ type: 'transport:play' });
      expect(result.nextSteps?.[0].mcp).toEqual({ tool: 'dsl_stop', args: {} });
    });

    it('passes explicit frequency and level through', async () => {
      mockTestTone.mockResolvedValue({ success: true, trackId: 't', frequency: 1000, level: 0.2 });
      const result = await audio_test_tone.handler({ frequency: 1000, level: 0.2 });
      expect(result.success).toBe(true);
      expect(mockTestTone).toHaveBeenCalledWith(1000, 0.2);
    });

    it.each([[10], [25000], ['loud']])('rejects out-of-range frequency %p', async (frequency) => {
      const result = await audio_test_tone.handler({ frequency });
      expect(result.success).toBe(false);
      expect(result.remediation?.category).toBe('validation_failed');
      expect(mockTestTone).not.toHaveBeenCalled();
    });

    it.each([[-0.1], [1.5]])('rejects out-of-range level %p', async (level) => {
      const result = await audio_test_tone.handler({ level });
      expect(result.success).toBe(false);
      expect(result.remediation?.category).toBe('validation_failed');
      expect(mockTestTone).not.toHaveBeenCalled();
    });

    it('maps engine failure to a retryable engine_unreachable', async () => {
      mockTestTone.mockResolvedValue({ success: false, error: 'no output device' });
      const result = await audio_test_tone.handler({});
      expect(result.success).toBe(false);
      expect(result.remediation?.category).toBe('engine_unreachable');
    });
  });
});
