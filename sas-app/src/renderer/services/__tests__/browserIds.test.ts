import { describe, it, expect, jest } from '@jest/globals';
import { webcrypto } from 'node:crypto';
import { newBrowserEntityId, uniqueBrowserId, type RandomSource } from '../browserIds';
import { createSceneInBrowser, duplicateScene, type StorageLike } from '../browserProjectPersistence';
import { BrowserPluginStateStore } from '../browserPluginState';
import { loadBrowserShim } from './loadBrowserShim';

/** A version 4 UUID: 36 bytes of lower-case hex and single hyphens, the shape Desktop gives a scene or a track. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SYNTH = '@signalsandsorcery/synth-generator';

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, v); },
    removeItem: (k: string) => { map.delete(k); },
  };
}

// A store counts from 1 again on every page load, so the clock and the counter alone repeat:
// two tabs, or two stores made in one millisecond, issued the same id.
describe('ids issued by the browser host', () => {
  const sameMillisecond = <T>(run: () => T): T => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_797_956_000_000);
    try { return run(); } finally { now.mockRestore(); }
  };

  it('keeps the stem readable and never repeats', () => {
    expect(uniqueBrowserId('trk-1797956000000-1')).toMatch(/^trk-1797956000000-1-[0-9a-z]{8}$/);
    expect(new Set(Array.from({ length: 500 }, () => uniqueBrowserId('x'))).size).toBe(500);
  });

  it('two stores in the same millisecond issue different track ids', () => {
    const ids = sameMillisecond(() => [new BrowserPluginStateStore(), new BrowserPluginStateStore()]
      .map(store => store.addTrack('@signalsandsorcery/drum-generator', { name: 'Kick' }, 'scene-a').id));
    expect(new Set(ids).size).toBe(2);
  });

  it('two projects in the same millisecond issue different scene and copy ids', () => {
    const ids = sameMillisecond(() => [createMemoryStorage(), createMemoryStorage()].flatMap(storage => {
      const scene = createSceneInBrowser('browser-default', 'Drop', '#3B82F6', storage).sceneId;
      if (!scene) throw Error('Expected a scene');
      return [scene, duplicateScene('browser-default', scene, undefined, storage).sceneId];
    }));
    expect(ids.every(id => typeof id === 'string' && id.length > 0)).toBe(true);
    expect(new Set(ids).size).toBe(4);
  });

  it('a new scene or track id is a random UUID whatever the host offers, and never repeats', () => {
    const fill = (byte: () => number) => <T extends ArrayBufferView | null>(bytes: T): T => {
      const view = bytes as unknown as Uint8Array;
      for (let i = 0; i < view.length; i += 1) view[i] = byte();
      return bytes;
    };
    const sources: [string, RandomSource | undefined][] = [
      ['the host', undefined],
      ['randomUUID', { randomUUID: () => webcrypto.randomUUID() }],
      ['getRandomValues only', { getRandomValues: fill(() => Math.floor(Math.random() * 256)) }],
      ['no crypto at all', {}],
    ];
    for (const [name, source] of sources) {
      const ids = Array.from({ length: 500 }, () => (source ? newBrowserEntityId(source) : newBrowserEntityId()));
      expect([name, ids.filter(id => !UUID.test(id) || id.length !== 36)]).toEqual([name, []]);
      expect([name, new Set(ids).size]).toEqual([name, 500]);
    }
    // The version and variant bits are set over whatever the source gave, and nothing else is changed.
    expect(newBrowserEntityId({ getRandomValues: fill(() => 0xff) })).toBe('ffffffff-ffff-4fff-bfff-ffffffffffff');
    expect(newBrowserEntityId({ getRandomValues: fill(() => 0x00) })).toBe('00000000-0000-4000-8000-000000000000');
    // randomUUID is preferred when the host has it.
    expect(newBrowserEntityId({ randomUUID: () => '11111111-1111-4111-8111-111111111111', getRandomValues: fill(() => 0) }))
      .toBe('11111111-1111-4111-8111-111111111111');
  });

  it('a copy of a copy of a copy has an id of the same length and shape as a created scene', () => {
    const storage = createMemoryStorage();
    const created = createSceneInBrowser('browser-default', 'Drop', '#3B82F6', storage).sceneId;
    if (!created) throw Error('Expected a scene');
    const ids = [created];
    for (let copy = 0; copy < 3; copy += 1) {
      const next = duplicateScene('browser-default', ids[ids.length - 1], undefined, storage).sceneId;
      if (!next) throw Error('Expected a copy');
      ids.push(next);
    }
    expect(ids.filter(id => !UUID.test(id) || id.length !== 36)).toEqual([]);
    expect(new Set(ids).size).toBe(4);
    // No id is made from another id.
    expect(ids.filter((id, index) => ids.some((other, at) => at !== index && id.includes(other)))).toEqual([]);
  });

  it('a created track and the tracks of a copied scene get the same shape of id', () => {
    localStorage.clear();
    const store = new BrowserPluginStateStore();
    const made = store.addTrack(SYNTH, { name: 'Lead' }, 'scene-a').id;
    const copies = store.cloneSceneTracks('scene-a', 'scene-b').map(track => track.id);
    expect(copies).toHaveLength(1);
    expect([made, ...copies].filter(id => !UUID.test(id))).toEqual([]);
    expect(copies[0]).not.toBe(made);
  });

  it('two page loads at the same instant cannot issue the same scene, copy or track id', () => {
    localStorage.clear();
    const load = (): string[] => {
      const storage = createMemoryStorage();
      const store = new BrowserPluginStateStore();
      return Array.from({ length: 50 }, () => {
        const scene = createSceneInBrowser('browser-default', 'Drop', undefined, storage).sceneId;
        if (!scene) throw Error('Expected a scene');
        const copy = duplicateScene('browser-default', scene, undefined, storage).sceneId;
        if (!copy) throw Error('Expected a copy');
        return [scene, copy, store.addTrack(SYNTH, { name: 'Lead' }, scene).id];
      }).flat();
    };
    const ids = sameMillisecond(() => [...load(), ...load()]);
    expect(ids).toHaveLength(300);
    expect(new Set(ids).size).toBe(300);
  });

  it('the page API uses no id from the caller when it creates or copies', async () => {
    type Loose = (...args: unknown[]) => Promise<{ success: boolean; id?: string; sceneId?: string }>;
    const api = loadBrowserShim<{
      projectBinding: {
        getCurrentProject(): Promise<{ project: { id: string; scenes: { id: string }[] } }>;
        createScene: Loose;
        duplicateScene: Loose;
      };
      pluginHost: { invoke(pluginId: string, method: string, args: unknown[]): Promise<unknown> };
    }>();
    const projectId = (await api.projectBinding.getCurrentProject()).project.id;
    const scene = await api.projectBinding.createScene('Verse', '#10B981', 'my-scene');
    expect(scene.success).toBe(true);
    expect(scene.id).toMatch(UUID);
    const copy = await api.projectBinding.duplicateScene(projectId, scene.id, 'my-copy');
    expect(copy.success).toBe(true);
    expect(copy.sceneId).toMatch(UUID);
    expect(copy.sceneId).not.toBe(scene.id);
    const stored = (await api.projectBinding.getCurrentProject()).project.scenes.map(each => each.id);
    expect(stored).toEqual(expect.arrayContaining([scene.id, copy.sceneId]));
    expect(stored.filter(id => id === 'my-scene' || id === 'my-copy')).toEqual([]);

    for (const method of ['createTrack', 'addTrack']) {
      const track = await api.pluginHost.invoke(SYNTH, method, [{ name: 'Lead', role: 'lead', id: 'my-track', dbId: 'my-db' }]);
      expect(track).toMatchObject({ id: expect.stringMatching(UUID), name: 'Lead' });
      expect([method, (track as { dbId: string }).dbId]).toEqual([method, (track as { id: string }).id]);
    }
  });
});
