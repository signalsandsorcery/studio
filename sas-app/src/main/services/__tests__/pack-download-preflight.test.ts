/**
 * @jest-environment node
 *
 * Tests for the PackDownloadService disk-space preflight.
 *
 * The instrument pack is a 26.6 GB zip that extracts to ~85 GB — starting that
 * install on a nearly-full disk used to fail with a raw ENOSPC deep into the
 * extract. The preflight (ensureDiskSpace, run before any bytes move) must
 * refuse up front with an actionable message instead.
 *
 * Follows the pack-download-service.test.ts harness: shared/paths is pointed
 * at a per-test temp dir; statfs/statSync are the only fs seams mocked.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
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

jest.mock('../analytics', () => ({
  trackSamplePackInstallStarted: jest.fn(),
  trackSamplePackInstall: jest.fn(),
}));

import { PackDownloadService } from '../pack-download-service';
import { DRUM_PACK, type PackConfig } from '../../../shared/constants/sample-packs';

const GiB = 1024 ** 3;

function statfsResult(availableBytes: number): fs.StatsFs {
  return { bavail: Math.floor(availableBytes / 4096), bsize: 4096 } as unknown as fs.StatsFs;
}

function mockStatfs(implementation: (dir: string) => number): jest.SpiedFunction<typeof fs.promises.statfs> {
  return jest
    .spyOn(fs.promises, 'statfs')
    .mockImplementation((async (dir: fs.PathLike) =>
      statfsResult(implementation(String(dir)))) as typeof fs.promises.statfs);
}

describe('PackDownloadService — disk-space preflight', () => {
  let fetchSpy: jest.SpiedFunction<typeof global.fetch>;

  beforeEach(() => {
    tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-preflight-test-'));
    fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockImplementation(() => Promise.reject(new Error('NETWORK_SENTINEL')));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (tmpUserData && fs.existsSync(tmpUserData)) {
      fs.rmSync(tmpUserData, { recursive: true, force: true });
    }
  });

  describe('getRequiredDiskBytes', () => {
    it('uses installedSizeBytes for the extracted footprint when present', () => {
      const config = { ...DRUM_PACK, sizeBytes: 10 * GiB, installedSizeBytes: 34 * GiB } as PackConfig;
      expect(PackDownloadService.getRequiredDiskBytes(config)).toEqual({
        zipBytes: 10 * GiB,
        extractedBytes: 34 * GiB,
      });
    });

    it('floors the extracted footprint at the zip size when installedSizeBytes is absent', () => {
      const config = { ...DRUM_PACK, sizeBytes: 10 * GiB, installedSizeBytes: undefined } as PackConfig;
      expect(PackDownloadService.getRequiredDiskBytes(config)).toEqual({
        zipBytes: 10 * GiB,
        extractedBytes: 10 * GiB,
      });
    });
  });

  describe('startDownload preflight', () => {
    it('refuses before downloading when free space cannot fit zip + extracted content', async () => {
      mockStatfs(() => 1 * GiB); // far below drum pack zip (1.29 GiB) + extracted (1.53 GiB)

      const result = await PackDownloadService.startDownload(DRUM_PACK.packId, null);

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/free disk space/i);
      expect(result.error).toContain(DRUM_PACK.displayName);
      expect(fetchSpy).not.toHaveBeenCalled();

      const status = PackDownloadService.getStatus(DRUM_PACK.packId);
      expect(status.status).toBe('error');
    });

    it('proceeds to the download once the preflight passes', async () => {
      mockStatfs(() => 500 * GiB);

      const result = await PackDownloadService.startDownload(DRUM_PACK.packId, null);

      // The fetch sentinel firing proves the preflight let the install through.
      expect(fetchSpy).toHaveBeenCalledWith(DRUM_PACK.downloadUrl, expect.anything());
      expect(result.success).toBe(false);
      expect(result.error).toBe('NETWORK_SENTINEL');
    });

    it('checks the tmp volume for the zip when tmp and install dir are separate devices', async () => {
      const tmpDir = os.tmpdir();
      jest
        .spyOn(PackDownloadService, 'volumeDeviceId')
        .mockImplementation((dir: string) => (dir === tmpDir ? 111 : 222));
      // Install volume has plenty of room; tmp volume can't hold the zip.
      mockStatfs((dir) => (dir === tmpDir ? 0.5 * GiB : 500 * GiB));

      const result = await PackDownloadService.startDownload(DRUM_PACK.packId, null);

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/free disk space/i);
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });
});
