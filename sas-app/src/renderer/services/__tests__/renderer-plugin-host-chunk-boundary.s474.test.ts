/**
 * S-474 (a): the renderer proxy forwards markRecordingChunkBoundary's host-time anchor to main.
 * It used to drop it, so the engine never had an anchor and every chunk event carried -1: the
 * recorder's sample-perfect placement (S-473) could never fire.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MockFn = jest.Mock<(...args: any[]) => any>;

const mockInvoke = jest.fn() as MockFn;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(window as any).electronAPI = { pluginHost: { invoke: mockInvoke, subscribe: jest.fn() } };

import { RendererPluginHost } from '../renderer-plugin-host';

describe('RendererPluginHost.markRecordingChunkBoundary (S-474)', () => {
  let host: RendererPluginHost;
  beforeEach(() => {
    mockInvoke.mockReset().mockResolvedValue(undefined);
    host = new RendererPluginHost('@signalsandsorcery/recorder');
  });

  it('markRecordingChunkBoundary(ns) → invoke("markRecordingChunkBoundary", [ns])', async () => {
    await host.markRecordingChunkBoundary(912345678901234);
    expect(mockInvoke).toHaveBeenCalledWith('@signalsandsorcery/recorder', 'markRecordingChunkBoundary', [912345678901234], null);
  });

  it('with no anchor it still marks (legacy boundary)', async () => {
    await host.markRecordingChunkBoundary();
    expect(mockInvoke).toHaveBeenCalledWith('@signalsandsorcery/recorder', 'markRecordingChunkBoundary', [undefined], null);
  });
});
