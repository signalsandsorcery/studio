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

/** The one header the engine load reads, without needing a fetch implementation in the test environment. */
function headersOf(contentType: string | null): Headers {
  return { get: (name: string) => (name.toLowerCase() === 'content-type' ? contentType : null) } as unknown as Headers;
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

  it('a 404 fails in words', async () => {
    globalThis.fetch = (async () => ({ ok: false, status: 404 }) as Response) as typeof fetch;
    const control = loadControl();
    await expect(control.initGrimoire()).rejects.toThrow('the audio engine could not be downloaded');
    expect(control.grimoireLoadError()).toBe('the audio engine could not be downloaded');
  });

  it('a page of HTML with status 200 (the gateway\'s answer for a missing file) fails in the same words', async () => {
    globalThis.fetch = (async () => ({
      ok: true, status: 200, headers: headersOf('text/html; charset=utf-8'),
    }) as Response) as typeof fetch;
    const control = loadControl();
    const words = 'the audio engine could not be downloaded';
    await expect(control.initGrimoire()).rejects.toThrow(words);
    expect(control.grimoireLoadError()).toBe(words);
    expect(control.grimoireReady()).toBe(false);
  });

  it('an engine reply passes the type check: application/wasm in any case, or no type at all', async () => {
    for (const headers of [headersOf('Application/WASM'), headersOf(null), undefined]) {
      let compiled = 0;
      (WebAssembly as unknown as { compileStreaming: (r: Promise<Response>) => Promise<unknown> }).compileStreaming = async (r) => {
        await r;
        compiled += 1;
        throw Error('reached the compiler');
      };
      globalThis.fetch = (async () => ({ ok: true, status: 200, headers }) as unknown as Response) as typeof fetch;
      const control = loadControl();
      await expect(control.grimoireModule()).rejects.toThrow('the audio engine could not be started in this browser');
      expect(compiled).toBe(1);
    }
  });

  it('without a connection it says that the engine was not downloaded, not what the browser calls it', async () => {
    (WebAssembly as unknown as { compileStreaming: (r: Promise<Response>) => Promise<unknown> }).compileStreaming = async (r) => r;
    globalThis.fetch = (async () => { throw new TypeError('Failed to fetch'); }) as typeof fetch;
    await expect(loadControl().grimoireModule()).rejects.toThrow('the audio engine could not be downloaded');
  });
});
