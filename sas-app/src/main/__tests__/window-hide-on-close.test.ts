/**
 * macOS window close = hide, and the plugin/FX editor windows close with it
 * (S-046, D-031).
 *
 * Steve: "When I add a plugin, fx or synth, close the app, the plugin or fx
 * GUI remains open. [...] Ideally we kill them." He chose "Hide, close plugin
 * windows": the S&S window hides (engine stays resident, playback stops) and
 * every native editor window closes.
 *
 * Contract:
 *   - the window hides FIRST and synchronously;
 *   - playback stop and close-all-editors are both fired, never awaited;
 *   - a close-all that hangs, throws, rejects, or meets an engine that predates
 *     the RPC (METHOD_NOT_FOUND) never holds or breaks the hide.
 */

import { describe, it, expect, jest, afterEach } from '@jest/globals';
import { hideWindowOnClose } from '../window-hide-on-close';
import { closeAllPluginEditorsBounded } from '../services/plugin-editor-lifecycle';
import { EngineClient } from '../../audio-engine/engine-client';

function makeWindow(): { hide: jest.Mock<() => void> } {
  return { hide: jest.fn<() => void>() };
}

// jsdom has no setImmediate; a zero timer lets queued rejections settle.
const flush = (): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  jest.restoreAllMocks();
});

describe('hideWindowOnClose', () => {
  it('hides the window, stops playback and closes every plugin editor', () => {
    const win = makeWindow();
    const stopAllPlayback = jest.fn(async (): Promise<void> => undefined);
    const closeAllPluginEditors = jest.fn(async (): Promise<unknown> => ({ status: 'closed', closed: 2 }));

    hideWindowOnClose(win, { stopAllPlayback, closeAllPluginEditors });

    expect(win.hide).toHaveBeenCalledTimes(1);
    expect(stopAllPlayback).toHaveBeenCalledTimes(1);
    expect(closeAllPluginEditors).toHaveBeenCalledTimes(1);
  });

  it('hides first, before either engine effect starts', () => {
    const order: string[] = [];
    const win = { hide: (): void => void order.push('hide') };

    hideWindowOnClose(win, {
      stopAllPlayback: async (): Promise<void> => void order.push('stop'),
      closeAllPluginEditors: async (): Promise<unknown> => order.push('close-editors'),
    });

    expect(order[0]).toBe('hide');
    expect(order).toContain('close-editors');
  });

  it('still hides, and returns at once, when close-all never settles', () => {
    const win = makeWindow();
    const hung = new Promise<unknown>(() => undefined);

    const result = hideWindowOnClose(win, {
      stopAllPlayback: async (): Promise<void> => undefined,
      closeAllPluginEditors: () => hung,
    });

    expect(result).toBeUndefined();
    expect(win.hide).toHaveBeenCalledTimes(1);
  });

  it('still hides when close-all throws synchronously or rejects', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const win = makeWindow();

    expect(() =>
      hideWindowOnClose(win, {
        stopAllPlayback: async (): Promise<void> => undefined,
        closeAllPluginEditors: (): Promise<unknown> => {
          throw new Error('sync boom');
        },
      })
    ).not.toThrow();
    hideWindowOnClose(win, {
      stopAllPlayback: async (): Promise<void> => undefined,
      closeAllPluginEditors: async (): Promise<unknown> => {
        throw new Error('async boom');
      },
    });
    await flush();

    expect(win.hide).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalled();
  });

  it('an engine that predates plugin.closeAllEditors (METHOD_NOT_FOUND) is a no-op; the window still hides', async () => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const engine = new EngineClient({ enginePort: 1 });
    (engine as unknown as { sendRequest: () => Promise<unknown> }).sendRequest = async () => ({
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32601, message: 'Method not found: plugin.closeAllEditors' },
    });
    let fired: Promise<unknown> | undefined;
    const win = makeWindow();

    hideWindowOnClose(win, {
      stopAllPlayback: async (): Promise<void> => undefined,
      closeAllPluginEditors: (): Promise<unknown> => {
        fired = closeAllPluginEditorsBounded('window-hide', 500, { getEngine: async () => engine });
        return fired;
      },
    });

    expect(win.hide).toHaveBeenCalledTimes(1);
    expect(fired).toBeDefined();
    await expect(fired).resolves.toEqual({ status: 'unsupported' });
    expect(warn).not.toHaveBeenCalled();
  });
});
