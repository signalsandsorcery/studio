/** @jest-environment node */
const engine = { startInputMonitoring: jest.fn(), stopInputMonitoring: jest.fn(), tellsDeckStart: jest.fn() };
jest.mock('../engine-client', () => ({ getSharedEngine: async () => engine }));

import { EngineClientCore } from '../engine-client-core';
import {
  __resetInputUseForTesting, CLOSES_AFTER_MS, followTakes, giveBackInput, HELD_FOR_MS, look as panelLooks, lookAtInput, OPENS_WITHIN_MS, openInputForMeter,
  openInputForTake,
} from '../input-use';

/** Every call goes the engine client's own way; only the wire is not there. */
const calls: string[] = [];
let refuses: string | null = null;
const client = new EngineClientCore() as unknown as { sendRequest(method: string, params: object): Promise<{ error?: unknown }>; sendRequestUnmarked: unknown };
client.sendRequestUnmarked = async (method: string) => {
  calls.push(method);
  return method === refuses ? { error: { code: -32000, message: 'busy' } } : { result: { success: true } };
};
const send = async (method: string) => ({ ok: !(await client.sendRequest(method, {})).error });
const OPEN = 'audio.startInputMonitoring', CLOSE = 'audio.stopInputMonitoring';

/** The recording store's word on its take, and the panel that shows the level beside it. */
let phase: string, changed: () => void;
const take = (now: string) => { phase = now; changed(); };
const panelFor = async (ms: number) => { for (let gone = 0; gone < ms; gone += 500) { await panelLooks(async () => 'level'); await pass(500); } };

const settingsOpens = () => openInputForMeter('mic', () => send(OPEN));
const look = () => lookAtInput(async () => 'level');
const pass = (ms: number) => jest.advanceTimersByTimeAsync(ms);
/** The page asks twice a second, as it does. */
const lookFor = async (ms: number) => { for (let gone = 0; gone < ms; gone += 500) { await look(); await pass(500); } };

beforeEach(() => {
  jest.useFakeTimers();
  __resetInputUseForTesting();
  calls.length = 0; refuses = null; phase = 'idle';
  followTakes({ read: () => ({ phase }), watch: (tell) => { changed = tell; return () => undefined; } });
  engine.startInputMonitoring.mockReset().mockImplementation(() => send(OPEN));
  engine.tellsDeckStart.mockReset().mockResolvedValue(false);
  engine.stopInputMonitoring.mockReset().mockImplementation(() => send(CLOSE));
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

it('the meter opens the input once, and it is closed once, two seconds after the last look', async () => {
  await settingsOpens();
  await lookFor(10_000);
  expect(calls).toEqual([OPEN]);
  await pass(CLOSES_AFTER_MS + 500);
  expect(calls).toEqual([OPEN, CLOSE]);
  await pass(60_000);
  expect(calls).toEqual([OPEN, CLOSE]);
});

it('a page that goes before it ever asked leaves nothing open', async () => {
  await settingsOpens();
  await pass(CLOSES_AFTER_MS + 500);
  expect(calls).toEqual([OPEN, CLOSE]);
});

it('a window that is shown again opens it again', async () => {
  await settingsOpens();
  await pass(10_000);
  await look();
  expect(calls).toEqual([OPEN, CLOSE, OPEN]);
  expect(engine.startInputMonitoring).toHaveBeenCalledWith('mic');
  await pass(CLOSES_AFTER_MS + 500);
  expect(calls).toEqual([OPEN, CLOSE, OPEN, CLOSE]);
});

it('an input that a command opened stays open, whether before or during the meter, until a command closes it', async () => {
  await send(OPEN);
  await settingsOpens();
  await pass(10_000);
  expect(calls).toEqual([OPEN, OPEN]);
  await send(CLOSE);
  await pass(10_000);
  expect(calls).toEqual([OPEN, OPEN, CLOSE]);

  await settingsOpens();
  await look();
  await send(OPEN);
  await pass(10_000);
  expect(calls).toEqual([OPEN, OPEN, CLOSE, OPEN, OPEN]);
});

it('a command that the engine refuses takes nothing over', async () => {
  await settingsOpens();
  refuses = OPEN;
  await send(OPEN);
  await pass(10_000);
  expect(calls).toEqual([OPEN, OPEN, CLOSE]);
});

describe('a take', () => {
  it('has the input from its start to its answered stop, whoever looks or does not', async () => {
    await settingsOpens();
    for (const now of ['starting', 'live', 'unknown', 'live', 'stopping']) {
      take(now);
      await pass(10_000);
      expect(calls).toEqual([OPEN]);
    }
    take('idle');
    await pass(CLOSES_AFTER_MS + 500);
    expect(calls).toEqual([OPEN, CLOSE]);
  });

  it('ended with the panel closed: the input is closed once', async () => {
    take('starting'); take('live'); take('stopping'); take('idle');
    await pass(60_000);
    expect(calls).toEqual([CLOSE]);
  });

  it('ended with the panel in sight: open for the next one, closed when the panel goes, and not opened by its return', async () => {
    take('live');
    await panelFor(3_000);
    take('idle');
    await panelFor(20_000);
    expect(calls).toEqual([]);
    take('live');
    await panelFor(3_000);
    take('idle');
    await panelFor(5_000);
    expect(calls).toEqual([]);
    await pass(CLOSES_AFTER_MS + 500);
    expect(calls).toEqual([CLOSE]);
    await panelFor(5_000);
    expect(calls).toEqual([CLOSE]);
  });

  it('does not end what a command opened', async () => {
    await send(OPEN);
    take('live'); take('idle');
    await pass(10_000);
    expect(calls).toEqual([OPEN]);
  });
});

it('who closes the input by hand has it closed, also with the meter in sight', async () => {
  await settingsOpens();
  await send(CLOSE);
  await lookFor(5_000);
  await pass(10_000);
  expect(calls).toEqual([OPEN, CLOSE]);
});

it('a slow answer to a look is a look', async () => {
  await settingsOpens();
  let answer: (level: string) => void = () => undefined;
  const slow = lookAtInput(() => new Promise<string>((done) => { answer = done; }));
  await pass(10_000);
  expect(calls).toEqual([OPEN]);
  answer('level');
  await slow;
  await pass(CLOSES_AFTER_MS + 500);
  expect(calls).toEqual([OPEN, CLOSE]);
});

it('an engine that does not close it is asked again', async () => {
  await settingsOpens();
  refuses = CLOSE;
  await pass(CLOSES_AFTER_MS + 500);
  expect(calls).toEqual([OPEN, CLOSE]);
  refuses = null;
  await pass(CLOSES_AFTER_MS + 1000);
  expect(calls).toEqual([OPEN, CLOSE, CLOSE]);
});

describe('a take whose scene starts only when the input is open', () => {
  let open: boolean;
  /** The engine opens the input after so many ms. */
  const opensAfter = (ms: number) => engine.startInputMonitoring.mockImplementation(async () => {
    if (ms) await new Promise((done) => { setTimeout(done, ms); });
    const answer = await send(OPEN);
    open = true;
    return answer;
  });
  const prepare = () => openInputForTake('mic', async () => open);
  beforeEach(() => { open = false; opensAfter(0); });

  it('says that the take may start before its scene when the engine tells where the scene began in it', async () => {
    engine.tellsDeckStart.mockResolvedValue(true);
    expect(await prepare()).toEqual({ active: true, takeFirst: true });
    engine.tellsDeckStart.mockRejectedValue(new Error('gone'));
    expect(await prepare()).toEqual({ active: true });
  });

  it.each([
    [{ wire: 1, wireMinor: 2 }, true], [{ wire: 1, wireMinor: 3 }, true], [{ wire: 1, wireMinor: 1 }, false], [{ wire: 1 }, false], [{ wire: 2, wireMinor: 2 }, false], [undefined, false],
  ])('an engine that answers %j tells it: %s', async (result, tells) => {
    const asked = new EngineClientCore();
    Object.assign(asked, { socket: {}, connected: true, sendRequest: async () => ({ result }) });
    expect(await asked.tellsDeckStart()).toBe(tells);
  });

  it('has the input from then on, until it is stopped', async () => {
    expect(await prepare()).toEqual({ active: true });
    expect(engine.startInputMonitoring).toHaveBeenCalledWith('mic');
    await pass(5_000);
    take('starting'); take('live');
    await pass(60_000);
    expect(calls).toEqual([OPEN]);
    take('idle');
    await pass(CLOSES_AFTER_MS + 500);
    expect(calls).toEqual([OPEN, CLOSE]);
  });

  it('gives it back at once, and once, when the scene did not start', async () => {
    await prepare();
    expect(giveBackInput()).toBe(true);
    await pass(0);
    expect(calls).toEqual([OPEN, CLOSE]);
    expect(giveBackInput()).toBe(false);
    await pass(60_000);
    expect(calls).toEqual([OPEN, CLOSE]);
  });

  it('that never comes leaves the input open for ten seconds', async () => {
    await prepare();
    await pass(HELD_FOR_MS - 10);
    expect(calls).toEqual([OPEN]);
    await pass(20);
    expect(calls).toEqual([OPEN, CLOSE]);
  });

  it('is refused when the input is not open after a second, and an input that opens later is closed', async () => {
    opensAfter(OPENS_WITHIN_MS + 500);
    const answer = prepare();
    await pass(OPENS_WITHIN_MS);
    expect(await answer).toEqual({ active: false, reason: expect.stringMatching(/^The input was not open after a second\. /) });
    expect(calls).toEqual([]);
    await pass(600);
    expect(calls).toEqual([OPEN, CLOSE]);
  });

  it('is refused when the engine says yes and the input gives nothing', async () => {
    engine.startInputMonitoring.mockImplementation(() => send(OPEN));
    const answer = prepare();
    await pass(OPENS_WITHIN_MS + 100);
    expect(await answer).toMatchObject({ active: false });
    await pass(0);
    expect(calls).toEqual([OPEN, CLOSE]);
  });

  it("is refused in the engine's words, and nothing is closed that was not open", async () => {
    engine.startInputMonitoring.mockResolvedValue({ ok: false, error: 'Another app is using the microphone.' });
    expect(await prepare()).toEqual({ active: false, reason: 'Another app is using the microphone.' });
    await pass(20_000);
    expect(calls).toEqual([]);
  });

  it('leaves an input open that was open before: for the settings page while it looks, for a command until a command closes it', async () => {
    await settingsOpens();
    open = true;
    await prepare();
    giveBackInput();
    await lookFor(5_000);
    expect(calls).toEqual([OPEN, OPEN]);
    await pass(CLOSES_AFTER_MS + 500);
    expect(calls).toEqual([OPEN, OPEN, CLOSE]);

    calls.length = 0;
    await send(OPEN);
    await prepare();
    giveBackInput();
    await pass(20_000);
    expect(calls).toEqual([OPEN, OPEN]);
  });

  it('is refused while another one runs', async () => {
    take('live');
    expect(await prepare()).toEqual({ active: false, reason: 'A recording is already running.' });
    expect([calls, giveBackInput()]).toEqual([[], false]);
  });
});
