/**
 * EngineClient.closeAllPluginEditors: the engine-client half of S-046 (D-031).
 *
 * Steve: "When I add a plugin, fx or synth, close the app, the plugin or fx
 * GUI remains open." The engine grows `plugin.closeAllEditors` ({} -> { closed });
 * the app calls it on window hide, project switch and quit.
 *
 * Contract pinned here:
 *   - the RPC is `plugin.closeAllEditors` with `{}` and a bounded timeout;
 *   - success maps to { status: 'closed', closed };
 *   - an engine binary that predates the method answers JSON-RPC -32601 with
 *     no `error.data`. callMethod surfaces that STRUCTURALLY as errorCode
 *     METHOD_NOT_FOUND (never by reading the message), and closeAllPluginEditors
 *     turns it into { status: 'unsupported' }, logged once per engine client;
 *   - a client-side timeout maps to { status: 'timeout' }; anything else to
 *     { status: 'failed' } with the engine's code. It never throws.
 *
 * Stubs the private socket-backed sendRequest: no engine, no port.
 */

import { describe, it, expect, jest, afterEach } from '@jest/globals';
import { EngineClient } from '../engine-client';
import { RpcTimeoutError, EngineClientCore } from '../engine-client-core';
import {
  JSON_RPC_METHOD_NOT_FOUND,
  METHOD_NOT_FOUND,
  RPC_TIMEOUT,
} from '../bridge-interface';
import type { BridgeResult } from '../bridge-interface';
import { CLOSE_ALL_EDITORS_TIMEOUT_MS } from '../engine-mixins/plugin';

type SendRequest = (method: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>;

/** Install a sendRequest stub on an engine client (the field is private). */
function stubSend(engine: EngineClientCore, impl: SendRequest): jest.Mock<SendRequest> {
  const send = jest.fn<SendRequest>(impl);
  (engine as unknown as { sendRequest: SendRequest }).sendRequest = send;
  return send;
}

const METHOD_NOT_FOUND_REPLY = {
  jsonrpc: '2.0',
  id: 1,
  // Exactly what IPCServer::executeRequest sends for a method it does not serve.
  error: { code: -32601, message: 'Method not found: plugin.closeAllEditors' },
};

/** Exposes the protected callMethod for the mapping tests. */
class CallProbe extends EngineClientCore {
  call<T>(method: string): Promise<BridgeResult<T>> {
    return this.callMethod<T>(method, {});
  }
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe('callMethod: JSON-RPC -32601 surfaces as errorCode METHOD_NOT_FOUND', () => {
  it('uses the JSON-RPC spec code', () => {
    expect(JSON_RPC_METHOD_NOT_FOUND).toBe(-32601);
  });

  it('maps an untyped -32601 reply to METHOD_NOT_FOUND', async () => {
    const probe = new CallProbe();
    stubSend(probe, async () => METHOD_NOT_FOUND_REPLY);
    const res = await probe.call('plugin.closeAllEditors');
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe(METHOD_NOT_FOUND);
  });

  it('keeps the engine typed errorCode when the engine sent one', async () => {
    const probe = new CallProbe();
    stubSend(probe, async () => ({
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32601, message: 'x', data: { errorCode: 'NOT_AVAILABLE' } },
    }));
    const res = await probe.call('plugin.closeAllEditors');
    expect(res.errorCode).toBe('NOT_AVAILABLE');
  });

  it('does not tag other JSON-RPC codes', async () => {
    const probe = new CallProbe();
    stubSend(probe, async () => ({
      jsonrpc: '2.0',
      id: 1,
      // A message that SAYS "Method not found" under another code stays untagged:
      // the mapping reads the code, never the text.
      error: { code: -32603, message: 'Method not found: but the code says internal error' },
    }));
    const res = await probe.call('plugin.closeAllEditors');
    expect(res.errorCode).toBeUndefined();
  });
});

describe('EngineClient.closeAllPluginEditors', () => {
  it('calls plugin.closeAllEditors with {} under the bounded timeout', async () => {
    const engine = new EngineClient({ enginePort: 1 });
    const send = stubSend(engine, async () => ({ jsonrpc: '2.0', id: 1, result: { closed: 3 } }));

    const outcome = await engine.closeAllPluginEditors();

    expect(outcome).toEqual({ status: 'closed', closed: 3 });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('plugin.closeAllEditors', {}, CLOSE_ALL_EDITORS_TIMEOUT_MS);
  });

  it('passes a caller timeout through to the RPC', async () => {
    const engine = new EngineClient({ enginePort: 1 });
    const send = stubSend(engine, async () => ({ jsonrpc: '2.0', id: 1, result: { closed: 0 } }));
    await engine.closeAllPluginEditors(1234);
    expect(send).toHaveBeenCalledWith('plugin.closeAllEditors', {}, 1234);
  });

  it('reads a missing closed count as 0', async () => {
    const engine = new EngineClient({ enginePort: 1 });
    stubSend(engine, async () => ({ jsonrpc: '2.0', id: 1, result: {} }));
    expect(await engine.closeAllPluginEditors()).toEqual({ status: 'closed', closed: 0 });
  });

  it('an older engine (METHOD_NOT_FOUND) is unsupported: a no-op, logged once', async () => {
    const engine = new EngineClient({ enginePort: 1 });
    stubSend(engine, async () => METHOD_NOT_FOUND_REPLY);
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    expect(await engine.closeAllPluginEditors()).toEqual({ status: 'unsupported' });
    expect(await engine.closeAllPluginEditors()).toEqual({ status: 'unsupported' });

    const mentions = [...log.mock.calls, ...warn.mock.calls].filter((args: unknown[]) =>
      String(args[0]).includes('plugin.closeAllEditors')
    );
    expect(mentions).toHaveLength(1);
  });

  it('a client-side timeout is { status: timeout }', async () => {
    const engine = new EngineClient({ enginePort: 1 });
    stubSend(engine, async () => {
      throw new RpcTimeoutError('plugin.closeAllEditors', CLOSE_ALL_EDITORS_TIMEOUT_MS);
    });
    expect(await engine.closeAllPluginEditors()).toEqual({ status: 'timeout' });
    expect(RPC_TIMEOUT).toBe('RPC_TIMEOUT');
  });

  it('any other failure is { status: failed } with the engine code, never a throw', async () => {
    const engine = new EngineClient({ enginePort: 1 });
    stubSend(engine, async () => ({
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32603, message: 'busy', data: { errorCode: 'ENGINE_BUSY', retryable: true } },
    }));
    await expect(engine.closeAllPluginEditors()).resolves.toEqual({
      status: 'failed',
      error: 'busy',
      errorCode: 'ENGINE_BUSY',
    });
  });
});
