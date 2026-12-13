/**
 * S-130 — "STOP MUST NEVER BE REFUSED" (Steve, boomfap: deck:stop → "Engine
 * busy: a plugin is loading (message thread stalled 2328ms)" during our own
 * project.save; solo → the same, as an error). Stops retry until they land;
 * mix sets queue last-write-wins; busy never reaches the caller as an error.
 */
import { describe, it, expect } from '@jest/globals';

import { ENGINE_BUSY_PLUGIN_LOADING, RPC_TIMEOUT, type BridgeResult } from '../bridge-interface';
import { AUTO_RETRIED_ENGINE_METHODS, LatestValueQueue, isEngineBusy, retryWhileEngineBusy } from '../engine-busy';

const OK: BridgeResult<void> = { ok: true };
const BUSY: BridgeResult<void> = {
  ok: false,
  errorCode: ENGINE_BUSY_PLUGIN_LOADING,
  retryable: true,
  error: 'Engine busy: a plugin is loading (message thread stalled 2328ms). Try again in a moment.',
};
const TIMEOUT: BridgeResult<void> = { ok: false, errorCode: RPC_TIMEOUT, error: 'Request timeout' };
const BROKEN: BridgeResult<void> = { ok: false, errorCode: 'NOT_FOUND', error: 'no such deck' };

/** A fake clock: sleeping advances it instantly. */
function clock(): { now: () => number; sleep: (ms: number) => Promise<void>; slept: number[] } {
  let t = 0;
  const slept: number[] = [];
  return {
    now: () => t,
    sleep: async (ms: number): Promise<void> => {
      slept.push(ms);
      t += ms;
    },
    slept,
  };
}
const scripted = (answers: Array<BridgeResult<void>>): (() => Promise<BridgeResult<void>>) & { calls: number } => {
  const fn = Object.assign(
    async (): Promise<BridgeResult<void>> => {
      fn.calls += 1;
      return answers.shift() ?? OK;
    },
    { calls: 0 }
  );
  return fn;
};
const tick = (ms = 15): Promise<void> => new Promise((r) => setTimeout(r, ms));
/**
 * Wait (real time) until `done()` holds, bounded — the assertion after it still fails on a real bug.
 * The queue runs on real timers, which slip under a loaded full suite: a fixed sleep made this
 * suite flaky (S-131).
 */
async function until(done: () => boolean, timeoutMs = 3000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!done() && Date.now() < end) await tick(5);
}

describe('isEngineBusy', () => {
  it('the busy family, by code or the engine\'s retryable flag — never a real failure', () => {
    expect(isEngineBusy(BUSY)).toBe(true);
    expect(isEngineBusy({ ok: false, errorCode: 'ENGINE_BUSY_SAVING', error: 'x' })).toBe(true);
    expect(isEngineBusy({ ok: false, retryable: true, error: 'x' })).toBe(true);
    expect(isEngineBusy(BROKEN)).toBe(false);
    expect(isEngineBusy(TIMEOUT)).toBe(false);
    expect(isEngineBusy(OK)).toBe(false);
  });
});

describe('retryWhileEngineBusy — a Stop lands', () => {
  it('busy × 3 during a save, then the stop lands: the caller only ever sees the success', async () => {
    const c = clock();
    const stop = scripted([BUSY, BUSY, BUSY]);
    const result = await retryWhileEngineBusy(stop, { sleep: c.sleep, now: c.now });
    expect(result).toEqual(OK);
    expect(stop.calls).toBe(4);
    expect(c.slept).toEqual([100, 200, 400]);
  });

  it('an RPC timeout retries too when the call is safe to repeat (a stop)', async () => {
    const c = clock();
    const stop = scripted([TIMEOUT, BUSY]);
    expect(await retryWhileEngineBusy(stop, { alsoOnTimeout: true, sleep: c.sleep, now: c.now })).toEqual(OK);
    expect(stop.calls).toBe(3);
    const other = scripted([TIMEOUT]);
    expect(await retryWhileEngineBusy(other, { sleep: c.sleep, now: c.now })).toEqual(TIMEOUT);
    expect(other.calls).toBe(1);
  });

  it('a real failure is not retried', async () => {
    const c = clock();
    const stop = scripted([BROKEN]);
    expect(await retryWhileEngineBusy(stop, { sleep: c.sleep, now: c.now })).toEqual(BROKEN);
    expect(stop.calls).toBe(1);
  });

  it('bounded: an engine busy past the deadline returns the last refusal (the caller\'s fallback runs)', async () => {
    const c = clock();
    const stop = scripted(Array.from({ length: 100 }, () => BUSY));
    const result = await retryWhileEngineBusy(stop, { deadlineMs: 5000, sleep: c.sleep, now: c.now });
    expect(result).toEqual(BUSY);
    expect(c.now()).toBeLessThanOrEqual(5000);
    expect(stop.calls).toBeGreaterThan(4);
  });
});

describe('LatestValueQueue — mix sets while the engine is busy', () => {
  it('busy → accepted for the caller, re-sent until it lands', async () => {
    const q = new LatestValueQueue({ delaysMs: [5], log: () => undefined });
    const send = scripted([BUSY, BUSY]);
    expect(await q.set('t1|solo', send)).toEqual({ ok: true });
    expect(q.waiting()).toEqual(['t1|solo']);
    await until(() => q.waiting().length === 0);
    expect(send.calls).toBe(3);
    expect(q.waiting()).toEqual([]);
    q.dispose();
  });

  it('last-write-wins: while a value waits, newer sets replace it — only the newest is sent', async () => {
    const q = new LatestValueQueue({ delaysMs: [5], log: () => undefined });
    const sent: number[] = [];
    let busy = true;
    const volume = (db: number) => async (): Promise<BridgeResult<void>> => {
      sent.push(db);
      return busy ? BUSY : OK;
    };
    await q.set('t1|volume', volume(-3));
    await q.set('t1|volume', volume(-6)); // queued behind: not sent now
    await q.set('t1|volume', volume(-9));
    expect(sent).toEqual([-3]);
    busy = false;
    await until(() => q.waiting().length === 0);
    expect(sent).toEqual([-3, -9]);
    q.dispose();
  });

  it('an older set\'s late busy answer never queues over a newer set that landed', async () => {
    const q = new LatestValueQueue({ delaysMs: [5], log: () => undefined });
    const sent: string[] = [];
    let releaseOld!: () => void;
    const old = async (): Promise<BridgeResult<void>> => {
      sent.push('old');
      await new Promise<void>((r) => { releaseOld = r; });
      return BUSY; // refused, but only answers after the newer set landed
    };
    const newer = async (): Promise<BridgeResult<void>> => {
      sent.push('new');
      return OK;
    };
    const first = q.set('t1|mute', old);
    await q.set('t1|mute', newer);
    releaseOld();
    await first;
    await tick(40); // room for a (wrong) re-send of the old value to happen
    expect(sent).toEqual(['old', 'new']); // the old value is never re-sent
    expect(q.waiting()).toEqual([]);
    q.dispose();
  });

  it('keys are independent; a real failure after the engine yields is logged, not retried', async () => {
    const logs: string[] = [];
    const q = new LatestValueQueue({ delaysMs: [5], log: (m) => logs.push(m) });
    const solo = scripted([BUSY, BROKEN]);
    const pan = scripted([]);
    await q.set('t1|solo', solo);
    expect(await q.set('t2|pan', pan)).toEqual(OK);
    await until(() => q.waiting().length === 0);
    expect(solo.calls).toBe(2);
    expect(logs.some((l) => l.includes('t1|solo'))).toBe(true);
    q.dispose();
  });

  it('a value the engine never takes is dropped at the deadline (no endless loop)', async () => {
    let t = 0;
    const logs: string[] = [];
    const q = new LatestValueQueue({ delaysMs: [5], deadlineMs: 100, now: () => t, log: (m) => logs.push(m) });
    const send = async (): Promise<BridgeResult<void>> => {
      t += 60;
      return BUSY;
    };
    await q.set('t1|solo', send);
    await until(() => q.waiting().length === 0);
    expect(q.waiting()).toEqual([]);
    expect(logs.some((l) => l.includes('dropped'))).toBe(true);
    q.dispose();
  });
});

describe('the "a plugin is loading — try again" toast', () => {
  it('is not fired for methods the app retries itself (stops and mix sets)', () => {
    for (const m of ['transport.stop', 'deck.stop', 'deck.stopAll', 'performanceDeck.stopAndReset', 'arrangement.stop', 'track.setSolo', 'track.setMute', 'track.setVolume', 'track.setPan']) {
      expect(AUTO_RETRIED_ENGINE_METHODS.has(m)).toBe(true);
    }
    expect(AUTO_RETRIED_ENGINE_METHODS.has('deck.play')).toBe(false);
  });
});
