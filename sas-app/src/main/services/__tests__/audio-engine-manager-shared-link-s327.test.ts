/**
 * S-327 (O0, D-137): the health ping rides the SHARED engine connection, with ONE timer.
 *
 * Before: AudioEngineManager (10 s) and ConnectionManager (5 s) each opened a fresh TCP socket per ping —
 * 198 connect/disconnect pairs in one session (S256 #7). Now the health timer asks over the shared link
 * (the engine answers `system.ping` on its reader thread), and its ticks feed ConnectionManager.
 *
 * Steve's condition: false-restart behaviour no worse. So:
 *   - only the shared link's PONG decides on its own (alive); no live link or a miss on it asks on a fresh
 *     socket, exactly as before — a miss is never counted on less evidence than it was;
 *   - a pong while a long handler holds the message thread (stall in the pong) still counts as alive;
 *   - lifecycle callers (waitForReady, port-in-use) never use the shared link.
 * The quantity under test is the number of sockets opened (each `new Socket()` = one connect/disconnect pair).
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

/** How the fresh-socket fallback behaves: answer with a pong, or refuse the connection. */
const freshSocket: { mode: 'pong' | 'refuse' } = { mode: 'pong' };

jest.mock('net', () => {
  const EventEmitter = require('events');
  return {
    Socket: jest.fn().mockImplementation(() => {
      const socket = new EventEmitter();
      socket.connect = (_port: number, _host: string, cb?: () => void): void => {
        setTimeout(() => {
          if (freshSocket.mode === 'refuse') {
            socket.emit('error', new Error('connect ECONNREFUSED'));
            return;
          }
          cb?.();
          setTimeout(
            () =>
              socket.emit(
                'data',
                Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { pong: true, messageThreadStallMs: 0, pendingRequests: 0 } })}\n`),
              ),
            0,
          );
        }, 0);
      };
      socket.write = jest.fn();
      socket.destroy = jest.fn();
      return socket;
    }),
  };
});

import { AudioEngineManager, HEALTH_CHECK_INTERVAL_MS, type EngineHealthTick } from '../audio-engine-manager';
import { setSharedLinkPinger, type SharedLinkPingOutcome } from '../../../audio-engine/shared-link-ping';
import { setEngineLivenessForTests } from '../../../audio-engine/engine-liveness';
import * as net from 'net';

const SocketCtor = net.Socket as unknown as jest.Mock;
const socketsOpened = (): number => SocketCtor.mock.calls.length;

const PORT = 19998;
let sharedOutcome: SharedLinkPingOutcome;
const pinger = jest.fn(async (_port: number, _timeoutMs: number): Promise<SharedLinkPingOutcome> => sharedOutcome);

interface ManagerInternals {
  process: { pid: number; killed: boolean } | null;
  startHealthCheck: () => void;
  restartAndRecover: () => void;
  consecutiveHealthCheckFailures: number;
  healthCheckInterval: NodeJS.Timeout | null;
}
const internals = (m: AudioEngineManager): ManagerInternals => m as unknown as ManagerInternals;

describe('S-327: the health ping rides the shared engine link', () => {
  let manager: AudioEngineManager;

  beforeEach(() => {
    jest.clearAllMocks();
    freshSocket.mode = 'pong';
    sharedOutcome = { kind: 'answered', pong: { messageThreadStallMs: 0, pendingRequests: 0 } };
    setSharedLinkPinger(pinger);
    manager = new AudioEngineManager(PORT);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    const m = internals(manager);
    if (m.healthCheckInterval) clearInterval(m.healthCheckInterval);
    setSharedLinkPinger(null);
    setEngineLivenessForTests(null);
    jest.restoreAllMocks();
  });

  it('a pong on the shared link opens no socket and keeps the stall facts', async () => {
    sharedOutcome = { kind: 'answered', pong: { messageThreadStallMs: 1234, pendingRequests: 3 } };
    const result = await manager.pingDetailed({ sharedLink: true });

    expect(result).toEqual({ alive: true, messageThreadStallMs: 1234, pendingRequests: 3 });
    expect(socketsOpened()).toBe(0);
    expect(pinger).toHaveBeenCalledWith(PORT, 2000);
  });

  it('no live shared link (startup, after a drop): asks on ONE fresh socket, as before', async () => {
    sharedOutcome = { kind: 'no-link' };
    const result = await manager.pingDetailed({ sharedLink: true });

    expect(result.alive).toBe(true);
    expect(socketsOpened()).toBe(1);
  });

  it('a miss on the shared link never counts alone: a fresh socket that answers makes it alive', async () => {
    sharedOutcome = { kind: 'missed' };
    const result = await manager.pingDetailed({ sharedLink: true });

    expect(result.alive).toBe(true);
    expect(socketsOpened()).toBe(1);
  });

  it('a miss on the shared link AND on a fresh socket is a miss', async () => {
    sharedOutcome = { kind: 'missed' };
    freshSocket.mode = 'refuse';
    const result = await manager.pingDetailed({ sharedLink: true });

    expect(result.alive).toBe(false);
    expect(socketsOpened()).toBe(1);
  });

  it('lifecycle callers (no sharedLink) never use the shared link: a fresh socket each time', async () => {
    await manager.pingDetailed();
    await manager.ping();

    expect(pinger).not.toHaveBeenCalled();
    expect(socketsOpened()).toBe(2);
  });

  it('with no pinger registered at all (the client never loaded), it falls back to a fresh socket', async () => {
    setSharedLinkPinger(null);
    const result = await manager.pingDetailed({ sharedLink: true });

    expect(result.alive).toBe(true);
    expect(socketsOpened()).toBe(1);
  });

  describe('the one health timer', () => {
    beforeEach(() => {
      jest.useFakeTimers();
      internals(manager).process = { pid: 4242, killed: false };
    });
    afterEach(() => {
      jest.useRealTimers();
    });

    it('a minute of ticks with a live shared link: six pings, ZERO sockets, every tick published', async () => {
      const ticks: EngineHealthTick[] = [];
      manager.onHealthTick((t) => ticks.push(t));
      internals(manager).startHealthCheck();

      await jest.advanceTimersByTimeAsync(6 * HEALTH_CHECK_INTERVAL_MS);

      expect(pinger).toHaveBeenCalledTimes(6);
      expect(socketsOpened()).toBe(0);
      expect(ticks).toEqual(Array.from({ length: 6 }, () => ({ alive: true })));
    });

    it('a pong while a long handler holds the message thread (30 s stall) counts as alive: no strike, no restart', async () => {
      sharedOutcome = { kind: 'answered', pong: { messageThreadStallMs: 30_000, pendingRequests: 7 } };
      const restart = jest.spyOn(internals(manager), 'restartAndRecover').mockImplementation(() => undefined);
      const ticks: EngineHealthTick[] = [];
      manager.onHealthTick((t) => ticks.push(t));
      internals(manager).startHealthCheck();

      await jest.advanceTimersByTimeAsync(5 * HEALTH_CHECK_INTERVAL_MS);

      expect(restart).not.toHaveBeenCalled();
      expect(internals(manager).consecutiveHealthCheckFailures).toBe(0);
      expect(ticks.every((t) => t.alive)).toBe(true);
      expect(socketsOpened()).toBe(0);
    });

    it('a silent engine (shared link and fresh socket both unanswered) still restarts after three misses', async () => {
      sharedOutcome = { kind: 'missed' };
      freshSocket.mode = 'refuse';
      const restart = jest.spyOn(internals(manager), 'restartAndRecover').mockImplementation(() => undefined);
      internals(manager).startHealthCheck();

      // The third tick fires at 30 s; give its fallback socket + miss bookkeeping a moment to finish.
      await jest.advanceTimersByTimeAsync(3 * HEALTH_CHECK_INTERVAL_MS + 1000);

      expect(restart).toHaveBeenCalledTimes(1);
    });

    it('the engine process gone: listeners hear "not alive"', async () => {
      const ticks: EngineHealthTick[] = [];
      manager.onHealthTick((t) => ticks.push(t));
      internals(manager).process = null;
      internals(manager).startHealthCheck();

      await jest.advanceTimersByTimeAsync(HEALTH_CHECK_INTERVAL_MS);

      expect(ticks).toEqual([{ alive: false }]);
      expect(pinger).not.toHaveBeenCalled();
    });

    it('an unsubscribed listener hears nothing more; a throwing listener does not stop the others', async () => {
      const heard: string[] = [];
      const off = manager.onHealthTick(() => heard.push('a'));
      manager.onHealthTick(() => {
        throw new Error('boom');
      });
      manager.onHealthTick(() => heard.push('c'));
      jest.spyOn(console, 'error').mockImplementation(() => undefined);
      internals(manager).startHealthCheck();

      await jest.advanceTimersByTimeAsync(HEALTH_CHECK_INTERVAL_MS);
      off();
      await jest.advanceTimersByTimeAsync(HEALTH_CHECK_INTERVAL_MS);

      expect(heard).toEqual(['a', 'c', 'c']);
    });

    it("the renderer's 30 s status read reuses the timer's recent ping: no extra ping, no socket", async () => {
      internals(manager).startHealthCheck();
      await jest.advanceTimersByTimeAsync(HEALTH_CHECK_INTERVAL_MS);
      expect(pinger).toHaveBeenCalledTimes(1);

      const status = await manager.getStatus();

      expect(status.status).toBe('running');
      expect(pinger).toHaveBeenCalledTimes(1);
      expect(socketsOpened()).toBe(0);
    });
  });
});
