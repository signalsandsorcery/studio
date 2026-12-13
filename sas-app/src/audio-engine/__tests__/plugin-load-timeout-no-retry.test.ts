/**
 * loadPlugin — a CLIENT-SIDE timeout must never be retried.
 *
 * Regression (2026-09-04, synth-1788546062089): plugin.load ran on the
 * transport's 5 s default budget. Kontakt 8 takes ~6 s to instantiate (it
 * blocks the engine message thread), so the client timed out, treated the
 * load as failed, rescanned and re-issued it — while the engine finished the
 * first load anyway. Result: two Kontakt 8 instances on the track; the empty
 * duplicate (zero audio inputs) replaced the patched one's audio with silence
 * while MIDI kept playing.
 *
 * Contract:
 *   - plugin.load is issued with the long PLUGIN_LOAD_TIMEOUT_MS budget;
 *   - a result carrying errorCode RPC_TIMEOUT is returned as-is — no rescan,
 *     no second load, and the rescan debounce is not consumed;
 *   - a DEFINITE engine failure (no errorCode) keeps the rescan-and-retry.
 *
 * Stubs the protected RPC transport methods directly — no socket.
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { EngineClient } from '../engine-client';
import { RPC_TIMEOUT } from '../bridge-interface';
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

const KONTAKT = 'VST3-Kontakt 8-8f613ba1-f852a294';
const LOAD_OK: BridgeResult<unknown> = { ok: true, data: 0 };
const LOAD_TIMEOUT: BridgeResult<unknown> = {
  ok: false,
  error: 'Request timeout: plugin.load',
  errorCode: RPC_TIMEOUT,
};

describe('loadPlugin — client-side timeout is not a failed load', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: 1_000_000 });
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('issues plugin.load with the long PLUGIN_LOAD_TIMEOUT_MS budget, not the 5 s default', async () => {
    const { engine, callMethod } = makeStubbedEngine();
    callMethod.mockResolvedValue(LOAD_OK);

    await engine.loadPlugin('1123', KONTAKT, 0);

    expect(callMethod).toHaveBeenCalledWith(
      'plugin.load',
      { trackId: '1123', pluginId: KONTAKT, index: 0 },
      0,
      60000
    );
  });

  it('returns the timeout as-is: no rescan, no second load', async () => {
    const { engine, callMethod, callMethodWithTimeout } = makeStubbedEngine();
    callMethod.mockResolvedValue(LOAD_TIMEOUT);

    const result = await engine.loadPlugin('1123', KONTAKT, 0);

    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe(RPC_TIMEOUT);
    expect(callMethod).toHaveBeenCalledTimes(1);
    expect(callMethodWithTimeout).not.toHaveBeenCalled();
  });

  it('does not emit pluginChanged for a timed-out load', async () => {
    const { engine, callMethod } = makeStubbedEngine();
    callMethod.mockResolvedValue(LOAD_TIMEOUT);
    const emitEvent = jest.fn();
    Object.assign(engine as unknown as Record<string, unknown>, { emitEvent });

    await engine.loadPlugin('1123', KONTAKT, 0);

    expect(emitEvent).not.toHaveBeenCalled();
  });

});
