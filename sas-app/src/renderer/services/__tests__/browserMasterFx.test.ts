import { STORAGE_FULL } from '../browserStoredRecords';
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import {
  BrowserMasterFxStore,
  WEB_AUDIO_MASTER_FX,
  hydrateMasterFxState,
  serializeMasterFxState,
} from '../browserMasterFx';
import type { WebAudioContextLike } from '../browserMasterFxAudio';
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

  it('lists honest Web Audio-compatible FX descriptors and supports full CRUD + persistence', () => {
    const fx = new BrowserMasterFxStore(store);
    const avail = fx.listAvailableFx();
    expect(avail.available).toBe(true);
    expect(avail.fx.map((x) => x.id)).toEqual(WEB_AUDIO_MASTER_FX.map((x) => x.id));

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

  it('round-trips applyPersisted(captureState()) identically and surfaces quota errors', () => {
    const fx = new BrowserMasterFxStore(store);
    fx.loadFx('web-eq-3band');
    fx.loadFx('web-reverb');
    fx.setFxEnabled('web-reverb', false);

    const snap = fx.captureState();
    const rehydrated = new BrowserMasterFxStore(new MemoryStorage());
    expect(rehydrated.applyPersisted(snap).success).toBe(true);
    expect(rehydrated.captureState()).toEqual(snap);
    expect(serializeMasterFxState(hydrateMasterFxState(snap))).toEqual(snap);

    store.throwOnSet = new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    const quotaFail = fx.loadFx('web-limiter');
    expect(quotaFail.success).toBe(false);
    expect(quotaFail.error).toBe(STORAGE_FULL);
    expect(fx.listFx().fx.map((x) => x.id)).toEqual(['web-eq-3band', 'web-reverb']);
  });

  it('syncs Web Audio graph lifecycle across loadFx -> moveFx -> setFxEnabled(false) -> removeFx', () => {
    const created: Array<{ kind: string; connect: jest.Mock; disconnect: jest.Mock; tag?: string }> = [];
    const mockCtx: WebAudioContextLike = {
      createBiquadFilter: () => {
        const n = {
          kind: 'biquad',
          type: 'lowpass' as BiquadFilterType,
          frequency: { value: 350 },
          Q: { value: 1 },
          gain: { value: 0 },
          connect: jest.fn(),
          disconnect: jest.fn(),
        };
        created.push(n);
        return n;
      },
      createDynamicsCompressor: () => {
        const n = {
          kind: 'comp',
          threshold: { value: -24 },
          knee: { value: 30 },
          ratio: { value: 12 },
          attack: { value: 0.003 },
          release: { value: 0.25 },
          connect: jest.fn(),
          disconnect: jest.fn(),
        };
        created.push(n);
        return n;
      },
      createGain: () => {
        const n = {
          kind: 'gain',
          gain: { value: 1 },
          connect: jest.fn(),
          disconnect: jest.fn(),
        };
        created.push(n);
        return n;
      },
    };

    const src = { connect: jest.fn() };
    const dest = { id: 'master-out' };
    const fx = new BrowserMasterFxStore(store);

    // Attaching empty chain connects source directly to destination.
    expect(fx.attachAudioContext(mockCtx, src, dest)).toEqual({ applied: true, nodeCount: 0 });
    expect(src.connect).toHaveBeenLastCalledWith(dest);

    // loadFx: EQ (3 biquads) then Limiter (1 comp) -> 4 nodes
    expect(fx.loadFx('web-eq-3band').success).toBe(true);
    expect(fx.loadFx('web-limiter').success).toBe(true);
    expect(fx.syncAudioChain()).toEqual({ applied: true, nodeCount: 4 });
    const preMoveCount = created.length;

    // moveFx(1, 0): Limiter moves before EQ -> previous nodes disconnected, new order connected
    expect(fx.moveFx(1, 0).success).toBe(true);
    expect(created[preMoveCount - 1].disconnect).toHaveBeenCalled();
    const afterMove = created.slice(preMoveCount);
    expect(afterMove.map((n) => n.kind)).toEqual(['comp', 'biquad', 'biquad', 'biquad']);
    expect(src.connect).toHaveBeenLastCalledWith(afterMove[0]);
    expect(afterMove[3].connect).toHaveBeenLastCalledWith(dest);

    // setFxEnabled(false) on limiter -> replaced with bypass GainNode
    const preBypassCount = created.length;
    expect(fx.setFxEnabled('web-limiter', false).success).toBe(true);
    const afterBypass = created.slice(preBypassCount);
    expect(afterBypass.map((n) => n.kind)).toEqual(['gain', 'biquad', 'biquad', 'biquad']);
    expect(src.connect).toHaveBeenLastCalledWith(afterBypass[0]);

    // removeFx('web-limiter') -> only 3 EQ biquads remain
    expect(fx.removeFx('web-limiter').success).toBe(true);
    expect(fx.syncAudioChain()).toEqual({ applied: true, nodeCount: 3 });

    fx.detachAudioContext();
    expect(fx.syncAudioChain()).toEqual({ applied: false, nodeCount: 0 });
  });

  it('drops unknown param keys in hydrateMasterFxState and handles throwing localStorage getter', () => {
    const hydrated = hydrateMasterFxState({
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
