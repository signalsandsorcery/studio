import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';

type Control = typeof import('../browserGrimoireControl');

const origFetch = globalThis.fetch;
const origCompile = WebAssembly.compileStreaming;

/** A fresh module copy: the engine module promise and the last error are module state. */
function loadControl(): Control {
  let mod: Control | undefined;
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires -- a fresh module copy needs require inside isolateModules
    mod = require('../browserGrimoireControl') as Control;
  });
  return mod as Control;
}

describe('the WASM engine load has a timeout and says why it failed', () => {
  beforeEach(() => {
    (WebAssembly as unknown as { compileStreaming: (r: Promise<Response>) => Promise<unknown> }).compileStreaming = async (r) => {
      await r;
      return {};
    };
  });
  afterEach(() => {
    jest.useRealTimers();
    globalThis.fetch = origFetch;
    (WebAssembly as unknown as { compileStreaming: unknown }).compileStreaming = origCompile;
  });

  it('a response that hangs fails after the timeout, aborts the fetch, and the error is kept', async () => {
    jest.useFakeTimers();
    let signal: AbortSignal | undefined;
    globalThis.fetch = ((_url: string, init?: RequestInit) => {
      signal = init?.signal ?? undefined;
      return new Promise<Response>(() => undefined);
    }) as typeof fetch;
    const control = loadControl();
    const init = control.initGrimoire();
    const settled = init.then(() => 'ok', (e: Error) => e.message);
    jest.advanceTimersByTime(control.GRIMOIRE_LOAD_TIMEOUT_MS);
    expect(await settled).toBe('the audio engine took longer than 15 s to load');
    expect(signal?.aborted).toBe(true);
    expect(control.grimoireLoadError()).toBe('the audio engine took longer than 15 s to load');
    expect(control.grimoireReady()).toBe(false);
  });

  it('a 404 fails with the HTTP status in words', async () => {
    globalThis.fetch = (async () => ({ ok: false, status: 404 }) as Response) as typeof fetch;
    const control = loadControl();
    await expect(control.initGrimoire()).rejects.toThrow('the audio engine could not be downloaded (HTTP 404)');
    expect(control.grimoireLoadError()).toBe('the audio engine could not be downloaded (HTTP 404)');
  });
});
