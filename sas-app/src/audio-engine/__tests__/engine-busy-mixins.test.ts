/**
 * S-130 through the real composed EngineClient: the stop methods retry an
 * engine stall until the stop lands, the mix setters never hand "busy" to a
 * caller (they queue, last-write-wins), and neither fires the "a plugin is
 * loading — try again" toast event. Only the socket (sendRequest) is faked.
 */
import { describe, it, expect } from '@jest/globals';

import { EngineClient } from '../engine-client';

type Rpc = { method: string; params: unknown };

const BUSY = {
  jsonrpc: '2.0',
  id: 1,
  error: {
    code: -32603,
    message: 'Engine busy: a plugin is loading (message thread stalled 2328ms). Try again in a moment.',
    data: { errorCode: 'ENGINE_BUSY_PLUGIN_LOADING', messageThreadStallMs: 2328, retryable: true },
  },
};
const OK = { jsonrpc: '2.0', id: 1, result: { success: true } };

/** The engine answers busy `busyTimes` times per method, then ok; every request is recorded. */
function engineBusyFor(busyTimes: number): { eng: EngineClient; rpcs: Rpc[]; busyEvents: string[] } {
  const eng = new EngineClient();
  const rpcs: Rpc[] = [];
  const left = new Map<string, number>();
  (eng as unknown as { sendRequest: (m: string, p: unknown) => Promise<unknown> }).sendRequest = async (method, params) => {
    rpcs.push({ method, params });
    const n = left.get(method) ?? busyTimes;
    left.set(method, n - 1);
    return n > 0 ? BUSY : OK;
  };
  const busyEvents: string[] = [];
  eng.onEvent((e) => {
    if (e.eventName === 'pluginBusy') busyEvents.push(String(e.params.method));
  });
  return { eng, rpcs, busyEvents };
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** Wait (real time) until `done()` holds, bounded — real timers slip under a loaded full suite (S-131). */
async function until(done: () => boolean, timeoutMs = 3000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!done() && Date.now() < end) await sleep(10);
}

describe('S-130: Stop is never refused', () => {
  it('transport.stop during a stall: retried until it lands; the caller sees success', async () => {
    const { eng, rpcs, busyEvents } = engineBusyFor(2);
    expect(await eng.transportStop()).toMatchObject({ ok: true });
    expect(rpcs.map((r) => r.method)).toEqual(['transport.stop', 'transport.stop', 'transport.stop']);
    expect(busyEvents).toEqual([]); // no "try again" toast for a stop
  });

  it('every stop the app sends does the same (deck, all decks, the performance deck, the arrangement)', async () => {
    const { eng, rpcs } = engineBusyFor(1);
    expect(await eng.deckStop('loop-a')).toMatchObject({ ok: true });
    expect(await eng.deckStopAll()).toMatchObject({ ok: true });
    expect(await eng.performanceDeckStopAndReset()).toMatchObject({ ok: true });
    expect(await eng.arrangementStop()).toMatchObject({ ok: true });
    const count = (m: string): number => rpcs.filter((r) => r.method === m).length;
    for (const m of ['deck.stop', 'deck.stopAll', 'performanceDeck.stopAndReset', 'arrangement.stop']) {
      expect(count(m)).toBe(2);
    }
  });
});

describe('S-130: mute / solo / volume / pan never fail on "busy"', () => {
  it('solo during a stall: accepted now, sent again when the engine yields', async () => {
    const { eng, rpcs, busyEvents } = engineBusyFor(1);
    expect(await eng.setTrackSolo('t1', true)).toEqual({ ok: true });
    await until(() => rpcs.filter((r) => r.method === 'track.setSolo').length >= 2);
    expect(rpcs.filter((r) => r.method === 'track.setSolo')).toHaveLength(2);
    expect(rpcs.at(-1)).toEqual({ method: 'track.setSolo', params: { trackId: 't1', solo: true } });
    expect(busyEvents).toEqual([]);
  });

  it('a fader dragged during a stall lands on the LAST value (last-write-wins)', async () => {
    const { eng, rpcs } = engineBusyFor(1);
    await eng.setTrackVolume('t1', -3);
    await eng.setTrackVolume('t1', -6);
    await eng.setTrackVolume('t1', -12);
    await until(() => rpcs.filter((r) => r.method === 'track.setVolume').length >= 2);
    await sleep(50); // room for a (wrong) extra send
    const sent = rpcs.filter((r) => r.method === 'track.setVolume').map((r) => (r.params as { volumeDb: number }).volumeDb);
    expect(sent).toEqual([-3, -12]);
  });

  it('a call the app does NOT retry (play) still fires the "a plugin is loading" toast event', async () => {
    const { eng, busyEvents } = engineBusyFor(1);
    const res = await eng.deckPlay('loop-a');
    expect(res.ok).toBe(false);
    expect(busyEvents).toEqual(['deck.play']);
  });
});
