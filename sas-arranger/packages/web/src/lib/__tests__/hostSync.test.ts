/**
 * Host sync-state store — validates raw 'sas-arranger:sync-state' payloads
 * and keeps a useSyncExternalStore-shaped snapshot. Same contract as the
 * project-context store: identical reposts (the host re-sends on every
 * token-request) must be invisible to subscribers.
 */
import { describe, expect, it, vi } from 'vitest';

import { createHostSyncStore } from '../hostSync';

const message = (phase: unknown, msg?: unknown): unknown => ({
  type: 'sas-arranger:sync-state',
  phase,
  ...(msg === undefined ? {} : { message: msg }),
});

describe('createHostSyncStore', () => {
  it('starts with a null snapshot (host never spoke = skew-safe fallback)', () => {
    expect(createHostSyncStore().getSnapshot()).toBeNull();
  });

  it('accepts a valid message and notifies subscribers', () => {
    const store = createHostSyncStore();
    const listener = vi.fn();
    store.subscribe(listener);
    store.accept(message('running', 'rendering 3/12 layers'));
    expect(store.getSnapshot()).toEqual({ phase: 'running', message: 'rendering 3/12 layers' });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('normalises a missing or empty message to null', () => {
    const store = createHostSyncStore();
    store.accept(message('idle'));
    expect(store.getSnapshot()).toEqual({ phase: 'idle', message: null });
    store.accept(message('armed', ''));
    expect(store.getSnapshot()).toEqual({ phase: 'armed', message: null });
  });

  it('ignores unknown phases, other message types, and junk', () => {
    const store = createHostSyncStore();
    const listener = vi.fn();
    store.subscribe(listener);
    store.accept(message('exploding'));
    store.accept({ type: 'sas-arranger:refresh' });
    store.accept({ type: 'sas-arranger:sync-state' });
    store.accept(null);
    store.accept('running');
    store.accept(42);
    expect(store.getSnapshot()).toBeNull();
    expect(listener).not.toHaveBeenCalled();
  });

  it('keeps the same snapshot reference and stays silent on identical reposts', () => {
    const store = createHostSyncStore();
    const listener = vi.fn();
    store.subscribe(listener);
    store.accept(message('running', 'rendering…'));
    const first = store.getSnapshot();
    store.accept(message('running', 'rendering…'));
    expect(store.getSnapshot()).toBe(first);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('notifies on a progress-message change within the same phase', () => {
    const store = createHostSyncStore();
    const listener = vi.fn();
    store.subscribe(listener);
    store.accept(message('running', 'rendering 1/12'));
    store.accept(message('running', 'rendering 2/12'));
    expect(store.getSnapshot()).toEqual({ phase: 'running', message: 'rendering 2/12' });
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('unsubscribe stops notifications', () => {
    const store = createHostSyncStore();
    const listener = vi.fn();
    const off = store.subscribe(listener);
    off();
    store.accept(message('failed', 'render lock held'));
    expect(listener).not.toHaveBeenCalled();
  });
});
