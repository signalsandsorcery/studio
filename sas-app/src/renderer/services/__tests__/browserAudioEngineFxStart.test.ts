/**
 * When the program that plays delay, chorus, filter, drive and tremolo is fetched and started (browserAudioEngine.ts):
 * fetched while the page is idle, started when a context begins to run and nothing plays, or when the voices are let
 * go after a Pause or Stop (a reverb has rung out by then), never while it plays and never between a press on Play and
 * its sound. Nothing waits for it.
 * The program itself is a stand-in that counts what it is asked.
 */
const asked = {
  fetches: 0, prepared: [] as unknown[], starts: [] as unknown[], fails: false, offline: false,
  /** Set to hold the preparing until the test lets it go. */
  hold: null as null | Array<() => void>,
};
jest.mock('../browserFxRack', () => ({
  fetchFxRackAhead: () => { asked.fetches += 1; },
  prepareFxRack: (ctx: unknown) => {
    asked.prepared.push(ctx);
    if (asked.offline) return Promise.reject(Error('no connection'));
    const { hold } = asked;
    return hold ? new Promise<void>((resolve) => hold.push(resolve)) : Promise.resolve();
  },
  // A start that never ends, or one that fails: nothing may wait for it, and nothing may be said.
  loadFxRack: (ctx: unknown) => {
    asked.starts.push(ctx);
    return asked.fails ? Promise.reject(Error('the effects did not start')) : new Promise(() => undefined);
  },
}));

import { BrowserAudioEngine } from '../browserAudioEngine';

/** As much of an audio context as the engine needs to make one, let it run and play nothing in particular. */
function context(blocked = false) {
  const param = () => ({ value: 1, setValueAtTime: jest.fn(), linearRampToValueAtTime: jest.fn(), exponentialRampToValueAtTime: jest.fn(), cancelScheduledValues: jest.fn() });
  const node = () => ({
    gain: param(), pan: param(), frequency: param(), detune: param(), playbackRate: param(), fftSize: 256, type: 'sine', buffer: null,
    connect: jest.fn(), disconnect: jest.fn(), start: jest.fn(), stop: jest.fn(),
  });
  const ctx = {
    state: 'suspended', currentTime: 0, sampleRate: 48_000, destination: {}, blocked,
    resume: async () => { if (!ctx.blocked) ctx.state = 'running'; },
    close: async () => { ctx.state = 'closed'; },
    createGain: node, createStereoPanner: node, createChannelSplitter: node, createAnalyser: node, createOscillator: node,
    createBufferSource: node, createBiquadFilter: node,
    createBuffer: (_channels: number, length: number) => ({ getChannelData: () => new Float32Array(length) }),
  };
  return ctx;
}
const engineOn = (...contexts: Array<ReturnType<typeof context>>): BrowserAudioEngine => {
  let made = 0;
  return new BrowserAudioEngine(() => contexts[Math.min(made++, contexts.length - 1)] as unknown as AudioContext);
};
/** How long after Pause or Stop the engine lets its voices go (REST_AFTER_MS there). */
const REST = 20_000;
/** Lets every promise that is due come about. */
const settle = (): Promise<void> => jest.advanceTimersByTimeAsync(0).then(() => undefined);

beforeEach(() => {
  jest.useFakeTimers();
  Object.assign(asked, { fetches: 0, prepared: [], starts: [], fails: false, offline: false, hold: null });
});
afterEach(() => {
  jest.useRealTimers();
});

it('starts the program once when the context first runs and nothing plays, and no one waits for it', async () => {
  const ctx = context();
  const engine = engineOn(ctx);
  // The start never ends here, and still the context runs: nothing waited.
  expect(await engine.resume()).toBe('running');
  await settle();
  expect(asked.starts).toEqual([ctx]);
  await engine.resume();
  engine.stop();
  await settle();
  await jest.advanceTimersByTimeAsync(60_000);
  expect(asked.starts).toHaveLength(1);
  engine.reset();
});

it('does not start it while the browser still wants a press, and starts it when the context runs', async () => {
  const ctx = context(true);
  const engine = engineOn(ctx);
  expect(await engine.resume()).toBe('suspended');
  await settle();
  expect([asked.prepared.length, asked.starts.length]).toEqual([0, 0]);
  ctx.blocked = false;
  expect(await engine.resume()).toBe('running');
  await settle();
  expect(asked.starts).toEqual([ctx]);
  engine.reset();
});

it('does not start it at a press on Play, while the music plays, or while it rings out: it starts when the voices rest', async () => {
  const ctx = context();
  const engine = engineOn(ctx);
  // The first press of the visit is Play: the context is made and runs inside it.
  expect((await engine.play()).success).toBe(true);
  await settle();
  await engine.resume(); // as a second press does, while it plays
  await jest.advanceTimersByTimeAsync(5_000);
  expect([asked.prepared.length, asked.starts.length]).toEqual([0, 0]);
  engine.stop();
  await jest.advanceTimersByTimeAsync(REST / 2);
  await engine.resume(); // a press while the reverb rings out
  await jest.advanceTimersByTimeAsync(REST / 2 - 1);
  expect([asked.prepared.length, asked.starts.length]).toEqual([0, 0]);
  await jest.advanceTimersByTimeAsync(1);
  expect(asked.starts).toEqual([ctx]);
  engine.reset();
});

it('does not start it at the rest of a Stop that a new Play has followed', async () => {
  const ctx = context();
  const engine = engineOn(ctx);
  await engine.play();
  engine.stop();
  await jest.advanceTimersByTimeAsync(REST / 2);
  await engine.play();
  await jest.advanceTimersByTimeAsync(REST); // past the time at which the Stop's rest was due
  expect([asked.prepared.length, asked.starts.length]).toEqual([0, 0]);
  engine.pause();
  await jest.advanceTimersByTimeAsync(REST);
  expect(asked.starts).toEqual([ctx]);
  engine.reset();
});

it('does not start it when a Play came while it was being prepared: the rest after the next stop starts it', async () => {
  const ctx = context();
  const engine = engineOn(ctx);
  asked.hold = [];
  await engine.resume();
  expect(asked.prepared).toEqual([ctx]);
  await engine.play();
  for (const go of asked.hold) go();
  await settle();
  expect(asked.starts).toEqual([]);
  asked.hold = null;
  engine.pause();
  await jest.advanceTimersByTimeAsync(REST);
  expect(asked.starts).toEqual([ctx]);
  engine.reset();
});

it('does not start it while an arrangement plays or is about to', async () => {
  const ctx = context();
  const engine = engineOn(ctx);
  const arranger = { playing: true, starting: false };
  engine.setArranger({ plays: () => arranger.playing, starts: () => arranger.starting, cut: () => undefined });
  await engine.resume();
  await settle();
  engine.stop();
  await jest.advanceTimersByTimeAsync(REST);
  Object.assign(arranger, { playing: false, starting: true });
  engine.stop(); // an arrangement that begins stops the scenes first
  await jest.advanceTimersByTimeAsync(REST);
  expect([asked.prepared.length, asked.starts.length]).toEqual([0, 0]);
  arranger.starting = false;
  engine.stop();
  await jest.advanceTimersByTimeAsync(REST);
  expect(asked.starts).toEqual([ctx]);
  engine.reset();
});

it('starts it again for a new context, and not for one that was closed while it was prepared', async () => {
  const [first, second] = [context(), context()];
  const engine = engineOn(first, second);
  asked.hold = [];
  await engine.resume();
  first.state = 'closed';
  for (const go of asked.hold) go();
  await settle();
  expect(asked.starts).toEqual([]);
  asked.hold = null;
  await engine.resume();
  await settle();
  expect(asked.starts).toEqual([second]);
  engine.reset();
});

it('says nothing when the program cannot be fetched or started, and asks for the fetch again at the next rest', async () => {
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  const ctx = context();
  const engine = engineOn(ctx);
  asked.offline = true;
  await engine.resume();
  await settle();
  expect([asked.prepared.length, asked.starts.length]).toEqual([1, 0]);
  asked.offline = false;
  asked.fails = true;
  engine.stop();
  await jest.advanceTimersByTimeAsync(REST);
  expect([asked.prepared.length, asked.starts.length]).toEqual([2, 1]);
  // It was started from here and failed: the effect that needs it asks again, not the engine.
  engine.stop();
  await jest.advanceTimersByTimeAsync(REST);
  expect(asked.starts).toHaveLength(1);
  expect(error).not.toHaveBeenCalled();
  expect(warn.mock.calls.filter(([words]) => !/load watch/.test(String(words)))).toEqual([]);
  engine.reset();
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
