/** @jest-environment node */
const kept = new Map<string, unknown>();
const mockStore = { get: (k: string) => kept.get(k), set: (k: string, v: unknown) => { kept.set(k, v); } };
jest.mock('../../config-store', () => ({ get store() { return mockStore; } }));
const mockProject: object | null = { id: 'core:test', openedAt: 1, openEpoch: 1 };
let mockOffset = 0;
let mockAnswer: object = { ok: true, data: { success: true } };
jest.mock('../core-project-state', () => ({ getCurrentCoreProject: () => mockProject, isCoreProjectOpening: () => false, isCoreProjectClosing: () => false }));
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: async () => ({
    captureCoreRecordingLatencyPeer: () => ({
      assertCurrent: () => undefined,
      setOnce: async (samples: number) => { if ((mockAnswer as { ok: boolean }).ok) mockOffset = samples; return mockAnswer; },
      getOnce: async () => ({ ok: true, data: { samples: mockOffset } }),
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
  getEngineForTransport: async () => ({ getRecordingLatencyOffsetSamples: async () => ({ ok: true, data: { samples: mockOffset } }) }),
}));
import type { BrowserWindow } from 'electron';
import { registerAudioDeviceHandlers } from '../../ipc-handlers/audio-device';
import { recordingLatencyResult } from '../../tools/core/core-recording-latency-handlers';
import { capabilitiesFromMethods, resetEngineCapabilities, setEngineCapabilities } from '../engine-capabilities';
import { OFFSET_MARK_KEY, recordingOffsetIsOld } from '../recording-offset-mark';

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
    expect(await read()).toEqual({ samples: 2000, measureAgain: true });
    await recordingLatencyResult({ samples: 280 });
    expect(await read()).toEqual({ samples: 280, measureAgain: false });
  } finally {
    Object.defineProperty(process, 'platform', platform);
  }
});
