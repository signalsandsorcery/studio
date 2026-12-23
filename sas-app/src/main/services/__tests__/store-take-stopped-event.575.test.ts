/**
 * @jest-environment node
 *
 * #575: a store take that stops emits recording:stopped (once, with its length), so the recorded-takes list shows it
 * without Refresh, whoever stopped it (the Recorder, an agent, the CLI); a refused stop emits nothing.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';

const emitted: Array<{ type: string; payload: unknown }> = [];
jest.mock('../domain-event-bus', () => ({ DomainEventBus: { getInstance: () => ({ emit: (e: { type: string; payload: unknown }) => emitted.push({ type: e.type, payload: e.payload }) }) } }));
let beforeWrite = async () => {};
let connected = true;
const engine = {
  captureStoreRecordingPeer(stillOwned: () => boolean) {
    return {
      startStoreRecording: this.startStoreRecording,
      stopRecording: async () => {
        await beforeWrite();
        if (!stillOwned()) return { ok: false, errorCode: 'RECORDING_UNSENT' };
        return this.stopRecording();
      },
    };
  },
  listInputDevices: async () => ({ ok: true, data: { devices: [{ deviceId: 'alsa:default' }] } }),
  startStoreRecording: jest.fn(async () => ({ ok: true, data: { sessionId: 'a'.repeat(32) } })),
  stopRecording: jest.fn<() => Promise<Record<string, unknown>>>(),
  recStoreCall: async () => ({ ok: true, data: {} }),
};
let acquire = async () => engine;
let hear: (event: { eventName: string; params: Record<string, unknown> }) => void = () => undefined;
jest.mock('../../../audio-engine/engine-client', () => ({ getSharedEngine: () => acquire(), peekSharedEngine: () => connected ? engine : null, onSharedEngineEvent: (listener: typeof hear) => { hear = listener; return () => undefined; } }));

import { _resetCoreRecordingStoreForTesting, liveStoreSession, onPanelTakeStopped, reserveRecordingProjectChange, startStoreTake, stopStoreTake, stopTakeForPanel, storeTakeTiming } from '../core-recording-store';

beforeEach(() => {
  _resetCoreRecordingStoreForTesting();
  emitted.length = 0;
  beforeWrite = async () => {};
  connected = true;
  engine.stopRecording.mockReset();
  acquire = async () => engine;
});

describe('#575: a store take that stops tells the UI', () => {
  it("emits recording:stopped once, with the take's length", async () => {
    engine.stopRecording.mockResolvedValueOnce({ ok: true, data: { chunkIndex: 1, durationMs: 4100 } });
    await startStoreTake('p', 'alsa:default', {});
    await stopStoreTake();
    expect(emitted).toEqual([{ type: 'recording:stopped', payload: { durationMs: 4100 } }]);
  });
  it("a panel's take that someone else stops: the panel is told, and its own Stop then gets that stop's answer", async () => {
    engine.stopRecording.mockResolvedValueOnce({ ok: true, data: { chunkIndex: 2, durationMs: 900, finalChunkPath: '/b' } });
    const told: string[] = [];
    onPanelTakeStopped((panel) => told.push(panel));
    await startStoreTake('p', 'alsa:default', {}, undefined, 'recorder');
    await stopStoreTake();
    expect(told).toEqual(['recorder']);
    expect(await stopTakeForPanel('recorder')).toMatchObject({ ok: true, data: { chunkIndex: 2 } });
    expect(engine.stopRecording).toHaveBeenCalledTimes(1);
    engine.stopRecording.mockResolvedValue({ ok: true, data: { chunkIndex: 1, durationMs: 5 } });
    await startStoreTake('p', 'alsa:default', {}); // a tool's own
    await stopTakeForPanel('recorder');
    expect(engine.stopRecording).toHaveBeenCalledTimes(2);
    expect(told).toEqual(['recorder']);
  });
  const part = (chunkIndex: number, durationMs: number) => hear({ eventName: 'recording.chunkFinalized',
    params: { filePath: `/store/${'a'.repeat(32)}/chunk-${chunkIndex}.wav`, chunkIndex, durationMs, sampleRate: 48_000, channels: 1 } });
  it('a take the loop has cut is as long as all its parts, whether the last is told before the reply or after', async () => {
    for (const toldFirst of [true, false]) {
      _resetCoreRecordingStoreForTesting();
      engine.stopRecording.mockImplementationOnce(async () => {
        if (toldFirst) part(3, 341);
        return { ok: true, data: { chunkIndex: 3, durationMs: 341 } };
      });
      await startStoreTake('p', 'alsa:default', {});
      part(1, 2600);
      part(2, 2000);
      await stopStoreTake();
      expect(storeTakeTiming('a'.repeat(32))?.durationMs).toBe(4941);
    }
  });
  it('a take that ended by itself keeps the length of its parts', async () => {
    engine.stopRecording.mockResolvedValueOnce({ ok: false, error: 'not recording', errorCode: 'NOT_RECORDING' });
    await startStoreTake('p', 'alsa:default', {});
    part(1, 2600);
    await stopStoreTake();
    expect(storeTakeTiming('a'.repeat(32))?.durationMs).toBe(2600);
  });
  it('a refused stop emits nothing', async () => {
    // NOT_RECORDING: the core says no take is live (this process's take ends, but nothing new is in the store)
    engine.stopRecording.mockResolvedValueOnce({ ok: false, error: 'not recording', errorCode: 'NOT_RECORDING' });
    await startStoreTake('p', 'alsa:default', {});
    await stopStoreTake();
    expect(emitted).toEqual([]);
  });
});

describe('store stop ownership', () => {
  const first = 'a'.repeat(32);
  const second = 'b'.repeat(32);
  const stopped = { ok: true, data: { chunkIndex: 1, durationMs: 4100 } };
  const begin = () => startStoreTake('p', 'fake-input', {});

  it('allows only a fresh switch request after the original Stop settles', async () => {
    await begin();
    engine.stopRecording.mockResolvedValueOnce(stopped);
    const pending = stopStoreTake();
    expect(reserveRecordingProjectChange()).toBeUndefined();
    await pending;
    const release = reserveRecordingProjectChange();
    expect(release).toBeDefined();
    release!();
    expect(engine.stopRecording).toHaveBeenCalledTimes(1);
  });

  it('holds a switch when the Stop reply cannot be verified', async () => {
    await begin();
    engine.stopRecording.mockResolvedValueOnce({ ok: false, errorCode: 'RECORDING_UNCERTAIN' });
    await stopStoreTake();
    expect(reserveRecordingProjectChange()).toBeUndefined();
    expect(liveStoreSession()).toBe(first);
    expect(engine.stopRecording).toHaveBeenCalledTimes(1);
  });

  it('joins concurrent Recorder and tool stops, even before the engine resolves', async () => {
    await begin();
    engine.stopRecording.mockResolvedValue(stopped);
    const [panel, tool] = await Promise.all([stopStoreTake(), stopStoreTake()]);
    expect(engine.stopRecording).toHaveBeenCalledTimes(1);
    expect(panel).toEqual({ ...stopped, sessionId: first });
    expect(tool).toEqual(panel);
    expect(emitted).toHaveLength(1);
    expect(liveStoreSession()).toBeNull();
  });

  it('never sends a stop intended for one take to a replacement during a delayed write', async () => {
    await begin();
    let release!: (value: typeof engine) => void;
    const slow = new Promise<typeof engine>(resolve => { release = resolve; });
    beforeWrite = async () => { await slow; };
    const request = stopStoreTake();
    await Promise.resolve();
    acquire = async () => engine;
    engine.startStoreRecording.mockResolvedValueOnce({ ok: true, data: { sessionId: second } });
    await begin();
    engine.stopRecording.mockResolvedValue(stopped);
    release(engine);
    expect(await request).toMatchObject({ ok: false, errorCode: 'RECORDING_STOP_SUPERSEDED' });
    expect(engine.stopRecording).not.toHaveBeenCalled();
    expect(liveStoreSession()).toBe(second);
    expect(emitted).toHaveLength(0);
  });

  it.each([first, second])('ignores a delayed reply after replacement with %s', async replacement => {
    await begin();
    let reply!: (value: typeof stopped) => void;
    let started!: () => void;
    const sent = new Promise<void>(resolve => { started = resolve; });
    engine.stopRecording.mockImplementationOnce(() => {
      started();
      return new Promise<typeof stopped>(resolve => { reply = resolve; });
    });
    const request = stopStoreTake();
    await sent;
    engine.startStoreRecording.mockResolvedValueOnce({ ok: true, data: { sessionId: replacement } });
    await begin();
    reply(stopped);
    expect(await request).toMatchObject({ ok: false, errorCode: 'RECORDING_STOP_SUPERSEDED' });
    expect(liveStoreSession()).toBe(replacement);
    expect(storeTakeTiming(replacement)?.durationMs).toBeNull();
    expect(emitted).toHaveLength(0);
    engine.stopRecording.mockResolvedValueOnce(stopped);
    expect(await stopStoreTake()).toMatchObject({ ok: true, sessionId: replacement });
    expect(emitted).toHaveLength(1);
  });

  it('does not reacquire the engine to stop an owned take', async () => {
    await begin();
    const unexpected = jest.fn(async () => engine);
    acquire = unexpected;
    engine.stopRecording.mockResolvedValueOnce(stopped);
    expect(await stopStoreTake()).toMatchObject({ ok: true, sessionId: first });
    expect(unexpected).not.toHaveBeenCalled();
  });

  it('keeps an unresolved take on its original peer when shared identity changes', async () => {
    await begin();
    connected = false;
    engine.stopRecording.mockResolvedValueOnce(stopped);
    expect(await stopStoreTake()).toMatchObject({ ok: false, errorCode: 'RECORDING_UNSENT' });
    expect(engine.stopRecording).not.toHaveBeenCalled();
    expect(liveStoreSession()).toBe(first);
  });

  it('shares a failed stop without retrying automatically or losing the take', async () => {
    await begin();
    engine.stopRecording.mockRejectedValue(new Error('lost reply'));
    const results = await Promise.allSettled([stopStoreTake(), stopStoreTake()]);
    expect(results.map(r => r.status)).toEqual(['rejected', 'rejected']);
    expect(liveStoreSession()).toBe(first);
    expect(engine.stopRecording).toHaveBeenCalledTimes(1);
    expect(emitted).toHaveLength(0);
  });

  it('does not let a later tool call replay an unanswered menu Stop', async () => {
    await begin();
    engine.stopRecording.mockResolvedValueOnce({ ok: false, errorCode: 'RECORDING_UNCERTAIN' }).mockResolvedValueOnce(stopped);
    expect(await stopStoreTake()).toMatchObject({ errorCode: 'RECORDING_UNCERTAIN' });
    expect(await stopStoreTake()).toMatchObject({ errorCode: 'RECORDING_UNCERTAIN' });
    expect(engine.stopRecording).toHaveBeenCalledTimes(1);
    expect(liveStoreSession()).toBe(first);
    expect(emitted).toHaveLength(0);
  });

  it('keeps a rejected Stop bound to the take after the pending entry clears', async () => {
    await begin();
    engine.stopRecording.mockRejectedValueOnce(new Error('reply lost')).mockResolvedValueOnce(stopped);
    await expect(stopStoreTake()).rejects.toThrow('reply lost');
    await expect(stopStoreTake()).rejects.toThrow('reply lost');
    expect(engine.stopRecording).toHaveBeenCalledTimes(1);
  });

  it('permits a fresh explicit Stop after confirmed pre-write refusal', async () => {
    await begin();
    connected = false;
    expect(await stopStoreTake()).toMatchObject({ errorCode: 'RECORDING_UNSENT' });
    connected = true;
    engine.stopRecording.mockResolvedValueOnce(stopped);
    expect(await stopStoreTake()).toMatchObject({ ok: true, sessionId: first });
    expect(engine.stopRecording).toHaveBeenCalledTimes(1);
  });

  it('shares one recovery Stop for an uncertain Start even after its Stop reply is lost', async () => {
    engine.startStoreRecording.mockRejectedValueOnce(new Error('start lost'));
    await expect(begin()).rejects.toThrow('start lost');
    engine.stopRecording.mockResolvedValueOnce({ ok: false, errorCode: 'RECORDING_UNCERTAIN' }).mockResolvedValue(stopped);
    const [one, two] = await Promise.all([stopStoreTake(), stopStoreTake()]);
    expect(two).toEqual(one);
    expect(await stopStoreTake()).toMatchObject({ errorCode: 'RECORDING_UNCERTAIN' });
    expect(engine.stopRecording).toHaveBeenCalledTimes(1);
    expect(await begin()).toMatchObject({ errorCode: 'RECORDING_START_UNCERTAIN' });
  });

  it('preserves an explicit stop when no local store session is registered', async () => {
    engine.stopRecording.mockResolvedValueOnce(stopped);
    expect(await stopStoreTake()).toEqual(stopped);
    expect(engine.stopRecording).toHaveBeenCalledTimes(1);
    expect(emitted).toHaveLength(0);
  });
});

describe('store start admission', () => {
  const begin = () => startStoreTake('p', 'fake-input', {});
  beforeEach(() => { engine.startStoreRecording.mockClear(); });

  it('reserves before the first await and does not replay another start', async () => {
    const [one, two] = await Promise.all([begin(), begin()]);
    expect(one.ok).toBe(true);
    expect(two).toMatchObject({ ok: false, errorCode: 'RECORDING_START_PENDING' });
    expect(engine.startStoreRecording).toHaveBeenCalledTimes(1);
  });

  it('a stop during engine acquisition cancels admission without a remote stop', async () => {
    const pending = begin();
    engine.stopRecording.mockResolvedValueOnce({ ok: false, errorCode: 'NOT_RECORDING' });
    const stopped = await stopStoreTake();
    expect(await pending).toMatchObject({ ok: false, errorCode: 'RECORDING_START_CANCELLED' });
    expect(stopped.ok).toBe(false);
    expect(engine.startStoreRecording).not.toHaveBeenCalled();
    expect(engine.stopRecording).not.toHaveBeenCalled();
    expect(liveStoreSession()).toBeNull();
    expect((await begin()).ok).toBe(true);
  });

  it('keeps an in-flight start visible when Stop arrives before its reply', async () => {
    let sent!: () => void;
    const dispatched = new Promise<void>(resolve => { sent = resolve; });
    const sid = 'e'.repeat(32);
    let reply!: () => void;
    engine.startStoreRecording.mockImplementationOnce(() => {
      sent();
      return new Promise(resolve => { reply = () => resolve({ ok: true, data: { sessionId: sid } }); });
    });
    const request = begin();
    await dispatched;
    engine.stopRecording.mockResolvedValue({ ok: true, data: { durationMs: 310 } });
    const stop = stopStoreTake();
    const concurrent = stopStoreTake();
    reply();
    expect((await request).ok).toBe(true);
    expect(await stop).toMatchObject({ ok: true, sessionId: sid });
    expect(await concurrent).toEqual(await stop);
    expect(engine.stopRecording).toHaveBeenCalledTimes(1);
    expect(liveStoreSession()).toBeNull();
    expect(emitted).toHaveLength(1);
  });

  it('allows a new request after a failed preflight', async () => {
    acquire = async () => { throw new Error('no link'); };
    await expect(begin()).rejects.toThrow('no link');
    acquire = async () => engine;
    expect((await begin()).ok).toBe(true);
  });

  it('does not replay a start after losing its reply', async () => {
    engine.startStoreRecording.mockRejectedValueOnce(new Error('no reply'));
    await expect(begin()).rejects.toThrow('no reply');
    expect(await begin()).toMatchObject({ ok: false, errorCode: 'RECORDING_START_UNCERTAIN' });
    expect(engine.startStoreRecording).toHaveBeenCalledTimes(1);
    engine.stopRecording.mockResolvedValueOnce({ ok: false, errorCode: 'NOT_RECORDING' });
    await stopStoreTake();
    expect((await begin()).ok).toBe(true);
  });

  it('holds an ambiguous success until the engine has been checked', async () => {
    engine.startStoreRecording.mockResolvedValueOnce({ ok: true, data: { sessionId: '' } });
    expect(await begin()).toMatchObject({ ok: false, errorCode: 'INVALID_ENGINE_RESPONSE' });
    expect(await begin()).toMatchObject({ ok: false, errorCode: 'RECORDING_START_UNCERTAIN' });
    expect(engine.startStoreRecording).toHaveBeenCalledTimes(1);
  });
});
