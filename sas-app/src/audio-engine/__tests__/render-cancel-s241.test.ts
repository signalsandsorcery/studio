/**
 * @jest-environment node
 *
 * S-241 (app half) — the engine bridge against the engine's REAL replies (fixtures/s241: captured from
 * the staged engine c1ac5b9a on a scratch port, a reverb track under SAS_TEST_RENDER_SLOW_MS; the
 * cancel was acknowledged in 1 ms and the render answered RENDER_CANCELLED 118 ms later):
 *   - scene.renderOnly carries `options.cancelToken`; the cancelled reply comes through typed
 *     (`cancelled`, `errorCode: 'RENDER_CANCELLED'`) and the layer-render wrapper says `cancelled`;
 *   - scene.renderCancel {cancelToken} → {requested, running, matched};
 *   - a cancellable render the app stopped waiting for (the 60 s RPC timeout) is cancelled in the
 *     engine too; a tokenless one never is;
 *   - callMethodWithTimeout passes the engine's typed errorCode through.
 */
import * as fs from 'fs';
import * as path from 'path';

import { EngineClient } from '../engine-client';
import { RpcTimeoutError } from '../engine-client-core';

type Sent = { method: string; params: Record<string, unknown>; timeoutMs: number };
const fx = (name: string): { id: number; result: Record<string, unknown> } =>
  JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 's241', name), 'utf8')) as { id: number; result: Record<string, unknown> };

/** A bridge whose wire is a script: method → the reply (or a thrown error). */
function bridge(answer: (method: string, params: Record<string, unknown>) => unknown): { engine: EngineClient; sent: Sent[] } {
  const engine = new EngineClient();
  const sent: Sent[] = [];
  (engine as unknown as { sendRequest: (m: string, p: Record<string, unknown>, t: number) => Promise<unknown> }).sendRequest = async (
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number
  ): Promise<unknown> => {
    sent.push({ method, params, timeoutMs });
    const reply = answer(method, params);
    if (reply instanceof Error) throw reply;
    return reply;
  };
  return { engine, sent };
}

describe('scene.renderOnly with a cancel token', () => {
  it('sends the token and returns the cancelled reply typed', async () => {
    const cancelled = fx('scene.renderOnly-cancelled.json');
    const { engine, sent } = bridge(() => ({ result: cancelled.result }));
    const res = await engine.sceneRenderOnly('1014', { loopBars: 8, cancelToken: 'arranger-prep-t1', trackIds: ['997'] });
    expect(sent[0]).toMatchObject({ method: 'scene.renderOnly', params: { sceneId: '1014', options: { cancelToken: 'arranger-prep-t1' } } });
    expect(res.ok).toBe(true);
    expect(res.data).toMatchObject({ success: false, cancelled: true, errorCode: 'RENDER_CANCELLED', errorMessage: 'Render cancelled' });
  });

  it('timed out waiting (60 s): the engine is told to cancel that token; a tokenless render is never cancelled', async () => {
    const { engine, sent } = bridge((method) =>
      method === 'scene.renderOnly' ? new RpcTimeoutError('scene.renderOnly', 60000) : { result: fx('scene.renderCancel-running.json').result }
    );
    const res = await engine.sceneRenderOnly('1014', { loopBars: 8, cancelToken: 'arranger-prep-t2' });
    expect(res).toMatchObject({ ok: false, errorCode: 'RPC_TIMEOUT' });
    await new Promise((r) => setTimeout(r, 0));
    expect(sent.map((s) => s.method)).toEqual(['scene.renderOnly', 'scene.renderCancel']);
    expect(sent[1].params).toEqual({ cancelToken: 'arranger-prep-t2' });

    const tokenless = bridge((method) => (method === 'scene.renderOnly' ? new RpcTimeoutError('scene.renderOnly', 60000) : { result: {} }));
    await tokenless.engine.sceneRenderOnly('1014', { loopBars: 8 });
    await new Promise((r) => setTimeout(r, 0));
    expect(tokenless.sent.map((s) => s.method)).toEqual(['scene.renderOnly']);
  });
});

describe('scene.renderCancel', () => {
  it('renderCancel: running and not-running replies, typed', async () => {
    for (const [name, running] of [['scene.renderCancel-running.json', true], ['scene.renderCancel-not-running.json', false]] as const) {
      const reply = fx(name);
      const { engine, sent } = bridge(() => ({ result: reply.result }));
      const res = await engine.sceneRenderCancel('tok');
      expect(sent[0]).toMatchObject({ method: 'scene.renderCancel', params: { cancelToken: 'tok' } });
      expect(res).toEqual({ ok: true, data: { requested: true, running, matched: running } });
    }
  });

  it('callMethodWithTimeout passes the engine\'s typed errorCode (and retryable) through', async () => {
    const { engine } = bridge(() => ({ error: { code: -32000, message: 'busy', data: { errorCode: 'ENGINE_BUSY_PLUGIN_LOADING', retryable: true } } }));
    expect(await engine.sceneRenderCancel('x')).toEqual({ ok: false, error: 'busy', errorCode: 'ENGINE_BUSY_PLUGIN_LOADING', retryable: true });
    const old = bridge(() => ({ error: { code: -32601, message: 'Method not found: scene.renderCancel' } }));
    expect(await old.engine.sceneRenderCancel('x')).toMatchObject({ ok: false, errorCode: 'METHOD_NOT_FOUND' });
  });
});
