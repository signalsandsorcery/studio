/**
 * @jest-environment node
 *
 * Every render lock also holds the engine's ARRANGEMENT render lock (S-059,
 * arrangement-rpc.md §2): `arrangement.setRenderLock({held, kind})` stops the
 * arrangement and makes arrangement.play refuse. The engine counts holders
 * per kind, so every held:true is paired with exactly one held:false — on
 * success, on failure, and on timeout.
 */
import {
  ConcurrentTransitionRenderError,
  TransitionRenderLock,
  type RenderLockKind,
} from '../transition-render-lock';

function makeLock(calls: Array<[boolean, RenderLockKind]>, fail = false): TransitionRenderLock {
  return new TransitionRenderLock({
    deckController: {
      stopCueDeck: async () => undefined,
      stopMainDeck: async () => undefined,
      setArrangementRenderLock: async (held, kind) => {
        calls.push([held, kind]);
        if (fail) throw new Error('engine gone');
      },
    },
  });
}

const flush = (): Promise<void> => new Promise((r) => setImmediate(r));

describe('render lock ↔ arrangement render lock', () => {
  it('holds the arrangement lock (same kind) for the render and releases it after', async () => {
    const calls: Array<[boolean, RenderLockKind]> = [];
    const lock = makeLock(calls);
    await lock.withLock(async () => {
      expect(calls).toEqual([[true, 'arrangement-prep']]);
    }, { kind: 'arrangement-prep' });
    await flush();
    expect(calls).toEqual([[true, 'arrangement-prep'], [false, 'arrangement-prep']]);
  });

  it('releases it when the render throws, and when it times out', async () => {
    const calls: Array<[boolean, RenderLockKind]> = [];
    const lock = makeLock(calls);
    await expect(lock.withLock(async () => { throw new Error('boom'); }, { kind: 'track-freeze' })).rejects.toThrow('boom');
    await expect(
      lock.withLock(() => new Promise<void>(() => undefined), { kind: 'scene-mastering', timeoutMs: 20 })
    ).rejects.toThrow(/timeout/);
    await flush();
    expect(calls).toEqual([
      [true, 'track-freeze'], [false, 'track-freeze'],
      [true, 'scene-mastering'], [false, 'scene-mastering'],
    ]);
  });

  it('a rejected concurrent acquisition touches nothing', async () => {
    const calls: Array<[boolean, RenderLockKind]> = [];
    const lock = makeLock(calls);
    let release!: () => void;
    const held = lock.withLock(() => new Promise<void>((r) => { release = r; }), { kind: 'arranger-push' });
    await flush();
    await expect(lock.withLock(async () => undefined, { kind: 'ableton-export' })).rejects.toBeInstanceOf(
      ConcurrentTransitionRenderError
    );
    release();
    await held;
    await flush();
    expect(calls).toEqual([[true, 'arranger-push'], [false, 'arranger-push']]);
  });

  it('an engine that cannot take the lock never blocks the render, and is not "released"', async () => {
    const calls: Array<[boolean, RenderLockKind]> = [];
    const lock = makeLock(calls, true);
    const value = await lock.withLock(async () => 42, { kind: 'track-freeze' });
    await flush();
    expect(value).toBe(42);
    expect(calls).toEqual([[true, 'track-freeze']]); // no unpaired held:false
  });

  it('works without the hook (older wiring)', async () => {
    const lock = new TransitionRenderLock({
      deckController: { stopCueDeck: async () => undefined, stopMainDeck: async () => undefined },
    });
    await expect(lock.withLock(async () => 'ok')).resolves.toBe('ok');
  });
});
