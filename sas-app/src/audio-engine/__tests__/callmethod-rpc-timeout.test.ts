/** @jest-environment node */
/**
 * EngineClientCore — a request the engine never answers surfaces as a
 * TYPED timeout (RpcTimeoutError → BridgeResult.errorCode RPC_TIMEOUT), so
 * callers can tell "the engine said no" from "we stopped waiting" without
 * substring-matching the message. The distinction matters for mutations: a
 * timed-out plugin.load is still applied by the engine once it catches up
 * (2026-09-04, Kontakt 8 ×2), so it must not be re-issued.
 */
import { describe, it, expect, afterEach, jest } from '@jest/globals';
import { EngineClientCore, RpcTimeoutError } from '../engine-client-core';
import { RPC_TIMEOUT } from '../bridge-interface';
import type { BridgeResult } from '../bridge-interface';

class TestEngine extends EngineClientCore {
  call<T>(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<BridgeResult<T>> {
    return this.callMethod<T>(method, params, 0, timeoutMs);
  }
  callWithTimeout<T>(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<BridgeResult<T>> {
    return this.callMethodWithTimeout<T>(method, params, timeoutMs);
  }
}

type SendRequest = (method: string, params: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>;

function stubSendRequest(eng: TestEngine, impl: SendRequest): void {
  (eng as unknown as { sendRequest: SendRequest }).sendRequest = impl;
}

/** Wire a fake connected socket whose writes succeed but never get a reply. */
function connectSilentSocket(eng: TestEngine): void {
  Object.assign(eng as unknown as Record<string, unknown>, {
    socket: {},
    connected: true,
    enqueueWrite: async (): Promise<void> => undefined,
  });
}

describe('RPC timeout is typed', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('RpcTimeoutError carries the RPC_TIMEOUT code and the legacy message', () => {
    const err = new RpcTimeoutError('plugin.load', 60000);
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('RpcTimeoutError');
    expect(err.errorCode).toBe(RPC_TIMEOUT);
    expect(err.method).toBe('plugin.load');
    expect(err.timeoutMs).toBe(60000);
    expect(err.message).toBe('Request timeout: plugin.load');
  });

  it('a Save As that goes on is waited for, and one that stopped is not', async () => {
    jest.useFakeTimers();
    const eng = new TestEngine();
    connectSilentSocket(eng);
    const line = (params: Record<string, unknown>): void =>
      (eng as unknown as { handleLine: (line: string) => void }).handleLine(JSON.stringify({ jsonrpc: '2.0', method: 'event.projectNotice', params }));
    const ended: string[] = [];
    for (const method of ['project.saveAs', 'project.export']) {
      void (eng as unknown as { sendRequest: SendRequest }).sendRequest(method, {}, 100).catch(() => { ended.push(method); });
    }
    await jest.advanceTimersByTimeAsync(80);
    line({ kind: 'saveAsProgress', doneBytes: 1, totalBytes: 2 });
    await jest.advanceTimersByTimeAsync(80);
    expect(ended).toEqual(['project.export']);
    line({ kind: 'autosaved' });
    await jest.advanceTimersByTimeAsync(30);
    expect(ended).toEqual(['project.export', 'project.saveAs']);
  });

  it('sendRequest rejects with RpcTimeoutError when the engine never answers', async () => {
    jest.useFakeTimers();
    const eng = new TestEngine();
    connectSilentSocket(eng);

    const pending = (eng as unknown as { sendRequest: SendRequest }).sendRequest('plugin.load', {}, 50);
    const assertion = expect(pending).rejects.toMatchObject({
      name: 'RpcTimeoutError',
      errorCode: RPC_TIMEOUT,
      message: 'Request timeout: plugin.load',
    });
    jest.advanceTimersByTime(60);
    await assertion;
  });

  it('callMethod maps the timeout to ok:false + errorCode RPC_TIMEOUT without replaying', async () => {
    const eng = new TestEngine();
    let sends = 0;
    stubSendRequest(eng, async (method: string) => {
      sends += 1;
      throw new RpcTimeoutError(method, 5);
    });

    const res = await eng.call('plugin.load', { trackId: '1123' }, 5);

    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe(RPC_TIMEOUT);
    expect(res.error).toBe('Request timeout: plugin.load');
    expect(sends).toBe(1);
  });

  it('callMethodWithTimeout maps the timeout the same way', async () => {
    const eng = new TestEngine();
    stubSendRequest(eng, async (method: string) => {
      throw new RpcTimeoutError(method, 5);
    });

    const res = await eng.callWithTimeout('plugin.scan', {}, 5);

    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe(RPC_TIMEOUT);
  });

  it('a plain transport error still carries no errorCode', async () => {
    const eng = new TestEngine();
    stubSendRequest(eng, async () => {
      throw new Error('Socket write failed for plugin.load: EPIPE');
    });

    const res = await eng.call('plugin.load', {}, 5);

    expect(res.ok).toBe(false);
    expect(res.errorCode).toBeUndefined();
    expect(res.error).toContain('EPIPE');
  });
});
