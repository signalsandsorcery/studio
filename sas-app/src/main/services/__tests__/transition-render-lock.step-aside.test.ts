/**
 * S-190 / S-176: the render lock's two new behaviours —
 *  - stepAsideIf (background work): checked at the acquire itself; true → UserPlaybackActiveError
 *    and NOTHING is stopped (no deck stop, no engine arrangement lock: the user keeps listening);
 *  - whenReleased: a queued Play's wait (at once when free, on release, false after a timeout).
 */
import { TransitionRenderLock, UserPlaybackActiveError, type RenderLockKind } from '../transition-render-lock';

type Call = string;
function makeLock(calls: Call[]): TransitionRenderLock {
  return new TransitionRenderLock({
    deckController: {
      stopCueDeck: async () => {
        calls.push('stopCueDeck');
      },
      stopMainDeck: async () => {
        calls.push('stopMainDeck');
      },
      setArrangementRenderLock: async (held: boolean, kind: RenderLockKind) => {
        calls.push(`arrangementLock:${held}:${kind}`);
      },
    },
  });
}

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('S-190: background work steps aside for the user at the acquire', () => {
  it('stepAsideIf true: UserPlaybackActiveError, nothing stopped, the lock stays free', async () => {
    const calls: Call[] = [];
    const lock = makeLock(calls);
    const fn = jest.fn(async () => 'rendered');
    await expect(lock.withLock(fn, { kind: 'arrangement-prep', stepAsideIf: () => true, onYieldRequest: () => undefined })).rejects.toBeInstanceOf(UserPlaybackActiveError);
    expect(fn).not.toHaveBeenCalled();
    expect(calls).toEqual([]); // no deck stopped, no engine lock — the arrangement keeps playing
    expect(lock.isHeld()).toBe(false);
  });

  it('stepAsideIf false: the usual render (decks stopped, the engine lock held, then released)', async () => {
    const calls: Call[] = [];
    const lock = makeLock(calls);
    await expect(lock.withLock(async () => 'ok', { kind: 'arrangement-prep', stepAsideIf: () => false })).resolves.toBe('ok');
    expect(calls.slice(0, 3)).toEqual(['stopCueDeck', 'stopMainDeck', 'arrangementLock:true:arrangement-prep']);
  });
});

describe('S-176: whenReleased', () => {
  it('free → true at once; held → true on release; a timeout → false', async () => {
    const lock = makeLock([]);
    await expect(lock.whenReleased(10)).resolves.toBe(true);
    let release: () => void = () => undefined;
    const running = lock.withLock(() => new Promise<void>((r) => (release = r)), { kind: 'arrangement-prep' });
    await new Promise((r) => setTimeout(r, 0));
    expect(lock.isHeld()).toBe(true);
    const early = lock.whenReleased(5);
    await expect(early).resolves.toBe(false);
    const waiting = lock.whenReleased(5_000);
    release();
    await running;
    await expect(waiting).resolves.toBe(true);
  });
});
