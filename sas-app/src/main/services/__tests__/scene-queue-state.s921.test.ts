/**
 * S-921 (D-726): loop-a's playing scene vs its queued scene.
 *
 * Steve: "I suggest we highlight the target scene that is "queued" but always show the progress bar on the scene that
 * is actually playing" and "each scene can be a differnt bar length, this needs to always be factored in".
 */

import {
  SceneQueueTracker,
  computeHandover,
  describeSceneSwitch,
  feedSceneQueueEvent,
  reportSceneSwitch,
  type SceneLength,
  type SceneQueueSnapshot,
  type SceneSwitchReportDeps,
} from '../scene-queue-state';

jest.mock('../core-document-runtime', () => ({ activeCoreDocument: (): null => null }));

const LENGTHS: Record<string, SceneLength> = {
  fminor: { lengthBars: 16, meterNum: 4, meterDen: 4 },
  brostep: { lengthBars: 16, meterNum: 4, meterDen: 4 },
  halftime: { lengthBars: 8, meterNum: 4, meterDen: 4 },
};
const lookup = (id: string): SceneLength | null => LENGTHS[id] ?? null;

function boundary(loopCount: number, loopBars: number | null = 16): { loopCount: number; loopBars: number | null; boundaryTime: number; nextBoundaryTime: number } {
  return { loopCount, loopBars, boundaryTime: 0, nextBoundaryTime: 0 };
}

/** A tracker playing `scene` with `loops` boundaries already crossed (0..loops-1). */
function playing(scene: string, loops = 0): SceneQueueTracker {
  const t = new SceneQueueTracker(lookup);
  t.sceneActivated(scene);
  t.deckPlaying(true);
  for (let i = 0; i < loops; i++) t.deckBoundary(boundary(i, LENGTHS[scene]?.lengthBars ?? 16));
  return t;
}

/** Queue `to` and answer the request's phase read with `phaseLoops` (null = the read failed). */
function queue(t: SceneQueueTracker, to: string, phaseLoops: number | null): void {
  const r = t.sceneActivated(to);
  expect(r.timing).toBe('queued');
  if (r.requestSeq !== null) t.notePhaseAtRequest(r.requestSeq, phaseLoops);
}

describe('S-921 SceneQueueTracker', () => {
  it('a stopped deck switches at once: nothing queued, nothing playing', () => {
    const t = new SceneQueueTracker(lookup);
    expect(t.sceneActivated('fminor').timing).toBe('now');
    expect(t.sceneActivated('brostep').timing).toBe('now');
    const s = t.snapshot();
    expect(s).toMatchObject({ playing: false, activeSceneId: 'brostep', playingSceneId: null, queuedSceneId: null });
  });

  it('play starts on the active scene', () => {
    const t = playing('fminor');
    expect(t.snapshot()).toMatchObject({ playing: true, playingSceneId: 'fminor', queuedSceneId: null, playingSceneBars: 16 });
  });

  it('a click while playing queues the target; the playing scene stays until the boundary that ends its loop', () => {
    const t = playing('fminor');
    queue(t, 'brostep', 0);
    expect(t.snapshot()).toMatchObject({ activeSceneId: 'brostep', playingSceneId: 'fminor', queuedSceneId: 'brostep' });
    t.deckBoundary(boundary(0));
    expect(t.snapshot()).toMatchObject({ playingSceneId: 'brostep', queuedSceneId: null });
  });

  it('a queue taken mid-loop after some loops adopts at the end of the loop playing at the request', () => {
    const t = playing('fminor', 3); // loops 0,1,2 done: loop 3 plays
    queue(t, 'brostep', 3);
    expect(t.snapshot().queuedSceneId).toBe('brostep');
    t.deckBoundary(boundary(3));
    expect(t.snapshot()).toMatchObject({ playingSceneId: 'brostep', queuedSceneId: null });
  });

  it('a boundary from before the click, pushed after it, is not the hand-over (the phase read says so)', () => {
    const t = playing('fminor', 1); // the app saw loop 0 end
    const r = t.sceneActivated('brostep');
    // The wrap ending loop 1 happened just before the click; its push arrives while the phase read is out.
    t.deckBoundary(boundary(1));
    expect(t.snapshot().playingSceneId).toBe('fminor');
    t.notePhaseAtRequest(r.requestSeq as number, 2); // the deck had completed 2 loops at the request
    expect(t.snapshot()).toMatchObject({ playingSceneId: 'fminor', queuedSceneId: 'brostep' });
    t.deckBoundary(boundary(2));
    expect(t.snapshot()).toMatchObject({ playingSceneId: 'brostep', queuedSceneId: null });
  });

  it('a boundary seen while the phase read is out adopts once the read confirms it', () => {
    const t = playing('fminor', 1);
    const r = t.sceneActivated('brostep');
    t.deckBoundary(boundary(1));
    t.notePhaseAtRequest(r.requestSeq as number, 1);
    expect(t.snapshot()).toMatchObject({ playingSceneId: 'brostep', queuedSceneId: null });
  });

  it('a failed phase read falls back to the boundary count', () => {
    const t = playing('fminor', 1);
    const r = t.sceneActivated('brostep');
    t.notePhaseAtRequest(r.requestSeq as number, null);
    t.deckBoundary(boundary(1));
    expect(t.snapshot().playingSceneId).toBe('brostep');
  });

  it('clicking the playing scene while queued cancels the queue (the audio never leaves it)', () => {
    const t = playing('fminor');
    queue(t, 'brostep', 0);
    expect(t.sceneActivated('fminor').timing).toBe('now');
    expect(t.snapshot()).toMatchObject({ activeSceneId: 'fminor', playingSceneId: 'fminor', queuedSceneId: null });
    t.deckBoundary(boundary(0));
    expect(t.snapshot().playingSceneId).toBe('fminor');
  });

  it('a second target while queued replaces the first for the same boundary', () => {
    const t = playing('fminor');
    queue(t, 'brostep', 0);
    queue(t, 'halftime', 0);
    expect(t.snapshot().queuedSceneId).toBe('halftime');
    t.deckBoundary(boundary(0));
    expect(t.snapshot().playingSceneId).toBe('halftime');
  });

  it('stop clears the queue; the next play starts on the selection', () => {
    const t = playing('fminor');
    queue(t, 'brostep', 0);
    t.deckPlaying(false);
    expect(t.snapshot()).toMatchObject({ playing: false, playingSceneId: null, queuedSceneId: null });
    t.deckPlaying(true);
    expect(t.snapshot()).toMatchObject({ playingSceneId: 'brostep', queuedSceneId: null });
  });

  it('allDecksStopped and projectLoaded through the event feed clear it', () => {
    const t = playing('fminor');
    queue(t, 'brostep', 0);
    feedSceneQueueEvent(t, { eventName: 'allDecksStopped', params: {} }, async () => null);
    expect(t.snapshot().queuedSceneId).toBeNull();
    feedSceneQueueEvent(t, { eventName: 'projectLoaded', params: {} }, async () => null);
    expect(t.snapshot()).toMatchObject({ activeSceneId: null, playing: false });
  });

  it('the event feed: sceneActivated + deckStateChanged + deckBoundary (loop-b boundaries ignored)', async () => {
    const t = new SceneQueueTracker(lookup);
    const feed = (eventName: string, params: Record<string, unknown>): void =>
      feedSceneQueueEvent(t, { eventName, params }, async () => 0, 50);
    feed('sceneActivated', { sceneId: 'fminor' });
    feed('deckStateChanged', { deckId: 'loop-a', property: 'playing', value: true });
    feed('sceneActivated', { sceneId: 'brostep' });
    await new Promise((r) => setTimeout(r, 0));
    feed('deckBoundary', { deckId: 'loop-b', loopCount: 0, loopBars: 16 });
    expect(t.snapshot().playingSceneId).toBe('fminor');
    feed('deckBoundary', { deckId: 'loop-a', loopCount: 0, loopBars: 16, boundaryTime: 25.6, nextBoundaryTime: 51.2 });
    expect(t.snapshot()).toMatchObject({ playingSceneId: 'brostep', queuedSceneId: null });
    expect(t.snapshot().lastBoundary).toMatchObject({ loopCount: 0, loopBars: 16, boundaryTime: 25.6 });
  });

  it('a phase read that never answers times out to the boundary count', async () => {
    const t = new SceneQueueTracker(lookup);
    feedSceneQueueEvent(t, { eventName: 'sceneActivated', params: { sceneId: 'fminor' } }, async () => null);
    t.deckPlaying(true);
    feedSceneQueueEvent(t, { eventName: 'sceneActivated', params: { sceneId: 'brostep' } }, () => new Promise<number | null>(() => undefined), 10);
    t.deckBoundary(boundary(0));
    expect(t.snapshot().playingSceneId).toBe('fminor');
    await new Promise((r) => setTimeout(r, 30));
    expect(t.snapshot().playingSceneId).toBe('brostep');
  });

  it('change listeners hear every move', () => {
    const t = playing('fminor');
    const seen: Array<[string | null, string | null]> = [];
    t.onChange((s) => seen.push([s.playingSceneId, s.queuedSceneId]));
    queue(t, 'halftime', 0);
    t.deckBoundary(boundary(0));
    expect(seen).toEqual([
      ['fminor', 'halftime'],
      ['halftime', null],
    ]);
  });
});

describe('S-921 mixed scene lengths', () => {
  it('16 -> 8: the snapshot carries the playing (16) and queued (8) lengths, then the new scene\'s 8 after the hand-over', () => {
    const t = playing('fminor');
    queue(t, 'halftime', 0);
    expect(t.snapshot()).toMatchObject({ playingSceneBars: 16, queuedSceneBars: 8 });
    t.deckBoundary(boundary(0, 16)); // the hand-over: the 16-bar loop ended
    expect(t.snapshot()).toMatchObject({ playingSceneId: 'halftime', playingSceneBars: 8, queuedSceneBars: null });
    t.deckBoundary(boundary(1, 8)); // the first 8-bar loop of the new scene ended
    expect(t.snapshot().loopBarsCheck).toEqual({ sceneId: 'halftime', sceneBars: 8, deckLoopBars: 8, loopCount: 1, match: true });
  });

  it('8 -> 16: the hand-over waits for the 8-bar loop, then the deck loops 16', () => {
    const t = playing('halftime');
    queue(t, 'fminor', 0);
    expect(t.snapshot()).toMatchObject({ playingSceneBars: 8, queuedSceneBars: 16 });
    t.deckBoundary(boundary(0, 8));
    expect(t.snapshot()).toMatchObject({ playingSceneId: 'fminor', playingSceneBars: 16 });
    t.deckBoundary(boundary(1, 16));
    expect(t.snapshot().loopBarsCheck?.match).toBe(true);
  });

  it('a deck that keeps the old length after the hand-over is reported (the core\'s), never corrected', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const t = playing('fminor');
    queue(t, 'halftime', 0);
    t.deckBoundary(boundary(0, 16));
    t.deckBoundary(boundary(1, 16)); // the deck still loops 16 bars on the 8-bar scene
    expect(t.snapshot().loopBarsCheck).toEqual({ sceneId: 'halftime', sceneBars: 8, deckLoopBars: 16, loopCount: 1, match: false });
    expect(t.snapshot().playingSceneId).toBe('halftime');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('the core did not follow the adopted scene'));
    warn.mockRestore();
  });

  it('the hand-over time comes from the PLAYING scene\'s length (150 BPM, 4/4: a bar is 1.6 s)', () => {
    // 16-bar f minor, 1 bar in (phase 1/16): 15 bars, 24 s; the 8-bar target's length plays no part.
    expect(computeHandover(LENGTHS.fminor, 1 / 16, 150)).toEqual({ barsRemaining: 15, secondsRemaining: 24, playingSceneBars: 16 });
    // 8-bar half time mid-loop (phase 0.5): 4 bars, 6.4 s.
    const mid = computeHandover(LENGTHS.halftime, 0.5, 150);
    expect(mid?.barsRemaining).toBe(4);
    expect(mid?.secondsRemaining).toBeCloseTo(6.4, 9);
    // The last bar of the 16-bar scene (phase 15.5/16): half a bar, 0.8 s.
    const last = computeHandover(LENGTHS.fminor, 15.5 / 16, 150);
    expect(last?.barsRemaining).toBeCloseTo(0.5, 9);
    expect(last?.secondsRemaining).toBeCloseTo(0.8, 9);
    // A 3/4 scene: a bar is 3 quarters.
    expect(computeHandover({ lengthBars: 4, meterNum: 3, meterDen: 4 }, 0.5, 120)?.secondsRemaining).toBeCloseTo(3, 9);
    expect(computeHandover(LENGTHS.fminor, 0.5, 0)).toBeNull();
  });

  it('the words say queued (with bars and seconds) or now', () => {
    const base: SceneQueueSnapshot = {
      deckId: 'loop-a', playing: true, activeSceneId: 'halftime', playingSceneId: 'fminor', queuedSceneId: 'halftime',
      playingSceneBars: 16, queuedSceneBars: 8, lastBoundary: null, loopBarsCheck: null,
    };
    const q = describeSceneSwitch(base, 'halftime', computeHandover(LENGTHS.fminor, 1 / 16, 150));
    expect(q.timing).toBe('queued');
    expect(q.words).toBe('queued until bar 1 of the next loop, in 15 bars (24 s): the playing scene finishes its 16-bar loop first');
    expect(describeSceneSwitch({ ...base, playing: false, playingSceneId: null, queuedSceneId: null }, 'halftime', null).words).toBe('now (the deck is stopped)');
    expect(describeSceneSwitch({ ...base, queuedSceneId: null }, 'fminor', null).timing).toBe('now');
  });
});

describe('S-921 reportSceneSwitch (the agents\' reply)', () => {
  const deps = (s: Partial<SceneQueueSnapshot>, phase: number | null): SceneSwitchReportDeps => ({
    snapshot: () => ({
      deckId: 'loop-a', playing: true, activeSceneId: null, playingSceneId: 'fminor', queuedSceneId: null,
      playingSceneBars: 16, queuedSceneBars: null, lastBoundary: null, loopBarsCheck: null, ...s,
    }),
    lengthOf: lookup,
    readPhase: async () => (phase === null ? null : { phase }),
    tempo: () => 150,
  });

  it('16 -> 8 queued mid-loop: hand-over from the 16-bar scene', async () => {
    const r = await reportSceneSwitch('halftime', deps({}, 0.25));
    expect(r).toMatchObject({ timing: 'queued', playingSceneId: 'fminor', queuedSceneId: 'halftime', playingSceneBars: 16, queuedSceneBars: 8 });
    expect(r.handover).toEqual({ barsRemaining: 12, secondsRemaining: 19.2, playingSceneBars: 16 });
  });

  it('8 -> 16 queued in the last bar: under a bar left of the 8-bar scene', async () => {
    const r = await reportSceneSwitch('fminor', deps({ playingSceneId: 'halftime', playingSceneBars: 8 }, 7.5 / 8));
    expect(r.timing).toBe('queued');
    expect(r.handover?.barsRemaining).toBeCloseTo(0.5, 9);
    expect(r.handover?.secondsRemaining).toBeCloseTo(0.8, 9);
    expect(r.words).toContain('8-bar loop');
  });

  it('the push not in yet still reads as queued (judged from the playing scene)', async () => {
    const r = await reportSceneSwitch('brostep', deps({ queuedSceneId: null }, 0));
    expect(r.queuedSceneId).toBe('brostep');
    expect(r.timing).toBe('queued');
  });

  it('a stopped deck is now; the playing scene again is now', async () => {
    expect((await reportSceneSwitch('halftime', deps({ playing: false, playingSceneId: null }, null))).timing).toBe('now');
    const again = await reportSceneSwitch('fminor', deps({ queuedSceneId: 'halftime' }, 0.5));
    expect(again).toMatchObject({ timing: 'now', queuedSceneId: null, handover: null });
  });

  it('an unreadable phase still says queued, without a time', async () => {
    const r = await reportSceneSwitch('halftime', deps({}, null));
    expect(r.timing).toBe('queued');
    expect(r.handover).toBeNull();
    expect(r.words).toBe('queued until bar 1 of the next loop: the playing scene finishes its loop first');
  });
});
