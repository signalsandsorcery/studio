/**
 * AudioRoutingPanel — the single "Output Channels" setting.
 *
 * Everything plays on ONE stereo pair, so the panel shows:
 *   - a dropdown of the device's pairs only when there is a choice (4+ ch);
 *   - static "Outputs 1-2" text on a 2-channel device;
 *   - never the retired Headphones Out / Main Out / Solo-Performance UI.
 */
import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';

import type {
  AudioDeviceCapabilities,
  AudioRoutingConfig,
  ChannelPair,
} from '../../../shared/types/audio-routing.types';

const mockSetOutputPair = jest.fn<Promise<void>, [ChannelPair]>(async () => undefined);
let mockConfig: AudioRoutingConfig;
let mockCapabilities: AudioDeviceCapabilities | null;
let mockNotice: string | null = null;
let mockLatencyIsOld = false;

jest.mock('../../contexts/AudioRoutingContext', () => ({
  useAudioRouting: () => ({
    config: mockConfig,
    isLoading: false,
    error: null,
    notice: mockNotice,
    deviceCapabilities: mockCapabilities,
    setOutputPair: mockSetOutputPair,
    subscribeInputMeter: () => () => undefined,
    setFollowSystemDefault: jest.fn(),
    inputDevices: [],
    isCalibratingLatency: false,
    latencyIsOld: mockLatencyIsOld,
    setInputDevice: jest.fn(),
    runLatencyCalibration: jest.fn(),
    inputLevelDb: -120,
    inputClipped: false,
    isAutoSettingGain: false,
    setRecordingInputGainDb: jest.fn(),
    runAutoSetInputGain: jest.fn(),
    clearInputClipIndicator: jest.fn(),
  }),
}));

import { LATENCY_CALIBRATION_OFF, LATENCY_MEASURE_AGAIN } from '../../../shared/latency-calibration';
import { AudioRoutingPanel } from '../AudioRoutingPanel';

const CONFIG: AudioRoutingConfig = {
  outputDeviceId: 'dev',
  outputPair: { left: 1, right: 2 },
  inputDeviceId: '',
  recordingLatencyOffsetSamples: 0,
  recordingInputGainDb: 0,
  followSystemDefault: true,
};

const caps = (pairs: ChannelPair[]): AudioDeviceCapabilities => ({
  deviceId: 'dev',
  name: pairs.length > 1 ? 'Scarlett 4i4' : 'MacBook Pro Speakers',
  channelCount: pairs.length * 2,
  availablePairs: pairs,
});

const mockExecute = jest.fn(async (_name: string): Promise<unknown> => ({ success: false }));

beforeAll(() => {
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    tools: { execute: mockExecute },
    setup: {},
    shell: { openExternal: jest.fn(async () => undefined) },
  };
});

it('Calibrate is off, says why, and the saved delay stays shown', () => {
  mockConfig = { ...CONFIG, inputDeviceId: 'mic', recordingLatencyOffsetSamples: 512 };
  render(<AudioRoutingPanel />);
  const calibrate = screen.getByTestId('audio-routing-calibrate-button') as HTMLButtonElement;
  expect([calibrate.disabled, document.getElementById(calibrate.getAttribute('aria-describedby')!)?.textContent]).toEqual([true, LATENCY_CALIBRATION_OFF]);
  expect(screen.getByTestId('audio-routing-latency-display').textContent).toBe('Latency: 512 samples');
});

it('an offset of an older version keeps its value and says that it must be measured again', () => {
  mockConfig = { ...CONFIG, inputDeviceId: 'mic', recordingLatencyOffsetSamples: 512 };
  mockLatencyIsOld = true;
  const { rerender } = render(<AudioRoutingPanel />);
  expect(screen.getByTestId('audio-routing-latency-display').textContent).toBe('Latency: 512 samples');
  expect(screen.getByRole('note').textContent).toBe(LATENCY_MEASURE_AGAIN);
  mockLatencyIsOld = false;
  rerender(<AudioRoutingPanel />);
  expect(screen.queryByTestId('audio-routing-latency-old')).toBeNull();
});

// The words and the button follow the OS.
describe('the sound settings words per OS (E12)', () => {
  afterEach(() => {
    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI.setup = undefined;
  });

  it('macOS keeps its words', () => {
    mockConfig = { ...CONFIG };
    render(<AudioRoutingPanel />);
    expect(screen.getByText('Change device in System Preferences')).toBeTruthy();
    expect(screen.getByText('Switch automatically when the macOS default output changes')).toBeTruthy();
  });

  it("Linux says the system's sound settings and opens them through the app", async () => {
    const open = jest.fn(async () => ({ opened: true, via: 'gnome-control-center' }));
    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI.setup = { platform: 'linux', openSoundSettings: open };
    mockConfig = { ...CONFIG };
    render(<AudioRoutingPanel />);
    expect(screen.queryByText(/macOS/)).toBeNull();
    expect(screen.getByText("Switch automatically when the system's default output changes")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByText('Open the sound settings'));
    });
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('Linux with no sound settings app says so', async () => {
    const open = jest.fn(async () => ({ opened: false, error: 'No sound settings app was found' }));
    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI.setup = { platform: 'linux', openSoundSettings: open };
    mockConfig = { ...CONFIG };
    render(<AudioRoutingPanel />);
    await act(async () => {
      fireEvent.click(screen.getByText('Open the sound settings'));
    });
    expect(screen.getByText(/No sound settings app was found/)).toBeTruthy();
  });
});

beforeEach(() => {
  jest.clearAllMocks();
  mockConfig = { ...CONFIG };
  mockCapabilities = null;
  mockNotice = null;
});

// S-903 (red team NIT): the preview's monitoring refusal is shown as a notice, never in the error style
it('shows a notice without the error style', async () => {
  mockNotice = 'Recording is coming in the next update.';
  await renderPanel();
  const notice = screen.getByTestId('routing-notice');
  expect(notice.textContent).toBe(mockNotice);
  expect(document.querySelector('.routing-error')).toBeNull();
});

async function renderPanel(): Promise<void> {
  await act(async () => {
    render(<AudioRoutingPanel />);
  });
}

describe('AudioRoutingPanel output channels', () => {
  it('shows static "Outputs 1-2" (no dropdown) on a 2-channel device', async () => {
    mockCapabilities = caps([{ left: 1, right: 2 }]);
    await renderPanel();

    expect(screen.getByTestId('audio-routing-output-pair-static').textContent).toBe('Outputs 1-2');
    expect(screen.queryByTestId('audio-routing-output-pair')).toBeNull();
  });

  it('shows one pair dropdown on a multi-channel device, selecting the current pair', async () => {
    mockCapabilities = caps([
      { left: 1, right: 2 },
      { left: 3, right: 4 },
    ]);
    mockConfig = { ...CONFIG, outputPair: { left: 3, right: 4 } };
    await renderPanel();

    const select = screen.getByTestId('audio-routing-output-pair') as HTMLSelectElement;
    expect(select.options).toHaveLength(2);
    expect(select.value).toBe('1');
  });

  it('applies the chosen pair through setOutputPair', async () => {
    mockCapabilities = caps([
      { left: 1, right: 2 },
      { left: 3, right: 4 },
    ]);
    await renderPanel();

    await act(async () => {
      fireEvent.change(screen.getByTestId('audio-routing-output-pair'), { target: { value: '1' } });
    });

    expect(mockSetOutputPair).toHaveBeenCalledWith({ left: 3, right: 4 });
  });

  it('shows the effective pair + a hint when the preferred pair is not on this device', async () => {
    mockCapabilities = caps([{ left: 1, right: 2 }]);
    mockConfig = { ...CONFIG, outputPair: { left: 3, right: 4 } };
    await renderPanel();

    expect(screen.getByTestId('audio-routing-output-pair-static').textContent).toBe('Outputs 1-2');
    expect(screen.getByTestId('audio-routing-output-pair-hint').textContent).toContain('3-4');
  });

  it('shows no hint when the preferred pair is available', async () => {
    mockCapabilities = caps([{ left: 1, right: 2 }]);
    await renderPanel();

    expect(screen.queryByTestId('audio-routing-output-pair-hint')).toBeNull();
  });

  it('never renders the retired headphones/main routing UI', async () => {
    mockCapabilities = caps([
      { left: 1, right: 2 },
      { left: 3, right: 4 },
    ]);
    await renderPanel();

    expect(screen.queryByText(/Headphones Out/i)).toBeNull();
    expect(screen.queryByText(/Main Out/i)).toBeNull();
    expect(screen.queryByText(/Solo Mode|Performance Mode/i)).toBeNull();
  });

  it('shows the buffer size in use, as the engine says it, and offers no other', async () => {
    mockExecute.mockImplementation(async (name) => name === 'system_get_health'
      ? { success: true, result: { success: true, changes: { audio: { bufferSizeSamples: 480 } } } } : { success: false });
    await renderPanel();
    const size = screen.getByTestId('audio-routing-buffer-select') as HTMLSelectElement;
    expect(size.disabled).toBe(true);
    await screen.findByText('480 samples');
    expect(screen.getByTestId('audio-routing-buffer-section').textContent).toContain('cannot be changed in this preview yet');
  });

  it('names no buffer size while the engine says none', async () => {
    mockExecute.mockImplementation(async () => ({ success: false }));
    await renderPanel();
    expect(screen.getByTestId('audio-routing-buffer-select').textContent).toBe('Set by the output device');
  });
});
