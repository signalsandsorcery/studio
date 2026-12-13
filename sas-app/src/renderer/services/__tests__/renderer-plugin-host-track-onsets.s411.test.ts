/**
 * S-411 (SDK 3.24.0): the renderer proxy forwards readTrackOnsets to main unchanged (null passes through).
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MockFn = jest.Mock<(...args: any[]) => any>;

const mockInvoke = jest.fn() as MockFn;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(window as any).electronAPI = { pluginHost: { invoke: mockInvoke, subscribe: jest.fn() } };

import { RendererPluginHost } from '../renderer-plugin-host';

describe('RendererPluginHost.readTrackOnsets (S-411)', () => {
  let host: RendererPluginHost;
  beforeEach(() => {
    mockInvoke.mockReset();
    host = new RendererPluginHost('@signalsandsorcery/synthv-generator');
  });

  it('readTrackOnsets(id, opts) → invoke("readTrackOnsets", [id, opts]) and resolves its reading', async () => {
    const reading = { source: 'audio', sampleRate: 48000, durationSec: 3.429, bpm: 140, onsets: [{ timeSec: 0, beat: 0, strength: 1 }], truncated: false };
    mockInvoke.mockResolvedValueOnce(reading);
    await expect(host.readTrackOnsets('track-db-1', { maxCount: 64 })).resolves.toEqual(reading);
    expect(mockInvoke).toHaveBeenCalledWith('@signalsandsorcery/synthv-generator', 'readTrackOnsets', ['track-db-1', { maxCount: 64 }], null);
  });

  it('null (no evidence from this track) passes through', async () => {
    mockInvoke.mockResolvedValueOnce(null);
    await expect(host.readTrackOnsets('track-db-2')).resolves.toBeNull();
    expect(mockInvoke).toHaveBeenCalledWith('@signalsandsorcery/synthv-generator', 'readTrackOnsets', ['track-db-2', undefined], null);
  });
});
