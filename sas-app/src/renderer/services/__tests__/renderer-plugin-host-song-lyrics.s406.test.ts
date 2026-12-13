/**
 * S-406 (SDK 3.24.0): the renderer proxy forwards the song-lyrics methods to main unchanged, and
 * onSongLyricsChanged rides the pluginHost.subscribe bridge ('songLyricsChanged'): (doc, change) through, a
 * malformed payload as (null), the bridge's unsubscribe returned.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MockFn = jest.Mock<(...args: any[]) => any>;

const mockInvoke = jest.fn() as MockFn;
const mockSubscribe = jest.fn() as MockFn;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(window as any).electronAPI = { pluginHost: { invoke: mockInvoke, subscribe: mockSubscribe } };

import { RendererPluginHost } from '../renderer-plugin-host';

const PLUGIN = '@signalsandsorcery/synthv-generator';
const DOC = { version: 1, arrangementId: 'a1', description: '', sections: {}, spare: [], updatedAt: 1 };

describe('RendererPluginHost — SDK 3.24.0 song lyrics', () => {
  let host: RendererPluginHost;
  beforeEach(() => {
    mockInvoke.mockReset();
    mockSubscribe.mockReset();
    host = new RendererPluginHost(PLUGIN);
  });

  it('getSongLyrics / setSectionLyrics / setSongDescription → invoke with the same args', async () => {
    mockInvoke.mockResolvedValue(DOC);
    await expect(host.getSongLyrics()).resolves.toEqual(DOC);
    expect(mockInvoke).toHaveBeenCalledWith(PLUGIN, 'getSongLyrics', [], null);
    mockInvoke.mockResolvedValue(undefined);
    const patch = { lines: ['a'], role: null, take: 2 };
    await expect(host.setSectionLyrics('i1', patch)).resolves.toBeUndefined();
    expect(mockInvoke).toHaveBeenCalledWith(PLUGIN, 'setSectionLyrics', ['i1', patch], null);
    await host.setSongDescription('the song');
    expect(mockInvoke).toHaveBeenCalledWith(PLUGIN, 'setSongDescription', ['the song'], null);
  });

  it('onSongLyricsChanged subscribes to songLyricsChanged, passes (doc, change), a malformed payload as null, and returns the unsubscribe', () => {
    const off = jest.fn();
    mockSubscribe.mockReturnValue(off);
    const got: unknown[][] = [];
    const unsubscribe = host.onSongLyricsChanged((doc, change) => got.push([doc, change]));
    expect(mockSubscribe).toHaveBeenCalledWith(PLUGIN, 'songLyricsChanged', expect.any(Function));
    const relay = mockSubscribe.mock.calls[0][2] as (...args: unknown[]) => void;
    relay(DOC, { instanceIds: ['i1'], byPluginId: 'p' });
    relay(null);
    relay({ not: 'a doc' }, { instanceIds: 'nope' });
    expect(got).toEqual([
      [DOC, { instanceIds: ['i1'], byPluginId: 'p' }],
      [null, undefined],
      [null, undefined],
    ]);
    unsubscribe();
    expect(off).toHaveBeenCalled();
  });
});
