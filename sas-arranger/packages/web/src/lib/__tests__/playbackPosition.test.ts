/**
 * The playhead store carries per-frame writes without React: notify on real
 * change only, deliver the current value to late subscribers via get(), and
 * detach cleanly — a leaked listener would keep painting a dead canvas.
 */
import { describe, expect, it, vi } from 'vitest';

import { createPlaybackPositionStore } from '../playbackPosition';

describe('createPlaybackPositionStore', () => {
  it('holds the initial value and reflects writes through get()', () => {
    const store = createPlaybackPositionStore(3.5);
    expect(store.get()).toBe(3.5);
    store.set(7.25);
    expect(store.get()).toBe(7.25);
  });

  it('notifies subscribers with the new value', () => {
    const store = createPlaybackPositionStore();
    const listener = vi.fn();
    store.subscribe(listener);
    store.set(1.5);
    store.set(2);
    expect(listener.mock.calls).toEqual([[1.5], [2]]);
  });

  it('swallows equal writes — a paused rAF loop must not repaint', () => {
    const store = createPlaybackPositionStore();
    const listener = vi.fn();
    store.subscribe(listener);
    store.set(0); // equal to initial
    store.set(4);
    store.set(4);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('unsubscribe detaches exactly that listener', () => {
    const store = createPlaybackPositionStore();
    const kept = vi.fn();
    const dropped = vi.fn();
    store.subscribe(kept);
    const unsubscribe = store.subscribe(dropped);
    unsubscribe();
    store.set(9);
    expect(kept).toHaveBeenCalledWith(9);
    expect(dropped).not.toHaveBeenCalled();
  });
});
