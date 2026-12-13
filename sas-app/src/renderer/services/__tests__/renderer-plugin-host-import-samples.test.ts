/**
 * RendererPluginHost.importSamples passes the SDK 3.18.0 `samples[]` through
 * from the main-process host untouched (S-015): the panel needs each file's
 * library id and duplicate flag to fit and place the loop.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';

import type { PluginSampleImportResult } from '../../../shared/types/plugin-sdk.types';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MockFn = jest.Mock<(...args: any[]) => any>;

const mockInvoke = jest.fn() as MockFn;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(window as any).electronAPI = {
  pluginHost: {
    invoke: mockInvoke,
    subscribe: jest.fn() as MockFn,
  },
};

import { RendererPluginHost } from '../renderer-plugin-host';

describe('RendererPluginHost.importSamples (SDK 3.18.0)', () => {
  beforeEach(() => {
    mockInvoke.mockReset();
  });

  it('forwards the paths and returns samples[] verbatim, in order, duplicates flagged', async () => {
    const fromMain: PluginSampleImportResult = {
      imported: 2,
      skipped: 1,
      errors: [],
      samples: [
        { id: 's-2', sourcePath: '/loops/new.wav', duplicate: false },
        { id: 's-1', sourcePath: '/loops/old.wav', duplicate: true },
      ],
    };
    mockInvoke.mockResolvedValueOnce(fromMain);
    const host = new RendererPluginHost('@signalsandsorcery/loops');

    const result = await host.importSamples(['/loops/new.wav', '/loops/missing.wav', '/loops/old.wav']);

    expect(mockInvoke).toHaveBeenCalledWith(
      '@signalsandsorcery/loops',
      'importSamples',
      [['/loops/new.wav', '/loops/missing.wav', '/loops/old.wav']],
      null
    );
    expect(result).toEqual(fromMain);
  });

  it('an older main process without samples[] stays feature-detectable (samples undefined)', async () => {
    mockInvoke.mockResolvedValueOnce({ imported: 1, skipped: 0, errors: [] });
    const host = new RendererPluginHost('@signalsandsorcery/loops');
    const result = await host.importSamples(['/loops/a.wav']);
    expect(result.samples).toBeUndefined();
  });
});
