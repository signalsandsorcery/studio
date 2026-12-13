/**
 * Tests for the engine-sample-rate accessor.
 *
 * Covers:
 *   - Fallback to 48000 when the engine is unreachable.
 *   - Successful query updates the sync cache.
 *   - Cache invalidation re-queries at once and keeps the last known rate meanwhile.
 *   - `_setCachedEngineSampleRateForTesting` helper.
 *
 * The accessor uses a dynamic `import('../../audio-engine/engine-client')`,
 * so we mock that module at the top of this file.
 */

const mockGetEngineSampleRate = jest.fn();

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => ({
    getEngineSampleRate: mockGetEngineSampleRate,
  })),
}));

import {
  getEngineSampleRate,
  getCachedEngineSampleRate,
  invalidateEngineSampleRateCache,
  _setCachedEngineSampleRateForTesting,
} from '../engine-sample-rate';

beforeEach(() => {
  mockGetEngineSampleRate.mockReset();
  _setCachedEngineSampleRateForTesting(null);
});

describe('getCachedEngineSampleRate', () => {
  it('returns the 48000 fallback when no value has been cached', () => {
    expect(getCachedEngineSampleRate()).toBe(48000);
  });

  it('returns the cached value once seeded', () => {
    _setCachedEngineSampleRateForTesting(96000);
    expect(getCachedEngineSampleRate()).toBe(96000);
  });
});

describe('getEngineSampleRate', () => {
  it('queries the engine and caches the result', async () => {
    mockGetEngineSampleRate.mockResolvedValue({ ok: true, data: { sampleRate: 48000 } });

    const rate = await getEngineSampleRate();

    expect(rate).toBe(48000);
    expect(mockGetEngineSampleRate).toHaveBeenCalledTimes(1);
    expect(getCachedEngineSampleRate()).toBe(48000);
  });

  it('returns the engine value even on a non-default rate', async () => {
    mockGetEngineSampleRate.mockResolvedValue({ ok: true, data: { sampleRate: 96000 } });

    const rate = await getEngineSampleRate();

    expect(rate).toBe(96000);
    expect(getCachedEngineSampleRate()).toBe(96000);
  });

  it('falls back to 48000 when the engine reports no sample rate', async () => {
    mockGetEngineSampleRate.mockResolvedValue({ ok: true, data: { sampleRate: 0 } });

    const rate = await getEngineSampleRate();

    expect(rate).toBe(48000);
  });

  it('falls back to 48000 when the engine call rejects', async () => {
    mockGetEngineSampleRate.mockRejectedValue(new Error('engine down'));

    const rate = await getEngineSampleRate();

    expect(rate).toBe(48000);
  });

  it('keeps the previous cached value if a later query fails', async () => {
    mockGetEngineSampleRate.mockResolvedValueOnce({ ok: true, data: { sampleRate: 48000 } });
    await getEngineSampleRate();

    mockGetEngineSampleRate.mockRejectedValueOnce(new Error('engine flapped'));
    const rate = await getEngineSampleRate();

    expect(rate).toBe(48000);
    expect(getCachedEngineSampleRate()).toBe(48000);
  });
});

describe('invalidateEngineSampleRateCache', () => {
  it('re-queries the engine at once, and the next async call queries again', async () => {
    mockGetEngineSampleRate.mockResolvedValueOnce({ ok: true, data: { sampleRate: 48000 } });
    await getEngineSampleRate();
    expect(getCachedEngineSampleRate()).toBe(48000);

    invalidateEngineSampleRateCache();
    expect(getCachedEngineSampleRate()).toBe(48000); // sync getter still returns fallback (which equals 48000 here)

    mockGetEngineSampleRate.mockResolvedValueOnce({ ok: true, data: { sampleRate: 96000 } });
    const rate = await getEngineSampleRate();

    expect(rate).toBe(96000);
    expect(mockGetEngineSampleRate).toHaveBeenCalledTimes(3); // the query, invalidate's own re-query (S-101), this one
  });
});

describe('invalidateEngineSampleRateCache — a device change (S-101 live finding)', () => {
  it('keeps the last known rate for sync readers (never the 48 kHz fallback) and re-queries at once', async () => {
    mockGetEngineSampleRate.mockResolvedValueOnce({ ok: true, data: { sampleRate: 44100 } });
    await getEngineSampleRate();
    expect(getCachedEngineSampleRate()).toBe(44100);

    let answer: (value: unknown) => void = () => undefined;
    mockGetEngineSampleRate.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    invalidateEngineSampleRateCache();
    expect(getCachedEngineSampleRate()).toBe(44100);
    await new Promise((r) => setTimeout(r, 0));
    // The re-query is in flight: a 44.1 kHz device must not read 48 kHz meanwhile.
    expect(mockGetEngineSampleRate).toHaveBeenCalledTimes(2);
    expect(getCachedEngineSampleRate()).toBe(44100);

    answer({ ok: true, data: { sampleRate: 96000 } });
    await new Promise((r) => setTimeout(r, 0));
    expect(getCachedEngineSampleRate()).toBe(96000);
  });

  it('an unreachable engine keeps the last known rate', async () => {
    mockGetEngineSampleRate.mockResolvedValueOnce({ ok: true, data: { sampleRate: 44100 } });
    await getEngineSampleRate();
    mockGetEngineSampleRate.mockRejectedValueOnce(new Error('engine down'));
    invalidateEngineSampleRateCache();
    await new Promise((r) => setTimeout(r, 0));
    expect(getCachedEngineSampleRate()).toBe(44100);
  });
});
