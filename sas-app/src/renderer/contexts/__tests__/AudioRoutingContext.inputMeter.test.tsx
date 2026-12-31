/**
 * S-228 (D-095): the input level is polled only while a meter that SHOWS it is mounted (the Settings
 * "Audio In / Out" meter subscribes). The provider is app-wide; its old idle 2 Hz poll ran all session
 * long. While subscribed, the cadence is as before: ~30 Hz while the engine captures, 2 Hz otherwise.
 */
import React from 'react';
import { renderHook, act } from '@testing-library/react';
import { AudioRoutingProvider, useAudioRouting } from '../AudioRoutingContext';
import { DEFAULT_AUDIO_ROUTING_CONFIG } from '../../../shared/types/audio-routing.types';

const getInputLevel = jest.fn().mockResolvedValue({ peakDb: -120, peakLinear: 0, clipped: false, active: false });

const mockElectronAPI = {
  audioRouting: {
    getConfig: jest.fn().mockResolvedValue({ success: true, data: { ...DEFAULT_AUDIO_ROUTING_CONFIG, outputDeviceId: 'dev' } }),
    applyConfig: jest.fn().mockResolvedValue({ success: true }),
    getDeviceCapabilities: jest.fn().mockResolvedValue({ success: true, data: { deviceId: 'dev', name: 'Dev', channelCount: 2, availablePairs: [{ left: 1, right: 2 }] } }),
  },
  audioDevice: {
    list: jest.fn().mockResolvedValue({ devices: [{ id: 'dev', name: 'Dev', isDefault: true }] }),
    listInputs: jest.fn().mockResolvedValue({ devices: [] }),
    getCurrentInput: jest.fn().mockResolvedValue({ deviceId: null, label: null }),
    setInput: jest.fn().mockResolvedValue({ success: true }),
    getRecordingLatencyOffset: jest.fn().mockResolvedValue({ samples: 0 }),
    setRecordingLatencyOffset: jest.fn().mockResolvedValue({ success: true }),
    getInputGain: jest.fn().mockResolvedValue({ db: 0 }),
    setInputGain: jest.fn().mockResolvedValue({ success: true, db: 0 }),
    getInputLevel,
    clearInputClipIndicator: jest.fn().mockResolvedValue({ success: true }),
    autoSetInputGain: jest.fn().mockResolvedValue({ db: 0, adjusted: false }),
    startInputMonitoring: jest.fn().mockResolvedValue({ success: true }),
    stopInputMonitoring: jest.fn().mockResolvedValue({ success: true }),
  },
};

beforeAll(() => {
  (window as unknown as { electronAPI: typeof mockElectronAPI }).electronAPI = mockElectronAPI;
});
beforeEach(() => {
  jest.useFakeTimers();
  getInputLevel.mockClear();
});
afterEach(() => {
  jest.useRealTimers();
});

const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) => <AudioRoutingProvider>{children}</AudioRoutingProvider>;
const elapse = async (ms: number): Promise<void> => {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });
};

describe('S-228: the input meter poll runs only while a meter is on screen', () => {
  it('no meter mounted: the engine is never asked (not even the old idle 2 Hz)', async () => {
    renderHook(() => useAudioRouting(), { wrapper });
    await elapse(5000);
    expect(getInputLevel).not.toHaveBeenCalled();
  });

  it('a meter subscribes: 2 Hz while not capturing; it unsubscribes: the poll stops and the meter floors', async () => {
    const { result } = renderHook(() => useAudioRouting(), { wrapper });
    let unsubscribe: () => void = () => undefined;
    act(() => {
      unsubscribe = result.current.subscribeInputMeter();
    });
    await elapse(2100);
    const polled = getInputLevel.mock.calls.length;
    expect(polled).toBeGreaterThanOrEqual(4);
    expect(polled).toBeLessThanOrEqual(6);
    act(() => unsubscribe());
    await elapse(5000);
    expect(getInputLevel.mock.calls.length).toBe(polled);
    expect(result.current.inputLevelDb).toBe(-120);
  });

  it('while capturing, the subscribed meter runs at ~30 Hz; two meters share one poll; unsubscribe is idempotent', async () => {
    getInputLevel.mockResolvedValue({ peakDb: -12, peakLinear: 0.25, clipped: false, active: true });
    const { result } = renderHook(() => useAudioRouting(), { wrapper });
    let a: () => void = () => undefined;
    let b: () => void = () => undefined;
    act(() => {
      a = result.current.subscribeInputMeter();
      b = result.current.subscribeInputMeter();
    });
    await elapse(1000);
    expect(getInputLevel.mock.calls.length).toBeGreaterThan(20);
    expect(getInputLevel.mock.calls.length).toBeLessThan(40); // one loop, not two
    expect(result.current.inputLevelDb).toBe(-12);
    act(() => {
      a();
      a(); // a second call must not drop b's subscription
    });
    const before = getInputLevel.mock.calls.length;
    await elapse(500);
    expect(getInputLevel.mock.calls.length).toBeGreaterThan(before); // b still shows the meter
    act(() => b());
    const stopped = getInputLevel.mock.calls.length;
    await elapse(1000);
    expect(getInputLevel.mock.calls.length).toBe(stopped);
    getInputLevel.mockResolvedValue({ peakDb: -120, peakLinear: 0, clipped: false, active: false });
  });

  it('a hidden window is not asked for, a shown one is; and the page never closes the input itself', async () => {
    const hidden = jest.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const turn = (now: boolean): void => { hidden.mockReturnValue(now); act(() => { document.dispatchEvent(new Event('visibilitychange')); }); };
    const { result, unmount } = renderHook(() => useAudioRouting(), { wrapper });
    act(() => { result.current.subscribeInputMeter(); });
    await elapse(1100);
    expect(getInputLevel).toHaveBeenCalled();
    turn(true);
    const before = getInputLevel.mock.calls.length;
    await elapse(5000);
    expect(getInputLevel.mock.calls.length).toBe(before);
    turn(false);
    await elapse(1100);
    expect(getInputLevel.mock.calls.length).toBeGreaterThan(before);
    mockElectronAPI.audioDevice.stopInputMonitoring.mockClear();
    unmount();
    expect(mockElectronAPI.audioDevice.stopInputMonitoring).not.toHaveBeenCalled();
    hidden.mockRestore();
  });
});
