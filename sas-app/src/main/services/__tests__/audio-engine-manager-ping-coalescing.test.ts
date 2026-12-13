/**
 * Ping coalescing contract for AudioEngineManager.
 *
 * Every ping opens its OWN short-lived socket on purpose — the engine answers
 * `system.ping` from a dedicated reader thread, so a fresh socket reports
 * liveness even while the message thread is wedged inside a plugin. The cost
 * is that each ping is a connect/disconnect pair in the engine log, and two
 * independent health timers (AudioEngineManager every 10s, ConnectionManager
 * every 5s) were between them producing ~79 of the 97 connects measured in a
 * 265s session on 2026-08-09.
 *
 * `maxAgeMs` lets those two pollers share one real ping. The safety property
 * that makes it sound: the cache is dropped on every process lifecycle
 * transition, and lifecycle callers never pass `maxAgeMs` at all — so no
 * caller can ever read a result from before a start/stop.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

let mockNow = 1_700_000_000_000;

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

/**
 * Socket stub that answers every connect with a pong on the next tick, so a
 * ping resolves without the 2s timeout ever arming. Each `new Socket()` is one
 * connect/disconnect pair against the real engine — which is exactly the
 * quantity under test, so the tests assert on the constructor call count.
 */
jest.mock('net', () => {
  const EventEmitter = require('events');
  return {
    Socket: jest.fn().mockImplementation(() => {
      const socket = new EventEmitter();
      // setTimeout, not setImmediate — this suite runs under the default
      // jsdom environment, which has no setImmediate.
      socket.connect = (_port: number, _host: string, cb?: () => void): void => {
        setTimeout(() => {
          cb?.();
          setTimeout(
            () =>
              socket.emit(
                'data',
                Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', id: 1, result: 'pong' })}\n`),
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

import { AudioEngineManager } from '../audio-engine-manager';
import * as net from 'net';

const SocketCtor = net.Socket as unknown as jest.Mock;

function socketsOpened(): number {
  return SocketCtor.mock.calls.length;
}

describe('AudioEngineManager ping coalescing', () => {
  let manager: AudioEngineManager;
  let nowSpy: jest.SpiedFunction<typeof Date.now>;

  beforeEach(() => {
    jest.clearAllMocks();
    mockNow = 1_700_000_000_000;
    nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => mockNow);
    manager = new AudioEngineManager(19998);
  });

  afterEach(() => {
    nowSpy.mockRestore();
  });

  it('opens a fresh socket per call when no freshness window is given', async () => {
    await manager.pingDetailed();
    await manager.pingDetailed();
    await manager.pingDetailed();

    // Default behaviour is unchanged: lifecycle callers still get a real ping.
    expect(socketsOpened()).toBe(3);
  });

  it('serves a second poller from the first poller ping inside the window', async () => {
    const first = await manager.pingDetailed({ maxAgeMs: 4000 });
    expect(socketsOpened()).toBe(1);
    expect(first.alive).toBe(true);

    mockNow += 3_000;
    const second = await manager.pingDetailed({ maxAgeMs: 4000 });
    expect(socketsOpened()).toBe(1);
    expect(second).toEqual(first);
  });

  it('opens a new socket once the window has passed', async () => {
    await manager.pingDetailed({ maxAgeMs: 4000 });
    mockNow += 4_001;
    await manager.pingDetailed({ maxAgeMs: 4000 });

    expect(socketsOpened()).toBe(2);
  });

  it('never serves a cached result to a caller that omits the window', async () => {
    await manager.pingDetailed({ maxAgeMs: 4000 });
    expect(socketsOpened()).toBe(1);

    // waitForReady / port-in-use gate lifecycle decisions — they must always
    // hit the wire even if a poller just answered.
    await manager.pingDetailed();
    expect(socketsOpened()).toBe(2);
  });

  it('shares one socket between concurrent callers', async () => {
    const results = await Promise.all([
      manager.pingDetailed(),
      manager.pingDetailed(),
      manager.pingDetailed(),
    ]);

    expect(socketsOpened()).toBe(1);
    expect(results[0]).toEqual(results[1]);
    expect(results[1]).toEqual(results[2]);
  });

  it('pings again after an in-flight batch settles', async () => {
    await Promise.all([manager.pingDetailed(), manager.pingDetailed()]);
    expect(socketsOpened()).toBe(1);

    await manager.pingDetailed();
    expect(socketsOpened()).toBe(2);
  });

  it('drops the cached result when the engine stops', async () => {
    await manager.pingDetailed({ maxAgeMs: 4000 });
    expect(socketsOpened()).toBe(1);

    await manager.stop();
    SocketCtor.mockClear();

    // Still inside the freshness window, but a lifecycle transition happened:
    // the pre-stop "alive" must not be reusable.
    await manager.pingDetailed({ maxAgeMs: 4000 });
    expect(socketsOpened()).toBe(1);
  });

  it('ping() forwards the freshness window to pingDetailed()', async () => {
    await manager.ping({ maxAgeMs: 4000 });
    mockNow += 1_000;
    await manager.ping({ maxAgeMs: 4000 });

    expect(socketsOpened()).toBe(1);
  });
});
