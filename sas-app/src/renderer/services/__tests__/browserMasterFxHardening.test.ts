import { describe, it, expect, jest } from '@jest/globals';
import { BrowserMasterFxStore } from '../browserMasterFx';
import {
  BrowserMasterFxAudioChain,
  type WebAudioContextLike,
} from '../browserMasterFxAudio';
import type { StorageLike } from '../browserProjectPersistence';

class MemoryStorage implements StorageLike {
  private map = new Map<string, string>();
  getItem(k: string): string | null {
    return this.map.get(k) ?? null;
  }
  setItem(k: string, v: string): void {
    this.map.set(k, v);
  }
  removeItem(k: string): void {
    this.map.delete(k);
  }
}

function createTrackingCtx() {
  const biquads: Array<{
    type: string;
    frequency: { value: number };
    Q: { value: number };
    gain: { value: number };
    connect: jest.Mock;
    disconnect: jest.Mock;
  }> = [];
  const comps: Array<{
    threshold: { value: number };
    knee: { value: number };
    ratio: { value: number };
    attack: { value: number };
    release: { value: number };
    connect: jest.Mock;
    disconnect: jest.Mock;
  }> = [];
  const gains: Array<{
    gain: { value: number };
    connect: jest.Mock;
    disconnect: jest.Mock;
  }> = [];

  const ctx: WebAudioContextLike = {
    createBiquadFilter: () => {
      const n = {
        type: 'lowpass' as BiquadFilterType,
        frequency: { value: 350 },
        Q: { value: 1 },
        gain: { value: 0 },
        connect: jest.fn(),
        disconnect: jest.fn(),
      };
      biquads.push(n);
      return n;
    },
    createDynamicsCompressor: () => {
      const n = {
        threshold: { value: -24 },
        knee: { value: 30 },
        ratio: { value: 12 },
        attack: { value: 0.003 },
        release: { value: 0.25 },
        connect: jest.fn(),
        disconnect: jest.fn(),
      };
      comps.push(n);
      return n;
    },
    createGain: () => {
      const n = {
        gain: { value: 1 },
        connect: jest.fn(),
        disconnect: jest.fn(),
      };
      gains.push(n);
      return n;
    },
  };

  return { ctx, biquads, comps, gains };
}

describe('browserMasterFx & browserMasterFxAudio hardening', () => {
  it('falls back to neutral defaults on NaN/Infinity and clamps out-of-range params', () => {
    const { ctx, biquads, comps } = createTrackingCtx();
    const chain = new BrowserMasterFxAudioChain(ctx);

    const res = chain.applyChain([
      {
        index: 0,
        pluginId: 'web-eq-3band',
        id: 'web-eq-3band',
        name: '3-Band EQ',
        category: 'eq',
        webAudioNode: 'BiquadFilterNode',
        enabled: true,
        params: {
          lowFreqHz: NaN,
          lowGainDb: NaN,
          midFreqHz: -100,
          midQ: Infinity,
          midGainDb: -99,
          highFreqHz: 99999,
          highGainDb: 99,
        },
      },
      {
        index: 1,
        pluginId: 'web-compressor',
        id: 'web-compressor',
        name: 'Compressor',
        category: 'dynamics',
        webAudioNode: 'DynamicsCompressorNode',
        enabled: true,
        params: {
          thresholdDb: NaN,
          kneeDb: Infinity,
          ratio: 500,
          attackMs: -10,
          releaseMs: Infinity,
        },
      },
      {
        index: 2,
        pluginId: 'web-limiter',
        id: 'web-limiter',
        name: 'Limiter',
        category: 'dynamics',
        webAudioNode: 'DynamicsCompressorNode',
        enabled: true,
        params: {
          ceilingDb: Infinity,
          releaseMs: NaN,
        },
      },
    ]);

    expect(res).toEqual({ applied: true, nodeCount: 5 });

    // EQ: NaN -> neutral defaults (120 Hz, 0 dB), out-of-range clamped
    expect(biquads[0].frequency.value).toBe(120);
    expect(biquads[0].gain.value).toBe(0);
    expect(biquads[1].frequency.value).toBe(20);
    expect(biquads[1].Q.value).toBe(1.0);
    expect(biquads[1].gain.value).toBe(-24);
    expect(biquads[2].frequency.value).toBe(20000);
    expect(biquads[2].gain.value).toBe(24);

    // Compressor: NaN -> neutral defaults (-18 dB, 12 knee, 0.12s release), clamped ratio/attack
    expect(comps[0].threshold.value).toBe(-18);
    expect(comps[0].knee.value).toBe(12);
    expect(comps[0].ratio.value).toBe(20);
    expect(comps[0].attack.value).toBe(0);
    expect(comps[0].release.value).toBe(0.12);

    // Limiter: Infinity/NaN -> neutral defaults (-1 dB, 0.06s release)
    expect(comps[1].threshold.value).toBe(-1);
    expect(comps[1].release.value).toBe(0.06);
  });

  it('disconnects all AudioNodes cleanly on bypass and detachAudioContext', () => {
    const { ctx, comps, gains } = createTrackingCtx();
    const store = new BrowserMasterFxStore(new MemoryStorage());
    const src = { connect: jest.fn(), disconnect: jest.fn() };
    const dest = { id: 'dest' };

    store.loadFx('web-compressor');
    store.attachAudioContext(ctx, src, dest);
    expect(comps).toHaveLength(1);

    // Bypass disconnects the compressor node and replaces with unity GainNode
    expect(store.setFxEnabled('web-compressor', false).success).toBe(true);
    expect(comps[0].disconnect).toHaveBeenCalledTimes(1);
    expect(gains).toHaveLength(1);
    expect(gains[0].gain.value).toBe(1);

    // Detach disconnects source & bypass GainNode cleanly
    store.detachAudioContext();
    expect(gains[0].disconnect).toHaveBeenCalledTimes(1);
    expect(src.disconnect).toHaveBeenCalled();
  });
});
