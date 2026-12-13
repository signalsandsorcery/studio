/**
 * S-468 H3 / H6 / H9: "this engine does not serve the method" is read from errorCode
 * (METHOD_NOT_FOUND / NOT_AVAILABLE), not from the message text, and it is permanent for the link:
 *  - H3: the state-apply verdict calls an engine without digests `unsupported` by code;
 *  - H6: a coalesced (polled) read that is not served is cached, so a 30 Hz poll stops hitting the
 *    engine until the link is re-established;
 *  - H9: a stop the engine does not serve ends its sound source (it can never answer ok), and a
 *    start it does not serve never opened one, so `canAnythingSound()` cannot stick on.
 */
import { EngineClientCore } from '../engine-client-core';
import type { BridgeResult, PluginStateDigests } from '../bridge-interface';
import { isEngineFeatureAbsent, NOT_AVAILABLE } from '../engine-feature-absent';
import { __resetSoundActivityForTesting, liveSoundSources } from '../sound-activity';
import { awaitStateAppliedVerdict, type StateApplyEngine } from '../../main/services/state-apply-verdict';

describe('isEngineFeatureAbsent', () => {
  it('true only for a failed result with METHOD_NOT_FOUND or NOT_AVAILABLE', () => {
    expect(isEngineFeatureAbsent({ ok: false, errorCode: 'METHOD_NOT_FOUND' })).toBe(true);
    expect(isEngineFeatureAbsent({ ok: false, errorCode: NOT_AVAILABLE })).toBe(true);
    expect(isEngineFeatureAbsent({ ok: false, errorCode: 'RPC_TIMEOUT' })).toBe(false);
    expect(isEngineFeatureAbsent({ ok: false, error: 'Method not found: x' })).toBe(false);
    expect(isEngineFeatureAbsent({ ok: true, errorCode: 'METHOD_NOT_FOUND' })).toBe(false);
    expect(isEngineFeatureAbsent(undefined)).toBe(false);
  });
});

describe('H3: state-apply verdict reads the errorCode', () => {
  const answering = (r: BridgeResult<PluginStateDigests>): StateApplyEngine => ({ getPluginStateDigests: async () => r });
  const noEvents = { onEvent: (): (() => void) => (): void => undefined, pollMs: 5 };

  it('NOT_AVAILABLE with a reworded message → unsupported (not a 45 s poll to timeout)', async () => {
    const v = await awaitStateAppliedVerdict(answering({ ok: false, error: 'digests are not served yet', errorCode: NOT_AVAILABLE }), '1', 0, 200, noEvents);
    expect(v).toEqual({ status: 'unsupported' });
  });

  it('METHOD_NOT_FOUND with any message → unsupported', async () => {
    const v = await awaitStateAppliedVerdict(answering({ ok: false, error: 'no such method', errorCode: 'METHOD_NOT_FOUND' }), '1', 0, 200, noEvents);
    expect(v).toEqual({ status: 'unsupported' });
  });

  it('the old message text still counts (fallback)', async () => {
    const v = await awaitStateAppliedVerdict(answering({ ok: false, error: 'Method not found: plugin.getStateDigests' }), '1', 0, 200, noEvents);
    expect(v).toEqual({ status: 'unsupported' });
  });
});

/** callMethod replaced by a counting stub, as in coalesced-read.test.ts. */
class PollEngine extends EngineClientCore {
  public calls = 0;
  public answer: BridgeResult<unknown> = { ok: true, data: 1 };
  protected async callMethod<T>(): Promise<BridgeResult<T>> {
    this.calls += 1;
    return this.answer as BridgeResult<T>;
  }
  read<T>(method: string): Promise<BridgeResult<T>> {
    return this.callCoalescedRead<T>(method);
  }
  relink(): void {
    this.onLinkEstablished();
  }
}

describe('H6: an unserved polled read is cached until the link is re-established', () => {
  it('METHOD_NOT_FOUND: one RPC, then the cached failure', async () => {
    const eng = new PollEngine();
    eng.answer = { ok: false, error: 'Method not found', errorCode: 'METHOD_NOT_FOUND' };
    const a = await eng.read('scene.getLevels');
    const b = await eng.read('scene.getLevels');
    const c = await eng.read('scene.getLevels');
    expect(eng.calls).toBe(1);
    expect(a).toEqual(eng.answer);
    expect(b).toEqual(eng.answer);
    expect(c).toEqual(eng.answer);
  });

  it('NOT_AVAILABLE is cached too; other failures are not', async () => {
    const eng = new PollEngine();
    eng.answer = { ok: false, error: 'x', errorCode: NOT_AVAILABLE };
    await eng.read('masterMonitor.getLevels');
    await eng.read('masterMonitor.getLevels');
    expect(eng.calls).toBe(1);

    const busy = new PollEngine();
    busy.answer = { ok: false, error: 'busy', errorCode: 'ENGINE_BUSY_PLUGIN_LOADING' };
    await busy.read('audio.getAllMeterLevels');
    await busy.read('audio.getAllMeterLevels');
    expect(busy.calls).toBe(2);
  });

  it('a new link (reconnect / engine restart) clears the cache', async () => {
    const eng = new PollEngine();
    eng.answer = { ok: false, error: 'Method not found', errorCode: 'METHOD_NOT_FOUND' };
    await eng.read('scene.getLevels');
    eng.relink();
    eng.answer = { ok: true, data: { levels: [] } };
    await expect(eng.read('scene.getLevels')).resolves.toEqual({ ok: true, data: { levels: [] } });
    expect(eng.calls).toBe(2);
  });
});

describe('H9: sound activity cannot stick on an unserved stop or start', () => {
  beforeEach(() => __resetSoundActivityForTesting());

  function wired(replies: Record<string, unknown>): (method: string, params: Record<string, unknown>) => Promise<unknown> {
    const eng = new EngineClientCore();
    const raw = eng as unknown as {
      sendRequestUnmarked: (method: string) => Promise<unknown>;
      sendRequest: (method: string, params: Record<string, unknown>) => Promise<unknown>;
    };
    raw.sendRequestUnmarked = async (method: string): Promise<unknown> =>
      replies[method] ?? { jsonrpc: '2.0', id: 1, result: { success: true } };
    return (m: string, p: Record<string, unknown>): Promise<unknown> => raw.sendRequest(m, p);
  }
  const notFound = { jsonrpc: '2.0', id: 9, error: { code: -32601, message: 'Method not found' } };

  it('a stop answered METHOD_NOT_FOUND ends its source (it can never answer ok)', async () => {
    const send = wired({ 'preview.stop': notFound });
    await send('preview.play', {});
    expect(liveSoundSources()).toEqual(['preview']);
    await send('preview.stop', {});
    expect(liveSoundSources()).toEqual([]);
  });

  it('a stop answered NOT_AVAILABLE (typed) ends its source', async () => {
    const send = wired({ 'audio.stopInputMonitoring': { jsonrpc: '2.0', id: 9, error: { code: -32603, message: 'x', data: { errorCode: NOT_AVAILABLE } } } });
    await send('audio.startInputMonitoring', {});
    await send('audio.stopInputMonitoring', {});
    expect(liveSoundSources()).toEqual([]);
  });

  it('a start the engine does not serve opens no source', async () => {
    const send = wired({ 'plugin.showEditor': notFound });
    await send('plugin.showEditor', { trackId: '5', pluginIndex: 0 });
    expect(liveSoundSources()).toEqual([]);
  });

  it('a transient stop failure (busy) still leaves the source live (the safe side)', async () => {
    const send = wired({ 'deck.stop': { jsonrpc: '2.0', id: 9, error: { code: -32603, message: 'busy', data: { errorCode: 'ENGINE_BUSY_PLUGIN_LOADING' } } } });
    await send('deck.play', { deckId: 'loop-a' });
    await send('deck.stop', { deckId: 'loop-a' });
    expect(liveSoundSources()).toEqual(['deck:loop-a']);
  });
});
