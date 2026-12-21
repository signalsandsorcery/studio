import { describe, it, expect } from '@jest/globals';
import { PACK_BASE_URL } from '../../constants/sample-packs';
import {
  WEB_SAMPLE_PACK_VARIANT,
  buildGcsSmallPackBaseUrl,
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
});
