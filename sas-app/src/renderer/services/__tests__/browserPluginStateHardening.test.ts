import { describe, it, expect, beforeEach } from '@jest/globals';
import { BrowserPluginStateStore } from '../browserPluginState';

describe('BrowserPluginStateStore prototype-pollution & scanInstrumentLibrary hardening', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('guards getAllSceneData against __proto__/constructor/prototype and returns null-prototype object', () => {
    const store = new BrowserPluginStateStore();
    store.save('p1', '__proto__', { polluted: true }, 'scene-1');
    store.save('p1', 'constructor', { polluted: true }, 'scene-1');
    store.save('p1', 'prototype', { polluted: true }, 'scene-1');
    store.save('p1', 'safeKey', 'ok', 'scene-1');

    const res = store.getAllSceneData('p1', 'scene-1');
    expect(Object.getPrototypeOf(res)).toBeNull();
    expect(Object.prototype.hasOwnProperty.call(res, '__proto__')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(res, 'constructor')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(res, 'prototype')).toBe(false);
    expect(res.safeKey).toBe('ok');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('rejects __proto__/constructor/prototype in setSetting for pluginId and key', () => {
    const store = new BrowserPluginStateStore();

    for (const bad of ['__proto__', 'constructor', 'prototype']) {
      expect(store.setSetting(bad, 'k', 1)).toEqual({ success: false });
      expect(store.setSetting('p1', bad, { polluted: true })).toEqual({ success: false });
      expect(store.getSetting('p1', bad, 'fallback')).toBe('fallback');
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    expect(store.setSetting('p1', 'theme', 'dark')).toEqual({ success: true });
    expect(store.getSetting('p1', 'theme')).toBe('dark');
  });

  it('sanitizes traversal/backslash/control-char roots in scanInstrumentLibrary', () => {
    const store = new BrowserPluginStateStore();

    expect(store.invoke('p1', 'scanInstrumentLibrary', ['../../etc/passwd']).result).toEqual({
      root: 'opfs://browser-packs',
      version: '',
      flat: [],
      folders: [],
    });
    expect(store.invoke('p1', 'scanInstrumentLibrary', ['C:\\Windows\\System32']).result).toEqual({
      root: 'opfs://browser-packs',
      version: '',
      flat: [],
      folders: [],
    });
    expect(store.invoke('p1', 'scanInstrumentLibrary', ['bad\x00root']).result).toEqual({
      root: 'opfs://browser-packs',
      version: '',
      flat: [],
      folders: [],
    });
    expect(store.invoke('p1', 'scanInstrumentLibrary', ['opfs://browser-packs/drums']).result).toEqual({
      root: 'opfs://browser-packs/drums',
      version: '',
      flat: [],
      folders: [],
    });
  });

  it('handles setTrackName in invoke() and persists renamed track', () => {
    const store = new BrowserPluginStateStore();
    const created = store.invoke('p1', 'createTrack', [{ name: 'E2E Pad', role: 'chords' }], 'scene-1');
    expect(created.handled).toBe(true);
    const trackId = (created.result as { id: string }).id;

    const renamed = store.invoke('p1', 'setTrackName', [trackId, 'Warm Pad'], 'scene-1');
    expect(renamed.handled).toBe(true);
    const info = store.invoke('p1', 'getTrackInfo', [trackId], 'scene-1');
    expect((info.result as { name: string }).name).toBe('Warm Pad');
  });
});
