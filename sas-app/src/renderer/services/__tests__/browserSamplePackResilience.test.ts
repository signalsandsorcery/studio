import {
  BrowserSamplePackCache,
  clearMemorySliceCache,
  fetchAndCacheSamplePack,
  fetchSamplePackSlice,
} from '../browserSamplePackCache';

const makeWavBytes = (length: number): Uint8Array => {
  const out = new Uint8Array(Math.max(44, length));
  out.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  out.set([0x57, 0x41, 0x56, 0x45], 8); // WAVE
  for (let i = 12; i < out.length; i += 1) out[i] = i & 0xff;
  return out.slice(0, length);
};

const makeManifest = (byteSize: number) => ({
  packId: 'test-drums-kicks-v2',
  category: 'drums' as const,
  format: 'wav' as const,
  byteSize,
  sha256: 'a'.repeat(64),
  baseUrl: '/studio/sampler/',
  slices: {
    'kick-1': { label: 'kick', offsetBytes: 0, lengthBytes: Math.min(64, byteSize) },
  },
});

const headersOf = (map: Record<string, string>) =>
  ({ get: (k: string) => map[k.toLowerCase()] ?? null }) as unknown as Headers;

describe('Sample pack network resilience', () => {
  beforeEach(() => {
    clearMemorySliceCache();
  });

  it('retries transient 503 and network failures with exponential backoff', async () => {
    const data = makeWavBytes(64);
    const delays: number[] = [];
    const fetcher = jest
      .fn()
      .mockRejectedValueOnce(new TypeError('temporary drop'))
      .mockResolvedValueOnce({
        ok: false,
        status: 503,
        headers: headersOf({}),
        arrayBuffer: async () => new ArrayBuffer(0),
      } as unknown as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: headersOf({ 'content-type': 'audio/wav', 'content-length': String(data.length) }),
        arrayBuffer: async () => data.buffer.slice(0),
      } as unknown as Response);

    const res = await fetchAndCacheSamplePack(makeManifest(data.length), {
      cache: new BrowserSamplePackCache(),
      fetcher,
      maxRetries: 3,
      baseDelayMs: 100,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });

    expect(res.ok).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(delays).toEqual([100, 200]);
  });

  it('does not retry HTTP 404 and returns NOT_FOUND immediately', async () => {
    const fetcher = jest.fn().mockResolvedValue({
      ok: false,
      status: 404,
      headers: headersOf({}),
      arrayBuffer: async () => new ArrayBuffer(0),
    } as unknown as Response);

    const res = await fetchAndCacheSamplePack(makeManifest(64), {
      cache: new BrowserSamplePackCache(),
      fetcher,
      maxRetries: 3,
      baseDelayMs: 10,
      sleep: async () => undefined,
    });

    expect(res).toEqual(expect.objectContaining({ ok: false, code: 'NOT_FOUND' }));
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('detects SPA HTML fallback immediately without retrying', async () => {
    const html = new TextEncoder().encode('<html><body>SPA</body></html>');
    const fetcher = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: headersOf({ 'content-type': 'text/html; charset=utf-8' }),
      arrayBuffer: async () => html.buffer.slice(0),
    } as unknown as Response);

    const res = await fetchAndCacheSamplePack(makeManifest(64), {
      cache: new BrowserSamplePackCache(),
      fetcher,
      maxRetries: 3,
      sleep: async () => undefined,
    });

    expect(res).toEqual(expect.objectContaining({ ok: false, code: 'SIZE_MISMATCH' }));
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('aborts a stalled stream and retries to completion', async () => {
    const data = makeWavBytes(64);
    const stalledStream = {
      getReader: () => ({
        read: () => new Promise<ReadableStreamReadResult<Uint8Array>>(() => undefined),
        cancel: async () => undefined,
      }),
    } as unknown as ReadableStream<Uint8Array>;

    const fetcher = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: headersOf({ 'content-type': 'audio/wav' }),
        body: stalledStream,
      } as unknown as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: headersOf({ 'content-type': 'audio/wav' }),
        arrayBuffer: async () => data.buffer.slice(0),
      } as unknown as Response);

    const res = await fetchAndCacheSamplePack(makeManifest(64), {
      cache: new BrowserSamplePackCache(),
      fetcher,
      maxRetries: 2,
      stallTimeoutMs: 25,
      baseDelayMs: 1,
      sleep: async () => undefined,
    });

    expect(res.ok).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('fetches single WAV slice via HTTP Range 206, validates RIFF/WAVE, and caches repeats', async () => {
    const slice = makeWavBytes(64);
    const manifest = makeManifest(4096);
    const fetcher = jest.fn().mockResolvedValue({
      ok: true,
      status: 206,
      headers: headersOf({ 'content-type': 'audio/wav', 'content-length': '64' }),
      arrayBuffer: async () => slice.buffer.slice(0),
    } as unknown as Response);
    const cache = new BrowserSamplePackCache();

    const first = await fetchSamplePackSlice(manifest, { offsetBytes: 0, lengthBytes: 64 }, { cache, fetcher });
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.source).toBe('range');
      expect(first.bytes.byteLength).toBe(64);
    }
    expect(fetcher).toHaveBeenCalledWith(
      '/studio/sampler/test-drums-kicks-v2.wav',
      expect.objectContaining({ headers: { Range: 'bytes=0-63' } }),
    );

    const second = await fetchSamplePackSlice(manifest, { offsetBytes: 0, lengthBytes: 64 }, { cache, fetcher });
    expect(second.ok).toBe(true);
    if (second.ok) expect(second.source).toBe('cache-hit');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('rejects corrupt 206 slice missing RIFF/WAVE header', async () => {
    const bad = new Uint8Array(64).fill(0x20);
    const fetcher = jest.fn().mockResolvedValue({
      ok: true,
      status: 206,
      headers: headersOf({ 'content-type': 'audio/wav' }),
      arrayBuffer: async () => bad.buffer.slice(0),
    } as unknown as Response);

    const res = await fetchSamplePackSlice(
      makeManifest(4096),
      { offsetBytes: 0, lengthBytes: 64 },
      { cache: new BrowserSamplePackCache(), fetcher },
    );
    expect(res).toEqual(expect.objectContaining({ ok: false, code: 'SIZE_MISMATCH' }));
  });

  it('falls back cleanly when server returns full 200 instead of 206', async () => {
    const full = makeWavBytes(128);
    const cache = new BrowserSamplePackCache();
    const fetcher = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: headersOf({ 'content-type': 'audio/wav', 'content-length': '128' }),
      arrayBuffer: async () => full.buffer.slice(0),
    } as unknown as Response);

    const res = await fetchSamplePackSlice(
      makeManifest(128),
      { offsetBytes: 0, lengthBytes: 64 },
      { cache, fetcher },
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.source).toBe('fetched');
      expect(res.bytes.byteLength).toBe(64);
    }
  });
});
