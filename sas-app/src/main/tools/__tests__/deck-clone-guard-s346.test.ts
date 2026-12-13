/**
 * S-346 F1: deleteDeckClone — the one way the app deletes a deck clone. `deck.deleteClone` deletes ANY folder by id
 * (DeckManager::deleteClonedScene has no clone check), so the app deletes only an id `deck.cloneScene` handed back to
 * it, and only while the engine still names that folder as a clone (`perf_…`).
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';

let folders: Array<{ id: string; name: string }> = [];
const engine = {
  getSceneInfo: jest.fn(async (id: string) => {
    const f = folders.find((x) => x.id === id);
    return f ? { ok: true, data: { ...f } } : { ok: false, error: `Scene not found: ${id}` };
  }),
  deleteClonedScene: jest.fn(async (id: string) => {
    folders = folders.filter((f) => f.id !== id);
    return { ok: true };
  }),
};

// deck-load-service's module graph, kept off the real app services.
jest.mock('../../services/playback-rule-engine', () => ({
  getPlaybackRuleEngine: () => ({}),
}));
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: () => null },
}));
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: () => Promise.reject(new Error('no engine in this test')),
}));
jest.mock('../../services/engine-sample-rate', () => ({
  getEngineSampleRate: async () => 48000,
  getCachedEngineSampleRate: () => 48000,
}));
jest.mock('../../ipc-handlers/track-id-cache', () => ({
  registerTrackIdMappingIfNeeded: () => undefined,
}));

import { _resetDeckClonesForTests, deleteDeckClone, rememberDeckClone } from '../../services/deck-load-service';

describe('S-346 F1: deleteDeckClone deletes only a clone this app made, still named as one', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    _resetDeckClonesForTests();
    folders = [
      { id: '1035', name: 'scene-uuid-a' },
      { id: '2001', name: 'perf_scene-uuid-a' },
    ];
  });

  it('refuses an id the app never got back from deck.cloneScene — even a real clone', async () => {
    await expect(deleteDeckClone(engine, '1035', 'test')).resolves.toBe(false);
    await expect(deleteDeckClone(engine, '2001', 'test')).resolves.toBe(false);
    expect(engine.deleteClonedScene).not.toHaveBeenCalled();
  });

  it('refuses a remembered id that now names a real scene (an id reused after a reload)', async () => {
    rememberDeckClone('1035');
    await expect(deleteDeckClone(engine, '1035', 'test')).resolves.toBe(false);
    expect(engine.deleteClonedScene).not.toHaveBeenCalled();
    expect(folders.map((f) => f.id)).toEqual(['1035', '2001']);
  });

  it('deletes a remembered clone once, then forgets it', async () => {
    rememberDeckClone('2001');
    await expect(deleteDeckClone(engine, '2001', 'test')).resolves.toBe(true);
    expect(engine.deleteClonedScene).toHaveBeenCalledWith('2001');
    await expect(deleteDeckClone(engine, '2001', 'test')).resolves.toBe(false);
    expect(engine.deleteClonedScene).toHaveBeenCalledTimes(1);
  });

  it('does nothing for an empty record', async () => {
    await expect(deleteDeckClone(engine, null, 'test')).resolves.toBe(false);
    await expect(deleteDeckClone(engine, undefined, 'test')).resolves.toBe(false);
    expect(engine.getSceneInfo).not.toHaveBeenCalled();
  });
});
