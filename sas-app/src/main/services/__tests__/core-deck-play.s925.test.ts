/**
 * @jest-environment node
 *
 * S-925 (c): Play on loop-a's active scene sends no `scene.activate` (core-deck-play.ts), so the core pushes no
 * `sceneActivated`; the scene-queue tracker must still name the scene that plays (the open document's), and a click
 * during the first loop is then queued, as the core queues it. The fake engine pushes the core's events into the app's
 * tracker in the order the core publishes them (session.rs `scene_activate`, control.rs `deck_verb`).
 */
import { describe, expect, it, beforeEach, jest } from '@jest/globals';
import { parseCoreSnapshot, type CoreDocument } from '../core-document';
import { coreDeckPlay, coreDeckSetActiveScene, type CoreDeckDeps, type CoreDeckEngine } from '../core-deck-play';
import { feedSceneQueueEvent, getSceneQueueTracker } from '../scene-queue-state';
import { snapshot, IDS } from './fixtures/core-s3-transcripts';

let mockDoc: CoreDocument | null = null;
jest.mock('../core-document-runtime', () => ({
  activeCoreDocument: (): unknown => (mockDoc ? { doc: mockDoc } : null),
}));

function doc(): CoreDocument {
  const r = parseCoreSnapshot(snapshot({ seq: 3 }), 0);
  if (!r.ok) throw new Error(r.why);
  return r.value;
}

const tracker = getSceneQueueTracker();
const push = (eventName: string, params: Record<string, unknown> = {}): void =>
  feedSceneQueueEvent(tracker, { eventName, params }, async () => 0, 50);

/** A fake core: records the wire and pushes the core's events; `scene.activate` moves the held document's session. */
function fakeCore(d: CoreDocument): { engine: CoreDeckEngine; calls: string[] } {
  const calls: string[] = [];
  const ok = { ok: true } as const;
  const engine: CoreDeckEngine = {
    activateScene: async (id) => {
      calls.push(`scene.activate ${id}`);
      push('sceneActivated', { sceneId: id });
      d.session.decks['loop-a'].activeSceneId = id; // the store's re-read
      return ok;
    },
    deckSetLoopBars: async (deck, b) => (calls.push(`deck.setLoopBars ${deck} ${b}`), ok),
    deckPlay: async (deck) => {
      calls.push(`deck.play ${deck}`);
      push('deckStateChanged', { deckId: deck, property: 'playing', value: true });
      return ok;
    },
    deckStop: async (deck) => (calls.push(`deck.stop ${deck}`), ok),
    deckStopAll: async () => (calls.push('deck.stopAll'), ok),
    transportPlay: async () => (calls.push('transport.play'), ok),
    transportStop: async () => (calls.push('transport.stop'), ok),
  };
  return { engine, calls };
}

function deps(engine: CoreDeckEngine, d: CoreDocument): CoreDeckDeps {
  return {
    engine: async () => engine,
    document: () => d,
    warn: () => undefined,
    deckB: { play: async () => ({ success: true, sceneId: null }), stop: async () => ({ success: true }) },
  };
}

beforeEach(() => {
  push('deckStateChanged', { deckId: 'loop-a', property: 'playing', value: false });
  mockDoc = null;
  push('projectLoaded');
});

describe('S-925 (c) Play on the active scene after a fresh open', () => {
  it('sends no scene.activate, and the tracker names the active scene as playing; a click in loop 1 is queued', async () => {
    const d = doc();
    expect(d.session.decks['loop-a'].activeSceneId).toBe(IDS.verse);
    mockDoc = d;
    push('projectLoaded'); // the app's synthetic one, after adopt
    const f = fakeCore(d);
    expect(await coreDeckPlay({ deckId: 'loop-a', contentId: IDS.verse }, deps(f.engine, d))).toMatchObject({ success: true, sceneId: IDS.verse });
    expect(f.calls).toEqual(['deck.play loop-a', 'transport.play']);
    expect(tracker.snapshot()).toMatchObject({ playing: true, activeSceneId: IDS.verse, playingSceneId: IDS.verse, queuedSceneId: null });

    push('deckBoundary', { deckId: 'loop-a', loopCount: 0, loopBars: 4, boundaryTime: 0, nextBoundaryTime: 0 });
    expect((await coreDeckSetActiveScene({ deckId: 'loop-a', contentId: IDS.chorus }, deps(f.engine, d))).success).toBe(true);
    expect(f.calls.slice(-1)).toEqual([`scene.activate ${IDS.chorus}`]);
    expect(tracker.snapshot()).toMatchObject({ playingSceneId: IDS.verse, queuedSceneId: IDS.chorus });
  });

  it('Play with the document already naming the clicked scene (nothing sent at the click either) names it as playing', async () => {
    const d = doc();
    d.session.decks['loop-a'].activeSceneId = IDS.chorus;
    mockDoc = d;
    push('projectLoaded');
    const f = fakeCore(d);
    expect((await coreDeckSetActiveScene({ deckId: 'loop-a', contentId: IDS.chorus }, deps(f.engine, d))).success).toBe(true);
    expect(await coreDeckPlay({ deckId: 'loop-a', contentId: IDS.chorus }, deps(f.engine, d))).toEqual({ success: true, sceneId: IDS.chorus });
    expect(f.calls).toEqual(['deck.play loop-a', 'transport.play']);
    expect(tracker.snapshot()).toMatchObject({ playing: true, playingSceneId: IDS.chorus, queuedSceneId: null });
  });

  it('Play on another scene: scene.activate first, its push names it before the deck starts', async () => {
    const d = doc();
    mockDoc = d;
    push('projectLoaded');
    const f = fakeCore(d);
    expect((await coreDeckPlay({ deckId: 'loop-a', contentId: IDS.chorus }, deps(f.engine, d))).success).toBe(true);
    expect(f.calls).toEqual([`scene.activate ${IDS.chorus}`, 'deck.play loop-a', 'transport.play']);
    expect(tracker.snapshot()).toMatchObject({ playing: true, playingSceneId: IDS.chorus, queuedSceneId: null });
  });
});

describe('Play from a page that has not heard of a tool\'s choice yet', () => {
  const playedAfter = async (between: (engine: CoreDeckEngine, d: CoreDocument) => Promise<unknown>, req: { contentId: string; fromPage?: boolean }): Promise<string> => {
    const d = doc();
    mockDoc = d;
    const { engine } = fakeCore(d);
    await coreDeckSetActiveScene({ deckId: 'loop-a', contentId: IDS.chorus, byTool: true }, deps(engine, d));
    await between(engine, d);
    expect(await coreDeckPlay({ deckId: 'loop-a', ...req }, deps(engine, d))).toMatchObject({ success: true });
    return d.session.decks['loop-a'].activeSceneId!;
  };
  const nothing = async (): Promise<void> => undefined;

  it('plays the scene the tool chose', async () => {
    expect(await playedAfter(nothing, { contentId: IDS.verse, fromPage: true })).toBe(IDS.chorus);
  });

  it('plays the scene a tool named with its own Play, when that came after the choice', async () => {
    expect(await playedAfter((engine, d) => coreDeckPlay({ deckId: 'loop-a', contentId: IDS.verse }, deps(engine, d)), { contentId: IDS.chorus, fromPage: true })).toBe(IDS.verse);
  });

  it('plays the scene that is asked for when a tool asks, when the page chose since, and when the page had time to follow', async () => {
    expect(await playedAfter(nothing, { contentId: IDS.verse })).toBe(IDS.verse);
    expect(await playedAfter((engine, d) => coreDeckSetActiveScene({ deckId: 'loop-a', contentId: IDS.verse }, deps(engine, d)), { contentId: IDS.verse, fromPage: true })).toBe(IDS.verse);
    const now = Date.now();
    const clock = jest.spyOn(Date, 'now');
    expect(await playedAfter(async () => { clock.mockReturnValue(now + 60_000); }, { contentId: IDS.verse, fromPage: true })).toBe(IDS.verse);
    // the computer's clock set back an hour: the tool's choice does not rule the page for that hour
    expect(await playedAfter(async () => { clock.mockReturnValue(now - 3_600_000); }, { contentId: IDS.verse, fromPage: true })).toBe(IDS.verse);
    clock.mockRestore();
  });
});
