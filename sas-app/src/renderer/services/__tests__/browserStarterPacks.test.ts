/** @jest-environment jsdom */
import { webcrypto } from 'node:crypto';
import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';

const mockFiles = new Map<string, ArrayBuffer>();
jest.mock('../browserByteStore', () => ({
  createByteStore: () => ({
    write: async (name: string, bytes: ArrayBuffer) => {
      mockFiles.set(name, bytes);
      return 'opfs';
    },
    read: async (name: string) => {
      const bytes = mockFiles.get(name);
      if (!bytes) throw new Error('NotFoundError');
      return { arrayBuffer: async () => bytes };
    },
    has: async (name: string, storage: string) => storage === 'opfs' && mockFiles.has(name),
    remove: async (name: string) => { mockFiles.delete(name); },
    written: async () => [],
  }),
}));
jest.mock('../browserWavImport', () => ({
  sha256Hex: async (bytes: Uint8Array) => jest.requireActual<typeof import('node:crypto')>('node:crypto')
    .createHash('sha256').update(Buffer.from(bytes)).digest('hex'),
}));

import { validateWebSamplePackManifest, type WebSamplePackManifest } from '../../../shared/audio/webSamplePackManifest';
import { browserStorageKey } from '../browserClerkLoader';
import { BrowserSamplePackCache } from '../browserSamplePackCache';
import {
  BrowserStarterPacks,
  starterPackDisplayName,
  starterPackSoundCount,
} from '../browserStarterPacks';
import { BrowserSamples } from '../browserSamples';
import { loadBrowserShim } from './loadBrowserShim';

beforeAll(() => {
  if (!globalThis.crypto?.subtle) {
    Object.defineProperty(globalThis, 'crypto', {
      value: webcrypto,
      configurable: true,
    });
  }
});

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await webcrypto.subtle.digest('SHA-256', new Uint8Array(bytes));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function makeMinimalWav(sampleCount = 64, sampleRate = 48000): Uint8Array {
  const dataSize = sampleCount * 2;
  const buf = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buf);
  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i += 1) view.setUint8(offset + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);
  return new Uint8Array(buf);
}

function makeMockResponse(bytes: Uint8Array, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name: string) =>
        name.toLowerCase() === 'content-length' ? String(bytes.byteLength) : null,
    },
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  } as unknown as Response;
}

describe('Web starter packs', () => {
  beforeEach(() => {
    localStorage.clear();
    mockFiles.clear();
  });

  it('validates loops manifests with bpm, displayName, and description and rejects invalid bpm/empty loops', async () => {
    const wav = makeMinimalWav();
    const sha256 = await sha256Hex(wav);
    const valid = validateWebSamplePackManifest({
      packId: 'starter-loops-v1',
      category: 'loops',
      format: 'wav',
      byteSize: wav.byteLength,
      sha256,
      baseUrl: '/studio/sampler/',
      displayName: 'Starter Loops',
      description: 'First-song loops.',
      slices: {
        'loop-120': { offsetBytes: 0, lengthBytes: wav.byteLength, label: 'Warm Beat', bpm: 120 },
      },
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.manifest.displayName).toBe('Starter Loops');
      expect(valid.manifest.description).toBe('First-song loops.');
      expect(valid.manifest.slices?.['loop-120'].bpm).toBe(120);
      expect(starterPackDisplayName(valid.manifest)).toBe('Starter Loops');
      expect(starterPackSoundCount(valid.manifest)).toBe(1);
    }

    const emptyLoops = validateWebSamplePackManifest({
      packId: 'empty-loops',
      category: 'loops',
      format: 'wav',
      byteSize: wav.byteLength,
      sha256,
      baseUrl: '/studio/sampler/',
    });
    expect(emptyLoops.ok).toBe(false);

    const badBpm = validateWebSamplePackManifest({
      packId: 'bad-bpm-loops',
      category: 'loops',
      format: 'wav',
      byteSize: wav.byteLength,
      sha256,
      baseUrl: '/studio/sampler/',
      slices: {
        'loop-x': { offsetBytes: 0, lengthBytes: wav.byteLength, label: 'Fast', bpm: 999 },
      },
    });
    expect(badBpm.ok).toBe(false);

    expect(
      starterPackDisplayName({
        packId: 'studio-pianos-34a894af-dev-v1',
        category: 'instruments',
        format: 'wav',
        byteSize: 100,
        sha256,
        baseUrl: '/studio/sampler/',
      }),
    ).toBe('Pianos');
  });

  it('lists metadata without downloading bundles, installs on demand, and removes only starter loops', async () => {
    const drumWav = makeMinimalWav(32);
    const loopWav = makeMinimalWav(64);
    const instWav = makeMinimalWav(48);

    const manifests: WebSamplePackManifest[] = [
      {
        packId: 'starter-loops-v1',
        category: 'loops',
        format: 'wav',
        byteSize: loopWav.byteLength,
        sha256: await sha256Hex(loopWav),
        baseUrl: '/studio/sampler/',
        displayName: 'Starter Loops',
        slices: {
          'groove-1': { offsetBytes: 0, lengthBytes: loopWav.byteLength, label: 'House Groove', bpm: 124 },
        },
      },
      {
        packId: 'starter-drums-v1',
        category: 'drums',
        format: 'wav',
        byteSize: drumWav.byteLength,
        sha256: await sha256Hex(drumWav),
        baseUrl: '/studio/sampler/',
        displayName: 'Starter Drums',
        slices: {
          'kick-1': { offsetBytes: 0, lengthBytes: drumWav.byteLength, label: 'kick' },
        },
      },
      {
        packId: 'starter-keys-v1',
        category: 'instruments',
        format: 'wav',
        byteSize: instWav.byteLength,
        sha256: await sha256Hex(instWav),
        baseUrl: '/studio/sampler/',
        displayName: 'Starter Keys',
        notes: {
          c4: { offsetBytes: 0, lengthBytes: instWav.byteLength, rootMidi: 60, label: 'keys' },
        },
      },
    ];

    const byUrl: Record<string, Uint8Array> = {
      '/studio/sampler/starter-drums-v1.wav': drumWav,
      '/studio/sampler/starter-keys-v1.wav': instWav,
      '/studio/sampler/starter-loops-v1.wav': loopWav,
    };

    const fetcher = jest.fn(async (url: string) => makeMockResponse(byUrl[url] ?? new Uint8Array(), byUrl[url] ? 200 : 404));
    const cache = new BrowserSamplePackCache();
    const samples = new BrowserSamples({
      engine: { read: async () => null, bpm: async () => null, stretch: async () => null } as unknown as ConstructorParameters<typeof BrowserSamples>[0]['engine'],
      audio: {
        ensureContext: () => null,
        resume: async () => undefined,
        getState: () => ({ playing: false, positionBeats: 0, bpm: 120, beatsPerBar: 4 }),
        previewOutput: () => null,
      },
      scene: () => ({ bars: 4, bpm: 120, timeSignature: '4/4' }),
      tracks: () => [],
      warn: () => undefined,
    });

    // Seed a user-imported sample that must survive removing the starter pack.
    localStorage.setItem(
      browserStorageKey('sas-samples-v1'),
      JSON.stringify([
        {
          id: 'web-sample:user-own',
          source: 'a'.repeat(64),
          filename: 'My Loop.wav',
          audio: { sha256: 'b'.repeat(64), storage: 'opfs' },
          bpm: 100,
          seconds: 2,
          bytes: 1024,
          importedAt: '2026-01-01T00:00:00Z',
        },
      ]),
    );

    const starterPacks = new BrowserStarterPacks({
      loadCatalog: async () => manifests,
      cache,
      samples,
      fetcher,
    });

    const listed = await starterPacks.list();
    expect(listed.success).toBe(true);
    expect(listed.packs.map((p) => p.category)).toEqual(['drums', 'instruments', 'loops']);
    expect(listed.packs.every((p) => !p.installed)).toBe(true);
    expect(fetcher).not.toHaveBeenCalled();

    const installLoops = await starterPacks.install('starter-loops-v1');
    expect(installLoops).toMatchObject({
      success: true,
      packId: 'starter-loops-v1',
      loopsImported: 1,
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith('/studio/sampler/starter-loops-v1.wav', { signal: expect.any(AbortSignal) });

    const listedAfter = await starterPacks.list();
    expect(listedAfter.packs.find((p) => p.packId === 'starter-loops-v1')?.installed).toBe(true);
    expect(listedAfter.packs.find((p) => p.packId === 'starter-drums-v1')?.installed).toBe(false);

    const loopList = (await samples.call('getSamples', [], '@signalsandsorcery/loops', null)) as Array<{
      id: string;
      filename: string;
      bpm: number | null;
    }>;
    expect(loopList.some((s) => s.id === 'web-starter:starter-loops-v1:groove-1' && s.filename === 'House Groove.wav' && s.bpm === 124)).toBe(true);
    expect(loopList.some((s) => s.id === 'web-sample:user-own')).toBe(true);

    const removed = await starterPacks.remove('starter-loops-v1');
    expect(removed).toEqual({ success: true, removed: true, loopsRemoved: 1 });

    const loopListAfter = (await samples.call('getSamples', [], '@signalsandsorcery/loops', null)) as Array<{ id: string }>;
    expect(loopListAfter.some((s) => s.id === 'web-starter:starter-loops-v1:groove-1')).toBe(false);
    expect(loopListAfter.some((s) => s.id === 'web-sample:user-own')).toBe(true);
  });

  it('says in plain words why a pack did not arrive, and keeps the technical reason for the log', async () => {
    const wav = makeMinimalWav(32);
    const manifest: WebSamplePackManifest = {
      packId: 'starter-drums-v1', category: 'drums', format: 'wav', byteSize: wav.byteLength, sha256: await sha256Hex(wav),
      baseUrl: '/studio/sampler/', displayName: 'Starter Drums', slices: { kick: { offsetBytes: 0, lengthBytes: wav.byteLength, label: 'kick' } },
    };
    const damaged = Uint8Array.from(wav);
    damaged[damaged.length - 1] ^= 1;
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      for (const [bytes, status, said, logged] of [
        [new Uint8Array(), 404, /not available right now/, /HTTP 404/],
        [damaged, 200, /arrived damaged/, /SHA-256/],
      ] as const) {
        const packs = new BrowserStarterPacks({
          loadCatalog: async () => [manifest], cache: new BrowserSamplePackCache(), fetcher: async () => makeMockResponse(bytes, status),
        } as unknown as ConstructorParameters<typeof BrowserStarterPacks>[0]);
        const answer = await packs.install('starter-drums-v1');
        expect(answer).toEqual({ success: false, error: expect.stringMatching(said) });
        expect(answer.error).not.toMatch(/HTTP|SHA|byte|manifest/i);
        expect(warn).toHaveBeenLastCalledWith(expect.stringMatching(logged));
      }
    } finally {
      warn.mockRestore();
    }
  });

  it('wires web-starter-packs:* channels through the browser electronAPI shim', async () => {
    const api = loadBrowserShim<{
      invoke(channel: string, ...args: unknown[]): Promise<{ success: boolean; packs?: unknown[] }>;
    }>();
    const before = globalThis.fetch;
    const server = jest.fn<(url: string) => Promise<Response>>();
    globalThis.fetch = server as unknown as typeof fetch;
    try {
      // No list and none kept from before: no answer is not "none offered", and the next press asks again.
      server.mockRejectedValue(new TypeError('Failed to fetch'));
      await expect(api.invoke('web-starter-packs:list')).rejects.toThrow('The list of starter packs did not arrive.');
      server.mockResolvedValue({ ok: false, status: 404, json: async () => null } as unknown as Response);
      expect(await api.invoke('web-starter-packs:list')).toEqual({ success: true, packs: [] });
    } finally {
      globalThis.fetch = before;
    }
  });
});
