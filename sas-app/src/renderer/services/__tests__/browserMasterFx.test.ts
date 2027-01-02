import { STORAGE_FULL } from '../browserStoredRecords';
import { describe, it, expect, beforeEach } from '@jest/globals';
import {
  BrowserMasterFxStore,
  readMasterFx,
} from '../browserMasterFx';
import type { StorageLike } from '../browserProjectPersistence';

class MemoryStorage implements StorageLike {
  private map = new Map<string, string>();
  public throwOnSet: Error | null = null;

  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    if (this.throwOnSet) throw this.throwOnSet;
    this.map.set(key, value);
  }

  removeItem(key: string): void {
    this.map.delete(key);
  }
}

describe('BrowserMasterFxStore', () => {
  let store: MemoryStorage;

  beforeEach(() => {
    store = new MemoryStorage();
  });

  it('offers the built-in effects that suit a master, and supports full CRUD + persistence', () => {
    const fx = new BrowserMasterFxStore(store);
    const avail = fx.listAvailableFx();
    expect(avail.available).toBe(true);
    expect(avail.fx.map((x) => x.id)).toEqual(['web-equalizer', 'web-compressor-2', 'web-limiter-2', 'web-reverb-2']);

    expect(fx.loadFx('web-eq-3band').success).toBe(true);
    expect(fx.loadFx('web-compressor').success).toBe(true);
    expect(fx.loadFx('web-limiter', 1).success).toBe(true);
    expect(fx.listFx().fx.map((x) => x.id)).toEqual([
      'web-eq-3band',
      'web-limiter',
      'web-compressor',
    ]);

    expect(fx.setFxEnabled('web-limiter', false).success).toBe(true);
    expect(fx.getStatus().active).toBe(true);

    // Reloading from localStorage preserves order and enabled flags.
    const reloaded = new BrowserMasterFxStore(store);
    expect(reloaded.listFx().fx.map((x) => [x.id, x.enabled])).toEqual([
      ['web-eq-3band', true],
      ['web-limiter', false],
      ['web-compressor', true],
    ]);

    expect(reloaded.removeFx('web-limiter').success).toBe(true);
    expect(reloaded.listFx().fx.map((x) => x.id)).toEqual(['web-eq-3band', 'web-compressor']);
  });

  it('enforces safe bounds on loadFx, moveFx, removeFx, and setFxEnabled', () => {
    const fx = new BrowserMasterFxStore(store);
    expect(fx.loadFx('unknown-plugin').success).toBe(false);
    expect(fx.loadFx('web-eq-3band', 5).success).toBe(false);
    expect(fx.loadFx('web-eq-3band').success).toBe(true);
    expect(fx.loadFx('web-eq-3band').success).toBe(false); // duplicate
    expect(fx.loadFx('web-reverb').success).toBe(true);

    expect(fx.moveFx(-1, 0).success).toBe(false);
    expect(fx.moveFx(0, 99).success).toBe(false);
    expect(fx.moveFx('missing-id', 0).success).toBe(false);
    expect(fx.moveFx(0, 1).success).toBe(true);
    expect(fx.listFx().fx.map((x) => x.id)).toEqual(['web-reverb', 'web-eq-3band']);

    expect(fx.removeFx('missing-id').success).toBe(false);
    expect(fx.removeFx(5).success).toBe(false);
    expect(fx.setFxEnabled('missing-id', false).success).toBe(false);
  });

  it('tells an open drawer when the saved effects are read again', () => {
    const storage = new MemoryStorage();
    const shown = new BrowserMasterFxStore(storage);
    const heard: string[][] = [];
    shown.onChanged((fx) => heard.push(fx.map(({ name }) => name)));
    new BrowserMasterFxStore(storage).loadFx('web-reverb-2'); // saved by another page of this browser
    shown.applyPersisted();
    expect(heard).toEqual([['Reverb']]);
  });

  it('names an effect from before apart from the one of today', () => {
    const store = new BrowserMasterFxStore(new MemoryStorage());
    store.applyPersisted({ fx: ['web-compressor', 'web-compressor-2', 'web-eq-3band'].map((pluginId) => ({ pluginId, enabled: true })) });
    expect(store.listFx().fx.map(({ name }) => name)).toEqual(['Compressor (older)', 'Compressor', '3-Band EQ (older)']);
    expect(store.listAvailableFx().fx.filter(({ name }) => name.includes('older'))).toEqual([]);
  });

  it('round-trips applyPersisted(captureState()) identically and surfaces quota errors', () => {
    const fx = new BrowserMasterFxStore(store);
    fx.loadFx('web-eq-3band');
    fx.loadFx('web-reverb');
    fx.setFxEnabled('web-reverb', false);

    const snap = fx.captureState();
    const rehydrated = new BrowserMasterFxStore(new MemoryStorage());
    expect(rehydrated.applyPersisted(snap).success).toBe(true);
    expect(rehydrated.captureState()).toEqual(snap);

    store.throwOnSet = new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    const quotaFail = fx.loadFx('web-limiter');
    expect(quotaFail.success).toBe(false);
    expect(quotaFail.error).toBe(STORAGE_FULL);
    expect(fx.listFx().fx.map((x) => x.id)).toEqual(['web-eq-3band', 'web-reverb']);
  });

  it('drops unknown param keys and handles throwing localStorage getter', () => {
    const hydrated = readMasterFx({
      version: 1,
      fx: [
        {
          id: 'web-eq-3band',
          enabled: true,
          params: { lowGainDb: 3, __proto__: 999, unknownParam: 42 },
        },
      ],
    });
    expect(hydrated).toHaveLength(1);
    expect(hydrated[0].params).toEqual({ lowGainDb: 3, midGainDb: 0, highGainDb: 0 });
    expect(Object.prototype.hasOwnProperty.call(hydrated[0].params, 'unknownParam')).toBe(false);

    const desc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get() {
        throw new Error('SecurityError');
      },
    });
    try {
      const fx = new BrowserMasterFxStore();
      expect(fx.listFx().fx).toEqual([]);
      expect(fx.loadFx('web-eq-3band').success).toBe(true);
    } finally {
      if (desc) {
        Object.defineProperty(globalThis, 'localStorage', desc);
      } else {
        delete (globalThis as Record<string, unknown>).localStorage;
      }
    }
  });
});
