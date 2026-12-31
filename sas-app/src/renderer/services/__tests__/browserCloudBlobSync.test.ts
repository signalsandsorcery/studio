import { createHash } from 'node:crypto';
import type { BrowserPluginTrack } from '../browserPluginState';
import {
  collectProjectAudioBlobs,
  hydrateProjectBlobsFromCloud,
  resetConfirmedUploads,
  uploadProjectBlobsToCloud,
} from '../browserCloudBlobSync';

const shaHex = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

const makeTrack = (overrides: Partial<BrowserPluginTrack>): BrowserPluginTrack =>
  ({
    id: 't1',
    sceneId: 's1',
    name: 'Loop',
    contentType: 'audio',
    pluginId: '@signalsandsorcery/loops',
    midiNotes: [],
    volume: 1,
    pan: 0,
    muted: false,
    solo: false,
    meta: {},
    ...overrides,
  }) as unknown as BrowserPluginTrack;

describe('browserCloudBlobSync', () => {
  const origCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto');

  beforeEach(() => {
    resetConfirmedUploads();
    Object.defineProperty(globalThis, 'crypto', {
      configurable: true,
      value: {
        subtle: {
          digest: async (_alg: string, buf: ArrayBuffer) =>
            new Uint8Array(createHash('sha256').update(new Uint8Array(buf)).digest()).buffer,
        },
      },
    });
  });

  afterEach(() => {
    if (origCrypto) Object.defineProperty(globalThis, 'crypto', origCrypto);
  });

  it('collects unique audio refs from track meta.audio and own-sample presetId', () => {
    const shaA = 'a'.repeat(64);
    const shaB = 'b'.repeat(64);
    const refs = collectProjectAudioBlobs([
      makeTrack({ id: '1', meta: { audio: { sha256: shaA, storage: 'opfs' }, sample: { filename: 'break.wav' } } }),
      makeTrack({ id: '2', meta: { audio: { sha256: shaA, storage: 'opfs' } } }),
      makeTrack({ id: '3', contentType: 'midi', meta: { presetId: `own:drum:${shaB}` } }),
    ]);

    expect(refs).toEqual([
      { sha256: shaA, kind: 'take', ext: 'wav', filename: 'break.wav' },
      { sha256: shaB, kind: 'misc', ext: 'wav', filename: `${shaB}.wav` },
    ]);
  });

  it('uploads blobs once, skips already-confirmed blobs, and tolerates single failures', async () => {
    const shaOk = '1'.repeat(64);
    const shaMissing = '2'.repeat(64);
    const tracks = [
      makeTrack({ id: '1', meta: { audio: { sha256: shaOk, storage: 'opfs' } } }),
      makeTrack({ id: '2', meta: { audio: { sha256: shaMissing, storage: 'opfs' } } }),
    ];
    const uploadBytes = jest.fn(async () => ({
      fileName: 'ok.wav',
      sizeBytes: 4,
      sha256: shaOk,
      peaks: [0.5],
      uploaded: true,
      storage: 'remote' as const,
    }));
    const readLocalBytes = jest.fn(async (sha: string) =>
      sha === shaOk ? new Uint8Array([1, 2, 3, 4]) : null,
    );

    const first = await uploadProjectBlobsToCloud({
      projectId: 'cloud-1',
      tracks,
      authHeader: { Authorization: 'Bearer tok' },
      readLocalBytes,
      uploadBytes,
    });
    expect(first.uploaded.map((b) => b.sha256)).toEqual([shaOk]);
    expect(first.failed).toEqual([shaMissing]);
    expect(uploadBytes).toHaveBeenCalledTimes(1);

    // Second save skips shaOk because it is confirmed for cloud-1
    await uploadProjectBlobsToCloud({
      projectId: 'cloud-1',
      tracks: [tracks[0]],
      authHeader: { Authorization: 'Bearer tok' },
      readLocalBytes,
      uploadBytes,
    });
    expect(uploadBytes).toHaveBeenCalledTimes(1);
  });

  it('hydrates missing cloud blobs, skips local hits, and rejects tampered downloads', async () => {
    const goodBytes = new Uint8Array([10, 20, 30, 40]);
    const goodSha = shaHex(goodBytes);
    const badBytes = new Uint8Array([99, 98, 97, 96]);
    const badSha = 'f'.repeat(64);
    const localSha = 'e'.repeat(64);

    const written = new Map<string, Uint8Array>();
    const fetcher = jest.fn(async (url: string) => {
      if (url.endsWith(`/blobs/${goodSha}`)) {
        return { ok: true, status: 200, json: async () => ({ download_url: 'https://s3.test/good.wav' }) } as Response;
      }
      if (url === 'https://s3.test/good.wav') {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'audio/wav' },
          arrayBuffer: async () => goodBytes.buffer.slice(0),
        } as unknown as Response;
      }
      if (url.endsWith(`/blobs/${badSha}`)) {
        return { ok: true, status: 200, json: async () => ({ download_url: 'https://s3.test/bad.wav' }) } as Response;
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'audio/wav' },
        arrayBuffer: async () => badBytes.buffer.slice(0),
      } as unknown as Response;
    });

    const res = await hydrateProjectBlobsFromCloud({
      projectId: 'cloud-2',
      blobs: [
        { sha256: localSha, kind: 'take', ext: 'wav' },
        { sha256: goodSha, kind: 'take', ext: 'wav' },
        { sha256: badSha, kind: 'misc', ext: 'wav' },
      ],
      authHeader: { Authorization: 'Bearer tok' },
      hasLocalBytes: async (sha) => sha === localSha,
      writeLocalBytes: async (sha, bytes) => {
        written.set(sha, bytes);
      },
      fetcher,
      maxRetries: 0,
    });

    expect(res.hydrated).toEqual([goodSha]);
    expect(res.failed).toEqual([badSha]);
    expect(written.get(goodSha)).toEqual(goodBytes);
    expect(written.has(badSha)).toBe(false);
  });
});
