/**
 * S-645: `windowApprovalPresence` — "an approval consumer is attached" means a live, visible window with a live
 * renderer, not merely a window object; and a pending approval learns when that window goes away.
 */
import { EventEmitter } from 'events';
import type { BrowserWindow } from 'electron';
import { windowApprovalPresence } from '../approval-presence';

interface FakeWindow extends EventEmitter {
  destroyed: boolean;
  visible: boolean;
  minimized: boolean;
  webContents: EventEmitter & { destroyed: boolean; crashed: boolean; isDestroyed(): boolean; isCrashed(): boolean };
  isDestroyed(): boolean;
  isVisible(): boolean;
  isMinimized(): boolean;
}

function fakeWindow(): FakeWindow {
  const contents = Object.assign(new EventEmitter(), {
    destroyed: false,
    crashed: false,
    isDestroyed(this: { destroyed: boolean }): boolean {
      return this.destroyed;
    },
    isCrashed(this: { crashed: boolean }): boolean {
      return this.crashed;
    },
  });
  return Object.assign(new EventEmitter(), {
    destroyed: false,
    visible: true,
    minimized: false,
    webContents: contents,
    isDestroyed(this: FakeWindow): boolean {
      return this.destroyed;
    },
    isVisible(this: FakeWindow): boolean {
      return this.visible;
    },
    isMinimized(this: FakeWindow): boolean {
      return this.minimized;
    },
  });
}

const asWindow = (w: FakeWindow | null): BrowserWindow | null => w as unknown as BrowserWindow | null;

describe('windowApprovalPresence.isAttached', () => {
  it('no window → not attached', () => {
    expect(windowApprovalPresence(() => null).isAttached()).toBe(false);
  });

  it('Cmd-H (the app hidden, window not visible) still counts as attached', () => {
    const w = fakeWindow();
    w.visible = false;
    let appHidden = true;
    const p = windowApprovalPresence(() => asWindow(w), () => appHidden);
    expect(p.isAttached()).toBe(true);
    appHidden = false;
    expect(p.isAttached()).toBe(false);
  });

  it('a live visible window → attached; minimised still counts', () => {
    const w = fakeWindow();
    const p = windowApprovalPresence(() => asWindow(w));
    expect(p.isAttached()).toBe(true);
    w.visible = false;
    w.minimized = true;
    expect(p.isAttached()).toBe(true);
  });

  it.each([
    ['hidden (closed on macOS)', (w: FakeWindow): void => void (w.visible = false)],
    ['destroyed', (w: FakeWindow): void => void (w.destroyed = true)],
    ['renderer destroyed', (w: FakeWindow): void => void (w.webContents.destroyed = true)],
    ['renderer crashed', (w: FakeWindow): void => void (w.webContents.crashed = true)],
  ])('a window that is %s → not attached', (_label, mutate) => {
    const w = fakeWindow();
    mutate(w);
    expect(windowApprovalPresence(() => asWindow(w)).isAttached()).toBe(false);
  });

  it('a window whose probes throw → not attached', () => {
    const w = fakeWindow();
    w.isVisible = (): boolean => {
      throw new Error('Object has been destroyed');
    };
    expect(windowApprovalPresence(() => asWindow(w)).isAttached()).toBe(false);
  });
});

const nextTurn = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe('windowApprovalPresence.watchDetach', () => {
  it.each([
    ['close (to the dock: hidden by the close handler)', (w: FakeWindow): boolean => {
      w.visible = false;
      return w.emit('close');
    }],
    ['hide (window hidden, app not hidden)', (w: FakeWindow): boolean => {
      w.visible = false;
      return w.emit('hide');
    }],
  ])('re-checks on %s and fires once when no longer attached', async (_label, fire) => {
    const w = fakeWindow();
    const onDetach = jest.fn();
    windowApprovalPresence(() => asWindow(w)).watchDetach(onDetach);
    fire(w);
    expect(onDetach).not.toHaveBeenCalled(); // decided on the next turn, after the close handler ran
    await nextTurn();
    fire(w);
    await nextTurn();
    expect(onDetach).toHaveBeenCalledTimes(1);
    expect(w.listenerCount('hide') + w.listenerCount('close') + w.listenerCount('closed')).toBe(0);
  });

  it('Cmd-H (hide events while the app is hidden) does NOT detach', async () => {
    const w = fakeWindow();
    const onDetach = jest.fn();
    windowApprovalPresence(() => asWindow(w), () => true).watchDetach(onDetach);
    w.visible = false;
    w.emit('hide');
    await nextTurn();
    expect(onDetach).not.toHaveBeenCalled();
  });

  it('a close that was prevented without hiding does NOT detach', async () => {
    const w = fakeWindow();
    const onDetach = jest.fn();
    windowApprovalPresence(() => asWindow(w)).watchDetach(onDetach);
    w.emit('close');
    await nextTurn();
    expect(onDetach).not.toHaveBeenCalled();
  });

  it.each([
    ['closed', (w: FakeWindow): boolean => w.emit('closed')],
    ['render-process-gone', (w: FakeWindow): boolean => w.webContents.emit('render-process-gone')],
    ['destroyed', (w: FakeWindow): boolean => w.webContents.emit('destroyed')],
  ])('fires at once on %s and releases every listener', (_label, fire) => {
    const w = fakeWindow();
    const onDetach = jest.fn();
    windowApprovalPresence(() => asWindow(w)).watchDetach(onDetach);
    fire(w);
    fire(w);
    w.emit('closed');
    expect(onDetach).toHaveBeenCalledTimes(1);
    expect(w.listenerCount('hide') + w.listenerCount('close') + w.listenerCount('closed')).toBe(0);
    expect(w.webContents.listenerCount('render-process-gone') + w.webContents.listenerCount('destroyed')).toBe(0);
  });

  it('the unsubscribe releases the listeners without firing', () => {
    const w = fakeWindow();
    const onDetach = jest.fn();
    const stop = windowApprovalPresence(() => asWindow(w)).watchDetach(onDetach);
    stop();
    w.visible = false;
    w.emit('close');
    w.emit('closed');
    expect(onDetach).not.toHaveBeenCalled();
    expect(w.listenerCount('hide') + w.listenerCount('close') + w.listenerCount('closed')).toBe(0);
  });

  it('watching a window that is already gone fires at once', () => {
    const onDetach = jest.fn();
    windowApprovalPresence(() => null).watchDetach(onDetach);
    expect(onDetach).toHaveBeenCalledTimes(1);
  });
});
