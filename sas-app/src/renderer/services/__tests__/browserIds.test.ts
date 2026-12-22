import { describe, it, expect, jest } from '@jest/globals';
import { uniqueBrowserId } from '../browserIds';
import { createSceneInBrowser, duplicateScene, type StorageLike } from '../browserProjectPersistence';
import { BrowserPluginStateStore } from '../browserPluginState';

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
});
