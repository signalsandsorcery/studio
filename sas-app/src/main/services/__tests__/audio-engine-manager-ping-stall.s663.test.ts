/**
 * S-663: a fresh-socket ping is not failed by OUR event loop stalling.
 *
 * Steve's boot (output.log 14:17): ConnectionManager.initialize pinged on a fresh socket at 21:17:10.5, then the
 * main process's own setup held the event loop until ~13.7 (the shared engine connect, a localhost TCP connect,
 * took 3.4 s to log). The ping's 2 s timer ran before the poll phase had run the connect callback, so the request
 * was never sent and a live the legacy engine read as dead. That miss was cached (HEALTH_PING_REUSE_MS) and served
 * to the renderer's first status read: "Process running but not responding" until its next 30 s poll.
 *
 * The rule: a timer that fired late by LOOP_STALL_EXCUSE_MS or more gives the socket one more budget; a timer that
 * fired on time decides as before (a silent engine is still dead after its budget).
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

jest.mock('../analytics', () => new Proxy({}, { get: () => jest.fn() }));

jest.mock('electron-store', () => ({
  __esModule: true,
  default: class {
    get(): undefined {
      return undefined;
    }
    set(): void {}
  },
}));

jest.mock('electron', () => ({
  app: {
    getAppPath: jest.fn(() => '/mock/app/dist/main'),
    get isPackaged() {
      return false;
    },
  },
}));

jest.mock('fs', () => ({ existsSync: jest.fn(() => true) }));

jest.mock('child_process', () => ({
  spawn: jest.fn(),
  execSync: jest.fn(() => ''),
}));

jest.mock('../../../audio-engine/port-utils', () => ({
  findAvailablePort: jest.fn(async (preferred: number) => preferred),
}));

jest.mock('../../../audio-engine/port-registry', () => ({
  setAudioEnginePort: jest.fn(),
}));

/** When the stub socket's connect callback runs (ms after connect); null = the engine never answers. */
const answer: { afterMs: number | null } = { afterMs: 0 };

jest.mock('net', () => {
  const EventEmitter = require('events');
  return {
    Socket: jest.fn().mockImplementation(() => {
      const socket = new EventEmitter();
      socket.connect = (_port: number, _host: string, cb?: () => void): void => {
        if (answer.afterMs === null) return;
        setTimeout(() => {
          cb?.();
          socket.emit('data', Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { pong: true } })}\n`));
        }, answer.afterMs);
      };
      socket.write = jest.fn();
      socket.destroy = jest.fn();
      return socket;
    }),
  };
});

import {
  AudioEngineManager,
  HEALTH_PING_REUSE_MS,
  LOOP_STALL_EXCUSE_MS,
  PING_MISS_NO_REUSE_AFTER_BOOT_MS,
  canReuseCachedPing,
} from '../audio-engine-manager';
import * as net from 'net';

/** Settle the promise chain between timer steps. */
async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

describe('S-663 fresh-socket ping under an event-loop stall', () => {
  let manager: AudioEngineManager;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(1_700_000_000_000);
    manager = new AudioEngineManager(19998);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('a live engine is alive when our loop stalled past the budget before the connect callback ran', async () => {
    // The connect callback is due after the 2 s timer (the loop was blocked): without the stall rule the timer
    // fires first and the ping reads dead.
    answer.afterMs = 2_500;
    const ping = manager.pingDetailed();
    // The loop is blocked: the wall clock moves 3 s with no timer running.
    jest.setSystemTime(Date.now() + 3_000);
    jest.advanceTimersByTime(2_000); // the 2 s timer fires, 3 s late
    await flush();
    jest.advanceTimersByTime(600); // the pending connect + pong run inside the extra budget
    await flush();
    await expect(ping).resolves.toMatchObject({ alive: true });
  });

  it('a timer that fired on time still decides: a slow engine reads dead, as before', async () => {
    answer.afterMs = 2_500;
    const ping = manager.pingDetailed();
    jest.advanceTimersByTime(2_000);
    await flush();
    await expect(ping).resolves.toMatchObject({ alive: false });
  });

  it('a silent engine is dead after the one extra budget, never waited on forever', async () => {
    answer.afterMs = null;
    const ping = manager.pingDetailed();
    jest.setSystemTime(Date.now() + LOOP_STALL_EXCUSE_MS + 1_500);
    jest.advanceTimersByTime(2_000); // late: extended once
    await flush();
    let settled = false;
    void ping.then(() => { settled = true; });
    await flush();
    expect(settled).toBe(false);
    jest.setSystemTime(Date.now() + LOOP_STALL_EXCUSE_MS + 1_500); // late again: no second extension
    jest.advanceTimersByTime(2_000);
    await flush();
    await expect(ping).resolves.toMatchObject({ alive: false });
  });

  it('the stalled boot ping is not cached as dead: the renderer reuse of it reads alive', async () => {
    answer.afterMs = 2_500;
    // ConnectionManager.initialize's first ping (sharedLink, no live link yet) during the boot stall.
    const first = manager.pingDetailed({ sharedLink: true });
    await flush(); // no shared link yet: the fresh-socket fallback arms its timer after that answer
    jest.setSystemTime(Date.now() + 3_000);
    jest.advanceTimersByTime(2_000);
    await flush();
    jest.advanceTimersByTime(600);
    await flush();
    await expect(first).resolves.toMatchObject({ alive: true });
    // The renderer's first status read reuses that answer (getStatus: maxAgeMs HEALTH_PING_REUSE_MS, sharedLink):
    // alive, from the cache, with no socket of its own, so it reads running, not "Process running but not responding".
    const socketsBefore = (net.Socket as unknown as jest.Mock).mock.calls.length;
    jest.setSystemTime(Date.now() + 1_000);
    const reused = await manager.pingDetailed({ maxAgeMs: HEALTH_PING_REUSE_MS, sharedLink: true });
    expect(reused.alive).toBe(true);
    expect((net.Socket as unknown as jest.Mock).mock.calls.length).toBe(socketsBefore);
  });
});

describe('S-663 cache rule: maxAgeMs readers reuse a miss only briefly, never right after boot', () => {
  const alive = { alive: true, messageThreadStallMs: null, pendingRequests: null };
  const dead = { alive: false, messageThreadStallMs: null, pendingRequests: null };
  const boot = 1_000_000;
  const late = boot + PING_MISS_NO_REUSE_AFTER_BOOT_MS + 50_000;

  it('an alive answer is reused for up to maxAgeMs, at boot too', () => {
    expect(canReuseCachedPing({ at: boot + 100, result: alive }, boot + 100 + HEALTH_PING_REUSE_MS, HEALTH_PING_REUSE_MS, boot)).toBe(true);
    expect(canReuseCachedPing({ at: boot + 100, result: alive }, boot + 101 + HEALTH_PING_REUSE_MS, HEALTH_PING_REUSE_MS, boot)).toBe(false);
  });

  it('a miss is reused for at most PING_TIMEOUT_MS (2 s) whatever maxAgeMs says', () => {
    expect(canReuseCachedPing({ at: late, result: dead }, late + 2_000, HEALTH_PING_REUSE_MS, boot)).toBe(true);
    expect(canReuseCachedPing({ at: late, result: dead }, late + 2_001, HEALTH_PING_REUSE_MS, boot)).toBe(false);
    expect(canReuseCachedPing({ at: late, result: dead }, late + 1_500, 1_000, boot)).toBe(false); // a shorter maxAgeMs still binds
  });

  it('a miss is never reused inside the first 10 s after boot', () => {
    const at = boot + PING_MISS_NO_REUSE_AFTER_BOOT_MS - 500;
    expect(canReuseCachedPing({ at, result: dead }, at + 100, HEALTH_PING_REUSE_MS, boot)).toBe(false);
  });

  it('without maxAgeMs nothing is reused (lifecycle callers always ask)', () => {
    expect(canReuseCachedPing({ at: late, result: alive }, late, 0, boot)).toBe(false);
    expect(canReuseCachedPing({ at: late, result: dead }, late, 0, boot)).toBe(false);
  });

  it('an answer from before the clock was set back is not reused: a dead engine is not shown alive for that hour', () => {
    expect(canReuseCachedPing({ at: late, result: alive }, late - 3_600_000, HEALTH_PING_REUSE_MS, boot)).toBe(false);
    expect(canReuseCachedPing({ at: late, result: dead }, late - 1, HEALTH_PING_REUSE_MS, boot)).toBe(false);
  });

  describe('on the manager', () => {
    beforeEach(() => {
      jest.useFakeTimers();
      jest.setSystemTime(1_700_000_000_000);
    });
    afterEach(() => {
      jest.useRealTimers();
    });

    async function deadPing(m: AudioEngineManager): Promise<void> {
      answer.afterMs = null;
      const p = m.pingDetailed();
      jest.advanceTimersByTime(2_000);
      await flush();
      await expect(p).resolves.toMatchObject({ alive: false });
    }

    function socketsOpened(): number {
      return (net.Socket as unknown as jest.Mock).mock.calls.length;
    }

    it('the boot miss is not served to a status reader: it asks again and reads alive', async () => {
      const m = new AudioEngineManager(19998);
      await deadPing(m); // a miss at boot (S-663: the stalled ConnectionManager ping)
      answer.afterMs = 0;
      const before = socketsOpened();
      const read = m.pingDetailed({ maxAgeMs: HEALTH_PING_REUSE_MS });
      jest.advanceTimersByTime(1);
      await flush();
      await expect(read).resolves.toMatchObject({ alive: true });
      expect(socketsOpened()).toBe(before + 1);
    });

    it('after the boot window a miss is shared for 2 s, then asked again', async () => {
      const m = new AudioEngineManager(19998);
      jest.setSystemTime(Date.now() + PING_MISS_NO_REUSE_AFTER_BOOT_MS + 1_000);
      await deadPing(m);
      const before = socketsOpened();
      await expect(m.pingDetailed({ maxAgeMs: HEALTH_PING_REUSE_MS })).resolves.toMatchObject({ alive: false });
      expect(socketsOpened()).toBe(before); // shared within PING_TIMEOUT_MS
      jest.setSystemTime(Date.now() + 2_001);
      answer.afterMs = 0;
      const again = m.pingDetailed({ maxAgeMs: HEALTH_PING_REUSE_MS });
      jest.advanceTimersByTime(1);
      await flush();
      await expect(again).resolves.toMatchObject({ alive: true });
      expect(socketsOpened()).toBe(before + 1);
    });
  });
});
