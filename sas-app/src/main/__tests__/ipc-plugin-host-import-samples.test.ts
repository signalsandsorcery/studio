/**
 * pluginHost:invoke carries importSamples' SDK 3.18.0 `samples[]` back to the
 * renderer unchanged (S-015) — the reflection dispatch returns the host's
 * result object as-is, with no per-field allowlist to forget.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MockFn = jest.Mock<(...args: any[]) => any>;

const ipcHandlers: Record<string, (...args: unknown[]) => Promise<unknown>> = {};

jest.mock('electron', () => ({
  ipcMain: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    handle: jest.fn().mockImplementation((...ipcArgs: any[]) => {
      ipcHandlers[ipcArgs[0] as string] = ipcArgs[1] as (...args: unknown[]) => Promise<unknown>;
    }),
  },
}));

const mockImportSamples = jest.fn() as MockFn;
const mockHost: Record<string, unknown> = {
  _setActiveSceneId: jest.fn() as MockFn,
  getActiveSceneId: jest.fn().mockReturnValue('scene-1') as MockFn,
  importSamples: mockImportSamples,
};

jest.mock('../services/plugin-registry', () => ({
  PluginRegistry: {
    getInstance: jest.fn().mockReturnValue({
      get: () => ({ host: mockHost }),
      notifySceneChanged: async (): Promise<void> => undefined,
    }),
  },
}));

jest.mock('../services/plugin-host-impl', () => ({
  PluginHostImpl: jest.fn(),
}));

import { registerPluginHostHandlers, cleanupPluginHostSubscriptions } from '../ipc-plugin-host';

describe('pluginHost:invoke → importSamples (SDK 3.18.0)', () => {
  beforeEach(() => {
    mockImportSamples.mockReset();
    cleanupPluginHostSubscriptions();
    registerPluginHostHandlers(() => null);
  });

  it('returns samples[] exactly as the host produced it', async () => {
    const fromHost = {
      imported: 2,
      skipped: 0,
      errors: [],
      samples: [
        { id: 's-9', sourcePath: '/loops/a.wav', duplicate: false },
        { id: 's-3', sourcePath: '/loops/b.wav', duplicate: true },
      ],
    };
    mockImportSamples.mockResolvedValueOnce(fromHost);

    const result = await ipcHandlers['pluginHost:invoke'](
      {}, '@signalsandsorcery/loops', 'importSamples', [['/loops/a.wav', '/loops/b.wav']], 'scene-1'
    );

    expect(mockImportSamples).toHaveBeenCalledWith(['/loops/a.wav', '/loops/b.wav']);
    expect(result).toEqual(fromHost);
  });
});
