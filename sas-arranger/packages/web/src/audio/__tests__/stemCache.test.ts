/**
 * Stems on the phone (S-198): the compressed sidecar is used only when it
 * decodes to EXACTLY the stem's frame count (never the container's duration);
 * a mismatch, another rate or a decode error falls back to the WAV; loads are
 * shared and cached by content hash; decoded memory stays under the cap, least
 * recently used first, never a pinned stem.
 */
import { describe, expect, it } from 'vitest';

import { StemCache, type PcmBuffer } from '../stemCache';

const pcm = (length: number, channels = 2): PcmBuffer => ({ length, sampleRate: 48000, numberOfChannels: channels, getChannelData: () => new Float32Array(length) });

/** Urls name what they decode to: "wav:<frames>", "opus:<frames>", "bad:" throws. */
function setup(capBytes?: number) {
  const fetched: string[] = [];
  const fallbacks: string[] = [];
  const cache = new StemCache({
    sampleRate: 48000,
    capBytes,
    fetchBytes: async (url) => {
      fetched.push(url);
      return new TextEncoder().encode(url).buffer as ArrayBuffer;
    },
    decode: async (bytes) => {
      const url = new TextDecoder().decode(bytes);
      if (url.startsWith('bad:')) throw new Error('decode failed');
      return pcm(Number(url.split(':')[1]));
    },
    onFallback: (hash, reason) => fallbacks.push(`${hash}: ${reason}`),
  });
  return { cache, fetched, fallbacks };
}

describe('the frame check', () => {
  it('a sidecar decoding to exactly the stem’s frames is used', async () => {
    const { cache, fetched } = setup();
    cache.setSources({ wav: { h: 'wav:1000' }, sidecars: { format: 'opus', urls: { h: 'opus:1000' }, frames: { h: 1000 } } });
    expect((await cache.load('h'))!.length).toBe(1000);
    expect(fetched).toEqual(['opus:1000']);
  });

  it('one frame off (a padded decode), another rate, or a decode error: the WAV', async () => {
    const off = setup();
    off.cache.setSources({ wav: { h: 'wav:1000' }, sidecars: { format: 'opus', urls: { h: 'opus:1312' }, frames: { h: 1000 } } });
    expect((await off.cache.load('h'))!.length).toBe(1000);
    expect([off.fetched, off.fallbacks]).toEqual([['opus:1312', 'wav:1000'], ['h: sidecar decoded to 1312 frames, the stem has 1000']]);

    const rate = setup();
    rate.cache.setSources({ wav: { h: 'wav:1000' }, sidecars: { format: 'opus', urls: { h: 'opus:1000' }, frames: { h: 1000 }, sample_rates: { h: 44100 } } });
    await rate.cache.load('h');
    expect(rate.fetched).toEqual(['wav:1000']);

    const broken = setup();
    broken.cache.setSources({ wav: { h: 'wav:1000' }, sidecars: { format: 'opus', urls: { h: 'bad:' }, frames: { h: 1000 } } });
    expect((await broken.cache.load('h'))!.length).toBe(1000);
    expect(broken.fallbacks[0]).toMatch(/sidecar failed/);
  });

  it('no sidecar yet (pending): the WAV; neither works: null', async () => {
    const { cache, fetched } = setup();
    cache.setSources({ wav: { h: 'wav:500', x: 'bad:' } });
    expect((await cache.load('h'))!.length).toBe(500);
    expect(await cache.load('x')).toBeNull();
    expect(await cache.load('nope')).toBeNull();
    expect(fetched).toEqual(['wav:500', 'bad:']);
  });
});

describe('by content hash, within the cap', () => {
  it('one fetch per hash, concurrent loads shared', async () => {
    const { cache, fetched } = setup();
    cache.setSources({ wav: { h: 'wav:100' } });
    const [a, b] = await Promise.all([cache.load('h'), cache.load('h')]);
    expect(a).toBe(b);
    await cache.load('h');
    expect(fetched).toEqual(['wav:100']);
  });

  it('over the cap: least recently used goes first, never a pinned stem', async () => {
    // Each stem: 1000 frames × 2 ch × 4 B = 8000 B; cap 20 000 B → two fit.
    const { cache } = setup(20_000);
    cache.setSources({ wav: { a: 'wav:1000', b: 'wav:1000', c: 'wav:1000', d: 'wav:1000' } });
    await cache.load('a');
    await cache.load('b');
    cache.get('a'); // a is now the more recent
    cache.pin(['b']);
    await cache.load('c'); // over: evict the LRU unpinned → a (b is pinned)
    expect([cache.has('a'), cache.has('b'), cache.has('c'), cache.bytes]).toEqual([false, true, true, 16_000]);
    cache.pin([]);
    await cache.load('d'); // over again: b is the oldest now
    expect([cache.has('b'), cache.has('c'), cache.has('d')]).toEqual([false, true, true]);
    expect(cache.bytes).toBeLessThanOrEqual(cache.cap);
  });

  it('the default cap is 150 MB', () => {
    expect(setup().cache.cap).toBe(150 * 1024 * 1024);
  });
});
