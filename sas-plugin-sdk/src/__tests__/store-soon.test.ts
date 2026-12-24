import { storeSoon } from '../store-soon';

/** As much of a page as storeSoon asks for, so that the suite needs no DOM package: a window, and things in each other. */
class Thing {
  constructor(private readonly id: string, private readonly parent?: Thing) {}
  closest(selector: string): Thing | null { return selector === `#${this.id}` ? this : this.parent?.closest(selector) ?? null; }
}
const page = new EventTarget();
const grid = new Thing('grid');
const things = { note: new Thing('note', grid), save: new Thing('save') };
const before = { window: globalThis.window, Element: globalThis.Element };
beforeAll(() => { Object.assign(globalThis, { window: page, Element: Thing }); });
afterAll(() => { Object.assign(globalThis, before); });

describe('storeSoon', () => {
  beforeEach(() => { jest.useFakeTimers(); });
  afterEach(() => jest.useRealTimers());
  const press = (id: keyof typeof things) => page.dispatchEvent(Object.defineProperty(new Event('pointerdown'), 'target', { value: things[id] }));
  const key = (pressed: { key: string; metaKey?: boolean }) => page.dispatchEvent(Object.assign(new Event('keydown'), pressed));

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
    ['a shortcut key', () => key({ key: 'Meta', metaKey: true })],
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
    key({ key: 'a' });
    press('note');
    expect(drawn).not.toHaveBeenCalled();
    jest.advanceTimersByTime(300);
    expect(drawn).toHaveBeenCalledTimes(1);
    expect(dropped).not.toHaveBeenCalled();
  });

  it('takes the note back when the change is stored or refused, or dropped, and not before', async () => {
    jest.useRealTimers();
    for (const end of [Promise.resolve, Promise.reject]) {
      const note = jest.fn();
      let settle = (): void => {};
      storeSoon(() => new Promise<void>((resolve, reject) => { settle = end === Promise.resolve ? resolve : reject; }), 300, undefined, note).now();
      await Promise.resolve();
      expect(note).not.toHaveBeenCalled();
      settle();
      await new Promise((next) => { setTimeout(next, 0); });
      expect(note).toHaveBeenCalledTimes(1);
    }
    const dropped = jest.fn();
    storeSoon(() => undefined, 300, undefined, dropped).drop();
    expect(dropped).toHaveBeenCalledTimes(1);
  });
});
