/** The page's half of a stop: the panel waits no longer, and the app is told to cut the request off. */
const pluginHost = { invoke: jest.fn(), subscribe: jest.fn(), stopGeneration: jest.fn(async () => true) };
(window as unknown as { electronAPI: unknown }).electronAPI = { pluginHost };

import { webcrypto } from 'crypto';
import { RendererPluginHost } from '../renderer-plugin-host';

if (typeof crypto.randomUUID !== 'function') Object.defineProperty(globalThis, 'crypto', { value: webcrypto });
const request = { system: 's', user: 'u' };
let host: RendererPluginHost;
beforeEach(() => {
  jest.clearAllMocks();
  host = new RendererPluginHost('@you/panel');
});

it('stops the one request that is named, at once', async () => {
  pluginHost.invoke.mockImplementation(() => new Promise(() => undefined));
  const control = new AbortController();
  const stopped = host.generateWithLLM(request, { trackId: 't1', signal: control.signal });
  const [, method, args] = pluginHost.invoke.mock.calls[0] as [string, string, [unknown, { generationId: string }]];
  expect([method, args]).toEqual(['generateWithLLM', [request, { generationId: expect.any(String), trackId: 't1' }]]);
  control.abort();
  await expect(stopped).rejects.toMatchObject({ code: 'CANCELLED', details: { trackId: 't1' } });
  expect(pluginHost.stopGeneration).toHaveBeenCalledWith('@you/panel', args[1].generationId);
  await expect(host.generateAudioTexture({ prompt: 'rain' }, { signal: control.signal })).rejects.toMatchObject({ code: 'CANCELLED' });
  expect(pluginHost.invoke).toHaveBeenCalledTimes(1); // stopped before it began
});

it('a stop after the answer changes nothing', async () => {
  pluginHost.invoke.mockResolvedValue({ content: 'notes' });
  const control = new AbortController();
  await expect(host.generateWithLLM(request, { signal: control.signal })).resolves.toEqual({ content: 'notes' });
  control.abort();
  expect(pluginHost.stopGeneration).not.toHaveBeenCalled();
});
