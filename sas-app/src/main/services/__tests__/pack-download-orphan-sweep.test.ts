/**
 * @jest-environment node
 *
 * Tests for PackDownloadService.cleanupOrphanedTempZips().
 *
 * The happy path unlinks the temp zip the instant extraction lands, but a crash
 * between download-start and that unlink strands a multi-GB archive in
 * os.tmpdir() that nothing else reclaims (cleanupStaging only sweeps the
 * staging dir, and the deterministic zip name is only overwritten by a
 * re-download of that exact pack+version+variant). This sweep runs at startup.
 *
 * Because it deletes files OUTSIDE the app's own data dir, most of the value
 * here is negative coverage: proving it leaves non-pack files alone.
 *
 * Follows the pack-download-preflight.test.ts harness: shared/paths points at a
 * per-test temp dir; os.tmpdir is the only other seam faked. `os.tmpdir` is a
 * non-configurable property, so jest.spyOn cannot touch it — this partial
 * module mock (NOT virtual: 'os' exists on disk) is the way to redirect it.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';

let tmpUserData: string;
/** Redirect target for the mocked os.tmpdir(); re-pointed per test. */
let fakeTmp: string;

/** The genuine tmp dir, for creating the sandboxes the mock then points at. */
const REAL_TMP = jest.requireActual<typeof import('os')>('os').tmpdir();

jest.mock('os', () => ({
  ...jest.requireActual<typeof import('os')>('os'),
  tmpdir: () => fakeTmp,
}));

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

describe('PackDownloadService — orphaned temp archive sweep', () => {
  /** Create a file in the faked tmp dir with `size` bytes of content. */
  function seed(name: string, size = 8): string {
    const full = path.join(fakeTmp, name);
    fs.writeFileSync(full, Buffer.alloc(size));
    return full;
  }

  const survivors = (): string[] => fs.readdirSync(fakeTmp).sort();

  beforeEach(() => {
    tmpUserData = fs.mkdtempSync(path.join(REAL_TMP, 'pack-sweep-userdata-'));
    fakeTmp = fs.mkdtempSync(path.join(REAL_TMP, 'pack-sweep-tmp-'));
  });

  afterEach(() => {
    fs.rmSync(tmpUserData, { recursive: true, force: true });
    fs.rmSync(fakeTmp, { recursive: true, force: true });
  });

  it('deletes an orphaned zip for the current pack version and reports bytes', async () => {
    seed('sas-instrument-pack-v3-large.zip', 4096);

    const result = await PackDownloadService.cleanupOrphanedTempZips();

    expect(result.deleted).toEqual(['sas-instrument-pack-v3-large.zip']);
    expect(result.bytesReclaimed).toBe(4096);
    expect(result.errors).toEqual([]);
    expect(survivors()).toEqual([]);
  });

  it('deletes SUPERSEDED-version orphans — the case a re-download never reclaims', async () => {
    // The deterministic-name overwrite at downloadZip() only ever clears the
    // CURRENT version's file, so a v1/v2 leftover would otherwise live forever.
    seed('sas-instrument-pack-v1-large.zip');
    seed('sas-instrument-pack-v2-large.zip');

    const result = await PackDownloadService.cleanupOrphanedTempZips();

    expect(result.deleted.sort()).toEqual([
      'sas-instrument-pack-v1-large.zip',
      'sas-instrument-pack-v2-large.zip',
    ]);
    expect(survivors()).toEqual([]);
  });

  it('sweeps every known pack id plus the legacy sas-sample-library archives', async () => {
    seed('sas-drum-pack-v3-large.zip');
    seed('sas-instrument-pack-v3-small.zip');
    seed('sas-loop-library-v1-large.zip');
    seed('sas-patch-index-pack-v4-large.zip');
    seed('sas-sample-library-v1.dmg'); // legacy SamplePackDownloadService (macOS)
    seed('sas-sample-library-v1.zip'); // legacy SamplePackDownloadService (Windows)

    const result = await PackDownloadService.cleanupOrphanedTempZips();

    expect(result.deleted).toHaveLength(6);
    expect(survivors()).toEqual([]);
  });

  it('leaves non-pack files alone, including near-miss names', async () => {
    const keep = [
      'sas-drum-pack-notes.txt', // pack prefix, no -v segment, wrong extension
      'sas-drum-pack.zip', // pack prefix but no -v<version> segment
      'sas-drum-pack-v3-large.zip.part', // in-progress temp of another tool
      'unrelated.zip',
      'sas-something-else-v1.zip', // not a known pack id
      'my-sas-drum-pack-v1.zip', // prefix must anchor at the START
    ];
    keep.forEach((n) => seed(n));

    const result = await PackDownloadService.cleanupOrphanedTempZips();

    expect(result.deleted).toEqual([]);
    expect(result.bytesReclaimed).toBe(0);
    expect(survivors()).toEqual([...keep].sort());
  });

  it('skips directories and symlinks that happen to be named like a pack archive', async () => {
    fs.mkdirSync(path.join(fakeTmp, 'sas-drum-pack-v3-large.zip'));
    const realTarget = seed('precious-user-data.bin', 32);
    // Windows refuses symlinks without admin or Developer Mode (EPERM): there only the directory half runs.
    let linked = true;
    try {
      fs.symlinkSync(realTarget, path.join(fakeTmp, 'sas-loop-library-v1-large.zip'));
    } catch (err) {
      if (process.platform !== 'win32' || (err as NodeJS.ErrnoException).code !== 'EPERM') throw err;
      linked = false;
    }

    const result = await PackDownloadService.cleanupOrphanedTempZips();

    expect(result.deleted).toEqual([]);
    // The symlink is skipped, so its target is untouched.
    expect(fs.existsSync(realTarget)).toBe(true);
    expect(survivors()).toEqual([
      'precious-user-data.bin',
      'sas-drum-pack-v3-large.zip',
      ...(linked ? ['sas-loop-library-v1-large.zip'] : []),
    ]);
  });

  it('does not recurse into subdirectories', async () => {
    const nested = path.join(fakeTmp, 'nested');
    fs.mkdirSync(nested);
    fs.writeFileSync(path.join(nested, 'sas-drum-pack-v3-large.zip'), Buffer.alloc(8));

    const result = await PackDownloadService.cleanupOrphanedTempZips();

    expect(result.deleted).toEqual([]);
    expect(fs.existsSync(path.join(nested, 'sas-drum-pack-v3-large.zip'))).toBe(true);
  });

  it('never throws when the tmp dir cannot be scanned — startup must not break', async () => {
    const sandbox = fakeTmp;
    fakeTmp = path.join(sandbox, 'does-not-exist');

    await expect(PackDownloadService.cleanupOrphanedTempZips()).resolves.toEqual({
      deleted: [],
      bytesReclaimed: 0,
      errors: [],
    });

    fakeTmp = sandbox; // restore so afterEach cleans up the real sandbox
  });

  it('is idempotent — a second sweep finds nothing', async () => {
    seed('sas-drum-pack-v3-large.zip');

    await PackDownloadService.cleanupOrphanedTempZips();
    const second = await PackDownloadService.cleanupOrphanedTempZips();

    expect(second.deleted).toEqual([]);
    expect(second.bytesReclaimed).toBe(0);
  });
});
