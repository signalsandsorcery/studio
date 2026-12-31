/**
 * The render lock's "user always wins" (S-115, D-053): BACKGROUND work (the
 * arranger's stem prep) holds the lock with `onYieldRequest`; a user action
 * (Play, a freeze, an export, an agent's play) asks it to step aside and
 * waits — bounded — instead of being refused. A render the USER started is
 * never interrupted; background never preempts background.
 */
import {
  ConcurrentTransitionRenderError,
  TransitionRenderLock,
  configureTransitionRenderLock,
  resetTransitionRenderLockForTests,
  yieldBackgroundRender,
} from '../transition-render-lock';

const deckController = { stopCueDeck: async (): Promise<void> => undefined, stopMainDeck: async (): Promise<void> => undefined };

/** Background work: runs until its yield request (or `release`) and records whether it was asked. */
function background(lock: TransitionRenderLock): { done: Promise<void>; asked: () => boolean; release: () => void } {
  let asked = false;
  let finish: () => void = () => undefined;
  const until = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const done = lock.withLock(async () => until, {
    kind: 'arrangement-prep',
    silent: true,
    onYieldRequest: () => {
      asked = true;
      setTimeout(finish, 20); // the layer in the engine finishes, then it stops
    },
  });
  return { done, asked: () => asked, release: finish };
}

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe('TransitionRenderLock — background work steps aside for the user (S-115)', () => {
  afterEach(() => resetTransitionRenderLockForTests());

  it('yieldToUser asks a background holder to stop and resolves true once the lock is free', async () => {
    const lock = new TransitionRenderLock({ deckController });
    const bg = background(lock);
    await tick();
    expect(lock.isYieldable()).toBe(true);
    await expect(lock.yieldToUser(2000)).resolves.toBe(true);
    expect(bg.asked()).toBe(true);
    expect(lock.isHeld()).toBe(false);
    await bg.done;
  });

  it('a user-invoked render (a freeze, an export) waits for background work instead of failing', async () => {
    const lock = new TransitionRenderLock({ deckController });
    const bg = background(lock);
    await tick();
    const order: string[] = [];
    void bg.done.then(() => order.push('background released'));
    const user = await lock.withLock(async () => {
      order.push('user render');
      return 'frozen';
    }, { kind: 'track-freeze' });
    expect(user).toBe('frozen');
    expect(bg.asked()).toBe(true);
    expect(order).toEqual(['background released', 'user render']);
  });

  it('a render the USER started is never interrupted: yieldToUser is false at once, a second render still refuses', async () => {
    const lock = new TransitionRenderLock({ deckController });
    let finish: () => void = () => undefined;
    const running = lock.withLock(() => new Promise<void>((resolve) => { finish = resolve; }), { kind: 'track-freeze' });
    await tick();
    expect(lock.isYieldable()).toBe(false);
    await expect(lock.yieldToUser(2000)).resolves.toBe(false);
    await expect(lock.withLock(async () => 'x', { kind: 'ableton-export' })).rejects.toBeInstanceOf(ConcurrentTransitionRenderError);
    finish();
    await running;
  });

  it('background never preempts background', async () => {
    const lock = new TransitionRenderLock({ deckController });
    const bg = background(lock);
    await tick();
    await expect(
      lock.withLock(async () => 'x', { kind: 'arrangement-prep', onYieldRequest: () => undefined })
    ).rejects.toBeInstanceOf(ConcurrentTransitionRenderError);
    expect(bg.asked()).toBe(false);
    bg.release();
    await bg.done;
  });

  it('a holder that ignores the request: the wait is bounded (false) and the lock stays held', async () => {
    const lock = new TransitionRenderLock({ deckController });
    let finish: () => void = () => undefined;
    const stubborn = lock.withLock(() => new Promise<void>((resolve) => { finish = resolve; }), {
      kind: 'arrangement-prep',
      onYieldRequest: () => undefined,
    });
    await tick();
    await expect(lock.yieldToUser(30)).resolves.toBe(false);
    expect(lock.isHeld()).toBe(true);
    finish();
    await stubborn;
  });

  it('yieldBackgroundRender (the guards\' helper): true when free or unconfigured; yields the configured lock', async () => {
    await expect(yieldBackgroundRender()).resolves.toBe(true); // not configured
    const lock = configureTransitionRenderLock({ deckController });
    await expect(yieldBackgroundRender()).resolves.toBe(true); // free
    const bg = background(lock);
    await tick();
    await expect(yieldBackgroundRender(2000)).resolves.toBe(true);
    expect(bg.asked()).toBe(true);
    await bg.done;
  });

  it('what the user asks for while the Arranger renders its layers follows it; two of them do not run at once', async () => {
    const lock = new TransitionRenderLock({ deckController: { stopCueDeck: async () => undefined, stopMainDeck: async () => undefined } });
    const order: string[] = [];
    let done: () => void = () => undefined;
    const prep = lock.withLock(() => new Promise<void>((resolve) => { done = () => { order.push('layers'); resolve(); }; }), { kind: 'arrangement-prep' });
    const freeze = lock.withLock(async () => { order.push('freeze'); }, { kind: 'track-freeze' });
    const bounce = lock.withLock(async () => { order.push('export'); }, { kind: 'track-bounce-export' }).catch((error: Error) => error);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(order).toEqual([]);
    done();
    await Promise.all([prep, freeze]);
    expect(order.slice(0, 2)).toEqual(['layers', 'freeze']);
    expect(await bounce).toEqual(expect.objectContaining({ name: 'ConcurrentTransitionRenderError', message: 'Track freeze render in progress: try again when it has finished' }));
  });

  it('the Arranger itself does not wait for its own render here', async () => {
    const lock = new TransitionRenderLock({ deckController: { stopCueDeck: async () => undefined, stopMainDeck: async () => undefined } });
    let done: () => void = () => undefined;
    const prep = lock.withLock(() => new Promise<void>((resolve) => { done = resolve; }), { kind: 'arrangement-prep' });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await expect(lock.withLock(async () => 'x', { kind: 'arrangement-prep' })).rejects.toBeInstanceOf(ConcurrentTransitionRenderError);
    done();
    await prep;
  });
});
