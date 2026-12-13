/**
 * S-643 (mgmt's build red team, app item 1): `coreRenderCacheCall` forwards only the five render-cache methods and the
 * D27 cache reads and writes, and `entity.putData` only as a `persist: "cache"` write. Anything else is refused BEFORE
 * a request is sent (a truth write keeps core-entity-data.ts's one ordered path per key).
 */
import { describe, it, expect } from '@jest/globals';
import { EngineClient } from '../engine-client';
import { CORE_RENDER_CACHE_WIRE_METHODS } from '../engine-mixins/scene-project-midi';

function recording(): { eng: EngineClient; rpcs: Array<{ method: string; params: unknown }> } {
  const eng = new EngineClient();
  const rpcs: Array<{ method: string; params: unknown }> = [];
  (eng as unknown as { sendRequest: (m: string, p: unknown) => Promise<unknown> }).sendRequest = async (method, params) => {
    rpcs.push({ method, params: JSON.parse(JSON.stringify(params)) });
    return { jsonrpc: '2.0', id: 1, result: { ok: true } };
  };
  return { eng, rpcs };
}

describe('S-643 coreRenderCacheCall allow-list', () => {
  it('names exactly the five methods and the two cache calls', () => {
    expect([...CORE_RENDER_CACHE_WIRE_METHODS].sort()).toEqual(
      ['entity.getCache', 'entity.putData', 'render.cleanupStale', 'render.list', 'render.markStale', 'render.setMastering', 'scene.renderBasis'].sort()
    );
  });

  it('refuses a method not on the list, and a truth entity.putData, before anything is sent', async () => {
    const { eng, rpcs } = recording();
    for (const method of ['intent.submit', 'entity.setData', 'project.close', 'journal.put', 'render.setMasteringX']) {
      const r = await eng.coreRenderCacheCall(method, {});
      expect([method, r.ok, r.ok ? null : r.errorCode]).toEqual([method, false, 'INVALID_PARAMS']);
    }
    for (const persist of [undefined, 'truth', 'CACHE']) {
      const r = await eng.coreRenderCacheCall('entity.putData', { target: { kind: 'scene', id: 's' }, key: 'app/measurement:lufs-1', value: {}, ...(persist ? { persist } : {}) });
      expect([persist, r.ok, r.ok ? null : r.errorCode]).toEqual([persist, false, 'INVALID_PARAMS']);
    }
    expect(rpcs).toEqual([]);
  });

  it('forwards the listed methods, a cache write included, as sent', async () => {
    const { eng, rpcs } = recording();
    await eng.coreRenderCacheCall('render.list', { sceneId: 's' });
    await eng.coreRenderCacheCall('entity.putData', { target: { kind: 'scene', id: 's' }, key: 'app/measurement:lufs-1', value: {}, persist: 'cache' });
    expect(rpcs.map((r) => r.method)).toEqual(['render.list', 'entity.putData']);
    expect(rpcs[1].params).toMatchObject({ persist: 'cache' });
  });
});
