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
let mockStale: StaleLatency | null = null;
let mockListening = false;
const mockCalibrate = jest.fn<Promise<string>, []>();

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
    isCalibratingLatency: mockListening,
    staleLatency: mockStale,
    setInputDevice: jest.fn(),
    runLatencyCalibration: mockCalibrate,
    inputLevelDb: -120,
    inputClipped: false,
    isAutoSettingGain: false,
    setRecordingInputGainDb: jest.fn(),
    runAutoSetInputGain: jest.fn(),
    clearInputClipIndicator: jest.fn(),
  }),
}));

import { CALIBRATE_ABOUT, LATENCY_MEASURE_AGAIN, LATENCY_OTHER_DEVICES, type StaleLatency } from '../../../shared/latency-calibration';
import { AudioRoutingPanel, INPUT_OPEN_FOR_LEVEL } from '../AudioRoutingPanel';
import { recordingOffMessage } from '../RecordingPreviewNotice';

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

it('says that the input is open for the level, once one is chosen', () => {
  mockCapabilities = caps([{ left: 1, right: 2 }]);
  mockConfig = { ...CONFIG };
  const { unmount } = render(<AudioRoutingPanel />);
  expect(screen.queryByTestId('audio-routing-input-open')).toBeNull();
  unmount();
  mockConfig = { ...CONFIG, inputDeviceId: 'mic' };
  render(<AudioRoutingPanel />);
  expect(screen.getByTestId('audio-routing-input-open').textContent).toBe(INPUT_OPEN_FOR_LEVEL);
});

describe('Calibrate', () => {
  const button = (): HTMLButtonElement => screen.getByTestId('audio-routing-calibrate-button') as HTMLButtonElement;
  const about = (): string | null | undefined => document.getElementById(button().getAttribute('aria-describedby')!)?.textContent;
  beforeEach(() => {
    (window as unknown as Record<string, unknown>).__SAS_STORE_RECORDING_LAB__ = true;
    mockConfig = { ...CONFIG, inputDeviceId: 'mic', recordingLatencyOffsetSamples: 512 };
    mockCalibrate.mockReset();
  });
  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).__SAS_STORE_RECORDING_LAB__;
    mockStale = null; mockListening = false;
  });

  it('says that three clicks come before it plays them, then what it measured', async () => {
    mockCalibrate.mockResolvedValue('The recording delay is 480 samples (10.0 ms).');
    render(<AudioRoutingPanel />);
    expect([button().disabled, about()]).toEqual([false, CALIBRATE_ABOUT]);
    expect(mockCalibrate).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(button()); });
    expect(screen.getByRole('status').textContent).toBe('The recording delay is 480 samples (10.0 ms).');
  });

  it('a failure is said beside the button, and the saved delay stays shown', async () => {
    mockCalibrate.mockRejectedValue(new Error('The clicks were not heard. The earlier value stays in use.'));
    render(<AudioRoutingPanel />);
    await act(async () => { fireEvent.click(button()); });
    expect(screen.getByRole('alert').textContent).toBe('The clicks were not heard. The earlier value stays in use.');
    expect(screen.getByTestId('audio-routing-latency-display').textContent).toBe('Latency: 512 samples');
  });

  it('is off while it listens, without an input, and where nothing can be recorded; each says why', () => {
    mockListening = true;
    const { unmount } = render(<AudioRoutingPanel />);
    expect([button().disabled, button().textContent]).toEqual([true, 'Listening…']);
    unmount(); mockListening = false; mockConfig = { ...mockConfig, inputDeviceId: '' };
    const second = render(<AudioRoutingPanel />);
    expect([button().disabled, about()]).toEqual([true, `Choose an input device first. ${CALIBRATE_ABOUT}`]);
    second.unmount();
    delete (window as unknown as Record<string, unknown>).__SAS_STORE_RECORDING_LAB__;
    render(<AudioRoutingPanel />);
    expect([button().disabled, about()]).toEqual([true, recordingOffMessage()]);
  });

  it.each([['oldEngine', LATENCY_MEASURE_AGAIN], ['otherDevices', LATENCY_OTHER_DEVICES]] as const)('an offset that no longer fits (%s) keeps its value and says so', (why, words) => {
    mockStale = why;
    render(<AudioRoutingPanel />);
    expect(screen.getByTestId('audio-routing-latency-display').textContent).toBe('Latency: 512 samples');
    expect(screen.getByRole('note').textContent).toBe(words);
  });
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
