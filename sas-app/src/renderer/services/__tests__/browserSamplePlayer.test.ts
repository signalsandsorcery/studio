import { describe, it, expect, jest } from '@jest/globals';
import {
  BrowserSampleBufferCache,
  MAX_PLAYBACK_RATE,
  MIN_PLAYBACK_RATE,
  playSample,
} from '../browserSamplePlayer';

function createMockCtx() {
  const sources: Array<{
    buffer: unknown;
    playbackRateVal: number;
    gainVal: number;
    panVal: number | null;
    startedAt: number | null;
    stoppedAt: number | null;
    disconnected: boolean;
    triggerEnded: () => void;
  }> = [];

  const mockBuffer = { duration: 1.0, sampleRate: 48000 } as unknown as AudioBuffer;
  const decodeAudioData = jest.fn(async () => mockBuffer);

  const ctx = {
    currentTime: 0,
    decodeAudioData,
    createBufferSource: () => {
      const rec = {
        buffer: null as unknown,
        playbackRateVal: 1,
        gainVal: 1,
        panVal: null as number | null,
        startedAt: null as number | null,
        stoppedAt: null as number | null,
        disconnected: false,
        triggerEnded: () => {},
      };
      sources.push(rec);
      const node = {
        get buffer() {
          return rec.buffer;
        },
        set buffer(v: unknown) {
          rec.buffer = v;
        },
        playbackRate: {
          value: 1,
          setValueAtTime: jest.fn((v: number) => {
            rec.playbackRateVal = v;
          }),
        },
        connect: jest.fn(),
        disconnect: jest.fn(() => {
          rec.disconnected = true;
        }),
        start: jest.fn((when = 0) => {
          rec.startedAt = when;
        }),
        stop: jest.fn((when = 0) => {
          rec.stoppedAt = when;
        }),
        onended: null as (() => void) | null,
      };
      rec.triggerEnded = () => {
        if (typeof node.onended === 'function') node.onended();
      };
      return node;
    },
    createGain: () => {
      const latest = sources[sources.length - 1];
      return {
        gain: {
          value: 1,
          setValueAtTime: jest.fn((v: number) => {
            if (latest) latest.gainVal = v;
          }),
          linearRampToValueAtTime: jest.fn(),
        },
        connect: jest.fn(),
        disconnect: jest.fn(),
      };
    },
    createStereoPanner: () => {
      const latest = sources[sources.length - 1];
      return {
        pan: {
          value: 0,
          setValueAtTime: jest.fn((v: number) => {
            if (latest) latest.panVal = v;
          }),
        },
        connect: jest.fn(),
        disconnect: jest.fn(),
      };
    },
  };

  return {
    ctx: ctx as unknown as AudioContext,
    out: { id: 'out' } as unknown as AudioNode,
    mockBuffer,
    decodeAudioData,
    sources,
  };
}

describe('browserSamplePlayer', () => {
  it('caches decoded AudioBuffers and evicts oldest entries past maxEntries', async () => {
    const { ctx, decodeAudioData } = createMockCtx();
    const cache = new BrowserSampleBufferCache(2);
    const bytes = new Uint8Array([1, 2, 3, 4]);

    const first = await cache.decode(ctx, 'kick', bytes);
    const second = await cache.decode(ctx, 'kick', bytes);
    expect(first).not.toBeNull();
    expect(second).toBe(first);
    expect(decodeAudioData).toHaveBeenCalledTimes(1);

    await cache.decode(ctx, 'snare', bytes);
    // Access 'kick' so 'snare' becomes LRU
    expect(cache.get('kick')).toBe(first);
    await cache.decode(ctx, 'hat', bytes);

    expect(cache.size).toBe(2);
    expect(cache.has('kick')).toBe(true);
    expect(cache.has('snare')).toBe(false);
    expect(cache.has('hat')).toBe(true);
  });

  it('returns null safely when context, key, or bytes are missing or decode fails', async () => {
    const cache = new BrowserSampleBufferCache();
    expect(await cache.decode(null, 'kick', new Uint8Array([1]))).toBeNull();

    const { ctx, decodeAudioData } = createMockCtx();
    expect(await cache.decode(ctx, '', new Uint8Array([1]))).toBeNull();
    expect(await cache.decode(ctx, 'kick', new Uint8Array(0))).toBeNull();

    decodeAudioData.mockRejectedValueOnce(new Error('corrupt audio'));
    expect(await cache.decode(ctx, 'bad', new Uint8Array([9, 9]))).toBeNull();
    expect(cache.has('bad')).toBe(false);
  });

  it('clamps playbackRate, velocity, gainScale, and pan safely and handles NaN', () => {
    const { ctx, out, mockBuffer, sources } = createMockCtx();

    expect(
      playSample(ctx, out, mockBuffer, {
        velocity: 2.5,
        playbackRate: 99,
        pan: -5,
        when: 0.25,
        durationSec: 0.5,
      }),
    ).toBe(1);
    expect(sources[0].gainVal).toBe(1);
    expect(sources[0].playbackRateVal).toBe(MAX_PLAYBACK_RATE);
    expect(sources[0].panVal).toBe(-1);
    expect(sources[0].startedAt).toBe(0.25);
    expect(sources[0].stoppedAt).toBe(0.75);

    expect(
      playSample(ctx, out, mockBuffer, {
        velocity: Number.NaN,
        playbackRate: 0.01,
        pan: Number.POSITIVE_INFINITY,
        when: 0.5,
      }),
    ).toBe(1);
    expect(sources[1].gainVal).toBe(1);
    expect(sources[1].playbackRateVal).toBe(MIN_PLAYBACK_RATE);
    expect(sources[1].panVal).toBeNull(); // NaN/Inf falls back to 0 (no panner allocated)

    // Auto-disconnect on ended
    sources[0].triggerEnded();
    expect(sources[0].disconnected).toBe(true);
  });

  it('returns 0 safely on missing context, silent velocity, or invalid time', () => {
    const { ctx, out, mockBuffer, sources } = createMockCtx();
    expect(playSample(null, out, mockBuffer)).toBe(0);
    expect(playSample(ctx, null, mockBuffer)).toBe(0);
    expect(playSample(ctx, out, null)).toBe(0);
    expect(playSample(ctx, out, mockBuffer, { velocity: 0 })).toBe(0);
    expect(playSample(ctx, out, mockBuffer, { gainScale: 0 })).toBe(0);
    expect(playSample(ctx, out, mockBuffer, { when: -1 })).toBe(0);
    expect(playSample(ctx, out, mockBuffer, { when: Number.NaN })).toBe(0);
    expect(sources).toHaveLength(0);
  });
});
