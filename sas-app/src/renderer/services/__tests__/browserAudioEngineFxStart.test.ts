/**
 * When the program that plays delay, chorus, filter, drive and tremolo is fetched and started (browserAudioEngine.ts):
 * fetched while the page is idle, started once a moment after a context first runs, and nothing waits for either.
 * The program itself is a stand-in that counts what it is asked.
 */
const asked = { fetches: 0, starts: [] as unknown[], fails: false };
jest.mock('../browserFxRack', () => ({
  fetchFxRackAhead: () => { asked.fetches += 1; },
  // A start that never ends, or one that fails: nothing may wait for it, and nothing may be said.
  loadFxRack: (ctx: unknown) => {
    asked.starts.push(ctx);
    return asked.fails ? Promise.reject(Error('no connection')) : new Promise(() => undefined);
  },
}));

import { BrowserAudioEngine, FX_RACK_START_MS } from '../browserAudioEngine';

/** As much of an audio context as the engine needs to make one and let it run. `blocked`: the browser wants a press first. */
function context(blocked = false) {
  const node = () => ({ gain: { value: 1 }, pan: { value: 0 }, fftSize: 256, connect: jest.fn(), disconnect: jest.fn() });
  const ctx = {
    state: 'suspended', currentTime: 0, sampleRate: 48_000, destination: {}, blocked,
    resume: async () => { if (!ctx.blocked) ctx.state = 'running'; },
    close: async () => { ctx.state = 'closed'; },
    createGain: node, createStereoPanner: node, createChannelSplitter: node, createAnalyser: node,
    createBuffer: (_channels: number, length: number) => ({ getChannelData: () => new Float32Array(length) }),
  };
  return ctx;
}
const engineOn = (...contexts: Array<ReturnType<typeof context>>): BrowserAudioEngine => {
  let made = 0;
  return new BrowserAudioEngine(() => contexts[Math.min(made++, contexts.length - 1)] as unknown as AudioContext);
};

beforeEach(() => {
  jest.useFakeTimers();
  Object.assign(asked, { fetches: 0, starts: [], fails: false });
});
afterEach(() => {
  jest.useRealTimers();
});

it('starts the program once, a moment after the context first runs, and the sound does not wait for it', async () => {
  const ctx = context();
  const engine = engineOn(ctx);
  // The start never ends here, and still the context runs: nothing waited.
  expect(await engine.resume()).toBe('running');
  await jest.advanceTimersByTimeAsync(FX_RACK_START_MS - 1);
  expect(asked.starts).toEqual([]);
  await jest.advanceTimersByTimeAsync(1);
  expect(asked.starts).toEqual([ctx]);
  await engine.resume();
  await engine.resume();
  await jest.advanceTimersByTimeAsync(10 * FX_RACK_START_MS);
  expect(asked.starts).toHaveLength(1);
});

it('does not start it while the browser still wants a press, and starts it when the context runs', async () => {
  const ctx = context(true);
  const engine = engineOn(ctx);
  expect(await engine.resume()).toBe('suspended');
  await jest.advanceTimersByTimeAsync(10 * FX_RACK_START_MS);
  expect(asked.starts).toEqual([]);
  ctx.blocked = false;
  expect(await engine.resume()).toBe('running');
  await jest.advanceTimersByTimeAsync(FX_RACK_START_MS);
  expect(asked.starts).toEqual([ctx]);
});

it('starts it again for a new context, and not for one that was closed in the meantime', async () => {
  const [first, second] = [context(), context()];
  const engine = engineOn(first, second);
  await engine.resume();
  first.state = 'closed';
  await jest.advanceTimersByTimeAsync(FX_RACK_START_MS);
  expect(asked.starts).toEqual([]);
  await engine.resume();
  await jest.advanceTimersByTimeAsync(FX_RACK_START_MS);
  expect(asked.starts).toEqual([second]);
});

it('says nothing when the program cannot start: the effect that needs it asks again', async () => {
  asked.fails = true;
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  const engine = engineOn(context());
  await engine.resume();
  await jest.advanceTimersByTimeAsync(FX_RACK_START_MS + 50);
  expect(asked.starts).toHaveLength(1);
  expect(error).not.toHaveBeenCalled();
  expect(warn.mock.calls.filter(([words]) => !/load watch/.test(String(words)))).toEqual([]);
});

it('fetches the program when the page is idle, once for the page, before any context is made', async () => {
  const idle: Array<() => void> = [];
  const win = window as unknown as { requestIdleCallback?: (call: () => void, options?: { timeout: number }) => number };
  const had = win.requestIdleCallback;
  win.requestIdleCallback = (call) => idle.push(call);
  try {
    await jest.isolateModulesAsync(async () => {
      const { getBrowserAudioEngine } = await import('../browserAudioEngine');
      getBrowserAudioEngine();
      getBrowserAudioEngine();
      expect([idle.length, asked.fetches]).toEqual([1, 0]);
      idle[0]();
      expect(asked.fetches).toBe(1);
      expect(asked.starts).toEqual([]);
    });
    // A browser without that call waits a few seconds instead.
    win.requestIdleCallback = undefined;
    await jest.isolateModulesAsync(async () => {
      const { getBrowserAudioEngine } = await import('../browserAudioEngine');
      getBrowserAudioEngine();
      expect(asked.fetches).toBe(1);
      await jest.advanceTimersByTimeAsync(5_000);
      expect(asked.fetches).toBe(2);
    });
  } finally {
    win.requestIdleCallback = had;
  }
});
