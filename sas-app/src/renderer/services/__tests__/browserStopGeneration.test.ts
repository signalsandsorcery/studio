/** Stop on Web ends the request to the AI service itself, not only the panel's waiting: the service sees the caller go. */
import { afterEach, expect, it, jest } from '@jest/globals';
import { loadBrowserShim } from './loadBrowserShim';

type Api = { pluginHost: {
  invoke(plugin: string, method: string, args: unknown[]): Promise<unknown>;
  stopGeneration(plugin: string, generationId: string): Promise<boolean>;
} };
const PANEL = '@signalsandsorcery/synth-generator';
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

it.each([
  ['generateWithLLM', { system: 's', user: 'u' }],
  ['generateWithLLMTools', { model: 'best', contents: [{ role: 'user', parts: [{ text: 'u' }] }] }],
])('%s: Stop cuts off that request and no other', async (method, request) => {
  const api = loadBrowserShim<Api>();
  Object.assign(window, { __SAS_CLERK_GET_TOKEN__: async () => 'session' });
  const sent: AbortSignal[] = [];
  globalThis.fetch = jest.fn((url: unknown, init?: RequestInit) => new Promise<Response>((_, reject) => {
    if (!String(url).includes('/v1/gemini/')) return reject(new Error('not asked here'));
    sent.push(init!.signal!);
    init!.signal!.addEventListener('abort', () => reject(new DOMException('cut off', 'AbortError')));
    return undefined;
  })) as unknown as typeof fetch;
  const ends = ['one', 'two'].map((generationId) => api.pluginHost.invoke(PANEL, method, [request, { generationId }]).catch((error: Error) => error.message));
  while (sent.length < 2) await new Promise((resolve) => { setTimeout(resolve, 5); });

  expect(await api.pluginHost.stopGeneration(PANEL, 'one')).toBe(true);
  expect(sent.map(({ aborted }) => aborted)).toEqual([true, false]);
  await ends[0];
  expect(await api.pluginHost.stopGeneration(PANEL, 'one')).toBe(false); // over
  expect(await api.pluginHost.stopGeneration(PANEL, 'two')).toBe(true);
  await ends[1];
});
