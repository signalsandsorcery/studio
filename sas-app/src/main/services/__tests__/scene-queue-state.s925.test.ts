/**
 * S-925 (6.0.0 blocker): the scene-queue tracker after a fresh open.
 *
 * Steve, on the installed 6.0.0 DMG: "When I opened the app I clicked the scene "half tim" and it only played back some
 * of the tracks. ... then I clicked another scene and I didn't see the queuing UI happen, then after if finshed the first
 * the first loop playthrough all the queuing and plaback started working perfectly." And: "no, the scene "Bro Step" was
 * selected at the point of stopping".
 *
 * The core facts these tests feed (Mac A's lab, core e57c3a1a as shipped): the core pushes `sceneActivated` 1-2 ms after
 * every `scene.activate` and nothing else until the loop boundary (no queued / playing signal); at an open it pushes no
 * `sceneActivated` for the saved scene (the session's `decks['loop-a'].activeSceneId`); Play on the active scene sends no
 * `scene.activate` (core-deck-play.ts); a click on a stopped deck sends only `scene.activate` (with a possible duplicate
 * 150 ms later from DeckContext's debounce); the deck's `loopBars` is not trusted after a mixed-length hand-over, so the
 * hand-over here is judged by `loopCount` only.
 *
 * Every test drives the app's own tracker (getSceneQueueTracker) through the engine-event feed, with the open document
 * faked under core-document-runtime: the document's active scene is what the core store holds (it re-reads after each
 * `sceneActivated`, asynchronously; `storeReads` below models that re-read).
 */

import { feedSceneQueueEvent, getSceneQueueTracker, type SceneQueueSnapshot } from '../scene-queue-state';

const LENGTHS: Record<string, number> = { brostep: 16, halftime: 8, fminor: 16 };

/** The open document's loop-a active scene (null: no core document). */
let mockDocActive: string | null = null;
let mockDocOpen = true;

jest.mock('../core-document-runtime', () => ({
  activeCoreDocument: (): unknown =>
    mockDocOpen
      ? { doc: { project: { tempo: 120 }, session: { decks: { 'loop-a': { activeSceneId: mockDocActive, muted: false }, 'loop-b': { activeSceneId: null, muted: false } } } } }
      : null,
}));
jest.mock('../core-document', () => ({
  findCoreScene: (_project: unknown, id: string): unknown =>
    LENGTHS[id] ? { deckId: 'loop-a', scene: { id, lengthBars: LENGTHS[id], meter: { num: 4, den: 4 } } } : null,
}));

const tracker = getSceneQueueTracker();

/** One engine push into the app's tracker; the phase read answers `phaseLoops` (the loops completed at the request). */
function push(eventName: string, params: Record<string, unknown> = {}, phaseLoops: number | null = 0): void {
  feedSceneQueueEvent(tracker, { eventName, params }, async () => phaseLoops, 50);
}

/** The core store's re-read after a `sceneActivated` (the document then names the scene). */
function storeReads(sceneId: string): void {
  mockDocActive = sceneId;
}

const open = (saved: string | null): void => {
  mockDocOpen = true;
  mockDocActive = saved;
  push('projectLoaded');
};
const play = (): void => push('deckStateChanged', { deckId: 'loop-a', property: 'playing', value: true });
const stop = (): void => push('deckStateChanged', { deckId: 'loop-a', property: 'playing', value: false });
const boundary = (loopCount: number, loopBars: number): void =>
  push('deckBoundary', { deckId: 'loop-a', loopCount, loopBars, boundaryTime: 0, nextBoundaryTime: 0 });
/** A scene click as the core answers it: the push, then (later) the store's re-read. */
function click(sceneId: string, phaseLoops: number | null = 0): void {
  push('sceneActivated', { sceneId }, phaseLoops);
  storeReads(sceneId);
}
/** Let the phase reads answer. */
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

const view = (): Pick<SceneQueueSnapshot, 'playing' | 'activeSceneId' | 'playingSceneId' | 'queuedSceneId'> => {
  const s = tracker.snapshot();
  return { playing: s.playing, activeSceneId: s.activeSceneId, playingSceneId: s.playingSceneId, queuedSceneId: s.queuedSceneId };
};

beforeEach(() => {
  stop();
  mockDocOpen = true;
  mockDocActive = null;
  push('projectLoaded');
});

describe('S-925 (a)/(b): a fresh open seeds the tracker from the document', () => {
  it('(a) open with saved A, Play with no sceneActivated: A plays', () => {
    open('brostep');
    expect(view()).toEqual({ playing: false, activeSceneId: 'brostep', playingSceneId: null, queuedSceneId: null });
    play();
    expect(view()).toEqual({ playing: true, activeSceneId: 'brostep', playingSceneId: 'brostep', queuedSceneId: null });
    expect(tracker.snapshot().playingSceneBars).toBe(16);
  });

  it('(b) then a click on B is queued (A keeps playing); the loop-a boundary of loop 0 adopts B', async () => {
    open('brostep');
    expect(view().activeSceneId).toBe('brostep');
    play();
    const r = tracker.sceneActivated('halftime');
    expect(r.timing).toBe('queued');
    storeReads('halftime');
    expect(view()).toEqual({ playing: true, activeSceneId: 'halftime', playingSceneId: 'brostep', queuedSceneId: 'halftime' });
    expect(tracker.snapshot()).toMatchObject({ playingSceneBars: 16, queuedSceneBars: 8 });
    tracker.notePhaseAtRequest(Number.MAX_SAFE_INTEGER, null); // an unrelated (stale) read changes nothing
    tracker.notePhaseAtRequest(r.requestSeq as number, 0); // the deck had completed no loop at the click
    await settle();
    boundary(0, 16);
    expect(view()).toEqual({ playing: true, activeSceneId: 'halftime', playingSceneId: 'halftime', queuedSceneId: null });
  });

  it('the seed is the document at the push: the synthetic projectLoaded (after adopt) corrects the core\'s earlier one', () => {
    mockDocActive = 'fminor'; // the previous document, still held at the core's own projectLoaded
    push('projectLoaded');
    expect(view().activeSceneId).toBe('fminor');
    open('brostep'); // the app's synthetic projectLoaded, after the new document is adopted
    expect(view().activeSceneId).toBe('brostep');
    play();
    expect(view().playingSceneId).toBe('brostep');
  });

  it('Play with no scene known (the document was adopted without a projectLoaded: a quiet in-place retry) plays the document\'s', () => {
    mockDocOpen = false;
    push('projectLoaded'); // the core's own, before the store holds the document
    expect(view().activeSceneId).toBeNull();
    mockDocOpen = true;
    mockDocActive = 'brostep'; // adopted quietly (core-project-session.ts: no emitProjectLoaded when how.quiet)
    play();
    expect(view()).toEqual({ playing: true, activeSceneId: null, playingSceneId: 'brostep', queuedSceneId: null });
  });

  it('no core document (a legacy project): nothing is seeded, as before', () => {
    mockDocOpen = false;
    push('projectLoaded');
    expect(view()).toEqual({ playing: false, activeSceneId: null, playingSceneId: null, queuedSceneId: null });
  });
});

describe('S-925 update 2 (f): open (saved A), Play, click B during loop 1', () => {
  it('B is queued, A plays; the boundary that ends the loop playing at the click adopts B (by loopCount, never loopBars)', async () => {
    open('brostep');
    play();
    boundary(0, 16); // loop 0 done: loop 1 plays
    click('halftime', 1);
    await settle();
    expect(view()).toEqual({ playing: true, activeSceneId: 'halftime', playingSceneId: 'brostep', queuedSceneId: 'halftime' });
    boundary(1, 16);
    expect(view()).toEqual({ playing: true, activeSceneId: 'halftime', playingSceneId: 'halftime', queuedSceneId: null });
    // The core's loopBars after a mixed-length hand-over (16 for this 8-bar scene, S-922) is only reported, never acted on.
    boundary(2, 16);
    expect(view().playingSceneId).toBe('halftime');
    expect(tracker.snapshot().loopBarsCheck).toMatchObject({ sceneId: 'halftime', sceneBars: 8, deckLoopBars: 16, match: false });
  });

  it('the playing scene clicked again while B is queued cancels the queue (the audio never leaves A)', async () => {
    open('brostep');
    play();
    click('halftime');
    expect(view()).toMatchObject({ playingSceneId: 'brostep', queuedSceneId: 'halftime' });
    click('brostep');
    await settle();
    expect(view()).toEqual({ playing: true, activeSceneId: 'brostep', playingSceneId: 'brostep', queuedSceneId: null });
    boundary(0, 16);
    expect(view().playingSceneId).toBe('brostep');
  });

  it('a second target while queued replaces the first; the document (already re-read to the first) is not taken as playing', async () => {
    open('brostep');
    play();
    click('halftime');
    click('fminor');
    await settle();
    expect(view()).toEqual({ playing: true, activeSceneId: 'fminor', playingSceneId: 'brostep', queuedSceneId: 'fminor' });
    boundary(0, 16);
    expect(view().playingSceneId).toBe('fminor');
  });
});

describe('S-925: the target is never the playing scene while the deck plays', () => {
  it('nothing known to play and the document already re-read to the target: still queued, not playing', async () => {
    open(null);
    play();
    storeReads('fminor'); // the store's re-read landed before the tracker's push was handled
    push('sceneActivated', { sceneId: 'fminor' });
    await settle();
    expect(view()).toEqual({ playing: true, activeSceneId: 'fminor', playingSceneId: null, queuedSceneId: 'fminor' });
  });
});

describe('S-925 update 1 (e): Steve\'s sequence, open (saved Bro Step), click half tim stopped, Play, click f minor in loop 1', () => {
  it('with the click\'s sceneActivated (and its +150 ms duplicate) seen: half tim plays, f minor is queued', async () => {
    open('brostep');
    click('halftime'); // stopped: the switch is immediate (the core recompiles on the session change)
    click('halftime'); // DeckContext's debounced duplicate, still stopped
    expect(view()).toEqual({ playing: false, activeSceneId: 'halftime', playingSceneId: null, queuedSceneId: null });
    play();
    expect(view()).toMatchObject({ playingSceneId: 'halftime' });
    boundary(0, 8); // loop 0 (8 bars) done: loop 1 plays
    click('fminor', 1);
    await settle();
    expect(view()).toEqual({ playing: true, activeSceneId: 'fminor', playingSceneId: 'halftime', queuedSceneId: 'fminor' });
    boundary(1, 8);
    expect(view()).toMatchObject({ playingSceneId: 'fminor', queuedSceneId: null });
  });

  it('the click sent nothing (the document already named half tim: core-deck-play "nothing sent"): Play plays half tim, f minor is queued', async () => {
    open('halftime'); // the session the core restored names half tim (the UI shows it selected)
    // The click on half tim: coreDeckSetActiveScene sees it is loop-a's active scene and sends no scene.activate.
    play();
    expect(view()).toMatchObject({ playing: true, playingSceneId: 'halftime' });
    boundary(0, 8);
    click('fminor', 1);
    await settle();
    expect(view()).toEqual({ playing: true, activeSceneId: 'fminor', playingSceneId: 'halftime', queuedSceneId: 'fminor' });
  });

  it('a reset after the click (a projectLoaded between the click and Play) still plays the document\'s scene', async () => {
    open('brostep');
    click('halftime');
    push('projectLoaded'); // the document has been re-read to half tim
    play();
    boundary(0, 8);
    click('fminor', 1);
    await settle();
    expect(view()).toEqual({ playing: true, activeSceneId: 'fminor', playingSceneId: 'halftime', queuedSceneId: 'fminor' });
  });

  it('nothing known to play at all (no document scene): the click is queued, never adopted as playing at once', async () => {
    open(null);
    play();
    expect(view()).toMatchObject({ playing: true, playingSceneId: null });
    click('fminor', 0);
    await settle();
    expect(view()).toEqual({ playing: true, activeSceneId: 'fminor', playingSceneId: null, queuedSceneId: 'fminor' });
    boundary(0, 16);
    expect(view()).toMatchObject({ playingSceneId: 'fminor', queuedSceneId: null });
  });
});
