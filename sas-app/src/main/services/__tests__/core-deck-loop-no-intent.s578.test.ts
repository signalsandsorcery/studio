/**
 * @jest-environment node
 *
 * S-578 (mgmt review of s578-18d7f5d1): on a core project Play wrote a `scene.setLength` intent (actor `app`) every
 * time: core-deck-play.ts sent `deck.setLoopBars` on each Play and deck:setActiveScene, and the core's
 * deck_set_loop_bars runs that intent (an undo step on top of the user's last edit), and `deck:setLoopBars` from the
 * renderer changed a populated scene's length past scene_set_bars' has_tracks refusal (clearing its chords).
 * Here the fake core answers `deck.setLoopBars` the way the core does (a scene.setLength intent), so:
 *   - Play twice writes no intent and leaves the undo history as it was;
 *   - deck:setLoopBars at the scene's own length sends nothing; another length on a scene with tracks is refused
 *     with words (has_tracks) and the chords survive; on an empty scene it is scene_set_bars' write.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null), listScenesInCurrentProject: jest.fn(() => []) },
}));

import { coreDeckPlay, coreDeckSetActiveScene, coreDeckSetLoopBars, defaultCoreDeckDeps, type CoreDeckDeps, type CoreDeckEngine } from '../core-deck-play';
import { FakeCore, installFakeCore, uninstallFakeCore } from './fixtures/core-s4-fake-core';
import { IDS } from './fixtures/core-s3-transcripts';
import { activeCoreDocument } from '../core-document-runtime';
import { findCoreScene } from '../core-document';
import { IntentLog } from '../intent-log';

let fake: FakeCore;
let loopBarsSent: Array<[string, number]> = [];

/** The core's deck wire over the fake: `deck.setLoopBars` runs a scene.setLength intent, as facade.rs does. */
function engine(): CoreDeckEngine {
  const ok = { ok: true } as const;
  return {
    activateScene: async () => ok,
    deckSetLoopBars: async (deckId, bars) => {
      loopBarsSent.push([deckId, bars]);
      const sceneId = activeCoreDocument()?.doc.session.decks['loop-a'].activeSceneId ?? IDS.verse;
      const r = await fake.coreIntentSubmit({ command: 'scene.setLength', params: { sceneId, lengthBars: bars }, actor: 'app' });
      return r.ok ? ok : { ok: false, error: r.error };
    },
    deckPlay: async () => ok,
    deckStop: async () => ok,
    deckStopAll: async () => ok,
    transportPlay: async () => ok,
    transportStop: async () => ok,
  };
}

function deps(): CoreDeckDeps {
  return { ...defaultCoreDeckDeps(), engine: async () => engine(), warn: () => undefined };
}

const submits = (): number => fake.submits().length;
const verse = () => {
  const d = activeCoreDocument()?.doc;
  return d ? findCoreScene(d.project, IDS.verse)?.scene : undefined;
};

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  IntentLog.resetForTests();
  loopBarsSent = [];
  fake = installFakeCore();
});

afterEach(() => {
  uninstallFakeCore();
  jest.restoreAllMocks();
});

describe('Play on a core project writes nothing', () => {
  it('Play twice (and a scene switch): no deck.setLoopBars, no intent, the undo history unchanged', async () => {
    await activeCoreDocument()?.store.resync();
    const before = submits();
    const undoBefore = activeCoreDocument()?.doc.undo;
    expect((await coreDeckPlay({ deckId: 'loop-a', contentId: IDS.verse }, deps())).success).toBe(true);
    expect((await coreDeckPlay({ deckId: 'loop-a', contentId: IDS.verse }, deps())).success).toBe(true);
    expect((await coreDeckSetActiveScene({ deckId: 'loop-a', contentId: IDS.chorus }, deps())).success).toBe(true);
    expect(loopBarsSent).toEqual([]);
    expect(submits()).toBe(before);
    await activeCoreDocument()?.store.resync();
    expect(activeCoreDocument()?.doc.undo).toEqual(undoBefore);
  });
});

describe('deck:setLoopBars on a core project', () => {
  it("the scene's own length is a no-op: nothing sent, no intent", async () => {
    const before = submits();
    expect(await coreDeckSetLoopBars({ deckId: 'loop-a', bars: 4 }, deps())).toEqual({ success: true, sceneId: IDS.verse });
    expect(await coreDeckSetLoopBars({ deckId: 'loop-b', bars: 8 }, deps())).toEqual({ success: true });
    expect(loopBarsSent).toEqual([]);
    expect(submits()).toBe(before);
  });

  it('another length on a scene with tracks is refused with words (has_tracks); its length and chords survive', async () => {
    const chords = JSON.stringify(verse()?.chords);
    const before = submits();
    const r = await coreDeckSetLoopBars({ deckId: 'loop-a', bars: 8 }, deps());
    expect(r).toMatchObject({ success: false, reason: 'has_tracks' });
    expect(r.error).toMatch(/already has tracks/);
    expect(submits()).toBe(before);
    expect(loopBarsSent).toEqual([]);
    expect(verse()?.lengthBars).toBe(4);
    expect(JSON.stringify(verse()?.chords)).toBe(chords);
  });

  it('another length on an empty scene is scene_set_bars\' own write (one scene.setLength)', async () => {
    const calls: Array<[string, number]> = [];
    const r = await coreDeckSetLoopBars({ deckId: 'loop-a', bars: 8 }, deps(), async (sceneId, bars) => {
      calls.push([sceneId, bars]);
      return { success: true };
    });
    expect(r.success).toBe(true);
    expect(calls).toEqual([[IDS.verse, 8]]);
    expect(loopBarsSent).toEqual([]);
  });
});
