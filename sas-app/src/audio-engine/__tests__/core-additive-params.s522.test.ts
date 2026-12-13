/**
 * S-522: the additive core params (`arrangementId` on arrangement.play / setLoopRange, `register` on
 * scene.renderOnly) are sent only when given: a legacy call's request is byte-identical to before.
 */
import { describe, it, expect } from '@jest/globals';
import { EngineClient } from '../engine-client';

function recording(): { eng: EngineClient; rpcs: Array<{ method: string; params: unknown }> } {
  const eng = new EngineClient();
  const rpcs: Array<{ method: string; params: unknown }> = [];
  (eng as unknown as { sendRequest: (m: string, p: unknown) => Promise<unknown> }).sendRequest = async (method, params) => {
    rpcs.push({ method, params: JSON.parse(JSON.stringify(params)) });
    return { jsonrpc: '2.0', id: 1, result: { success: true, outputPath: '/x.wav' } };
  };
  return { eng, rpcs };
}

describe('S-522 additive params', () => {
  it('legacy calls are unchanged', async () => {
    const { eng, rpcs } = recording();
    await eng.arrangementPlay();
    await eng.arrangementPlay({ fromSeconds: 2 });
    await eng.arrangementSetLoopRange({ startFrame: 0, endFrame: 10 });
    await eng.arrangementSetLoopRange({ clear: true });
    await eng.sceneRenderOnly('s1', { trackIds: ['t1'] });
    await eng.sceneRenderOnly('s1');
    expect(rpcs).toEqual([
      { method: 'arrangement.play', params: {} },
      { method: 'arrangement.play', params: { fromSeconds: 2 } },
      { method: 'arrangement.setLoopRange', params: { startFrame: 0, endFrame: 10 } },
      { method: 'arrangement.setLoopRange', params: { clear: true } },
      { method: 'scene.renderOnly', params: { sceneId: 's1', options: { trackIds: ['t1'] } } },
      { method: 'scene.renderOnly', params: { sceneId: 's1' } },
    ]);
  });

  it('core calls add exactly the named param', async () => {
    const { eng, rpcs } = recording();
    await eng.arrangementPlay({ arrangementId: 'A' });
    await eng.arrangementSetLoopRange({ clear: true }, 'A');
    await eng.sceneRenderOnly('s1', { trackIds: ['t1'] }, { kind: 'stem', sceneId: 's1', trackId: 't1', recipe: 'r' });
    expect(rpcs).toEqual([
      { method: 'arrangement.play', params: { arrangementId: 'A' } },
      { method: 'arrangement.setLoopRange', params: { clear: true, arrangementId: 'A' } },
      { method: 'scene.renderOnly', params: { sceneId: 's1', options: { trackIds: ['t1'] }, register: { kind: 'stem', sceneId: 's1', trackId: 't1', recipe: 'r' } } },
    ]);
  });
});
