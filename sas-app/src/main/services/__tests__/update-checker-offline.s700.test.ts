/**
 * @jest-environment node
 *
 * S-700: SAS_TRIAL_OFFLINE=1 (dev-only) skips the update check's manifest fetch; unset or packaged, it runs as before.
 */
import { describe, it, expect, beforeEach, jest, afterEach } from '@jest/globals';

const mockPackaged = { value: false };
const mockApp = {
  getVersion: jest.fn().mockReturnValue('2.30.0'),
  get isPackaged(): boolean {
    return mockPackaged.value;
  },
};
jest.mock('electron', () => ({
  app: mockApp,
  ipcMain: { handle: jest.fn() },
}));
const mockStoreData: Record<string, unknown> = {};
jest.mock('electron-store', () => jest.fn().mockImplementation(() => ({
  get: jest.fn((key: unknown) => mockStoreData[key as string]),
  set: jest.fn((key: unknown, value: unknown) => {
    mockStoreData[key as string] = value;
  }),
})));

const mockFetch = jest.fn<typeof fetch>();
global.fetch = mockFetch;

import type { BrowserWindow } from 'electron';
import { initUpdateChecker } from '../update-checker';
import { TRIAL_OFFLINE_ENV, _resetTrialOfflineForTests } from '../trial-offline';

const win = { isDestroyed: (): boolean => false, webContents: { send: jest.fn() } } as unknown as BrowserWindow;

async function runCheck(): Promise<void> {
  initUpdateChecker(win);
  await jest.runAllTimersAsync();
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  mockFetch.mockReset().mockResolvedValue({ ok: false, json: async () => ({}) } as Response);
  Object.keys(mockStoreData).forEach((k) => delete mockStoreData[k]);
  mockPackaged.value = false;
  delete process.env[TRIAL_OFFLINE_ENV];
  _resetTrialOfflineForTests();
});
afterEach(() => {
  delete process.env[TRIAL_OFFLINE_ENV];
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('the update check under SAS_TRIAL_OFFLINE', () => {
  it('set: no fetch', async () => {
    process.env[TRIAL_OFFLINE_ENV] = '1';
    await runCheck();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('unset: fetches the manifest', async () => {
    await runCheck();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('packaged: the switch is refused, so it fetches', async () => {
    process.env[TRIAL_OFFLINE_ENV] = '1';
    mockPackaged.value = true;
    await runCheck();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});
