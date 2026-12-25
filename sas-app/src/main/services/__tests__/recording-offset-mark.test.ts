/** @jest-environment node */
const kept = new Map<string, unknown>();
const mockStore = { get: (k: string) => kept.get(k), set: (k: string, v: unknown) => { kept.set(k, v); } };
jest.mock('../../config-store', () => ({ get store() { return mockStore; } }));
const mockProject: object | null = { id: 'core:test', openedAt: 1, openEpoch: 1 };
let mockOffset = 0;
let mockDevices: { input: string; output: string | null } = { input: 'mic', output: 'speakers' };
let mockAnswer: object = { ok: true, data: { success: true } };
let mockHeard: number | null = 480;
jest.mock('../core-project-state', () => ({ getCurrentCoreProject: () => mockProject, isCoreProjectOpening: () => false, isCoreProjectClosing: () => false }));
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: async () => ({
    captureCoreRecordingLatencyPeer: () => ({
      assertCurrent: () => undefined,
      setOnce: async (samples: number) => { if ((mockAnswer as { ok: boolean }).ok) mockOffset = samples; return mockAnswer; },
      getOnce: async () => ({ ok: true, data: { samples: mockOffset } }),
      clickOnce: async () => ({ ok: true, data: { mode: 'loopback', roundTripFrames: mockHeard, uncertaintyFrames: 48, engineSampleRate: 48000, measuredWith: { inputDeviceId: 'mic', outputDeviceId: 'speakers' } } }),
    }),
  }),
}));
const mockHandlers = new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>();
jest.mock('electron', () => ({
  ipcMain: { handle: (channel: string, fn: (event: unknown) => Promise<unknown>) => { mockHandlers.set(channel, fn); }, on: jest.fn() },
  app: { getPath: () => '/nonexistent', getVersion: () => '0.0.0-test', getName: () => 'test', isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
}));
jest.mock('../../ipc-handlers/engine-access', () => ({
  getEngineForTransport: async () => ({
    getRecordingLatencyOffsetSamples: async () => ({ ok: true, data: { samples: mockOffset } }),
    getCurrentAudioInputDevice: async () => ({ ok: true, data: { deviceId: mockDevices.input } }),
    // As the engine answers: the pair of channels has a name of its own.
    getCurrentAudioDevice: async () => ({ ok: true, data: { id: 'out_8cf144fe' } }),
    listOutputDevices: async () => ({ ok: true, data: { devices: [], current: mockDevices.output } }),
  }),
}));
import type { BrowserWindow } from 'electron';
import { registerAudioDeviceHandlers } from '../../ipc-handlers/audio-device';
import { recordingLatencyResult } from '../../tools/core/core-recording-latency-handlers';
import { capabilitiesFromMethods, resetEngineCapabilities, setEngineCapabilities } from '../engine-capabilities';
import { DomainEventBus } from '../domain-event-bus';
import { OFFSET_DEVICES_KEY, OFFSET_MARK_KEY, recordingOffsetIsOld } from '../recording-offset-mark';

beforeEach(() => {
  kept.clear(); mockOffset = 2000; mockAnswer = { ok: true, data: { success: true } };
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  // As the start of an engine leaves it.
  setEngineCapabilities(capabilitiesFromMethods({ methods: [] })!, { kind: 'core', version: 'sas-core 1.2.0-L2', buildId: '0123456789ab-20261224T060000Z' });
});
afterEach(() => { resetEngineCapabilities(); jest.restoreAllMocks(); });

it.each(['win32', 'linux'] as const)('on %s a saved offset is old until a new one is set', async (platform) => {
  expect(await recordingOffsetIsOld(mockOffset, platform)).toBe(true);
  expect(await recordingLatencyResult({ samples: 280 })).toMatchObject({ success: true });
  expect(await recordingOffsetIsOld(mockOffset, platform)).toBe(false);
  expect(kept.get(OFFSET_MARK_KEY)).toBe('sas-core 1.2.0-L2 0123456789ab-20261224T060000Z');
});

it('a refused offset leaves the old one named as old', async () => {
  mockAnswer = { ok: false, errorCode: 'SETTINGS_WRITE_FAILED', error: 'disk' };
  expect(await recordingLatencyResult({ samples: 280 })).toMatchObject({ success: false });
  expect(await recordingOffsetIsOld(mockOffset, 'win32')).toBe(true);
});

it('nothing is said on a Mac, or where nothing was ever set', async () => {
  expect(await recordingOffsetIsOld(2000, 'darwin')).toBe(false);
  expect(await recordingOffsetIsOld(0, 'win32')).toBe(false);
});

it('the settings page is told with the offset itself', async () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  try {
    registerAudioDeviceHandlers({ webContents: { send: jest.fn() }, isDestroyed: () => false } as unknown as BrowserWindow);
    const read = (): Promise<unknown> => mockHandlers.get('audioDevice:getRecordingLatencyOffset')!({});
    expect(await read()).toEqual({ samples: 2000, measureAgain: 'oldEngine' });
    await recordingLatencyResult({ samples: 280 });
    expect(await read()).toEqual({ samples: 280 });
  } finally {
    Object.defineProperty(process, 'platform', platform);
  }
});

it('the button measures at once, without a question, and tells the windows; a click nobody hears changes nothing', async () => {
  const was = process.env.SAS_STORE_RECORDING;
  process.env.SAS_STORE_RECORDING = '1';
  const told = jest.spyOn(DomainEventBus.getInstance(), 'emit').mockImplementation(() => undefined);
  try {
    registerAudioDeviceHandlers({ webContents: { send: jest.fn() }, isDestroyed: () => false } as unknown as BrowserWindow);
    const press = (): Promise<unknown> => mockHandlers.get('audioRouting:probeMicLatency')!({});
    mockHeard = null;
    expect(await press()).toEqual({ success: false, samples: 0, errorCode: 'NOT_HEARD', error: expect.stringContaining('The clicks were not heard.') as string });
    expect([mockOffset, told.mock.calls.length]).toEqual([2000, 0]);
    mockHeard = 480;
    expect(await press()).toEqual({ success: true, samples: 480, message: 'The recording delay is 480 samples (10.0 ms). New recordings on this computer use it.' });
    expect([mockOffset, told.mock.calls.length]).toEqual([480, 1]);
    expect(told.mock.calls[0][0]).toMatchObject({ type: 'settings:changed', provenance: 'user' });
  } finally {
    mockHeard = 480;
    process.env.SAS_STORE_RECORDING = was;
  }
});

it('a measured offset is right for the input and the output it was measured with; a typed one is nobody\'s', async () => {
  const was = process.env.SAS_STORE_RECORDING;
  process.env.SAS_STORE_RECORDING = '1';
  try {
    registerAudioDeviceHandlers({ webContents: { send: jest.fn() }, isDestroyed: () => false } as unknown as BrowserWindow);
    const read = (): Promise<unknown> => mockHandlers.get('audioDevice:getRecordingLatencyOffset')!({});
    expect(await recordingLatencyResult({ probe: true })).toMatchObject({ success: true, changes: { samples: 480, mode: 'measured' } });
    expect(await read()).toEqual({ samples: 480 });
    for (const other of [{ input: 'usb', output: 'speakers' }, { input: 'mic', output: 'headphones' }]) {
      mockDevices = other;
      expect(await read()).toEqual({ samples: 480, measureAgain: 'otherDevices' });
    }
    mockDevices = { input: 'mic', output: null }; // a virtual output has no name
    expect(await read()).toEqual({ samples: 480 });
    await recordingLatencyResult({ samples: 480 });
    expect([kept.get(OFFSET_DEVICES_KEY), await read()]).toEqual([null, { samples: 480 }]);
  } finally {
    mockDevices = { input: 'mic', output: 'speakers' };
    process.env.SAS_STORE_RECORDING = was;
  }
});
