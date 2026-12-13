/**
 * S-516 (core l2-package 7a2b00e, R2-S2): a clone an arrangement uses is kept by the engine core as a user scene, and
 * its `deck.deleteClone` is refused `CLONE_CONVERTED`. The app drops its clone record, never retries, and says what
 * became of it (the deckClonesConverted notice's words). C++ never answers the code: its path is unchanged.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

let folders: Array<{ id: string; name: string }> = [];
let refuseConverted = false;
const engine = {
  getSceneInfo: jest.fn(async (id: string) => {
    const f = folders.find((x) => x.id === id);
    return f ? { ok: true, data: { ...f } } : { ok: false, error: `Scene not found: ${id}` };
  }),
  deleteClonedScene: jest.fn(async (id: string): Promise<{ ok: boolean; error?: string; errorCode?: string }> => {
    if (refuseConverted) {
      // The core converted it between the app's name check and the delete (a clone retired under an arrangement).
      const f = folders.find((x) => x.id === id);
      if (f) f.name = 'Verse (deck)';
      return { ok: false, errorCode: 'CLONE_CONVERTED', error: `CLONE_CONVERTED: scene ${id} is no longer a deck clone` };
    }
    folders = folders.filter((f) => f.id !== id);
    return { ok: true };
  }),
};

// deck-load-service's module graph, kept off the real app services (as deck-clone-guard-s346.test.ts).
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

import {
  _resetDeckClonesForTests,
  _setCloneConvertedNotifierForTests,
  CLONE_CONVERTED,
  deleteDeckClone,
  rememberDeckClone,
} from '../../services/deck-load-service';
import { noticeBanner } from '../../services/core-project-notices';

describe('S-516: deck.deleteClone refused CLONE_CONVERTED', () => {
  let told: Array<{ kind: string; sceneIds: string[]; names?: string[] }>;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    _resetDeckClonesForTests();
    told = [];
    _setCloneConvertedNotifierForTests((n) => told.push(n));
    refuseConverted = true;
    folders = [
      { id: 'src-1', name: 'Verse' },
      { id: 'clone-1', name: 'perf_Verse' },
    ];
  });

  afterEach(() => {
    _setCloneConvertedNotifierForTests(null);
    jest.restoreAllMocks();
  });

  it('drops the clone record, never retries, and names the scene it was kept as', async () => {
    rememberDeckClone('clone-1');
    await expect(deleteDeckClone(engine, 'clone-1', 'test')).resolves.toBe(false);
    expect(engine.deleteClonedScene).toHaveBeenCalledTimes(1);
    expect(told).toEqual([{ kind: 'deckClonesConverted', sceneIds: ['clone-1'], names: ['Verse (deck)'] }]);
    expect(noticeBanner(told[0])?.message).toBe('"Verse (deck)" was kept as a scene because an arrangement uses it.');
    // The record is gone: a later unload of the same id deletes nothing and asks the engine nothing.
    refuseConverted = false;
    engine.getSceneInfo.mockClear();
    await expect(deleteDeckClone(engine, 'clone-1', 'test')).resolves.toBe(false);
    expect(engine.deleteClonedScene).toHaveBeenCalledTimes(1);
    expect(engine.getSceneInfo).not.toHaveBeenCalled();
    expect(folders.map((f) => f.id)).toEqual(['src-1', 'clone-1']);
  });

  it('the scene cannot be read after the refusal: the notice still goes, unnamed', async () => {
    rememberDeckClone('clone-1');
    engine.getSceneInfo.mockImplementationOnce(async () => ({ ok: true, data: { id: 'clone-1', name: 'perf_Verse' } }));
    engine.getSceneInfo.mockImplementationOnce(async () => {
      throw new Error('link down');
    });
    await expect(deleteDeckClone(engine, 'clone-1', 'test')).resolves.toBe(false);
    expect(told).toEqual([{ kind: 'deckClonesConverted', sceneIds: ['clone-1'] }]);
    expect(noticeBanner(told[0])?.message).toBe('A performance-deck copy was kept as a scene because an arrangement uses it.');
  });

  it('any other refusal keeps the record (as before) and tells nothing', async () => {
    refuseConverted = false;
    engine.deleteClonedScene.mockImplementationOnce(async () => ({ ok: false, error: 'busy', errorCode: 'ENGINE_BUSY' }));
    rememberDeckClone('clone-1');
    await expect(deleteDeckClone(engine, 'clone-1', 'test')).resolves.toBe(false);
    expect(told).toEqual([]);
    await expect(deleteDeckClone(engine, 'clone-1', 'test')).resolves.toBe(true);
    expect(engine.deleteClonedScene).toHaveBeenCalledTimes(2);
  });

  it('the code is the core\'s', () => {
    expect(CLONE_CONVERTED).toBe('CLONE_CONVERTED');
  });
});
