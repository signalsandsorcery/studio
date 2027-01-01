import { describe, it, expect, jest } from '@jest/globals';
import { PACK_BASE_URL } from '../../constants/sample-packs';
import {
  DEFAULT_WEB_PACKS_INDEX_URL,
  WEB_SAMPLE_PACK_VARIANT,
  buildGcsSmallPackBaseUrl,
  fetchWebSamplePackIndex,
  isSafeSamplePackId,
  resolveSamplePackAssetUrl,
  validateWebSamplePackManifest,
} from '../webSamplePackManifest';

describe('webSamplePackManifest GCS alignment', () => {
  it('reuses PACK_BASE_URL and PackVariantName="small" for buildGcsSmallPackBaseUrl', () => {
    expect(WEB_SAMPLE_PACK_VARIANT).toBe('small');
    expect(buildGcsSmallPackBaseUrl('sas-drum-pack')).toBe(
      `${PACK_BASE_URL}/sas-drum-pack/small`,
    );
    expect(buildGcsSmallPackBaseUrl('sas-drum-pack', 'v2')).toBe(
      `${PACK_BASE_URL}/sas-drum-pack/v2/small`,
    );
  });

  it('validates a GCS-hosted small manifest and resolves its asset URL', () => {
    const baseUrl = buildGcsSmallPackBaseUrl('sas-drum-pack', 'v2');
    const res = validateWebSamplePackManifest({
      packId: 'sas-drum-pack',
      category: 'drums',
      format: 'opus',
      byteSize: 1024,
      sha256: 'a'.repeat(64),
      baseUrl,
      version: 'v2',
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(resolveSamplePackAssetUrl(res.manifest)).toBe(
        `${PACK_BASE_URL}/sas-drum-pack/v2/small/sas-drum-pack.opus`,
      );
    }
  });

  it('rejects unsafe packIds and versions in buildGcsSmallPackBaseUrl and manifest validator', () => {
    for (const bad of ['', '../evil', 'dir/pack', 'dir\\pack', 'bad\x00id']) {
      expect(isSafeSamplePackId(bad)).toBe(false);
      expect(() => buildGcsSmallPackBaseUrl(bad)).toThrow('Invalid sample packId');
      expect(
        validateWebSamplePackManifest({
          packId: bad,
          category: 'drums',
          format: 'opus',
          byteSize: 1024,
          sha256: 'b'.repeat(64),
          baseUrl: PACK_BASE_URL,
        }).ok,
      ).toBe(false);
    }
    expect(() => buildGcsSmallPackBaseUrl('sas-drum-pack', '../v2')).toThrow(
      'Invalid sample pack version',
    );
  });

  describe('fetchWebSamplePackIndex', () => {
    const validDrums = {
      packId: 'core-drums',
      category: 'drums',
      format: 'opus',
      byteSize: 2048,
      sha256: 'a'.repeat(64),
      baseUrl: `${PACK_BASE_URL}/core-drums/small`,
    };
    const validKeys = {
      packId: 'core-keys',
      category: 'instruments',
      format: 'ogg',
      byteSize: 4096,
      sha256: 'b'.repeat(64),
      baseUrl: `${PACK_BASE_URL}/core-keys/small`,
    };

    function mockJsonResponse(body: unknown, ok = true, status = 200): Response {
      return {
        ok,
        status,
        json: async () => body,
      } as unknown as Response;
    }

    it('defaults to ${PACK_BASE_URL}/web-packs-index.json and parses array index', async () => {
      const fetcher = jest.fn(async () => mockJsonResponse([validDrums, validKeys]));
      const packs = await fetchWebSamplePackIndex(undefined, { fetcher });
      expect(fetcher).toHaveBeenCalledWith(DEFAULT_WEB_PACKS_INDEX_URL);
      expect(DEFAULT_WEB_PACKS_INDEX_URL).toBe(`${PACK_BASE_URL}/web-packs-index.json`);
      expect(packs).toHaveLength(2);
      expect(packs[0].packId).toBe('core-drums');
      expect(packs[1].packId).toBe('core-keys');
    });

    it('parses { packs: [...] } object index and filters out invalid entries', async () => {
      const badEntry = { packId: '../escape', category: 'drums', format: 'opus' };
      const fetcher = jest.fn(async () =>
        mockJsonResponse({ packs: [validDrums, badEntry, null, validKeys] }),
      );
      const packs = await fetchWebSamplePackIndex('https://assets.example.com/index.json', {
        fetcher,
      });
      expect(packs).toHaveLength(2);
      expect(packs.map((p) => p.packId)).toEqual(['core-drums', 'core-keys']);
    });

    it('returns [] gracefully on 404, offline error, or invalid JSON', async () => {
      const fetcher404 = jest.fn(async () => mockJsonResponse({}, false, 404));
      expect(await fetchWebSamplePackIndex(undefined, { fetcher: fetcher404 })).toEqual([]);

      const fetcherOffline = jest.fn(async () => {
        throw new Error('offline');
      });
      expect(await fetchWebSamplePackIndex(undefined, { fetcher: fetcherOffline })).toEqual([]);

      const fetcherBadJson = jest.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => {
          throw new SyntaxError('Unexpected token');
        },
      })) as unknown as (url: string) => Promise<Response>;
      expect(await fetchWebSamplePackIndex(undefined, { fetcher: fetcherBadJson })).toEqual([]);
    });

    it('tells a list that did not come from a server that has none', async () => {
      const json = (body: unknown, ok = true, status = 200) => async () => mockJsonResponse(body, ok, status);
      const html = async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('<'); } }) as unknown as Response;
      const silent = async (fetcher: (url: string) => Promise<Response>): Promise<boolean> => {
        const onNoAnswer = jest.fn();
        expect(await fetchWebSamplePackIndex(undefined, { fetcher, onNoAnswer })).toEqual([]);
        return onNoAnswer.mock.calls.length === 1;
      };
      expect(await silent(async () => { throw new Error('offline'); })).toBe(true);
      expect(await silent(json({}, false, 503))).toBe(true);
      expect(await silent(html)).toBe(true);
      expect(await silent(json({ nothing: 1 }))).toBe(true);
      expect(await silent(json({}, false, 404))).toBe(false);
      expect(await silent(json([]))).toBe(false);
    });

    it('rejects unsafe index URLs without invoking fetch', async () => {
      const fetcher = jest.fn(async () => mockJsonResponse([validDrums]));
      expect(await fetchWebSamplePackIndex('javascript:alert(1)', { fetcher })).toEqual([]);
      expect(await fetchWebSamplePackIndex('file:///etc/passwd', { fetcher })).toEqual([]);
      expect(await fetchWebSamplePackIndex('http://evil.example.com/index.json', { fetcher })).toEqual([]);
      expect(fetcher).not.toHaveBeenCalled();
    });
  });
});
