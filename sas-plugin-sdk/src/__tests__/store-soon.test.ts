/** @jest-environment jsdom */
import { storeSoon } from '../store-soon';

describe('storeSoon', () => {
  beforeEach(() => { jest.useFakeTimers(); document.body.innerHTML = '<div id="grid"><i id="note"></i></div><button id="save"></button>'; });
  afterEach(() => jest.useRealTimers());
  const press = (id: string) => document.getElementById(id)!.dispatchEvent(new Event('pointerdown', { bubbles: true }));

  it('stores once, after its delay', () => {
    const store = jest.fn();
    storeSoon(store, 300);
    jest.advanceTimersByTime(299);
    expect(store).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    press('save');
    expect(store).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a press elsewhere', () => press('save')],
    ['a shortcut key', () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Meta', metaKey: true }))],
    ['a page that goes away', () => window.dispatchEvent(new Event('pagehide'))],
    ['a quit, which is told that something waited', () => { expect(window.dispatchEvent(new Event('sas:store-now', { cancelable: true }))).toBe(false); }],
  ])('%s stores everything that waits, at once and once', (_what, turn) => {
    const [first, second] = [jest.fn(), jest.fn()];
    storeSoon(first, 300, '#grid');
    storeSoon(second, 500);
    turn();
    expect([first.mock.calls.length, second.mock.calls.length]).toEqual([1, 1]);
    jest.advanceTimersByTime(1000);
    expect([first.mock.calls.length, second.mock.calls.length]).toEqual([1, 1]);
  });

  it('typing, a press inside its own place, and a dropped change store nothing early', () => {
    const [drawn, dropped] = [jest.fn(), jest.fn()];
    storeSoon(drawn, 300, '#grid');
    storeSoon(dropped, 300).drop();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }));
    press('note');
    expect(drawn).not.toHaveBeenCalled();
    jest.advanceTimersByTime(300);
    expect(drawn).toHaveBeenCalledTimes(1);
    expect(dropped).not.toHaveBeenCalled();
  });
});
