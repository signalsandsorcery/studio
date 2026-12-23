/**
 * Regression: the macOS window close/reopen cycle must not re-run createWindow()'s
 * one-time process-global init.
 *
 * Field crash (output.log 37763-38344): on macOS, closing the window did not quit
 * the app; reopening re-ran createWindow(), which re-registered the sas-plugin://
 * protocol and the ipcMain handlers. The second registration threw "Attempted to
 * register a second handler for 'settings:get'" — an unhandled rejection that
 * aborted createWindow() before the renderer loaded (black screen that never
 * recovered), while the audio engine sat dead in an endless ECONNREFUSED loop.
 *
 * The fix keeps ONE window alive: hide it on close, re-show it on reactivation,
 * so createWindow() (and its one-time init) runs exactly once. These tests lock
 * the two decision points of that policy — if either regresses to the old
 * destroy-and-recreate behaviour, the black screen returns.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect } from '@jest/globals';
import {
  localRendererRecovery,
  rendererLaunchPolicy,
  shouldHideWindowOnClose,
  shouldReuseExistingWindow,
} from '../window-lifecycle-policy';

describe('window lifecycle policy (black-screen regression)', () => {
  describe('shouldHideWindowOnClose', () => {
    it('hides (keeps window + engine alive) on macOS when not quitting', () => {
      // The load-bearing case: a plain window close on macOS must NOT destroy the
      // window, or reopening re-runs createWindow() and crashes.
      expect(shouldHideWindowOnClose('darwin', false)).toBe(true);
    });

    it('allows the window to close on macOS during a real quit', () => {
      // Cmd-Q / before-quit sets isQuitting — the window must actually close so
      // the app can exit (otherwise the app becomes un-quittable).
      expect(shouldHideWindowOnClose('darwin', true)).toBe(false);
    });

    it('never hides on non-macOS platforms (window-all-closed quits there)', () => {
      expect(shouldHideWindowOnClose('win32', false)).toBe(false);
      expect(shouldHideWindowOnClose('linux', false)).toBe(false);
    });
  });

  describe('shouldReuseExistingWindow', () => {
    it('reuses a live window instead of creating a second one', () => {
      const liveWindow = { isDestroyed: () => false };
      // Reuse (re-show) — must NOT fall through to createWindow() again.
      expect(shouldReuseExistingWindow(liveWindow)).toBe(true);
    });

    it('does not reuse a destroyed window', () => {
      const destroyedWindow = { isDestroyed: () => true };
      expect(shouldReuseExistingWindow(destroyedWindow)).toBe(false);
    });

    it('does not reuse when there is no window', () => {
      expect(shouldReuseExistingWindow(null)).toBe(false);
      expect(shouldReuseExistingWindow(undefined)).toBe(false);
    });
  });
});

describe('renderer launch policy', () => {
  const local = 'http://localhost:5173';
  const explicit = 'http://localhost:4199';
  for (const nodeEnv of [undefined, 'development', 'production']) {
    for (const url of [undefined, '', explicit]) {
      const env = { NODE_ENV: nodeEnv, VITE_DEV_SERVER_URL: url };
      it(`packaged always uses local files with mode ${nodeEnv} and URL ${String(url)}`, () => {
        expect(rendererLaunchPolicy(true, env)).toEqual({ developmentUrl: null, startTestServer: false });
        expect(rendererLaunchPolicy(true, { ...env, ENABLE_TEST_SERVER: 'true' }))
          .toEqual({ developmentUrl: null, startTestServer: true });
      });
      it(`unpackaged preserves existing mode ${nodeEnv} and URL ${String(url)}`, () => {
        const expected = url || (nodeEnv === 'production' ? null : local);
        expect(rendererLaunchPolicy(false, env)).toEqual({
          developmentUrl: expected,
          startTestServer: expected !== null,
        });
      });
    }
  }
  it('does not read development settings in a packaged launch', () => {
    const env = { get VITE_DEV_SERVER_URL(): string { throw new Error('development setting read'); } };
    expect(rendererLaunchPolicy(true, env)).toEqual({ developmentUrl: null, startTestServer: false });
  });
});

it('uses the launch policy for both the window and the test server without logging the environment URL', () => {
  const main = readFileSync(join(__dirname, '../index.ts'), 'utf8');
  expect(main).toContain('rendererLaunchPolicy(app.isPackaged, process.env)');
  expect(main).not.toContain('VITE_DEV_SERVER_URL');
  expect(main).toContain('if (developmentUrl)');
  expect(main).toContain('mainWindow.loadURL(developmentUrl)');
  expect(main).toContain('load: () => win.loadFile(indexPath)');
  expect(main).toContain('if (startTestServer)');
});

describe('local renderer recovery', () => {
  function setup() {
    const events: string[] = [];
    const port = {
      live: () => true,
      visible: () => true,
      load: (): Promise<void> => Promise.reject(new Error('loading failed')),
      report: (stage: string) => events.push(stage),
      prompt: (retry: boolean) => { events.push(retry ? 'offer' : 'final'); return Promise.resolve(true); },
      quit: () => events.push('quit'),
    };
    return { port, events, owner: localRendererRecovery(port) };
  }

  it('serializes attempts and offers one retry even for repeated failure', async () => {
    const { owner, events } = setup();
    await Promise.all([owner.start(), owner.start(), owner.present()]);
    await owner.start();
    expect(events).toEqual(['load', 'offer', 'load', 'final', 'quit']);
  });

  it('recovers on the same owner and never reloads on show', async () => {
    const { port, owner, events } = setup();
    let attempts = 0;
    port.load = () => ++attempts === 1 ? Promise.reject(null) : Promise.resolve();
    await owner.start();
    await owner.present();
    expect(attempts).toBe(2);
    expect(events).toEqual(['load', 'offer']);
  });

  it.each([{ code: 'ERR_ABORTED' }, { errno: -3 }])('ignores intentional cancellation %j', async error => {
    const { port, owner, events } = setup();
    port.load = () => Promise.reject(error);
    await owner.start();
    expect(events).toEqual([]);
  });

  it('defers a hidden failure until explicit activation', async () => {
    const { port, owner, events } = setup();
    port.visible = () => false;
    await owner.start();
    expect(events).toEqual(['load']);
    port.visible = () => true;
    port.prompt = async () => false;
    await owner.present();
    expect(events).toEqual(['load', 'quit']);
  });

  it('discards a stale sheet answer across hide and show', async () => {
    const { port, owner, events } = setup();
    let count = 0;
    port.prompt = async () => {
      if (++count === 1) { owner.hidden(); await owner.present(); return true; }
      return false;
    };
    await owner.start();
    expect(count).toBe(2);
    expect(events).toEqual(['load', 'quit']);
  });

  it('does nothing on ownership loss during navigation or dialog', async () => {
    const { port, owner, events } = setup();
    const pending = owner.start();
    port.live = () => false;
    await pending;
    expect(events).toEqual([]);
    const second = setup();
    second.port.prompt = async () => { second.port.live = () => false; return true; };
    await second.owner.start();
    expect(second.events).toEqual(['load']);
  });

  it('uses normal quit when the dialog fails', async () => {
    const { port, owner, events } = setup();
    port.prompt = async () => { throw new Error('no dialog'); };
    await owner.start();
    expect(events).toEqual(['load', 'dialog', 'quit']);
  });
});

it('binds one independent recovery owner to the local window only', () => {
  const main = readFileSync(join(__dirname, '../index.ts'), 'utf8');
  const start = main.indexOf('const win = ownedStartupWindow;');
  const end = main.indexOf('void recovery.start();', start);
  expect(start).toBeGreaterThan(main.indexOf('mainWindow.loadURL(developmentUrl)'));
  expect(end).toBeGreaterThan(start);
  const block = main.slice(start, end);
  expect(block).toContain("win.webContents.on('did-fail-load'");
  expect(block).toContain('!isQuitting && !isServerMode()');
  expect(block).toContain('quit: () => app.quit()');
  expect(block).not.toMatch(/createWindow\(|app\.exit\(|ipcMain|audioEngineManager/);
  for (const event of ['show', 'hide', 'restore', 'minimize']) {
    expect(block).toContain("win.on('" + event + "'");
    expect(block).toContain("win.off('" + event + "'");
  }
});

it('restores recovery after a cancelled normal quit without a second automatic load', async () => {
  let prompts = 0;
  let attempts = 0;
  let quits = 0;
  const owner = localRendererRecovery({
    live: () => true, visible: () => true, report: () => {},
    load: async () => { if (++attempts === 1) throw new Error('missing'); },
    prompt: async () => ++prompts === 2,
    quit: () => { quits++; },
  });
  await owner.start();
  await owner.present();
  expect([prompts, attempts, quits]).toEqual([1, 1, 1]);
  await owner.quitCancelled();
  await owner.quitCancelled();
  expect([prompts, attempts, quits]).toEqual([2, 2, 1]);
});
