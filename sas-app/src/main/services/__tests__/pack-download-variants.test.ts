/**
 * Unit tests for pack size-variant resolution + installed-variant reads.
 *
 * The compact ('small') variant is a strict subset of the complete ('large')
 * pack; these tests pin the resolution rules: top-level config fields ARE the
 * large variant, small must be explicitly published (sizeBytes > 0), and a
 * marker without a `variant` field (everything published before variants
 * existed) reads as 'large'.
 */
import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

let tmpUserData: string;

jest.mock('../../../shared/paths', () => ({
  getConsistentUserDataPath: () => tmpUserData,
  getSamplePacksDir: () => path.join(tmpUserData, 'sample-packs'),
  getUserDataSubpath: (...parts: string[]) => path.join(tmpUserData, ...parts),
  expandUserDataPath: (p: string) => p,
  APP_NAME: 'signals-and-sorcery-test',
}));

import { PackDownloadService } from '../pack-download-service';
import { INSTRUMENT_PACK, type PackConfig } from '../../../shared/constants/sample-packs';

describe('PackDownloadService — variant resolution', () => {
  const config: PackConfig = {
    ...INSTRUMENT_PACK,
    downloadUrl: 'https://example.test/large.zip',
    sizeBytes: 100,
    sha256: 'large-sha',
    installedSizeBytes: 400,
    variants: {
      large: { downloadUrl: 'https://example.test/large.zip', sizeBytes: 100, installedSizeBytes: 400 },
      small: {
        downloadUrl: 'https://example.test/small.zip',
        sizeBytes: 10,
        sha256: 'small-sha',
        installedSizeBytes: 40,
      },
    },
  };

  it('defaults to the large variant (top-level config fields)', () => {
    expect(PackDownloadService.resolveVariant(config)).toEqual({
      variant: 'large',
      downloadUrl: 'https://example.test/large.zip',
      sizeBytes: 100,
      sha256: 'large-sha',
      installedSizeBytes: 400,
    });
    expect(PackDownloadService.resolveVariant(config, 'large').variant).toBe('large');
  });

  it('resolves the small variant from config.variants.small', () => {
    expect(PackDownloadService.resolveVariant(config, 'small')).toEqual({
      variant: 'small',
      downloadUrl: 'https://example.test/small.zip',
      sizeBytes: 10,
      sha256: 'small-sha',
      installedSizeBytes: 40,
    });
  });

  it('throws for an unpublished small variant (absent or sizeBytes 0)', () => {
    const noVariants = { ...config, variants: undefined };
    expect(() => PackDownloadService.resolveVariant(noVariants, 'small')).toThrow(/No published 'small'/);
    const zeroSize = {
      ...config,
      variants: { large: config.variants!.large, small: { downloadUrl: 'x', sizeBytes: 0 } },
    };
    expect(() => PackDownloadService.resolveVariant(zeroSize, 'small')).toThrow(/No published 'small'/);
  });
});

describe('PackDownloadService — installed variant/info reads', () => {
  beforeEach(() => {
    tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-variant-test-'));
  });

  afterEach(() => {
    if (tmpUserData && fs.existsSync(tmpUserData)) {
      fs.rmSync(tmpUserData, { recursive: true, force: true });
    }
  });

  function writeMarker(payload: object): void {
    const dir = path.join(tmpUserData, 'sample-packs', 'instruments');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '_pack-version.json'), JSON.stringify(payload));
  }

  it('returns null when not installed', async () => {
    expect(await PackDownloadService.getInstalledVariant('sas-instrument-pack')).toBeNull();
    expect(await PackDownloadService.getInstalledInfo('sas-instrument-pack')).toBeNull();
  });

  it('reads a variant-less marker (pre-variant publish) as large', async () => {
    writeMarker({ packId: 'sas-instrument-pack', version: '3', sizeBytesUncompressed: 999, fileCount: 7 });
    expect(await PackDownloadService.getInstalledVariant('sas-instrument-pack')).toBe('large');
    expect(await PackDownloadService.getInstalledInfo('sas-instrument-pack')).toEqual({
      packId: 'sas-instrument-pack',
      version: '3',
      variant: 'large',
      sizeBytesUncompressed: 999,
      fileCount: 7,
    });
  });

  it('reads a small-variant marker as small', async () => {
    writeMarker({ packId: 'sas-instrument-pack', version: '3', variant: 'small' });
    expect(await PackDownloadService.getInstalledVariant('sas-instrument-pack')).toBe('small');
    const info = await PackDownloadService.getInstalledInfo('sas-instrument-pack');
    expect(info?.variant).toBe('small');
  });
});
