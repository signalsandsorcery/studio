/**
 * @jest-environment node
 *
 * Trial 1 r3 (mgmt's isolated trial e2e): on a core project Play, Stop, Stop all and the deck's scene run on the
 * core's deck wire (C++'s shapes: scene.activate, deck.setLoopBars, deck.play, transport.play / deck.stop,
 * transport.stop). The IPC gate lets those channels through. S-642: loop-b plays and stops through deck B's player
 * (core-perf-deck.ts, faked here: its own suite is core-perf-deck.s642.test.ts).
 */
import { describe, expect, it, afterEach } from '@jest/globals';
import { parseCoreSnapshot, type CoreDocument } from '../core-document';
import {
  coreDeckPlay,
  coreDeckSetActiveScene,
  coreDeckStop,
  coreDeckStopAll,
  type CoreDeckDeps,
  type CoreDeckEngine,
} from '../core-deck-play';
import { coreIpcRefusal, shouldGateIpcChannel } from '../project-write-gate';
import { setCurrentCoreProject } from '../core-project-state';
import { coreState } from './fixtures/core-s4-fake-core';
import { snapshot, IDS } from './fixtures/core-s3-transcripts';

function doc(): CoreDocument {
  const r = parseCoreSnapshot(snapshot({ seq: 3 }), 0);
  if (!r.ok) throw new Error(r.why);
  return r.value;
}

function fake(over: Partial<CoreDeckEngine> = {}): { engine: CoreDeckEngine; calls: string[] } {
  const calls: string[] = [];
  const ok = { ok: true } as const;
  const engine: CoreDeckEngine = {
    activateScene: async (id) => (calls.push(`scene.activate ${id}`), ok),
    deckSetLoopBars: async (d, b) => (calls.push(`deck.setLoopBars ${d} ${b}`), ok),
    deckPlay: async (d) => (calls.push(`deck.play ${d}`), ok),
    deckStop: async (d) => (calls.push(`deck.stop ${d}`), ok),
    deckStopAll: async () => (calls.push('deck.stopAll'), ok),
    transportPlay: async () => (calls.push('transport.play'), ok),
    transportStop: async () => (calls.push('transport.stop'), ok),
    ...over,
  };
  return { engine, calls };
}

function deps(engine: CoreDeckEngine, d: CoreDocument | null = doc(), calls: string[] = []): CoreDeckDeps {
  return {
    engine: async () => engine,
    document: () => d,
    warn: () => undefined,
    deckB: {
      play: async (id) => (calls.push(`deckB.play ${id ?? ''}`), { success: true, sceneId: id ?? null }),
      stop: async () => (calls.push('deckB.stop'), { success: true }),
    },
  };
}

afterEach(() => setCurrentCoreProject(null));

describe('coreDeckPlay', () => {
  it('loop-a, the active scene: loop length, deck.play, transport.play (no scene.activate when it is already active)', async () => {
    const d = doc();
    const active = d.session.decks['loop-a'].activeSceneId;
    expect(active).toBe(IDS.verse);
    const f = fake();
    expect(await coreDeckPlay({ deckId: 'loop-a', contentId: IDS.verse }, deps(f.engine, d))).toEqual({ success: true, sceneId: IDS.verse });
    expect(f.calls).toEqual(['deck.play loop-a', 'transport.play']);
  });

  it('loop-a, another scene: scene.activate first, then its own length', async () => {
    const f = fake();
    expect((await coreDeckPlay({ deckId: 'loop-a', contentId: IDS.chorus }, deps(f.engine))).success).toBe(true);
    expect(f.calls).toEqual([`scene.activate ${IDS.chorus}`, 'deck.play loop-a', 'transport.play']);
  });

  it('no content: the deck plays its active scene', async () => {
    const f = fake();
    expect(await coreDeckPlay({ deckId: 'loop-a' }, deps(f.engine))).toEqual({ success: true, sceneId: IDS.verse });
  });

  it('a refused scene.activate (the core answers {success:false}) plays nothing', async () => {
    const f = fake({ activateScene: async () => ({ ok: true, data: { success: false } }) });
    expect((await coreDeckPlay({ deckId: 'loop-a', contentId: IDS.chorus }, deps(f.engine))).success).toBe(false);
    expect(f.calls).toEqual([]);
  });

  it('a refused transport undoes the deck start; an unknown scene is refused in words; no document', async () => {
    const f = fake({ transportPlay: async () => ({ ok: false, error: 'busy', errorCode: 'ENGINE_BUSY' }) });
    expect(await coreDeckPlay({ deckId: 'loop-a' }, deps(f.engine))).toMatchObject({ success: false, code: 'ENGINE_BUSY' });
    expect(f.calls.slice(-1)).toEqual(['deck.stop loop-a']);
    const g = fake();
    expect((await coreDeckPlay({ deckId: 'loop-a', contentId: '99999999-9999-4999-8999-999999999999' }, deps(g.engine))).error).toMatch(/not found/);
    expect((await coreDeckPlay({ deckId: 'loop-a' }, deps(g.engine, null))).code).toBe('PROJECT_NOT_LOADED');
    expect(g.calls).toEqual([]);
  });
});

describe('S-642: loop-b goes to deck B\'s player', () => {
  it('play: deck B plays the scene named (no deck.play, no transport.play: the core stops deck A itself)', async () => {
    const f = fake();
    expect(await coreDeckPlay({ deckId: 'loop-b', contentId: IDS.chorus }, deps(f.engine, doc(), f.calls))).toEqual({ success: true, sceneId: IDS.chorus });
    expect(f.calls).toEqual([`deckB.play ${IDS.chorus}`]);
  });

  it('a refused deck B play answers its words and code', async () => {
    const f = fake();
    const d = deps(f.engine);
    d.deckB.play = async () => ({ success: false, error: 'Deck B has nothing loaded yet.', code: 'nothing_loaded' });
    expect(await coreDeckPlay({ deckId: 'loop-b' }, d)).toEqual({ success: false, error: 'Deck B has nothing loaded yet.', code: 'nothing_loaded' });
  });

  it('stop: deck B resets (never deck.stop loop-b, which keeps the position: KI-41), then transport.stop', async () => {
    const f = fake();
    expect(await coreDeckStop('loop-b', deps(f.engine, doc(), f.calls))).toEqual({ success: true });
    expect(f.calls).toEqual(['deckB.stop', 'transport.stop']);
  });
});

describe('coreDeckStop / coreDeckStopAll / coreDeckSetActiveScene', () => {
  it('stop: deck.stop then transport.stop; stop all: deck.stopAll, deck B reset, then transport.stop', async () => {
    const f = fake();
    expect(await coreDeckStop('loop-a', deps(f.engine, doc(), f.calls))).toEqual({ success: true });
    expect(await coreDeckStopAll(deps(f.engine, doc(), f.calls))).toEqual({ success: true });
    expect(f.calls).toEqual(['deck.stop loop-a', 'transport.stop', 'deck.stopAll', 'deckB.stop', 'transport.stop']);
  });

  it('setActiveScene: loop-a activates and sizes the loop; loop-b sends nothing', async () => {
    const f = fake();
    expect(await coreDeckSetActiveScene({ deckId: 'loop-a', contentId: IDS.chorus }, deps(f.engine))).toMatchObject({ success: true, sceneId: IDS.chorus });
    expect(await coreDeckSetActiveScene({ deckId: 'loop-b', contentId: IDS.chorus }, deps(f.engine))).toMatchObject({ success: true });
    expect(f.calls).toEqual([`scene.activate ${IDS.chorus}`]);
  });
});

describe('the IPC write gate lets the deck channels through on a core project', () => {
  it('each is gated, and none is refused with a core project open', () => {
    setCurrentCoreProject(coreState());
    for (const ch of ['deck:play', 'deck:stop', 'deck:stopAll', 'deck:setActiveScene', 'deck:mute', 'deck:unmute', 'deck:setLoopBars']) {
      expect(shouldGateIpcChannel(ch)).toBe(true);
      expect(coreIpcRefusal(ch)).toBeNull();
    }
    // a read-only document still plays (the decks never write it)
    setCurrentCoreProject(coreState({ readOnly: true, mode: 'reader', readOnlyWhy: 'schemaNewer' }));
    expect(coreIpcRefusal('deck:play')).toBeNull();
    expect(coreIpcRefusal('scene:setBars')).toMatchObject({ errorCode: 'read_only_project' });
    // S-578: a loop length other than the scene's is a scene-length write: not read-only safe
    expect(coreIpcRefusal('deck:setLoopBars')).toMatchObject({ errorCode: 'read_only_project' });
  });
});
