/**
 * Host project context store — validates raw 'sas-arranger:project-context'
 * payloads and keeps a useSyncExternalStore-shaped snapshot. The referential
 * stability cases pin the contract the follower depends on: identical
 * reposts (the host re-sends on every token-request) must be invisible.
 */
import { describe, expect, it, vi } from 'vitest';

import { createHostProjectStore } from '../hostProject';

const message = (documentId: unknown, title?: unknown): unknown => ({
  type: 'sas-arranger:project-context',
  documentId,
  ...(title === undefined ? {} : { title }),
});

describe('createHostProjectStore', () => {
  it('starts with a null snapshot', () => {
    expect(createHostProjectStore().getSnapshot()).toBeNull();
  });

  it('accepts a valid message and notifies subscribers', () => {
    const store = createHostProjectStore();
    const listener = vi.fn();
    store.subscribe(listener);
    store.accept(message('doc-1', 'Funk Beats'));
    expect(store.getSnapshot()).toEqual({ documentId: 'doc-1', title: 'Funk Beats' });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('ignores non-objects, null, and unrelated message types', () => {
    const store = createHostProjectStore();
    const listener = vi.fn();
    store.subscribe(listener);
    store.accept(null);
    store.accept('sas-arranger:project-context');
    store.accept(42);
    store.accept({ type: 'sas-arranger:refresh' });
    store.accept({ type: 'sas-arranger:token', token: 'x' });
    expect(store.getSnapshot()).toBeNull();
    expect(listener).not.toHaveBeenCalled();
  });

  it('ignores messages with a missing, empty, or non-string documentId', () => {
    const store = createHostProjectStore();
    const listener = vi.fn();
    store.subscribe(listener);
    store.accept({ type: 'sas-arranger:project-context' });
    store.accept(message(''));
    store.accept(message(7));
    store.accept(message(null));
    expect(store.getSnapshot()).toBeNull();
    expect(listener).not.toHaveBeenCalled();
  });

  it('coerces a non-string or absent title to null', () => {
    const store = createHostProjectStore();
    store.accept(message('doc-1', 42));
    expect(store.getSnapshot()).toEqual({ documentId: 'doc-1', title: null });
    store.accept(message('doc-2'));
    expect(store.getSnapshot()).toEqual({ documentId: 'doc-2', title: null });
  });

  it('keeps the SAME snapshot reference and stays silent on an identical repost', () => {
    const store = createHostProjectStore();
    const listener = vi.fn();
    store.accept(message('doc-1', 'Funk Beats'));
    const first = store.getSnapshot();
    store.subscribe(listener);
    store.accept(message('doc-1', 'Funk Beats'));
    expect(store.getSnapshot()).toBe(first);
    expect(listener).not.toHaveBeenCalled();
  });

  it('publishes a new snapshot and notifies when documentId changes', () => {
    const store = createHostProjectStore();
    const listener = vi.fn();
    store.accept(message('doc-1', 'Funk Beats'));
    store.subscribe(listener);
    store.accept(message('doc-2', 'Funk Beats'));
    expect(store.getSnapshot()).toEqual({ documentId: 'doc-2', title: 'Funk Beats' });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('publishes a new snapshot and notifies when only the title changes', () => {
    const store = createHostProjectStore();
    const listener = vi.fn();
    store.accept(message('doc-1', 'Funk Beats'));
    store.subscribe(listener);
    store.accept(message('doc-1', 'Funkier Beats'));
    expect(store.getSnapshot()).toEqual({ documentId: 'doc-1', title: 'Funkier Beats' });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('stops notifying after unsubscribe', () => {
    const store = createHostProjectStore();
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    unsubscribe();
    store.accept(message('doc-1'));
    expect(listener).not.toHaveBeenCalled();
  });
});
