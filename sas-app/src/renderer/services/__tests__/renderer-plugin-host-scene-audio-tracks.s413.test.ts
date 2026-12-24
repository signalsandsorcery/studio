/**
 * S-413 (SDK 3.24.0): the renderer proxy forwards listSceneAudioTracks to main unchanged.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MockFn = jest.Mock<(...args: any[]) => any>;

const mockInvoke = jest.fn() as MockFn;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(window as any).electronAPI = { pluginHost: { invoke: mockInvoke, subscribe: jest.fn() } };

import { RendererPluginHost } from '../renderer-plugin-host';

describe('RendererPluginHost.listSceneAudioTracks (S-413)', () => {
  beforeEach(() => {
    mockInvoke.mockReset();
  });

  it('→ invoke("listSceneAudioTracks", []) and resolves its list', async () => {
    const list = [{ dbId: 'st-1', name: 'Dubstep drums', kind: 'sample', category: 'drums', tags: ['dubstep'] }];
    mockInvoke.mockResolvedValueOnce(list);
    const host = new RendererPluginHost('@signalsandsorcery/synthv-generator');
    await expect(host.listSceneAudioTracks()).resolves.toEqual(list);
    expect(mockInvoke).toHaveBeenCalledWith('@signalsandsorcery/synthv-generator', 'listSceneAudioTracks', [], null);
  });

  it('both listings pass on the scene that is asked for', async () => {
    mockInvoke.mockResolvedValue([]);
    const host = new RendererPluginHost('p');
    await host.listSceneAudioTracks('s2');
    await host.listSceneTracks('s2');
    await host.listSceneTracks();
    expect(mockInvoke.mock.calls.map((call) => call.slice(1, 3))).toEqual([['listSceneAudioTracks', ['s2']], ['listSceneTracks', ['s2']], ['listSceneTracks', []]]);
  });
});
