/**
 * @jest-environment node
 *
 * S-371 — callMethod and callMethodWithTimeout map an engine error reply the SAME way (one helper,
 * engineErrorResult). The timeout variant used to drop `error.data.details`, so arrangement.build's
 * INVALID_PLAN [{path, message}] never reached the S-125 strip and one clip with a negative source
 * offset silenced Steve's whole arrangement (SecondRain, 2026-10-18 19:47 onward). The replies below
 * have the shape IPCServer.cpp builds for a SasIpcDetailedError: JSON-RPC -32603, the engine's text,
 * `data: { errorCode, details }`.
 */
import { describe, it, expect } from '@jest/globals';
import { EngineClientCore, engineErrorResult } from '../engine-client-core';
import { METHOD_NOT_FOUND } from '../bridge-interface';
import type { BridgeResult } from '../bridge-interface';

class TestEngine extends EngineClientCore {
  call<T>(method: string, params: Record<string, unknown>): Promise<BridgeResult<T>> {
    return this.callMethod<T>(method, params);
  }
  callWithTimeout<T>(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<BridgeResult<T>> {
    return this.callMethodWithTimeout<T>(method, params, timeoutMs);
  }
}

type EngineError = { code: number; message: string; data?: unknown };

function answering(error: EngineError): TestEngine {
  const eng = new TestEngine();
  (eng as unknown as { sendRequest: () => Promise<unknown> }).sendRequest = async (): Promise<unknown> => ({ jsonrpc: '2.0', id: 1, error });
  return eng;
}

const INVALID_PLAN: EngineError = {
  code: -32603,
  message: 'invalid arrangement plan (1 issue): plan.tracks[27].clips[6].sourceOffsetFrames: must be >= 0',
  data: {
    errorCode: 'INVALID_PLAN',
    details: [{ path: 'plan.tracks[27].clips[6].sourceOffsetFrames', message: 'must be >= 0' }],
  },
};

describe('one engine error mapping for both call paths (S-371)', () => {
  it('callMethodWithTimeout passes INVALID_PLAN details through', async () => {
    const res = await answering(INVALID_PLAN).callWithTimeout('arrangement.build', {}, 30000);
    expect(res).toEqual({
      ok: false,
      error: INVALID_PLAN.message,
      errorCode: 'INVALID_PLAN',
      details: [{ path: 'plan.tracks[27].clips[6].sourceOffsetFrames', message: 'must be >= 0' }],
    });
  });

  const replies: Array<[string, EngineError]> = [
    ['INVALID_PLAN with details', INVALID_PLAN],
    ['a retryable refusal (retryable: false passes too)', { code: -32603, message: 'busy', data: { errorCode: 'ENGINE_BUSY', retryable: false } }],
    ['STEM_MISMATCH with a track list', { code: -32603, message: '2 stems', data: { errorCode: 'STEM_MISMATCH', details: [{ trackKey: 't-1' }] } }],
    ['an untyped method-not-found', { code: -32601, message: 'Method not found' }],
    ['an untyped error', { code: -32603, message: 'boom' }],
    ['a non-object data', { code: -32603, message: 'odd', data: 'text' }],
  ];
  it.each(replies)('%s: callMethod and callMethodWithTimeout agree, key for key', async (_label: string, error: EngineError) => {
    const plain = await answering(error).call('x.y', {});
    const timed = await answering(error).callWithTimeout('x.y', {}, 1000);
    expect(timed).toStrictEqual(plain);
    expect(timed).toStrictEqual(engineErrorResult(error));
  });

  it('the mapping: typed code wins, -32601 means METHOD_NOT_FOUND, absent fields stay absent', () => {
    expect(engineErrorResult({ code: -32601, message: 'nope' })).toStrictEqual({ ok: false, error: 'nope', errorCode: METHOD_NOT_FOUND });
    expect(engineErrorResult({ code: -32601, message: 'typed', data: { errorCode: 'NOT_IMPLEMENTED' } })).toStrictEqual({
      ok: false,
      error: 'typed',
      errorCode: 'NOT_IMPLEMENTED',
    });
    expect(engineErrorResult({ code: -32603, message: 'boom', data: null })).toStrictEqual({ ok: false, error: 'boom' });
    expect(engineErrorResult({ code: -32603, message: 'r', data: { retryable: true } })).toStrictEqual({ ok: false, error: 'r', retryable: true });
  });
});

it.each([
  ['SETTINGS_WRITE_FAILED', { applied: false, persisted: false, reason: 'write failed', phase: 'FileSync' }],
  ['SETTINGS_COMMIT_UNCERTAIN', { applied: false, persisted: 'unknown', reason: 'sync failed', phase: 'DirectorySync' }],
  ['SETTINGS_UNAVAILABLE', { applied: false, persisted: false }],
])('B125 %s details survive both bridge call paths', async (code, details) => {
  const error = { code: -32603, message: 'settings failure', data: { errorCode: code, details } };
  const expected = { ok: false, error: 'settings failure', errorCode: code, details };
  expect(await answering(error).call('audio.setRecordingLatencyOffset', { samples: 64 })).toEqual(expected);
  expect(await answering(error).callWithTimeout('audio.setRecordingLatencyOffset', { samples: 64 }, 1000)).toEqual(expected);
});
