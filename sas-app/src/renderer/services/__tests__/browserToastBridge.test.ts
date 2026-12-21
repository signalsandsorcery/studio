/**
 * Focused unit tests for browserToastBridge.ts (`sas:plugin-toast` listener & subscribers).
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { BrowserPluginStateStore } from '../browserPluginState';
import {
  installBrowserToastBridge,
  normalizePluginToastDetail,
  subscribeBrowserToasts,
  type BrowserToastPayload,
} from '../browserToastBridge';

describe('browserToastBridge', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('normalizes toast detail safely', () => {
    const p = normalizePluginToastDetail({
      pluginId: '@signalsandsorcery/drum-generator',
      type: 'warning',
      title: 'Select SCENE',
      message: 'Pick one',
    });
    expect(p).toEqual(
      expect.objectContaining({
        pluginId: '@signalsandsorcery/drum-generator',
        type: 'warning',
        title: 'Select SCENE',
        message: 'Pick one',
      }),
    );

    const fallback = normalizePluginToastDetail({ type: 'bogus', message: 'Saved' });
    expect(fallback.type).toBe('info');
    expect(fallback.title).toBe('Saved');
    expect(fallback.message).toBe('Saved');
  });

  it('forwards BrowserPluginStateStore.showToast CustomEvents to callback and subscribers and cleans up', () => {
    const receivedCb: BrowserToastPayload[] = [];
    const receivedSub: BrowserToastPayload[] = [];
    const unsub = subscribeBrowserToasts((t) => receivedSub.push(t));
    const uninstall = installBrowserToastBridge((t) => receivedCb.push(t));

    try {
      const store = new BrowserPluginStateStore();
      store.invoke('@signalsandsorcery/loops', 'showToast', ['success', 'Exported', 'Saved .sasplay']);
      expect(receivedCb).toHaveLength(1);
      expect(receivedSub).toHaveLength(1);
      expect(receivedCb[0]).toEqual(
        expect.objectContaining({
          pluginId: '@signalsandsorcery/loops',
          type: 'success',
          title: 'Exported',
          message: 'Saved .sasplay',
        }),
      );
    } finally {
      unsub();
      uninstall();
    }

    // After uninstall/unsub, further events are not delivered
    const store2 = new BrowserPluginStateStore();
    store2.invoke('@signalsandsorcery/loops', 'showToast', ['error', 'After cleanup']);
    expect(receivedCb).toHaveLength(1);
    expect(receivedSub).toHaveLength(1);
  });

  it('returns a no-op cleanup when target is null', () => {
    const cleanup = installBrowserToastBridge(jest.fn(), null);
    expect(() => cleanup()).not.toThrow();
  });
});
