import { describe, it, expect, jest } from '@jest/globals';
import {
  BrowserSampleBufferCache,
  DEFAULT_MAX_BUFFER_CACHE_ENTRIES,
  loadLocalSampleIntoEngine,
  MAX_PLAYBACK_RATE,
  MIN_PLAYBACK_RATE,
  playSample,
  removeLocalSampleFromEngine,
} from '../browserSamplePlayer';
import { BrowserSamplePackCache } from '../browserSamplePackCache';
import { DEFAULT_MAX_SAMPLE_PACK_BYTES } from '../../../shared/audio/webSamplePackManifest';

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
        start: jest.fn((when: number = 0) => {
          rec.startedAt = when;
        }),
        stop: jest.fn((when: number = 0) => {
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

  it('loadLocalSampleIntoEngine decodes valid bytes into buffer cache and persists raw bytes', async () => {
    const { ctx, mockBuffer } = createMockCtx();
    const bufferCache = new BrowserSampleBufferCache();
    const packCache = new BrowserSamplePackCache();
    const bytes = new Uint8Array([82, 73, 70, 70, 1, 2, 3, 4]);

    const res = await loadLocalSampleIntoEngine('kick-user', bytes, {
      ctx,
      bufferCache,
      packCache,
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.key).toBe('kick-user');
      expect(res.buffer).toBe(mockBuffer);
      expect(res.byteSize).toBe(bytes.byteLength);
      expect(res.stored).toBe('memory');
    }
    expect(bufferCache.get('kick-user')).toBe(mockBuffer);
    const persisted = await packCache.get('local-kick-user');
    expect(persisted).not.toBeNull();
    expect(Array.from(persisted!)).toEqual(Array.from(bytes));
  });

  it('loadLocalSampleIntoEngine rejects oversized files/bytes before decoding or persisting', async () => {
    const { ctx, decodeAudioData } = createMockCtx();
    const bufferCache = new BrowserSampleBufferCache();
    const packCache = new BrowserSamplePackCache();

    const oversizedBlob = {
      size: DEFAULT_MAX_SAMPLE_PACK_BYTES + 1,
      arrayBuffer: jest.fn(async () => new ArrayBuffer(8)),
    } as unknown as Blob;

    const blobRes = await loadLocalSampleIntoEngine('huge-kick', oversizedBlob, {
      ctx,
      bufferCache,
      packCache,
    });
    expect(blobRes.ok).toBe(false);
    if (!blobRes.ok) {
      expect(blobRes.code).toBe('OVERSIZED');
    }
    expect(decodeAudioData).not.toHaveBeenCalled();
    expect(await packCache.get('local-huge-kick')).toBeNull();

    const bytesRes = await loadLocalSampleIntoEngine('over-cap', new Uint8Array(64), {
      ctx,
      bufferCache,
      packCache,
      maxBytes: 32,
    });
    expect(bytesRes.ok).toBe(false);
    if (!bytesRes.ok) {
      expect(bytesRes.code).toBe('OVERSIZED');
    }
  });

  it('loadLocalSampleIntoEngine rejects unsafe keys and handles decode errors safely', async () => {
    const { ctx, decodeAudioData } = createMockCtx();
    const bufferCache = new BrowserSampleBufferCache();
    const packCache = new BrowserSamplePackCache();

    const badKeyRes = await loadLocalSampleIntoEngine('../evil/key', new Uint8Array([1, 2]), {
      ctx,
      bufferCache,
      packCache,
    });
    expect(badKeyRes.ok).toBe(false);
    if (!badKeyRes.ok) {
      expect(badKeyRes.code).toBe('INVALID_KEY');
    }
    expect(decodeAudioData).not.toHaveBeenCalled();

    decodeAudioData.mockRejectedValueOnce(new Error('invalid wav'));
    const decodeRes = await loadLocalSampleIntoEngine('corrupt-snare', new Uint8Array([9, 8, 7]), {
      ctx,
      bufferCache,
      packCache,
    });
    expect(decodeRes.ok).toBe(false);
    if (!decodeRes.ok) {
      expect(decodeRes.code).toBe('DECODE_FAILED');
    }
    expect(bufferCache.has('corrupt-snare')).toBe(false);
    expect(await packCache.get('local-corrupt-snare')).toBeNull();
  });

  it('removeLocalSampleFromEngine evicts cached AudioBuffer and persisted bytes', async () => {
    const { ctx } = createMockCtx();
    const bufferCache = new BrowserSampleBufferCache();
    const packCache = new BrowserSamplePackCache();
    const bytes = new Uint8Array([82, 73, 70, 70, 5, 6, 7, 8]);

    const loaded = await loadLocalSampleIntoEngine('kick-rm', bytes, {
      ctx,
      bufferCache,
      packCache,
    });
    expect(loaded.ok).toBe(true);
    expect(bufferCache.has('kick-rm')).toBe(true);
    expect(await packCache.get('local-kick-rm')).not.toBeNull();

    const removed = await removeLocalSampleFromEngine('kick-rm', { bufferCache, packCache });
    expect(removed).toEqual({
      ok: true,
      key: 'kick-rm',
      evictedBuffer: true,
      removedPersisted: true,
    });
    expect(bufferCache.has('kick-rm')).toBe(false);
    expect(await packCache.get('local-kick-rm')).toBeNull();
  });

  it('removeLocalSampleFromEngine handles missing keys safely', async () => {
    const bufferCache = new BrowserSampleBufferCache();
    const packCache = new BrowserSamplePackCache();
    const res = await removeLocalSampleFromEngine('never-loaded', { bufferCache, packCache });
    expect(res).toEqual({
      ok: true,
      key: 'never-loaded',
      evictedBuffer: false,
      removedPersisted: false,
    });
  });

  it('removeLocalSampleFromEngine rejects unsafe keys cleanly', async () => {
    const bufferCache = new BrowserSampleBufferCache();
    const packCache = new BrowserSamplePackCache();
    const res = await removeLocalSampleFromEngine('../escape', { bufferCache, packCache });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('INVALID_KEY');
    }
  });

  it('enforces default max 64 LRU eviction (retains recently accessed, evicts oldest) and handles decode errors cleanly', async () => {
    expect(DEFAULT_MAX_BUFFER_CACHE_ENTRIES).toBe(64);
    const { ctx, decodeAudioData } = createMockCtx();
    // Invalid maxEntries (0 / negative) falls back to default 64
    const cache = new BrowserSampleBufferCache(0);
    const bytes = new Uint8Array([1, 2, 3, 4]);

    for (let i = 0; i < 64; i += 1) {
      await cache.decode(ctx, `sample-${i}`, bytes);
    }
    expect(cache.size).toBe(64);

    // Promote sample-0 so sample-1 becomes the least-recently-used entry
    expect(cache.get('sample-0')).not.toBeNull();
    await cache.decode(ctx, 'sample-64', bytes);

    expect(cache.size).toBe(64);
    expect(cache.has('sample-0')).toBe(true);
    expect(cache.has('sample-1')).toBe(false);
    expect(cache.has('sample-64')).toBe(true);

    // Decode error / null return does not throw or evict/pollute cache
    decodeAudioData.mockRejectedValueOnce(new Error('corrupt audio'));
    expect(await cache.decode(ctx, 'corrupt-sample', bytes)).toBeNull();
    expect(cache.has('corrupt-sample')).toBe(false);
    expect(cache.size).toBe(64);
  });
});
