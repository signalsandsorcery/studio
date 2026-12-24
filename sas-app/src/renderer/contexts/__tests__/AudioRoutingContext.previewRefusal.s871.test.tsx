/**
 * S-871 P12 (D-714): Settings > Audio In / Out shows a refusal's words, never the bare code, and the monitoring and
 * clip-clear calls refuse visibly instead of only logging.
 */
import React from 'react';
import { renderHook, act, waitFor } from '@testing-library/react';
import { AudioRoutingProvider, audioReplyFailureText, monitorReplyNotice, useAudioRouting } from '../AudioRoutingContext';
import { DEFAULT_AUDIO_ROUTING_CONFIG } from '../../../shared/types/audio-routing.types';
import { RECORDING_PREVIEW_MESSAGE } from '../../../shared/preview/preview-limitations';

/** The write gate's refusal (project-write-gate.ts refusalOf): words in error and message, the code in errorCode. */
const GATE_REFUSAL = {
  success: false,
  ok: false,
  error: RECORDING_PREVIEW_MESSAGE,
  errorCode: 'unsupported_in_core_project',
  message: RECORDING_PREVIEW_MESSAGE,
  userMessage: RECORDING_PREVIEW_MESSAGE,
};
/** A core tool's reply forked from IPC: the typed code in error, the words in message. */
const TOOL_REFUSAL = { success: false, error: 'ENGINE_ERROR', message: 'The input meter could not be opened.' };

const api = {
  audioRouting: {
    getConfig: jest.fn().mockResolvedValue({ success: true, data: { ...DEFAULT_AUDIO_ROUTING_CONFIG, outputDeviceId: 'out' } }),
    applyConfig: jest.fn().mockResolvedValue({ success: true }),
    getDeviceCapabilities: jest.fn().mockResolvedValue({
      success: true,
      data: { deviceId: 'out', name: 'Out', channelCount: 2, availablePairs: [{ left: 1, right: 2 }] },
    }),
    probeMicLatency: jest.fn().mockResolvedValue({ samples: 0, ...GATE_REFUSAL }),
  },
  audioDevice: {
    list: jest.fn().mockResolvedValue({ devices: [{ id: 'out', name: 'Out', isDefault: true }] }),
    listInputs: jest.fn().mockResolvedValue({ devices: [] }),
    getCurrentInput: jest.fn().mockResolvedValue({ deviceId: null, label: null }),
    setInput: jest.fn().mockResolvedValue({ success: true }),
    getRecordingLatencyOffset: jest.fn().mockResolvedValue({ samples: 0 }),
    setRecordingLatencyOffset: jest.fn().mockResolvedValue({ success: true }),
    getInputGain: jest.fn().mockResolvedValue({ db: 0 }),
    setInputGain: jest.fn().mockResolvedValue(GATE_REFUSAL),
    getInputLevel: jest.fn().mockResolvedValue({ peakDb: -120, peakLinear: 0, clipped: false, active: false }),
    clearInputClipIndicator: jest.fn().mockResolvedValue(TOOL_REFUSAL),
    autoSetInputGain: jest.fn().mockResolvedValue(GATE_REFUSAL),
    startInputMonitoring: jest.fn().mockResolvedValue(TOOL_REFUSAL),
    stopInputMonitoring: jest.fn().mockResolvedValue({ success: true }),
  },
};

beforeAll(() => {
  (window as unknown as { electronAPI: typeof api }).electronAPI = api;
});

const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) => <AudioRoutingProvider>{children}</AudioRoutingProvider>;

async function mounted(): Promise<{ current: ReturnType<typeof useAudioRouting> }> {
  const { result } = renderHook(() => useAudioRouting(), { wrapper });
  await waitFor(() => expect(result.current.isLoading).toBe(false));
  return result;
}

describe('audioReplyFailureText', () => {
  it('prefers the words over a typed code', () => {
    expect(audioReplyFailureText(GATE_REFUSAL, 'x')).toBe(RECORDING_PREVIEW_MESSAGE);
    expect(audioReplyFailureText(TOOL_REFUSAL, 'x')).toBe('The input meter could not be opened.');
    expect(audioReplyFailureText({ error: 'Legacy words' }, 'x')).toBe('Legacy words');
    expect(audioReplyFailureText(null, 'fallback')).toBe('fallback');
  });
});

describe('Audio In / Out refusals (S-871 P12)', () => {
  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('the gain slider shows the preview words, not unsupported_in_core_project', async () => {
    const result = await mounted();
    await act(async () => {
      await result.current.setRecordingInputGainDb(3).catch(() => undefined);
    });
    expect(result.current.error).toBe(RECORDING_PREVIEW_MESSAGE);
    expect(result.current.error).not.toContain('unsupported_in_core_project');
  });

  it('Auto-set shows the preview words', async () => {
    const result = await mounted();
    await act(async () => {
      await result.current.runAutoSetInputGain().catch(() => undefined);
    });
    expect(result.current.error).toBe(RECORDING_PREVIEW_MESSAGE);
  });

  it('the input device shows the refusal words', async () => {
    api.audioDevice.setInput.mockResolvedValueOnce(GATE_REFUSAL);
    const result = await mounted();
    await act(async () => {
      await result.current.setInputDevice('mic-1').catch(() => undefined);
    });
    expect(result.current.error).toBe(RECORDING_PREVIEW_MESSAGE);
  });

  it('a refused monitor request after a device change is shown, not only logged', async () => {
    const result = await mounted();
    await act(async () => {
      await result.current.setInputDevice('mic-1');
    });
    expect(api.audioDevice.startInputMonitoring).toHaveBeenCalledWith('mic-1');
    expect(result.current.error).toBe('The input meter could not be opened.');
  });

  // S-903 (red team NIT): the panel asks for monitoring itself; the preview's refusal is a notice, not an error
  it('an input that was chosen earlier is not opened at the start, only for a meter on screen; the refusal is a notice, never an error', async () => {
    api.audioDevice.getCurrentInput.mockResolvedValueOnce({ deviceId: 'mic-1', label: 'Mic' });
    api.audioDevice.startInputMonitoring.mockClear();
    api.audioDevice.startInputMonitoring.mockResolvedValueOnce(GATE_REFUSAL);
    const result = await mounted();
    await waitFor(() => expect(result.current.config.inputDeviceId).toBe('mic-1'));
    expect(api.audioDevice.startInputMonitoring).not.toHaveBeenCalled();
    act(() => { result.current.subscribeInputMeter(); });
    await waitFor(() => expect(result.current.notice).toBe(RECORDING_PREVIEW_MESSAGE));
    expect(api.audioDevice.startInputMonitoring).toHaveBeenCalledWith('mic-1');
    expect(result.current.error).toBeNull();
  });

  it('the preview monitoring refusal after a device change is a notice, never an error', async () => {
    api.audioDevice.startInputMonitoring.mockResolvedValueOnce(GATE_REFUSAL);
    const result = await mounted();
    await act(async () => {
      await result.current.setInputDevice('mic-2');
    });
    expect(result.current.error).toBeNull();
    expect(result.current.notice).toBe(RECORDING_PREVIEW_MESSAGE);
  });

  it('monitorReplyNotice is only the preview refusal', () => {
    expect(monitorReplyNotice(GATE_REFUSAL)).toBe(RECORDING_PREVIEW_MESSAGE);
    expect(monitorReplyNotice(TOOL_REFUSAL)).toBeNull();
    expect(monitorReplyNotice({ success: true })).toBeNull();
    expect(monitorReplyNotice(null)).toBeNull();
  });

  it('a refused clip clear is shown and the latch is not reported cleared', async () => {
    const result = await mounted();
    await act(async () => {
      await result.current.clearInputClipIndicator();
    });
    expect(result.current.error).toBe('The input meter could not be opened.');
  });
});
