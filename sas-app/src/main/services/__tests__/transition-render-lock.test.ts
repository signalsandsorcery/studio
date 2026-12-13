/**
 * Transition Render Lock — Phase 4 unit tests.
 */

import {
  TransitionRenderLock,
  ConcurrentTransitionRenderError,
  RenderLockTimeoutError,
  configureTransitionRenderLock,
  getTransitionRenderLock,
  getTransitionRenderLockLastReleasedAt,
  isTransitionRenderInProgress,
  resetTransitionRenderLockForTests,
} from '../transition-render-lock';
import type {
  DeckController,
  RenderLockBroadcast,
} from '../transition-render-lock';

function makeDeckController(): DeckController & { cueCalls: number; mainCalls: number; failOn?: 'cue' | 'main' } {
  const controller: DeckController & { cueCalls: number; mainCalls: number; failOn?: 'cue' | 'main' } = {
    cueCalls: 0,
    mainCalls: 0,
    async stopCueDeck() {
      controller.cueCalls++;
      if (controller.failOn === 'cue') throw new Error('cue stop failed');
    },
    async stopMainDeck() {
      controller.mainCalls++;
      if (controller.failOn === 'main') throw new Error('main stop failed');
    },
  };
  return controller;
}

describe('TransitionRenderLock — acquire/release lifecycle', () => {
  it('stops both decks before entering the critical section', async () => {
    const deck = makeDeckController();
    const events: string[] = [];
    const lock = new TransitionRenderLock({
      deckController: deck,
      broadcaster: (ev) => events.push(ev.type),
    });

    await lock.withLock(async () => {
      expect(deck.cueCalls).toBe(1);
      expect(deck.mainCalls).toBe(1);
      expect(lock.isHeld()).toBe(true);
      return 'ok';
    });

    expect(lock.isHeld()).toBe(false);
    expect(events[0]).toBe('transition:render-started');
    expect(events[events.length - 1]).toBe('transition:render-finished');
  });

  it('releases the lock even when the critical section throws', async () => {
    const deck = makeDeckController();
    const events: RenderLockBroadcast[] = [];
    const lock = new TransitionRenderLock({
      deckController: deck,
      broadcaster: (ev) => events.push(ev),
    });

    await expect(lock.withLock(async () => {
      throw new Error('boom');
    })).rejects.toThrow('boom');

    expect(lock.isHeld()).toBe(false);
    const finished = events.find((e) => e.type === 'transition:render-finished');
    expect(finished).toBeDefined();
    if (finished?.type === 'transition:render-finished') {
      expect(finished.success).toBe(false);
      if (finished.success === false) {
        expect(finished.error).toBe('boom');
      }
    }
  });

  it('rejects concurrent acquisition with ConcurrentTransitionRenderError', async () => {
    const deck = makeDeckController();
    const lock = new TransitionRenderLock({ deckController: deck });

    // Start a long-running hold and immediately try to acquire again.
    let release: () => void = () => {};
    const ongoing = lock.withLock(() => new Promise<void>((resolve) => { release = resolve; }));

    // Give the microtask queue a chance to advance into the lock body.
    await Promise.resolve();

    await expect(lock.withLock(async () => 'second')).rejects.toBeInstanceOf(ConcurrentTransitionRenderError);

    // Let the first call finish so the test cleans up.
    release();
    await ongoing;
  });

  it('proceeds even if a deck-stop call fails (logs-and-continues)', async () => {
    const deck = makeDeckController();
    deck.failOn = 'cue';
    const lock = new TransitionRenderLock({ deckController: deck });

    let ran = false;
    await lock.withLock(async () => { ran = true; });
    expect(ran).toBe(true);
    expect(deck.cueCalls).toBe(1);
    expect(deck.mainCalls).toBe(1);      // main still called even though cue failed
  });

  it('exposes the holder transitionId while held', async () => {
    const lock = new TransitionRenderLock({ deckController: makeDeckController() });
    let observedHolder: string | null = null;
    await lock.withLock(async () => {
      observedHolder = lock.getHolder();
    }, { transitionId: 't-42' });
    expect(observedHolder).toBe('t-42');
    expect(lock.getHolder()).toBeNull();
  });

  it('emits progress broadcasts when reportProgress is called', async () => {
    const deck = makeDeckController();
    const events: RenderLockBroadcast[] = [];
    const lock = new TransitionRenderLock({
      deckController: deck,
      broadcaster: (ev) => events.push(ev),
    });

    await lock.withLock(async ({ reportProgress }) => {
      reportProgress('rendering-stems', '2/8');
      reportProgress('mixing');
    }, { transitionId: 'tx-1' });

    const progress = events.filter((e) => e.type === 'transition:render-progress');
    expect(progress).toHaveLength(2);
    if (progress[0].type === 'transition:render-progress') {
      expect(progress[0].stage).toBe('rendering-stems');
      expect(progress[0].detail).toBe('2/8');
      expect(progress[0].transitionId).toBe('tx-1');
    }
  });
});

describe('transition-render-lock singleton', () => {
  afterEach(() => {
    resetTransitionRenderLockForTests();
  });

  it('throws when accessed before configuration', () => {
    resetTransitionRenderLockForTests();
    expect(() => getTransitionRenderLock()).toThrow(/not configured/);
  });

  it('returns the configured instance', () => {
    const deck = makeDeckController();
    const lock = configureTransitionRenderLock({ deckController: deck });
    expect(getTransitionRenderLock()).toBe(lock);
  });

  it('isTransitionRenderInProgress is safe when singleton is unset', () => {
    resetTransitionRenderLockForTests();
    expect(isTransitionRenderInProgress()).toBe(false);
  });

  it('isTransitionRenderInProgress reflects held state', async () => {
    const deck = makeDeckController();
    const lock = configureTransitionRenderLock({ deckController: deck });
    expect(isTransitionRenderInProgress()).toBe(false);
    const done = lock.withLock(async () => {
      expect(isTransitionRenderInProgress()).toBe(true);
    });
    await done;
    expect(isTransitionRenderInProgress()).toBe(false);
  });
});

describe('TransitionRenderLock — getLastReleasedAt (post-render grace window)', () => {
  afterEach(() => {
    resetTransitionRenderLockForTests();
  });

  it('returns null before the lock has ever been held', () => {
    const deck = makeDeckController();
    const lock = new TransitionRenderLock({ deckController: deck });
    expect(lock.getLastReleasedAt()).toBeNull();
  });

  it('records a timestamp after a successful withLock release', async () => {
    const deck = makeDeckController();
    const lock = new TransitionRenderLock({ deckController: deck });

    const before = Date.now();
    await lock.withLock(async () => 'ok');
    const after = Date.now();

    const releasedAt = lock.getLastReleasedAt();
    expect(releasedAt).not.toBeNull();
    expect(releasedAt!).toBeGreaterThanOrEqual(before);
    expect(releasedAt!).toBeLessThanOrEqual(after);
  });

  it('records a timestamp even when withLock throws (post-failure grace matters too)', async () => {
    const deck = makeDeckController();
    const lock = new TransitionRenderLock({ deckController: deck });

    const before = Date.now();
    await expect(lock.withLock(async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    const after = Date.now();

    const releasedAt = lock.getLastReleasedAt();
    expect(releasedAt).not.toBeNull();
    expect(releasedAt!).toBeGreaterThanOrEqual(before);
    expect(releasedAt!).toBeLessThanOrEqual(after);
  });

  it('updates to the newer release timestamp on subsequent renders', async () => {
    const deck = makeDeckController();
    const lock = new TransitionRenderLock({ deckController: deck });

    await lock.withLock(async () => 'first');
    const firstRelease = lock.getLastReleasedAt()!;

    await new Promise((resolve) => setTimeout(resolve, 5));  // advance real time
    await lock.withLock(async () => 'second');
    const secondRelease = lock.getLastReleasedAt()!;

    expect(secondRelease).toBeGreaterThan(firstRelease);
  });

  it('getTransitionRenderLockLastReleasedAt module accessor mirrors the singleton', async () => {
    resetTransitionRenderLockForTests();
    expect(getTransitionRenderLockLastReleasedAt()).toBeNull();

    const deck = makeDeckController();
    const lock = configureTransitionRenderLock({ deckController: deck });
    expect(getTransitionRenderLockLastReleasedAt()).toBeNull();

    await lock.withLock(async () => 'ok');
    expect(getTransitionRenderLockLastReleasedAt()).toBe(lock.getLastReleasedAt());
  });
});

describe('TransitionRenderLock — timeout (defense-in-depth)', () => {
  // The lock used to stick `held=true` permanently when a downstream stage
  // (LLM call, native RPC) hung without rejecting. Real production incident
  // observed in `bbbq.sas` regenerate: per-layer renders completed but the
  // outer `withLock` body never returned — every subsequent regenerate
  // fast-failed with `ConcurrentTransitionRenderError` and the only fix was
  // an app restart. The timeout race below ensures the lock self-heals.

  it('rejects with RenderLockTimeoutError when fn exceeds timeoutMs and releases the lock', async () => {
    const deck = makeDeckController();
    const events: RenderLockBroadcast[] = [];
    const lock = new TransitionRenderLock({
      deckController: deck,
      broadcaster: (ev) => events.push(ev),
    });

    const hangPromise = new Promise<string>(() => { /* never resolves */ });

    await expect(
      lock.withLock(async () => hangPromise, { timeoutMs: 50 }),
    ).rejects.toBeInstanceOf(RenderLockTimeoutError);

    // Lock auto-released — a subsequent withLock must succeed without
    // ConcurrentTransitionRenderError.
    expect(lock.isHeld()).toBe(false);
    const result = await lock.withLock(async () => 'recovered');
    expect(result).toBe('recovered');

    // The timeout path fires the same render-finished broadcast with
    // success: false so the UI's progress indicator clears.
    const finishedEvents = events.filter((e) => e.type === 'transition:render-finished');
    expect(finishedEvents.length).toBeGreaterThanOrEqual(2);
    const timeoutFinish = finishedEvents[0];
    expect(timeoutFinish).toMatchObject({ type: 'transition:render-finished', success: false });
    if (timeoutFinish.type === 'transition:render-finished' && timeoutFinish.success === false) {
      expect(timeoutFinish.error).toMatch(/timeout/i);
    }
  });

  it('does not fire the timeout when fn resolves before the deadline', async () => {
    const deck = makeDeckController();
    const lock = new TransitionRenderLock({ deckController: deck });
    const result = await lock.withLock(async () => 'fast', { timeoutMs: 10_000 });
    expect(result).toBe('fast');
    expect(lock.isHeld()).toBe(false);
  });

  it('clears its setTimeout handle on the success path so the test process can exit cleanly', async () => {
    // No assertion on the timer itself (Jest's fake timers would break the
    // promise race). The behavioral guarantee is "no leaked handles" — if
    // the success path forgot to clearTimeout, this test would still pass
    // but `--detectOpenHandles` would surface a leak. Kept as a regression
    // anchor against future refactors that drop the cleanup.
    const deck = makeDeckController();
    const lock = new TransitionRenderLock({ deckController: deck });
    for (let i = 0; i < 5; i++) {
      // eslint-disable-next-line no-await-in-loop
      await lock.withLock(async () => i, { timeoutMs: 60_000 });
    }
    expect(lock.isHeld()).toBe(false);
  });
});

describe('TransitionRenderLock — silent + kind (regression: scene-mastering hides lock state)', () => {
  // Regression: scene-render-mastering-service used to call withLock with
  // `silent: true`, which suppressed ALL broadcasts including
  // `render-started` / `render-finished`. The renderer's
  // `useTransitionRenderState` hook then thought the engine was idle and
  // left the transition Regenerate button enabled — clicking it
  // immediately fast-failed with TRANSITION_RENDER_IN_PROGRESS because
  // the lock WAS held (just invisibly).
  //
  // Fix: `silent` now suppresses only per-stage `render-progress` events.
  // Lifecycle (`render-started` / `render-finished`) ALWAYS fire so the
  // renderer can disable cross-card actions.

  it('silent runs still emit render-started and render-finished', async () => {
    const deck = makeDeckController();
    const events: RenderLockBroadcast[] = [];
    const lock = new TransitionRenderLock({
      deckController: deck,
      broadcaster: (ev) => events.push(ev),
    });

    await lock.withLock(async ({ reportProgress }) => {
      reportProgress('stage-1', 'detail-a');
      reportProgress('stage-2');
      return 'ok';
    }, { silent: true, kind: 'scene-mastering' });

    const types = events.map((e) => e.type);
    expect(types).toContain('transition:render-started');
    expect(types).toContain('transition:render-finished');
    // Per-stage progress is suppressed under silent.
    expect(types).not.toContain('transition:render-progress');
  });

  it('non-silent runs emit render-progress for each reportProgress call', async () => {
    const deck = makeDeckController();
    const events: RenderLockBroadcast[] = [];
    const lock = new TransitionRenderLock({
      deckController: deck,
      broadcaster: (ev) => events.push(ev),
    });

    await lock.withLock(async ({ reportProgress }) => {
      reportProgress('validate-inputs');
      reportProgress('generate-plan', '1/4');
      reportProgress('render-wav');
      return 'ok';
    });

    const progressEvents = events.filter((e) => e.type === 'transition:render-progress');
    expect(progressEvents).toHaveLength(3);
  });

  it('all broadcasts carry the kind tag (defaults to "transition")', async () => {
    const deck = makeDeckController();
    const events: RenderLockBroadcast[] = [];
    const lock = new TransitionRenderLock({
      deckController: deck,
      broadcaster: (ev) => events.push(ev),
    });

    await lock.withLock(async () => 'ok'); // default kind
    await lock.withLock(async () => 'ok', { kind: 'scene-mastering' });

    const transitionLifecycle = events.filter(
      (e) => (e.type === 'transition:render-started' || e.type === 'transition:render-finished') && e.kind === 'transition',
    );
    const sceneLifecycle = events.filter(
      (e) => (e.type === 'transition:render-started' || e.type === 'transition:render-finished') && e.kind === 'scene-mastering',
    );
    expect(transitionLifecycle).toHaveLength(2); // start + finish for first run
    expect(sceneLifecycle).toHaveLength(2);      // start + finish for second run
  });
});

describe('TransitionRenderLock — forceRelease (stuck-lock recovery)', () => {
  it('returns null when the lock is not held', () => {
    const deck = makeDeckController();
    const lock = new TransitionRenderLock({ deckController: deck });
    expect(lock.forceRelease()).toBeNull();
    expect(lock.isHeld()).toBe(false);
  });

  it('clears held + heldBy + heldSince and lets a fresh withLock acquire', async () => {
    const deck = makeDeckController();
    const events: RenderLockBroadcast[] = [];
    const lock = new TransitionRenderLock({
      deckController: deck,
      broadcaster: (ev) => events.push(ev),
    });

    // Simulate a leak: lock is held but the body will never resolve. We
    // can't await the inner promise (it would hang forever), so we kick
    // it off and yield via setTimeout to let withLock advance through
    // the deck-stop steps and into the fn body.
    void lock.withLock(async () => new Promise<string>(() => {}), { transitionId: 'leaked-1', timeoutMs: 60_000 });
    await new Promise((r) => setTimeout(r, 10));
    expect(lock.isHeld()).toBe(true);
    expect(lock.getHolder()).toBe('leaked-1');
    expect(lock.getHeldSince()).not.toBeNull();

    const release = lock.forceRelease();
    expect(release).not.toBeNull();
    expect(release!.heldBy).toBe('leaked-1');
    expect(release!.heldForMs).toBeGreaterThanOrEqual(0);
    expect(lock.isHeld()).toBe(false);
    expect(lock.getHolder()).toBeNull();
    expect(lock.getHeldSince()).toBeNull();

    // Fresh acquisition must succeed — the whole point of the escape hatch.
    const result = await lock.withLock(async () => 'recovered', { transitionId: 'fresh-2' });
    expect(result).toBe('recovered');

    // Force-release fires a render-finished broadcast with the leaked
    // transition id so the UI's progress indicator clears for the right card.
    const finished = events.find(
      (e) => e.type === 'transition:render-finished' && e.transitionId === 'leaked-1',
    );
    expect(finished).toBeDefined();
    if (finished?.type === 'transition:render-finished' && finished.success === false) {
      expect(finished.error).toMatch(/force-released/i);
    }
  });

  it('getHeldSince returns null when the lock is not held even if a prior holder existed', async () => {
    const deck = makeDeckController();
    const lock = new TransitionRenderLock({ deckController: deck });
    await lock.withLock(async () => 'ok', { transitionId: 'past' });
    expect(lock.getHeldSince()).toBeNull();
  });
});

// =============================================================================
// R4.5 — Pre-acquire deck-stop ordering
//
// The plan's "stop-the-world" rule promises that:
//   1. BOTH decks have been stopped before the critical section runs.
//   2. The `render-started` broadcast fires AFTER the stops resolve, so the
//      UI's "engine busy" state arrives in the same frame as the actual
//      audio silence — never in front of it. Without this ordering, a fast
//      stop+broadcast race could disable the deck UI for a frame while the
//      engine was still wrapping up the prior playback (audible click, then
//      the disable lands).
//   3. A stop that throws does NOT abort the lock — both stops are attempted,
//      then the body runs. The lock is "best-effort stop, mandatory body".
//
// Together these ensure that acquiring the lock while a deck is playing
// behaves as a clean handoff rather than a race.
// =============================================================================

describe('TransitionRenderLock — R4.5 stop-before-acquire ordering', () => {
  // Using a deck controller that records the SEQUENCE of operations
  // (stops + broadcasts + body run) by tagging each into a single log
  // array. Order assertions here are observable contract — anything
  // depending on stop-before-broadcast-before-body relies on it.
  type Tag =
    | 'stop-cue:start' | 'stop-cue:end'
    | 'stop-main:start' | 'stop-main:end'
    | 'broadcast:started' | 'broadcast:finished'
    | 'fn:start' | 'fn:end';

  function makeOrderedDeck(log: Tag[], opts: { stopCueDelayMs?: number; stopMainDelayMs?: number } = {}): DeckController {
    return {
      async stopCueDeck() {
        log.push('stop-cue:start');
        if (opts.stopCueDelayMs) await new Promise((r) => setTimeout(r, opts.stopCueDelayMs));
        log.push('stop-cue:end');
      },
      async stopMainDeck() {
        log.push('stop-main:start');
        if (opts.stopMainDelayMs) await new Promise((r) => setTimeout(r, opts.stopMainDelayMs));
        log.push('stop-main:end');
      },
    };
  }

  it('both deck stops complete (cue then main) BEFORE the body runs', async () => {
    const log: Tag[] = [];
    const deck = makeOrderedDeck(log, { stopCueDelayMs: 5, stopMainDelayMs: 5 });
    const lock = new TransitionRenderLock({ deckController: deck });

    await lock.withLock(async () => {
      log.push('fn:start');
      log.push('fn:end');
    });

    expect(log).toEqual([
      'stop-cue:start', 'stop-cue:end',
      'stop-main:start', 'stop-main:end',
      'fn:start', 'fn:end',
    ]);
  });

  it('render-started broadcast fires AFTER both stops resolve', async () => {
    // The renderer disables play controls on `render-started`. Firing the
    // broadcast before the engine has finished stopping leaves a window
    // where the user's still-running scene appears to be paired with a
    // disabled UI — confusing and easy to misread as a hang.
    const log: Tag[] = [];
    const deck = makeOrderedDeck(log, { stopCueDelayMs: 5, stopMainDelayMs: 5 });
    const lock = new TransitionRenderLock({
      deckController: deck,
      broadcaster: (ev) => {
        if (ev.type === 'transition:render-started') log.push('broadcast:started');
        else if (ev.type === 'transition:render-finished') log.push('broadcast:finished');
      },
    });

    await lock.withLock(async () => {
      log.push('fn:start');
      log.push('fn:end');
    });

    const startedIdx = log.indexOf('broadcast:started');
    expect(startedIdx).toBeGreaterThan(log.indexOf('stop-cue:end'));
    expect(startedIdx).toBeGreaterThan(log.indexOf('stop-main:end'));
    expect(startedIdx).toBeLessThan(log.indexOf('fn:start'));
  });

  it('cue-stop completes before main-stop begins (sequential, not racing)', async () => {
    // Documenting this as a contract: the lock awaits each stop in series
    // so a controller can rely on "main is not asked to stop while cue is
    // still in flight". Some downstream stop paths share JSON-RPC channels
    // and would queue anyway, but the ordering invariant is ours to keep.
    const log: Tag[] = [];
    const deck = makeOrderedDeck(log, { stopCueDelayMs: 10 });
    const lock = new TransitionRenderLock({ deckController: deck });

    await lock.withLock(async () => 'ok');

    expect(log.indexOf('stop-cue:end')).toBeLessThan(log.indexOf('stop-main:start'));
  });

  it('a thrown cue-stop does not abort: main is still stopped and body still runs', async () => {
    // Stop is best-effort — if the cue stop throws (e.g. transport already
    // teardown'd), the lock still proceeds. Otherwise a single transient
    // error in stop would block every render until app restart.
    const log: Tag[] = [];
    const lock = new TransitionRenderLock({
      deckController: {
        async stopCueDeck() { log.push('stop-cue:start'); throw new Error('cue boom'); },
        async stopMainDeck() { log.push('stop-main:start'); log.push('stop-main:end'); },
      },
    });

    let bodyRan = false;
    await lock.withLock(async () => { bodyRan = true; });
    expect(bodyRan).toBe(true);
    expect(log).toContain('stop-main:end');
  });

  it('a thrown main-stop does not abort: body still runs', async () => {
    const log: Tag[] = [];
    const lock = new TransitionRenderLock({
      deckController: {
        async stopCueDeck() { log.push('stop-cue:end'); },
        async stopMainDeck() { throw new Error('main boom'); },
      },
    });

    let bodyRan = false;
    await lock.withLock(async () => { bodyRan = true; });
    expect(bodyRan).toBe(true);
    expect(log).toContain('stop-cue:end');
  });

  it('lock is held DURING stops (not just during the body)', async () => {
    // A play attempt landing in the brief window between "first stop call"
    // and "body running" must still be rejected — otherwise concurrent
    // renders can sneak past the IPC guard.
    const lock = new TransitionRenderLock({
      deckController: {
        async stopCueDeck() {
          // While the stop is in flight, the lock should already report held.
          expect(lock.isHeld()).toBe(true);
        },
        async stopMainDeck() {
          expect(lock.isHeld()).toBe(true);
        },
      },
    });

    await lock.withLock(async () => 'ok');
    expect(lock.isHeld()).toBe(false);
  });
});
