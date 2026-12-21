import { describe, it, expect, afterEach } from '@jest/globals';
import {
  BrowserSamplePackCache,
  formatSamplePackSize,
  getWebSamplePackStatus,
} from '../browserSamplePackCache';

describe('web sample-pack status & size helpers', () => {
  const origStorage = navigator.storage;
  const origCaches = (globalThis as unknown as { caches?: unknown }).caches;

  afterEach(() => {
    Object.defineProperty(navigator, 'storage', {
      value: origStorage,
      configurable: true,
    });
    if (origCaches === undefined) {
      delete (globalThis as unknown as { caches?: unknown }).caches;
    } else {
      (globalThis as unknown as { caches?: unknown }).caches = origCaches;
    }
  });

  it('returns { cached: false, location: "none" } for uncached and unsafe packIds', async () => {
    const cache = new BrowserSamplePackCache();
    expect(await getWebSamplePackStatus('sas-drum-pack', cache)).toEqual({
      cached: false,
      location: 'none',
    });
    for (const bad of ['', '../evil', 'dir/pack', 'bad\x00id']) {
      expect(await getWebSamplePackStatus(bad, cache)).toEqual({
        cached: false,
        location: 'none',
      });
    }
  });

  it('reports memory location and byteSize after put()', async () => {
    const cache = new BrowserSamplePackCache();
    await cache.put('sas-drum-pack', new Uint8Array([1, 2, 3, 4, 5]));
    expect(await getWebSamplePackStatus('sas-drum-pack', cache)).toEqual({
      cached: true,
      location: 'memory',
      byteSize: 5,
    });
  });

  it('reports opfs location and byteSize when OPFS is available', async () => {
    const mockFile = { size: 4096, arrayBuffer: async () => new ArrayBuffer(4096) };
    const mockFh = {
      createWritable: async () => ({ write: async () => {}, close: async () => {} }),
      getFile: async () => mockFile,
    };
    const mockDir = { getFileHandle: async () => mockFh };
    Object.defineProperty(navigator, 'storage', {
      value: { getDirectory: async () => ({ getDirectoryHandle: async () => mockDir }) },
      configurable: true,
    });

    const cache = new BrowserSamplePackCache();
    expect(await getWebSamplePackStatus('sas-instrument-pack', cache)).toEqual({
      cached: true,
      location: 'opfs',
      byteSize: 4096,
    });
  });

  it('formats byte sizes cleanly across B, KB, MB, and invalid inputs', () => {
    expect(formatSamplePackSize(0)).toBe('0 B');
    expect(formatSamplePackSize(-10)).toBe('0 B');
    expect(formatSamplePackSize(Number.NaN)).toBe('0 B');
    expect(formatSamplePackSize('1024')).toBe('0 B');
    expect(formatSamplePackSize(512)).toBe('512 B');
    expect(formatSamplePackSize(1536)).toBe('1.5 KB');
    expect(formatSamplePackSize(15 * 1024 * 1024)).toBe('15.0 MB');
  });
});
