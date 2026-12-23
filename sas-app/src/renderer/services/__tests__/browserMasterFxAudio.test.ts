import { describe, it, expect, jest } from '@jest/globals';
import {
  BrowserMasterFxAudioChain,
  type WebAudioBiquadFilterLike,
  type WebAudioCompressorLike,
  type WebAudioContextLike,
  type WebAudioGainLike,
} from '../browserMasterFxAudio';
import type { LoadedMasterFx } from '../browserMasterFx';

function makeMockCtx() {
  const biquads: WebAudioBiquadFilterLike[] = [];
  const compressors: WebAudioCompressorLike[] = [];
  const gains: WebAudioGainLike[] = [];

  const ctx: WebAudioContextLike = {
    createBiquadFilter: () => {
      const node: WebAudioBiquadFilterLike = {
        type: 'lowpass',
        frequency: { value: 350 },
        Q: { value: 1 },
        gain: { value: 0 },
        connect: jest.fn(),
        disconnect: jest.fn(),
      };
      biquads.push(node);
      return node;
    },
    createDynamicsCompressor: () => {
      const node: WebAudioCompressorLike = {
        threshold: { value: -24 },
        knee: { value: 30 },
        ratio: { value: 12 },
        attack: { value: 0.003 },
        release: { value: 0.25 },
        connect: jest.fn(),
        disconnect: jest.fn(),
      };
      compressors.push(node);
      return node;
    },
    createGain: () => {
      const node: WebAudioGainLike = {
        gain: { value: 1 },
        connect: jest.fn(),
        disconnect: jest.fn(),
      };
      gains.push(node);
      return node;
    },
  };

  return { ctx, biquads, compressors, gains };
}

describe('BrowserMasterFxAudioChain', () => {
  it('gracefully no-ops when AudioContext is unavailable', () => {
    const chain = new BrowserMasterFxAudioChain(null);
    expect(chain.available).toBe(false);
    const res = chain.applyChain([
      {
        index: 0,
        pluginId: 'web-eq-3band',
        id: 'web-eq-3band',
        name: 'Web Audio 3-Band EQ',
        category: 'eq',
        webAudioNode: 'BiquadFilterNode',
        enabled: true,
        params: { lowGainDb: 3, midGainDb: -2, highGainDb: 1.5 },
      },
    ]);
    expect(res).toEqual({ applied: false, nodeCount: 0 });
    chain.dispose();
  });

  it('maps EQ, Compressor, Limiter parameters and bypasses disabled FX', () => {
    const { ctx, biquads, compressors, gains } = makeMockCtx();
    const chain = new BrowserMasterFxAudioChain(ctx);
    const src = { connect: jest.fn() };
    const dest = { id: 'dest' };

    const fx: LoadedMasterFx[] = [
      {
        index: 0,
        pluginId: 'web-eq-3band',
        id: 'web-eq-3band',
        name: 'Web Audio 3-Band EQ',
        category: 'eq',
        webAudioNode: 'BiquadFilterNode',
        enabled: true,
        params: { lowGainDb: 4, midGainDb: -3, highGainDb: 2 },
      },
      {
        index: 1,
        pluginId: 'web-compressor',
        id: 'web-compressor',
        name: 'Web Audio Dynamics Compressor',
        category: 'dynamics',
        webAudioNode: 'DynamicsCompressorNode',
        enabled: true,
        params: { thresholdDb: -20, ratio: 6, attackMs: 15, releaseMs: 200 },
      },
      {
        index: 2,
        pluginId: 'web-limiter',
        id: 'web-limiter',
        name: 'Web Audio Brickwall Limiter',
        category: 'dynamics',
        webAudioNode: 'DynamicsCompressorNode',
        enabled: false,
        params: { ceilingDb: -1, releaseMs: 60 },
      },
    ];

    const res = chain.applyChain(fx, src, dest);
    expect(res).toEqual({ applied: true, nodeCount: 5 }); // 3 biquads + 1 comp + 1 bypass gain
    expect(biquads).toHaveLength(3);
    expect(biquads.map((b) => [b.type, b.gain.value])).toEqual([
      ['lowshelf', 4],
      ['peaking', -3],
      ['highshelf', 2],
    ]);
    expect(compressors).toHaveLength(1);
    expect(compressors[0].threshold.value).toBe(-20);
    expect(compressors[0].ratio.value).toBe(6);
    expect(compressors[0].attack.value).toBeCloseTo(0.015);
    expect(compressors[0].release.value).toBeCloseTo(0.2);
    expect(gains).toHaveLength(1);
    expect(src.connect).toHaveBeenCalledWith(biquads[0]);
    expect(gains[0].connect).toHaveBeenCalledWith(dest);

    chain.dispose();
    expect(biquads[0].disconnect).toHaveBeenCalledTimes(1);
    expect(compressors[0].disconnect).toHaveBeenCalledTimes(1);
    expect(gains[0].disconnect).toHaveBeenCalledTimes(1);
  });

  it('configures brickwall limiter defaults when enabled', () => {
    const { ctx, compressors } = makeMockCtx();
    const chain = new BrowserMasterFxAudioChain(ctx);
    const res = chain.applyChain([
      {
        index: 0,
        pluginId: 'web-limiter',
        id: 'web-limiter',
        name: 'Web Audio Brickwall Limiter',
        category: 'dynamics',
        webAudioNode: 'DynamicsCompressorNode',
        enabled: true,
        params: { ceilingDb: -0.5, releaseMs: 50 },
      },
    ]);
    expect(res).toEqual({ applied: true, nodeCount: 1 });
    expect(compressors[0].threshold.value).toBe(-0.5);
    expect(compressors[0].knee.value).toBe(0);
    expect(compressors[0].ratio.value).toBe(20);
    expect(compressors[0].attack.value).toBe(0.001);
    expect(compressors[0].release.value).toBeCloseTo(0.05);
  });

  it('disconnects prior source routing before reconnecting and on dispose() (no dry-path leak)', () => {
    const { ctx, biquads, compressors } = makeMockCtx();
    const chain = new BrowserMasterFxAudioChain(ctx);
    const events: string[] = [];
    const src = {
      connect: jest.fn((target: unknown) => {
        events.push(target === dest ? 'connect:dest' : 'connect:fx');
      }),
      disconnect: jest.fn(() => {
        events.push('disconnect');
      }),
    };
    const dest = { id: 'dest' };

    // 1) Empty chain connects dry path source -> dest
    chain.applyChain([], src, dest);
    expect(events).toEqual(['disconnect', 'connect:dest']);

    // 2) Rebuild with EQ disconnects dry path BEFORE connecting wet EQ
    events.length = 0;
    chain.applyChain(
      [
        {
          index: 0,
          pluginId: 'web-eq-3band',
          id: 'web-eq-3band',
          name: 'Web Audio 3-Band EQ',
          category: 'eq',
          webAudioNode: 'BiquadFilterNode',
          enabled: true,
          params: { lowGainDb: 0, midGainDb: 0, highGainDb: 0 },
        },
      ],
      src,
      dest,
    );
    expect(events).toEqual(['disconnect', 'connect:fx']);
    expect(biquads).toHaveLength(3);

    // 3) Switching to a new source disconnects the prior source via dispose()
    const newSrc = { connect: jest.fn(), disconnect: jest.fn() };
    chain.applyChain(
      [
        {
          index: 0,
          pluginId: 'web-limiter',
          id: 'web-limiter',
          name: 'Web Audio Brickwall Limiter',
          category: 'dynamics',
          webAudioNode: 'DynamicsCompressorNode',
          enabled: true,
          params: { ceilingDb: -1, releaseMs: 60 },
        },
      ],
      newSrc,
      dest,
    );
    expect(src.disconnect).toHaveBeenCalledTimes(3); // initial + rebuild + dispose on source swap
    expect(compressors).toHaveLength(1);
    expect(newSrc.connect).toHaveBeenCalledWith(compressors[0]);

    // 4) Explicit dispose() disconnects the active external source
    chain.dispose();
    expect(newSrc.disconnect).toHaveBeenCalledTimes(2);
  });
});
