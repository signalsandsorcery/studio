import { webcrypto } from 'node:crypto';
import { describe, it, expect, jest, beforeAll } from '@jest/globals';
import {
  DEFAULT_MAX_SAMPLE_PACK_BYTES,
  resolveSamplePackAssetUrl,
  validateWebSamplePackManifest,
} from '../../../shared/audio/webSamplePackManifest';
import {
  BrowserSamplePackCache,
  fetchAndCacheSamplePack,
} from '../browserSamplePackCache';

beforeAll(() => {
  if (!globalThis.crypto?.subtle) {
    Object.defineProperty(globalThis, 'crypto', {
      value: webcrypto,
      configurable: true,
    });
  }
});

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes);
  const digest = await webcrypto.subtle.digest('SHA-256', copy);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function makeMockResponse(bytes: Uint8Array, status = 200, contentLength?: string): Response {
  const headers = {
    get: (name: string) =>
      name.toLowerCase() === 'content-length' ? (contentLength ?? String(bytes.byteLength)) : null,
  };
  return {
    ok: status >= 200 && status < 300,
    status,
    headers,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  } as unknown as Response;
}

describe('webSamplePackManifest & lazy OPFS pack loader', () => {
  const payload = new TextEncoder().encode('OPUS-DEMO-SAMPLE-PACK-DATA-0123456789');

  it('validates a valid drums manifest and resolves clean asset URL', async () => {
    const hash = await sha256Hex(payload);
    const res = validateWebSamplePackManifest({
      packId: 'core-drums-909',
      category: 'drums',
      format: 'opus',
      byteSize: payload.byteLength,
      sha256: hash.toUpperCase(),
      baseUrl: 'https://assets.signalsandsorcery.com/packs/',
      version: '1.0.0',
      slices: {
        '36': { offsetBytes: 0, lengthBytes: 10, label: 'kick' },
        '38': { offsetBytes: 10, lengthBytes: 10, label: 'snare' },
      },
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.manifest.sha256).toBe(hash);
      expect(resolveSamplePackAssetUrl(res.manifest)).toBe(
        'https://assets.signalsandsorcery.com/packs/core-drums-909.opus',
      );
    }
  });

  it('rejects oversized manifests against default 15 MB cap and custom maxBytes', async () => {
    const hash = await sha256Hex(payload);
    const tooBig = validateWebSamplePackManifest({
      packId: 'huge-piano',
      category: 'instruments',
      format: 'wav',
      byteSize: DEFAULT_MAX_SAMPLE_PACK_BYTES + 1,
      sha256: hash,
      baseUrl: 'https://assets.signalsandsorcery.com/packs',
    });
    expect(tooBig.ok).toBe(false);

    const cache = new BrowserSamplePackCache();
    const fetcher = jest.fn(async () => makeMockResponse(payload));
    const fetchRes = await fetchAndCacheSamplePack(
      {
        packId: 'over-custom-cap',
        category: 'drums',
        format: 'qoa',
        byteSize: 1024,
        sha256: hash,
        baseUrl: 'https://assets.signalsandsorcery.com/packs',
      },
      { cache, maxBytes: 512, fetcher },
    );
    expect(fetchRes.ok).toBe(false);
    if (!fetchRes.ok) {
      expect(fetchRes.code).toBe('OVERSIZED');
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('rejects unsafe packId, non-https baseUrl, and out-of-bounds slices', async () => {
    const hash = await sha256Hex(payload);
    expect(
      validateWebSamplePackManifest({
        packId: '../escape',
        category: 'drums',
        format: 'ogg',
        byteSize: payload.byteLength,
        sha256: hash,
        baseUrl: 'https://assets.signalsandsorcery.com/packs',
      }).ok,
    ).toBe(false);

    expect(
      validateWebSamplePackManifest({
        packId: 'bad-url',
        category: 'drums',
        format: 'ogg',
        byteSize: payload.byteLength,
        sha256: hash,
        baseUrl: 'javascript:alert(1)',
      }).ok,
    ).toBe(false);

    expect(
      validateWebSamplePackManifest({
        packId: 'bad-slice',
        category: 'instruments',
        format: 'opus',
        byteSize: payload.byteLength,
        sha256: hash,
        baseUrl: 'https://assets.signalsandsorcery.com/packs',
        notes: {
          '60': { offsetBytes: 10, lengthBytes: payload.byteLength },
        },
      }).ok,
    ).toBe(false);
  });

  it('hands a pack out before it is put away, and the next visit still finds it', async () => {
    const bytes = new Uint8Array([9, 8, 7, 6]);
    const manifest = { packId: 'slow-disk', baseUrl: '/packs/', sha256: await sha256Hex(bytes), byteSize: 4, format: 'wav', category: 'drums' };
    const cache = new BrowserSamplePackCache();
    const put = cache.put.bind(cache);
    let disk = (): void => undefined;
    const written = new Promise<void>((resolve) => { disk = resolve; });
    let done: Promise<unknown> = Promise.resolve();
    cache.put = (id, what) => { const own = written.then(() => put(id, what)); done = own; return own; };
    const fetcher = jest.fn(async () => makeMockResponse(bytes));
    const first = await fetchAndCacheSamplePack(manifest, { cache, fetcher, storeLater: true });
    expect(first).toMatchObject({ ok: true, source: 'fetched', bytes });
    expect(await cache.get('slow-disk')).toBeNull();
    disk();
    await done;
    expect(await fetchAndCacheSamplePack(manifest, { cache, fetcher, storeLater: true })).toMatchObject({ ok: true, source: 'cache-hit' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('takes nothing half-written for whole when the tab was closed in the middle of storing', async () => {
    const bytes = new Uint8Array([9, 8, 7, 6]);
    const manifest = { packId: 'closed-tab', baseUrl: '/packs/', sha256: await sha256Hex(bytes), byteSize: 4, format: 'wav', category: 'drums' };
    const storage = navigator.storage;
    let file = new Uint8Array();
    let closes = false;
    const handle = {
      // As in a browser: what is written is in the file only after close().
      createWritable: async () => {
        let own = new Uint8Array();
        return {
          write: async (what: Uint8Array) => { own = new Uint8Array(what); },
          close: async () => { if (!closes) return new Promise<void>(() => undefined); file = own; return undefined; },
        };
      },
      getFile: async () => ({ size: file.byteLength, arrayBuffer: async () => new Uint8Array(file).buffer }),
    };
    Object.defineProperty(navigator, 'storage', { configurable: true, value: { getDirectory: async () => ({ getDirectoryHandle: async () => ({ getFileHandle: async () => handle }) }) } });
    try {
      const fetcher = jest.fn(async () => makeMockResponse(bytes));
      const visit = () => fetchAndCacheSamplePack(manifest, { cache: new BrowserSamplePackCache(), fetcher, storeLater: true });
      expect(await visit()).toMatchObject({ source: 'fetched', bytes });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(await new BrowserSamplePackCache().getStatus('closed-tab')).toEqual({ cached: false, location: 'none' });
      closes = true;
      let visits = 1;
      for (const left of [[], [9, 8], [9, 8, 7, 0]]) {
        file = new Uint8Array(left);
        expect(await visit()).toMatchObject({ source: 'fetched', bytes });
        visits += 1;
        expect(fetcher).toHaveBeenCalledTimes(visits);
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      expect(await visit()).toMatchObject({ source: 'cache-hit', bytes });
      expect(fetcher).toHaveBeenCalledTimes(visits);
    } finally {
      Object.defineProperty(navigator, 'storage', { value: storage, configurable: true });
    }
  });

  it('plays a pack that cannot be put away', async () => {
    const bytes = new Uint8Array([1, 1, 2]);
    const manifest = { packId: 'full-disk', baseUrl: '/packs/', sha256: await sha256Hex(bytes), byteSize: 3, format: 'wav', category: 'drums' };
    const cache = new BrowserSamplePackCache();
    cache.put = async () => { throw new Error('QuotaExceededError'); };
    const said = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await fetchAndCacheSamplePack(manifest, { cache, fetcher: async () => makeMockResponse(bytes), storeLater: true })).toMatchObject({ ok: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(said).toHaveBeenCalledWith(expect.stringContaining('full-disk'), expect.any(Error));
    said.mockRestore();
  });

  it('fetches, verifies SHA-256, caches, and serves subsequent calls as cache-hit with zero egress', async () => {
    const hash = await sha256Hex(payload);
    const cache = new BrowserSamplePackCache();
    const manifest = {
      packId: 'core-keys-rhodes',
      category: 'instruments' as const,
      format: 'opus' as const,
      byteSize: payload.byteLength,
      sha256: hash,
      baseUrl: 'https://assets.signalsandsorcery.com/packs',
    };

    const fetcher = jest.fn(async () => makeMockResponse(payload));
    const first = await fetchAndCacheSamplePack(manifest, { cache, fetcher });
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.source).toBe('memory');
      expect(Array.from(first.bytes)).toEqual(Array.from(payload));
    }
    expect(fetcher).toHaveBeenCalledTimes(1);

    const second = await fetchAndCacheSamplePack(manifest, { cache, fetcher });
    expect(second.ok).toBe(true);
    if (second.ok) {
      expect(second.source).toBe('cache-hit');
      expect(Array.from(second.bytes)).toEqual(Array.from(payload));
    }
    // Zero extra network egress on repeat load
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('rejects SHA-256 mismatch and does not cache corrupt bytes', async () => {
    const wrongHash = '0'.repeat(64);
    const cache = new BrowserSamplePackCache();
    const manifest = {
      packId: 'corrupt-pack',
      category: 'drums' as const,
      format: 'opus' as const,
      byteSize: payload.byteLength,
      sha256: wrongHash,
      baseUrl: 'https://assets.signalsandsorcery.com/packs',
    };

    const fetcher = jest.fn(async () => makeMockResponse(payload));
    const res = await fetchAndCacheSamplePack(manifest, { cache, fetcher });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('SHA256_MISMATCH');
    }
    expect(await cache.get('corrupt-pack')).toBeNull();
  });

  it('rejects oversized Content-Length before caching', async () => {
    const hash = await sha256Hex(payload);
    const cache = new BrowserSamplePackCache();
    const manifest = {
      packId: 'lying-content-length',
      category: 'drums' as const,
      format: 'opus' as const,
      byteSize: payload.byteLength,
      sha256: hash,
      baseUrl: 'https://assets.signalsandsorcery.com/packs',
    };

    const fetcher = jest.fn(async () =>
      makeMockResponse(payload, 200, String(DEFAULT_MAX_SAMPLE_PACK_BYTES + 1024)),
    );
    const res = await fetchAndCacheSamplePack(manifest, { cache, fetcher });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('OVERSIZED');
    }
    expect(await cache.get('lying-content-length')).toBeNull();
  });
});
