/**
 * S-331: the arrangement's gutter-meter store — the timeline reads it in a frame, so listeners must hear
 * every real change and nothing else (each notify costs the timeline an animation frame).
 */
import { createLevelsStore } from '../levels-store';

describe('createLevelsStore (S-331)', () => {
  it('starts empty; set() replaces the levels and notifies every listener once', () => {
    const store = createLevelsStore();
    expect(store.get()).toEqual({});
    const a = jest.fn();
    const b = jest.fn();
    store.subscribe(a);
    store.subscribe(b);
    store.set({ kick: 0.5, lead: 0.25 });
    expect(store.get()).toEqual({ kick: 0.5, lead: 0.25 });
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
  });

  it('the same levels again notify nobody; a changed value, an added or a dropped track do', () => {
    const store = createLevelsStore();
    const listener = jest.fn();
    store.subscribe(listener);
    store.set({ kick: 0.5 });
    store.set({ kick: 0.5 });
    expect(listener).toHaveBeenCalledTimes(1);
    store.set({ kick: 0.6 });
    store.set({ kick: 0.6, lead: 0.1 });
    store.set({ lead: 0.1 });
    store.set({});
    expect(listener).toHaveBeenCalledTimes(5);
    expect(store.get()).toEqual({});
  });

  it('an unsubscribed listener hears nothing more', () => {
    const store = createLevelsStore();
    const listener = jest.fn();
    const off = store.subscribe(listener);
    off();
    store.set({ kick: 1 });
    expect(listener).not.toHaveBeenCalled();
  });
});
