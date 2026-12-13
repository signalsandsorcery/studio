/**
 * S-395 (SDK 3.23.0): the renderer proxy forwards fetchUrlText and getArrangementOutline to main unchanged.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MockFn = jest.Mock<(...args: any[]) => any>;

const mockInvoke = jest.fn() as MockFn;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(window as any).electronAPI = { pluginHost: { invoke: mockInvoke, subscribe: jest.fn() } };

import { RendererPluginHost } from '../renderer-plugin-host';

describe('RendererPluginHost — SDK 3.23.0', () => {
  let host: RendererPluginHost;
  beforeEach(() => {
    mockInvoke.mockReset();
    host = new RendererPluginHost('@signalsandsorcery/synthv-generator');
  });

  it('fetchUrlText(request) → invoke("fetchUrlText", [request]) and resolves its result', async () => {
    const result = { ok: true, text: 'lore', finalUrl: 'https://example.com/', contentType: 'text/plain', status: 200 };
    mockInvoke.mockResolvedValueOnce(result);
    const req = { url: 'https://example.com/', purpose: 'lyric context', maxChars: 1000 };
    await expect(host.fetchUrlText(req)).resolves.toEqual(result);
    expect(mockInvoke).toHaveBeenCalledWith('@signalsandsorcery/synthv-generator', 'fetchUrlText', [req], null);
  });

  it('getArrangementOutline() → invoke("getArrangementOutline", []) (null passes through)', async () => {
    mockInvoke.mockResolvedValueOnce(null);
    await expect(host.getArrangementOutline()).resolves.toBeNull();
    expect(mockInvoke).toHaveBeenCalledWith('@signalsandsorcery/synthv-generator', 'getArrangementOutline', [], null);
  });
});
