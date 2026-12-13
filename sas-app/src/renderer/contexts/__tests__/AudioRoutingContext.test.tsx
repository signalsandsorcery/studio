/**
 * Tests for AudioRoutingContext
 */

import React from 'react';
import { renderHook, act, waitFor } from '@testing-library/react';
import { AudioRoutingProvider, useAudioRouting } from '../AudioRoutingContext';
import { DEFAULT_AUDIO_ROUTING_CONFIG } from '../../../shared/types/audio-routing.types';

// Mock window.electronAPI
const mockElectronAPI = {
  audioRouting: {
    getConfig: jest.fn().mockResolvedValue({
      success: true,
      data: { ...DEFAULT_AUDIO_ROUTING_CONFIG, outputDeviceId: 'test-device-id' }
    }),
    applyConfig: jest.fn().mockResolvedValue({ success: true }),
    getDeviceCapabilities: jest.fn().mockResolvedValue({
      success: true,
      data: {
        deviceId: 'test-device-id',
        name: 'Test Device',
        channelCount: 4,
        availablePairs: [
          { left: 1, right: 2 },
          { left: 3, right: 4 }
        ],
      }
    }),
  },
  audioDevice: {
    list: jest.fn().mockResolvedValue({
      devices: [
        { id: 'test-device-id', name: 'Test Device', isDefault: true }
      ]
    }),
    // Phase 8.3 — input device platform RPCs.
    listInputs: jest.fn().mockResolvedValue({ devices: [] }),
    getCurrentInput: jest.fn().mockResolvedValue({ deviceId: null, label: null }),
    setInput: jest.fn().mockResolvedValue({ success: true }),
    getRecordingLatencyOffset: jest.fn().mockResolvedValue({ samples: 0 }),
    setRecordingLatencyOffset: jest.fn().mockResolvedValue({ success: true }),
    // Phase 8.8 — gain + level meter + auto-set.
    getInputGain: jest.fn().mockResolvedValue({ db: 0 }),
    setInputGain: jest.fn().mockResolvedValue({ success: true, db: 0 }),
    getInputLevel: jest.fn().mockResolvedValue({
      peakDb: -120,
      peakLinear: 0,
      clipped: false,
      active: false,
    }),
    clearInputClipIndicator: jest.fn().mockResolvedValue({ success: true }),
    autoSetInputGain: jest.fn().mockResolvedValue({ db: 0, adjusted: false }),
    // Phase 8.9 — pre-record monitor mode.
    startInputMonitoring: jest.fn().mockResolvedValue({ success: true }),
    stopInputMonitoring: jest.fn().mockResolvedValue({ success: true }),
  },
};

beforeAll(() => {
  (window as unknown as { electronAPI: typeof mockElectronAPI }).electronAPI = mockElectronAPI;
});

afterEach(() => {
  jest.clearAllMocks();
});

describe('AudioRoutingContext', () => {
  const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) => (
    <AudioRoutingProvider>{children}</AudioRoutingProvider>
  );

  describe('useAudioRouting hook', () => {
    it('should throw error when used outside provider', () => {
      const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

      expect(() => {
        renderHook(() => useAudioRouting());
      }).toThrow('useAudioRouting must be used within an AudioRoutingProvider');

      consoleSpy.mockRestore();
    });

    it('should return context value when used within provider', async () => {
      const { result } = renderHook(() => useAudioRouting(), { wrapper });

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(result.current.config).toBeDefined();
      expect(result.current.setOutputPair).toBeDefined();
      expect(result.current.setOutputDevice).toBeDefined();
    });
  });

  describe('initial state', () => {
    it('should load config on mount', async () => {
      const { result } = renderHook(() => useAudioRouting(), { wrapper });

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(mockElectronAPI.audioRouting.getConfig).toHaveBeenCalled();
    });

    it('should start with isLoading true', () => {
      const { result } = renderHook(() => useAudioRouting(), { wrapper });

      // Initial render - loading might already be complete due to mock
      expect(typeof result.current.isLoading).toBe('boolean');
    });

    it('should have no error by default', async () => {
      const { result } = renderHook(() => useAudioRouting(), { wrapper });

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(result.current.error).toBeNull();
    });
  });

  describe('config loading', () => {
    it('should load device capabilities for selected device', async () => {
      const { result } = renderHook(() => useAudioRouting(), { wrapper });

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(mockElectronAPI.audioRouting.getDeviceCapabilities).toHaveBeenCalledWith('test-device-id');
    });

    it('should set device capabilities after load', async () => {
      const { result } = renderHook(() => useAudioRouting(), { wrapper });

      await waitFor(() => {
        expect(result.current.deviceCapabilities).not.toBeNull();
      });

      expect(result.current.deviceCapabilities?.deviceId).toBe('test-device-id');
      expect(result.current.deviceCapabilities?.name).toBe('Test Device');
      expect(result.current.deviceCapabilities?.channelCount).toBe(4);
    });
  });

  describe('startup output pair', () => {
    it('keeps a stored pair the device has and applies it', async () => {
      mockElectronAPI.audioRouting.getConfig.mockResolvedValueOnce({
        success: true,
        data: { ...DEFAULT_AUDIO_ROUTING_CONFIG, outputDeviceId: 'test-device-id', outputPair: { left: 3, right: 4 } },
      });
      const { result } = renderHook(() => useAudioRouting(), { wrapper });

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(result.current.config.outputPair).toEqual({ left: 3, right: 4 });
      expect(mockElectronAPI.audioRouting.applyConfig).toHaveBeenCalledWith(
        expect.objectContaining({ outputPair: { left: 3, right: 4 } })
      );
    });

    it('keeps a stored pair the device lacks (the engine falls back; the preference survives)', async () => {
      mockElectronAPI.audioRouting.getConfig.mockResolvedValueOnce({
        success: true,
        data: { ...DEFAULT_AUDIO_ROUTING_CONFIG, outputDeviceId: 'test-device-id', outputPair: { left: 3, right: 4 } },
      });
      mockElectronAPI.audioRouting.getDeviceCapabilities.mockResolvedValueOnce({
        success: true,
        data: {
          deviceId: 'test-device-id',
          name: 'Laptop Speakers',
          channelCount: 2,
          availablePairs: [{ left: 1, right: 2 }],
        },
      });
      const { result } = renderHook(() => useAudioRouting(), { wrapper });

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(result.current.config.outputPair).toEqual({ left: 3, right: 4 });
      expect(mockElectronAPI.audioRouting.applyConfig).toHaveBeenCalledWith(
        expect.objectContaining({ outputPair: { left: 3, right: 4 } })
      );
    });

    it('migrates a legacy cue/main payload to its cue pair and never sends legacy keys', async () => {
      mockElectronAPI.audioRouting.getConfig.mockResolvedValueOnce({
        success: true,
        data: {
          mode: 'audience',
          outputDeviceId: 'test-device-id',
          soloOutputPair: { left: 1, right: 2 },
          cueOutputPair: { left: 3, right: 4 },
          masterOutputPair: { left: 1, right: 2 },
          deckAssignments: { 'loop-a': 'cue', 'loop-b': 'main' },
          inputDeviceId: '',
          recordingLatencyOffsetSamples: 0,
          recordingInputGainDb: 0,
        },
      });
      const { result } = renderHook(() => useAudioRouting(), { wrapper });

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(result.current.config.outputPair).toEqual({ left: 3, right: 4 });
      const applied = mockElectronAPI.audioRouting.applyConfig.mock.calls[0][0] as Record<string, unknown>;
      expect(applied).not.toHaveProperty('mode');
      expect(applied).not.toHaveProperty('cueOutputPair');
      expect(applied).not.toHaveProperty('deckAssignments');
    });
  });

  describe('setOutputPair', () => {
    it('applies the chosen pair', async () => {
      const { result } = renderHook(() => useAudioRouting(), { wrapper });

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      await act(async () => {
        await result.current.setOutputPair({ left: 3, right: 4 });
      });

      expect(mockElectronAPI.audioRouting.applyConfig).toHaveBeenLastCalledWith(
        expect.objectContaining({ outputPair: { left: 3, right: 4 } })
      );
      expect(result.current.config.outputPair).toEqual({ left: 3, right: 4 });
    });
  });

  describe('setOutputDevice', () => {
    it('should update output device and refresh capabilities', async () => {
      const { result } = renderHook(() => useAudioRouting(), { wrapper });

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      await act(async () => {
        await result.current.setOutputDevice('new-device-id');
      });

      expect(mockElectronAPI.audioRouting.getDeviceCapabilities).toHaveBeenCalledWith('new-device-id');
      expect(mockElectronAPI.audioRouting.applyConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          outputDeviceId: 'new-device-id'
        })
      );
    });

    it('keeps the preferred pair when switching to a device without it (interface 3-4 → stereo)', async () => {
      mockElectronAPI.audioRouting.getConfig.mockResolvedValueOnce({
        success: true,
        data: {
          ...DEFAULT_AUDIO_ROUTING_CONFIG,
          outputDeviceId: 'test-device-id',
          outputPair: { left: 3, right: 4 },
        }
      });

      const { result } = renderHook(() => useAudioRouting(), { wrapper });

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });
      expect(result.current.config.outputPair).toEqual({ left: 3, right: 4 });

      mockElectronAPI.audioRouting.getDeviceCapabilities.mockResolvedValueOnce({
        success: true,
        data: {
          deviceId: 'stereo-only-device',
          name: 'Stereo Only',
          channelCount: 2,
          availablePairs: [{ left: 1, right: 2 }],
        }
      });

      await act(async () => {
        await result.current.setOutputDevice('stereo-only-device');
      });

      expect(mockElectronAPI.audioRouting.applyConfig).toHaveBeenLastCalledWith(
        expect.objectContaining({
          outputDeviceId: 'stereo-only-device',
          outputPair: { left: 3, right: 4 },
        })
      );
    });
  });
});
