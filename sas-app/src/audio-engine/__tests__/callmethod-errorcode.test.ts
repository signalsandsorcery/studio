/**
 * Coverage for EngineClientCore.callMethod — propagation of the engine's
 * typed JSON-RPC `error.data.errorCode` (+ retryable) into BridgeResult.
 *
 * Regression context (plugin-editor message-thread isolation, Tier 2): when a
 * plugin editor wedges the engine's message thread, the reader thread now
 * rejects time-sensitive mutations FAST with errorCode
 * 'ENGINE_BUSY_PLUGIN_LOADING' + retryable:true (see StallPolicy.h /
 * IPCServer::routeMessage). callMethod must carry that structured signal
 * through so callers can show a "plugin loading — try again" affordance
 * instead of substring-matching the human message.
 */
import { EngineClientCore } from '../engine-client-core';
import type { BridgeResult } from '../bridge-interface';

/** Exposes the protected callMethod and lets us stub the private sendRequest. */
class TestEngine extends EngineClientCore {
  call<T>(method: string, params?: Record<string, unknown>): Promise<BridgeResult<T>> {
    return this.callMethod<T>(method, params);
  }
}

/** Stub the socket-backed sendRequest with a canned JSON-RPC response. */
function stubResponse(eng: TestEngine, response: unknown): void {
  // sendRequest is private; cast through unknown to install the stub.
  (eng as unknown as { sendRequest: () => Promise<unknown> }).sendRequest = async () => response;
}

describe('callMethod errorCode propagation', () => {
  it('surfaces ENGINE_BUSY_PLUGIN_LOADING errorCode + retryable from error.data', async () => {
    const eng = new TestEngine();
    stubResponse(eng, {
      jsonrpc: '2.0',
      id: 1,
      error: {
        code: -32603,
        message: 'Engine busy: a plugin is loading (message thread stalled 30000ms). Try again in a moment.',
        data: { errorCode: 'ENGINE_BUSY_PLUGIN_LOADING', messageThreadStallMs: 30000, retryable: true },
      },
    });

    const res = await eng.call('deck.play', { deckId: 'loop-a' });
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe('ENGINE_BUSY_PLUGIN_LOADING');
    expect(res.retryable).toBe(true);
    expect(res.error).toContain('plugin is loading');
  });

  it('leaves errorCode/retryable undefined for an untyped error', async () => {
    const eng = new TestEngine();
    stubResponse(eng, {
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32603, message: 'boom' },
    });

    const res = await eng.call('deck.play');
    expect(res.ok).toBe(false);
    expect(res.error).toBe('boom');
    expect(res.errorCode).toBeUndefined();
    expect(res.retryable).toBeUndefined();
  });

  it('ignores malformed error.data without throwing', async () => {
    const eng = new TestEngine();
    stubResponse(eng, {
      jsonrpc: '2.0',
      id: 1,
      // data present but errorCode is the wrong type — must not leak through.
      error: { code: -32603, message: 'weird', data: { errorCode: 42, retryable: 'yes' } },
    });

    const res = await eng.call('deck.play');
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBeUndefined();
    expect(res.retryable).toBeUndefined();
  });

  it('returns ok with data on success (no errorCode)', async () => {
    const eng = new TestEngine();
    stubResponse(eng, { jsonrpc: '2.0', id: 1, result: { played: true } });

    const res = await eng.call<{ played: boolean }>('deck.play');
    expect(res).toEqual({ ok: true, data: { played: true } });
  });
});
