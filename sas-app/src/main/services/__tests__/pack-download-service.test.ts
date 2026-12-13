/**
 * Tests for PackDownloadService — focused on the install-state read path
 * (getInstalledVersion, isCurrent, getSampleRoot). The fetch+extract code
 * paths are exercised manually via app smoke test rather than mocked here
 * (too many fs/network seams; the value-per-test ratio is poor).
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// Point the shared paths module at a fresh temp dir per test, so we test
// against real fs reads (no fs mocking — too brittle for this surface).
let tmpUserData: string;

jest.mock('../../../shared/paths', () => ({
  getConsistentUserDataPath: () => tmpUserData,
  getSamplePacksDir: () => path.join(tmpUserData, 'sample-packs'),
  getUserDataSubpath: (...parts: string[]) => path.join(tmpUserData, ...parts),
  expandUserDataPath: (p: string) => p,
  APP_NAME: 'signals-and-sorcery-test',
}));

import { PackDownloadService } from '../pack-download-service';

describe('PackDownloadService — install state reads', () => {
  beforeEach(() => {
    tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-svc-test-'));
  });

  afterEach(() => {
    if (tmpUserData && fs.existsSync(tmpUserData)) {
      fs.rmSync(tmpUserData, { recursive: true, force: true });
    }
  });

  function writeMarker(installSubdir: 'drums' | 'instruments', payload: object): void {
    const dir = path.join(tmpUserData, 'sample-packs', installSubdir);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '_pack-version.json'), JSON.stringify(payload));
  }

  describe('getSampleRoot', () => {
    it('returns the absolute install dir for a known pack regardless of install state', () => {
      const root = PackDownloadService.getSampleRoot('sas-drum-pack');
      expect(root).toBe(path.join(tmpUserData, 'sample-packs', 'drums'));
    });

    it('returns null for unknown packId', () => {
      expect(PackDownloadService.getSampleRoot('sas-bogus-pack')).toBeNull();
    });
  });

  describe('getInstalledVersion', () => {
    it('returns null when the install dir does not exist', async () => {
      const v = await PackDownloadService.getInstalledVersion('sas-drum-pack');
      expect(v).toBeNull();
    });

    it('returns null when the marker file is missing', async () => {
      fs.mkdirSync(path.join(tmpUserData, 'sample-packs', 'drums'), { recursive: true });
      const v = await PackDownloadService.getInstalledVersion('sas-drum-pack');
      expect(v).toBeNull();
    });

    it('returns the version string from a well-formed marker', async () => {
      writeMarker('drums', { packId: 'sas-drum-pack', version: '3' });
      const v = await PackDownloadService.getInstalledVersion('sas-drum-pack');
      expect(v).toBe('3');
    });

    it('returns null when the marker JSON is malformed', async () => {
      const dir = path.join(tmpUserData, 'sample-packs', 'drums');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, '_pack-version.json'), 'not-json');
      const v = await PackDownloadService.getInstalledVersion('sas-drum-pack');
      expect(v).toBeNull();
    });

    it('returns null when the marker has no version field', async () => {
      writeMarker('drums', { packId: 'sas-drum-pack' });
      const v = await PackDownloadService.getInstalledVersion('sas-drum-pack');
      expect(v).toBeNull();
    });

    it('returns null for unknown packId', async () => {
      const v = await PackDownloadService.getInstalledVersion('sas-bogus-pack');
      expect(v).toBeNull();
    });
  });

  describe('isCurrent', () => {
    it('returns false when the pack is not installed', async () => {
      expect(await PackDownloadService.isCurrent('sas-drum-pack')).toBe(false);
    });

    it('returns true when installed version matches expectedVersion', async () => {
      // DRUM_PACK.expectedVersion is '3' in constants — keep this in sync if bumped
      writeMarker('drums', { packId: 'sas-drum-pack', version: '3' });
      expect(await PackDownloadService.isCurrent('sas-drum-pack')).toBe(true);
    });

    it('returns false when installed version is older than expected', async () => {
      writeMarker('drums', { packId: 'sas-drum-pack', version: '0' });
      expect(await PackDownloadService.isCurrent('sas-drum-pack')).toBe(false);
    });

    it('returns false when installed version is newer than expected', async () => {
      writeMarker('drums', { packId: 'sas-drum-pack', version: '99' });
      expect(await PackDownloadService.isCurrent('sas-drum-pack')).toBe(false);
    });

    it('returns false for unknown packId', async () => {
      expect(await PackDownloadService.isCurrent('sas-bogus-pack')).toBe(false);
    });

    it('keeps drum and instrument packs independent', async () => {
      writeMarker('drums', { packId: 'sas-drum-pack', version: '3' });
      // instruments NOT installed
      expect(await PackDownloadService.isCurrent('sas-drum-pack')).toBe(true);
      expect(await PackDownloadService.isCurrent('sas-instrument-pack')).toBe(false);
    });
  });

  describe('getStatus', () => {
    it('returns idle when no download is in flight', () => {
      const s = PackDownloadService.getStatus('sas-drum-pack');
      expect(s.status).toBe('idle');
      expect(s.progress).toBe(0);
      expect(s.packId).toBe('sas-drum-pack');
    });
  });

  describe('disableStockPack', () => {
    const packDir = (sub: string): string => path.join(tmpUserData, 'sample-packs', sub);

    function seedDrumPack(): void {
      writeMarker('drums', { packId: 'sas-drum-pack', version: '3' });
      fs.writeFileSync(path.join(packDir('drums'), 'kick-01.wav'), 'KICK');
    }

    it('renames the install dir to <sub>-backup and makes the pack not current', async () => {
      seedDrumPack();
      expect(await PackDownloadService.isCurrent('sas-drum-pack')).toBe(true);

      const res = await PackDownloadService.disableStockPack('sas-drum-pack');

      expect(res.success).toBe(true);
      expect(res.movedTo).toBe(packDir('drums-backup'));
      // Original gone; content preserved under the backup.
      expect(fs.existsSync(packDir('drums'))).toBe(false);
      expect(fs.readFileSync(path.join(packDir('drums-backup'), 'kick-01.wav'), 'utf-8')).toBe('KICK');
      // The resolver gate (isCurrent → getSampleRoot) now sees the pack as absent.
      expect(await PackDownloadService.isCurrent('sas-drum-pack')).toBe(false);
    });

    it('is a no-op (alreadyDisabled) when the pack is not installed', async () => {
      const res = await PackDownloadService.disableStockPack('sas-drum-pack');
      expect(res).toEqual({ success: true, alreadyDisabled: true });
      expect(fs.existsSync(packDir('drums'))).toBe(false);
      expect(fs.existsSync(packDir('drums-backup'))).toBe(false);
    });

    it('never clobbers an existing backup — falls through to -backup-2', async () => {
      seedDrumPack();
      // A prior backup already occupies the default name.
      fs.mkdirSync(packDir('drums-backup'), { recursive: true });
      fs.writeFileSync(path.join(packDir('drums-backup'), 'old.wav'), 'OLD');

      const res = await PackDownloadService.disableStockPack('sas-drum-pack');

      expect(res.success).toBe(true);
      expect(res.movedTo).toBe(packDir('drums-backup-2'));
      // Prior backup untouched; new backup holds the current install.
      expect(fs.readFileSync(path.join(packDir('drums-backup'), 'old.wav'), 'utf-8')).toBe('OLD');
      expect(fs.readFileSync(path.join(packDir('drums-backup-2'), 'kick-01.wav'), 'utf-8')).toBe('KICK');
    });

    it('returns an error for an unknown packId', async () => {
      const res = await PackDownloadService.disableStockPack('sas-bogus-pack');
      expect(res.success).toBe(false);
      expect(res.error).toMatch(/unknown/iu);
    });
  });

  describe('getAvailablePacks', () => {
    it('returns all registered pack configs', () => {
      const packs = PackDownloadService.getAvailablePacks();
      const ids = packs.map((p) => p.packId).sort();
      expect(ids).toEqual([
        'sas-drum-pack',
        'sas-instrument-pack',
        'sas-loop-library',
        'sas-patch-index-pack', // semantic patch search index (2026-07-15)
      ]);
    });

    // Drift guard for the download-CTA copy. host.getSamplePackInfo surfaces these
    // exact fields to the drum/instrument plugin panels, so a regression here is
    // what caused the panels to advertise "10 GB" / "101 MB" for the v3 bundles.
    // Every pack must expose the 4 display fields getSamplePackInfo maps, and the
    // sizes must be in the right order of magnitude for the current (v3) bundles.
    it('exposes current CTA display metadata for every pack', () => {
      const packs = PackDownloadService.getAvailablePacks();
      for (const p of packs) {
        expect(p.displayName.length).toBeGreaterThan(0);
        expect(p.description.length).toBeGreaterThan(0);
        expect(p.sizeBytes).toBeGreaterThan(0);
      }

      const instrument = packs.find((p) => p.packId === 'sas-instrument-pack');
      // v3 large is ~28.5 GB; lower-bound well above the stale 10.4 GB value.
      expect(instrument?.sizeBytes).toBeGreaterThan(20_000_000_000);
      expect(instrument?.description).toMatch(/categor/i);

      const drum = packs.find((p) => p.packId === 'sas-drum-pack');
      // v3 large is ~1.4 GB; lower-bound well above the stale 101 MB value.
      expect(drum?.sizeBytes).toBeGreaterThan(1_000_000_000);
    });
  });

  describe('relocateLegacyInstalls', () => {
    const samplesDir = (sub: string): string => path.join(tmpUserData, 'samples', sub);
    const packDir = (sub: string): string => path.join(tmpUserData, 'sample-packs', sub);

    function seedLegacyDrumPack(): void {
      const dir = samplesDir('drums');
      fs.mkdirSync(path.join(dir, 'kick'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'kick', 'kick-01.wav'), 'KICK');
      fs.writeFileSync(
        path.join(dir, '_pack-version.json'),
        JSON.stringify({ packId: 'sas-drum-pack', version: '3' })
      );
    }

    it('moves a legacy install from samples/<sub> to sample-packs/<sub>', async () => {
      seedLegacyDrumPack();

      const summary = await PackDownloadService.relocateLegacyInstalls();

      expect(summary.relocated).toContain('sas-drum-pack');
      expect(fs.existsSync(path.join(packDir('drums'), '_pack-version.json'))).toBe(true);
      expect(fs.readFileSync(path.join(packDir('drums'), 'kick', 'kick-01.wav'), 'utf-8')).toBe('KICK');
      // Old location is gone (no user clips remained there)
      expect(fs.existsSync(samplesDir('drums'))).toBe(false);
      // isCurrent resolves from the new root
      expect(await PackDownloadService.isCurrent('sas-drum-pack')).toBe(true);
    });

    it('leaves flat user clips in samples/<sub> while moving pack content out', async () => {
      seedLegacyDrumPack();
      // A user-generated clip co-located with the pack — the data we must NOT lose.
      fs.writeFileSync(path.join(samplesDir('drums'), 'user-loop.wav'), 'USER');

      const summary = await PackDownloadService.relocateLegacyInstalls();

      expect(summary.relocated).toContain('sas-drum-pack');
      // Pack content moved
      expect(fs.existsSync(path.join(packDir('drums'), 'kick', 'kick-01.wav'))).toBe(true);
      // User clip STAYS under samples/drums, untouched
      expect(fs.readFileSync(path.join(samplesDir('drums'), 'user-loop.wav'), 'utf-8')).toBe('USER');
      // Legacy dir NOT removed (still holds the user clip); marker moved out
      expect(fs.existsSync(samplesDir('drums'))).toBe(true);
      expect(fs.existsSync(path.join(samplesDir('drums'), '_pack-version.json'))).toBe(false);
    });

    it('is a no-op when there is no legacy install', async () => {
      const summary = await PackDownloadService.relocateLegacyInstalls();
      expect(summary.relocated).toHaveLength(0);
      expect(fs.existsSync(path.join(tmpUserData, 'sample-packs'))).toBe(false);
    });

    it('is idempotent — a second run does nothing and preserves the install', async () => {
      seedLegacyDrumPack();
      await PackDownloadService.relocateLegacyInstalls();
      const second = await PackDownloadService.relocateLegacyInstalls();
      expect(second.relocated).not.toContain('sas-drum-pack');
      expect(second.skipped).toContain('sas-drum-pack');
      expect(fs.existsSync(path.join(packDir('drums'), '_pack-version.json'))).toBe(true);
    });

    it('does not overwrite a pack already present at the new root', async () => {
      // Fresh install already at the new location...
      fs.mkdirSync(packDir('drums'), { recursive: true });
      fs.writeFileSync(
        path.join(packDir('drums'), '_pack-version.json'),
        JSON.stringify({ packId: 'sas-drum-pack', version: '1' })
      );
      fs.writeFileSync(path.join(packDir('drums'), 'fresh.txt'), 'FRESH');
      // ...and a stale legacy install still under samples/.
      seedLegacyDrumPack();

      const summary = await PackDownloadService.relocateLegacyInstalls();

      expect(summary.skipped).toContain('sas-drum-pack');
      // New root untouched (fresh install preserved)
      expect(fs.readFileSync(path.join(packDir('drums'), 'fresh.txt'), 'utf-8')).toBe('FRESH');
      // Legacy install left alone (no marker clobber)
      expect(fs.existsSync(path.join(samplesDir('drums'), '_pack-version.json'))).toBe(true);
    });

    it('resumes after an interrupted run (marker not yet moved)', async () => {
      // Simulate interruption: a pack dir already copied to the new root, but the
      // marker is still in the legacy location (moved last) → not yet "done".
      seedLegacyDrumPack();
      fs.mkdirSync(path.join(packDir('drums'), 'kick'), { recursive: true });
      fs.writeFileSync(path.join(packDir('drums'), 'kick', 'partial.wav'), 'PARTIAL');
      expect(fs.existsSync(path.join(packDir('drums'), '_pack-version.json'))).toBe(false);

      const summary = await PackDownloadService.relocateLegacyInstalls();

      expect(summary.relocated).toContain('sas-drum-pack');
      // Completed: marker now at the new root; legacy gone.
      expect(fs.existsSync(path.join(packDir('drums'), '_pack-version.json'))).toBe(true);
      expect(fs.existsSync(samplesDir('drums'))).toBe(false);
      // The interrupted partial dir was replaced by the authoritative legacy copy.
      expect(fs.readFileSync(path.join(packDir('drums'), 'kick', 'kick-01.wav'), 'utf-8')).toBe('KICK');
      expect(fs.existsSync(path.join(packDir('drums'), 'kick', 'partial.wav'))).toBe(false);
    });
  });
});
