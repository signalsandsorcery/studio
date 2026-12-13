/**
 * loadPlugin rescan-and-retry tests
 *
 * The engine resolves plugin.load against the plugin list scanned at
 * connection time. A plugin installed mid-session (e.g. Surge XT via the
 * setup wizard) is invisible to it until plugin.scan runs again, so a
 * failed load triggers one debounced rescan-and-retry.
 *
 * These tests stub the protected RPC transport methods directly — no socket.
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { EngineClient } from '../engine-client';
import type { BridgeResult } from '../bridge-interface';

type RpcCall = jest.Mock<
  (method: string, params?: unknown, retryCount?: number, timeoutMs?: number) => Promise<BridgeResult<unknown>>
>;
type RpcCallWithTimeout = jest.Mock<
  (method: string, params?: unknown, timeoutMs?: number) => Promise<BridgeResult<unknown>>
>;

function makeStubbedEngine(): {
  engine: EngineClient;
  callMethod: RpcCall;
  callMethodWithTimeout: RpcCallWithTimeout;
} {
  const engine = new EngineClient({ enginePort: 1 });
  const callMethod: RpcCall = jest.fn();
  const callMethodWithTimeout: RpcCallWithTimeout = jest.fn();
  Object.assign(engine as unknown as Record<string, unknown>, {
    callMethod,
    callMethodWithTimeout,
  });
  return { engine, callMethod, callMethodWithTimeout };
}

const LOAD_OK: BridgeResult<unknown> = { ok: true, data: 0 };
const LOAD_FAIL: BridgeResult<unknown> = { ok: false, error: 'Failed to load plugin: Surge XT' };
const SCAN_OK: BridgeResult<unknown> = { ok: true, data: [] };
const SCAN_FAIL: BridgeResult<unknown> = { ok: false, error: 'scan failed' };

describe('loadPlugin rescan-and-retry', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: 1_000_000 });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('does not rescan when the load succeeds', async () => {
    const { engine, callMethod, callMethodWithTimeout } = makeStubbedEngine();
    callMethod.mockResolvedValue(LOAD_OK);

    const result = await engine.loadPlugin('track-1', 'Surge XT');

    expect(result.ok).toBe(true);
    expect(callMethod).toHaveBeenCalledTimes(1);
    expect(callMethodWithTimeout).not.toHaveBeenCalled();
  });

  it('skips the retry when the rescan itself fails', async () => {
    const { engine, callMethod, callMethodWithTimeout } = makeStubbedEngine();
    callMethod.mockResolvedValue(LOAD_FAIL);
    callMethodWithTimeout.mockResolvedValue(SCAN_FAIL);

    const result = await engine.loadPlugin('track-1', 'Surge XT');

    expect(result.ok).toBe(false);
    expect(callMethod).toHaveBeenCalledTimes(1);
  });

  it('debounces the rescan across repeated failing loads', async () => {
    const { engine, callMethod, callMethodWithTimeout } = makeStubbedEngine();
    callMethod.mockResolvedValue(LOAD_FAIL);
    callMethodWithTimeout.mockResolvedValue(SCAN_OK);

    await engine.loadPlugin('track-1', 'Surge XT'); // triggers rescan
    await engine.loadPlugin('track-2', 'Surge XT'); // within debounce window
    await engine.loadPlugin('track-3', 'Surge XT'); // within debounce window

    expect(callMethodWithTimeout).toHaveBeenCalledTimes(1);
  });

});
