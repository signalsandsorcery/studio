/**
 * S-871 (jest-zero review LOW-1, D-475): an agent's input_set_latency announces settings:changed with the latency
 * key; an open Audio Routing panel re-reads the offset (it showed the old value until a reload). Other keys are ignored.
 */
import React from 'react';
import * as fs from 'fs';
import * as path from 'path';
import { renderHook, act, waitFor } from '@testing-library/react';
import { AudioRoutingProvider, RECORDING_LATENCY_SETTING_KEY, useAudioRouting } from '../AudioRoutingContext';
import { DEFAULT_AUDIO_ROUTING_CONFIG } from '../../../shared/types/audio-routing.types';

const listeners: Array<{ type: string; cb: (event: { payload?: Record<string, unknown> }) => void }> = [];
const mockElectronAPI = {
  events: {
    onDomainEvent: jest.fn((type: string, cb: (event: { payload?: Record<string, unknown> }) => void) => {
      const entry = { type, cb };
      listeners.push(entry);
      return () => listeners.splice(listeners.indexOf(entry), 1);
    }),
  },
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

function emit(type: string, payload: Record<string, unknown>): void {
  for (const l of [...listeners]) if (l.type === type) l.cb({ payload });
}

beforeAll(() => {
  (window as unknown as { electronAPI: typeof mockElectronAPI }).electronAPI = mockElectronAPI;
});

const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) => <AudioRoutingProvider>{children}</AudioRoutingProvider>;

describe('the latency offset follows settings:changed', () => {
  it('re-reads the offset on the latency key, ignores other keys, and unsubscribes on unmount', async () => {
    const { result, unmount } = renderHook(() => useAudioRouting(), { wrapper });
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    await waitFor(() => expect(listeners.some((l) => l.type === 'settings:changed')).toBe(true));
    const reads = (): number => mockElectronAPI.audioDevice.getRecordingLatencyOffset.mock.calls.length;
    const before = reads();
    await act(async () => emit('settings:changed', { key: 'audioDevice.bufferSizeSamples' }));
    expect(reads()).toBe(before);
    mockElectronAPI.audioDevice.getRecordingLatencyOffset.mockResolvedValueOnce({ samples: 512 });
    await act(async () => emit('settings:changed', { key: RECORDING_LATENCY_SETTING_KEY }));
    await waitFor(() => expect(result.current.config.recordingLatencyOffsetSamples).toBe(512));
    unmount();
    expect(listeners.some((l) => l.type === 'settings:changed')).toBe(false);
  });

  it('says that the offset is an old one until a new one is set', async () => {
    mockElectronAPI.audioDevice.getRecordingLatencyOffset.mockResolvedValueOnce({ samples: 2000, measureAgain: true });
    const { result } = renderHook(() => useAudioRouting(), { wrapper });
    await waitFor(() => expect(result.current.latencyIsOld).toBe(true));
    mockElectronAPI.audioDevice.getRecordingLatencyOffset.mockResolvedValueOnce({ samples: 280, measureAgain: false });
    await act(async () => emit('settings:changed', { key: RECORDING_LATENCY_SETTING_KEY }));
    await waitFor(() => expect(result.current.latencyIsOld).toBe(false));
    expect(result.current.config.recordingLatencyOffsetSamples).toBe(280);
  });

  it('the key is the one the main process announces', () => {
    const main = fs.readFileSync(path.join(__dirname, '../../../main/tools/core/core-recording-latency-handlers.ts'), 'utf8');
    expect(main).toContain(`RECORDING_LATENCY_SETTING_KEY = '${RECORDING_LATENCY_SETTING_KEY}'`);
  });
});
