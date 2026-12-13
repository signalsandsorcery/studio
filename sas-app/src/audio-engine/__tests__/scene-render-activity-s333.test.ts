/**
 * @jest-environment node
 *
 * S-333 (the app half of S-241): the bridge counts its scene renders while they are in flight in the engine —
 * scene.renderOnly (layer cuts, freezes, passes, previews, exports) and performanceDeck.loadScene (a loop-b load
 * renders its scene) — so a deck Play can refuse up front instead of meeting the engine's RENDER_IN_PROGRESS after it
 * already stopped the other deck. A reply, an error reply, a thrown error and an RPC timeout all end the count.
 */
import { EngineClient } from '../engine-client';
import { RpcTimeoutError } from '../engine-client-core';
import { isRenderRefusal, isEngineBusy } from '../engine-busy';
import { RENDER_IN_PROGRESS } from '../bridge-interface';
import { isSceneRenderInFlight, resetSceneRenderActivityForTests, sceneRendersInFlight } from '../scene-render-activity';

type Pending = { method: string; resolve: (v: unknown) => void; reject: (e: unknown) => void };

function bridge(): { engine: EngineClient; pending: Pending[] } {
  const engine = new EngineClient();
  const pending: Pending[] = [];
  (engine as unknown as { sendRequest: (m: string) => Promise<unknown> }).sendRequest = (method: string): Promise<unknown> =>
    new Promise((resolve, reject) => {
      pending.push({ method, resolve, reject });
    });
  return { engine, pending };
}
const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

beforeEach(() => resetSceneRenderActivityForTests());
afterEach(() => resetSceneRenderActivityForTests());

describe('scene renders are counted while in flight', () => {
  it('scene.renderOnly: counted until its reply; two at once count two', async () => {
    const { engine, pending } = bridge();
    const a = engine.sceneRenderOnly('s1');
    const b = engine.sceneRenderOnly('s2', { trackIds: ['7'] });
    await flush();
    expect(sceneRendersInFlight()).toBe(2);
    pending[0].resolve({ result: { success: true, filePath: '/a.wav' } });
    await a;
    expect(sceneRendersInFlight()).toBe(1);
    pending[1].resolve({ error: { code: -32000, message: 'render failed' } });
    await b;
    expect(isSceneRenderInFlight()).toBe(false);
  });

  it('performanceDeck.loadScene (a loop-b load renders): counted until its reply', async () => {
    const { engine, pending } = bridge();
    const load = engine.performanceDeckLoadScene('s1');
    await flush();
    expect(pending[0].method).toBe('performanceDeck.loadScene');
    expect(isSceneRenderInFlight()).toBe(true);
    pending[0].resolve({ result: { success: true } });
    await load;
    expect(isSceneRenderInFlight()).toBe(false);
  });

  it('a thrown transport error and an RPC timeout end the count too', async () => {
    const { engine, pending } = bridge();
    const a = engine.sceneRenderOnly('s1');
    const b = engine.sceneRenderOnly('s2');
    await flush();
    pending[0].reject(new Error('socket closed'));
    pending[1].reject(new RpcTimeoutError('scene.renderOnly', 60000));
    await Promise.allSettled([a, b]);
    expect(isSceneRenderInFlight()).toBe(false);
  });

  it('other calls are never counted', async () => {
    const { engine, pending } = bridge();
    const p = engine.transportPlay();
    await flush();
    expect(isSceneRenderInFlight()).toBe(false);
    pending[0].resolve({ result: {} });
    await p;
  });
});

describe('isRenderRefusal', () => {
  it('only the engine\'s RENDER_IN_PROGRESS — and that is not "engine busy" (no plugin-loading retry / toast)', () => {
    const refused = { ok: false as const, error: 'refused while an offline render runs', errorCode: RENDER_IN_PROGRESS };
    expect(isRenderRefusal(refused)).toBe(true);
    expect(isEngineBusy(refused)).toBe(false);
    expect(isRenderRefusal({ ok: false, error: 'busy', errorCode: 'ENGINE_BUSY_PLUGIN_LOADING', retryable: true })).toBe(false);
    expect(isRenderRefusal({ ok: true, data: {} })).toBe(false);
  });
});
