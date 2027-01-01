/**
 * @jest-environment node
 *
 * Unit tests for UserSampleLibraryService — the owner of `<userData>/
 * user-samples/`. Real temp dirs; mocked paths + electron (broadcasts dropped).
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

jest.mock('electron', () => ({
  BrowserWindow: { getAllWindows: (): unknown[] => [] },
}));

import { UserSampleLibraryService } from '../user-sample-library-service';

/** Write a minimal valid pack (marker + manifest + one file) on disk. */
function seedPack(kind: 'drums' | 'instruments', slug: string, packId: string): string {
  const root = path.join(tmpUserData, 'user-samples', kind, slug);
  fs.mkdirSync(path.join(root, 'kick'), { recursive: true });
  fs.writeFileSync(path.join(root, '_pack-version.json'), JSON.stringify({ version: '1', userPack: true, packId }));
  fs.writeFileSync(
    path.join(root, '_import-manifest.json'),
    JSON.stringify({
      schemaVersion: 1,
      packId,
      kind,
      displayName: slug,
      slug,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      appVersion: 'test',
      sourcePath: '/somewhere',
      mapping: { Kicks: 'kick' },
      files: [{ relPath: 'kick/a.wav', originalPath: 'Kicks/a.wav', md5: 'abc', sizeBytes: 10, target: 'kick' }],
      stats: { fileCount: 1, totalBytes: 10 },
    }),
  );
  fs.writeFileSync(path.join(root, 'kick', 'a.wav'), 'audio');
  return root;
}

beforeEach(() => {
  tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'usl-'));
});
afterEach(() => {
  fs.rmSync(tmpUserData, { recursive: true, force: true });
});

describe('slugify / ensureUniqueSlug', () => {
  it('produces folder-safe kebab slugs that never start with _ or .', () => {
    expect(UserSampleLibraryService.slugify('My Drum Pack!')).toBe('my-drum-pack');
    expect(UserSampleLibraryService.slugify('  __Weird..Name  ')).toBe('weird-name');
    expect(UserSampleLibraryService.slugify('***')).toBe('pack');
  });

  it('suffixes -2, -3 on collision', async () => {
    seedPack('drums', 'dupe', 'user-drums-dupe');
    expect(await UserSampleLibraryService.ensureUniqueSlug('drums', 'Dupe')).toBe('dupe-2');
  });
});

describe('getPackRoots', () => {
  it('only counts dirs carrying the version marker; skips dot/underscore dirs', async () => {
    seedPack('drums', 'good', 'user-drums-good');
    // A dir WITHOUT a marker is invisible.
    fs.mkdirSync(path.join(tmpUserData, 'user-samples', 'drums', 'no-marker', 'kick'), { recursive: true });
    // A staging/underscore dir is skipped.
    fs.mkdirSync(path.join(tmpUserData, 'user-samples', 'drums', '_staging'), { recursive: true });

    const roots = await UserSampleLibraryService.getPackRoots('drums');
    expect(roots).toHaveLength(1);
    expect(roots[0].endsWith(`${path.sep}good`)).toBe(true);
  });

  it('returns [] when nothing is imported', async () => {
    expect(await UserSampleLibraryService.getPackRoots('instruments')).toEqual([]);
  });
});

describe('listPacks + removePack', () => {
  it('lists imported packs and removes one by id', async () => {
    seedPack('drums', 'alpha', 'user-drums-alpha');
    seedPack('drums', 'beta', 'user-drums-beta');

    let packs = await UserSampleLibraryService.listPacks('drums');
    expect(packs.map((p) => p.packId).sort()).toEqual(['user-drums-alpha', 'user-drums-beta']);

    const res = await UserSampleLibraryService.removePack('user-drums-alpha');
    expect(res.success).toBe(true);
    expect(fs.existsSync(path.join(tmpUserData, 'user-samples', 'drums', 'alpha'))).toBe(false);

    packs = await UserSampleLibraryService.listPacks('drums');
    expect(packs.map((p) => p.packId)).toEqual(['user-drums-beta']);
  });

  it('removePack reports failure for an unknown id', async () => {
    const res = await UserSampleLibraryService.removePack('user-drums-nope');
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/no imported pack/i);
  });
});

describe('a removed pack', () => {
  const ID = 'user-drums-alpha';
  const remove = async () => (await UserSampleLibraryService.removePack(ID)).movedTo as string;

  it('is set aside with every file, out of the library, and comes back where it was', async () => {
    const root = seedPack('drums', 'alpha', ID);
    const files = fs.readdirSync(root, { recursive: true });
    const movedTo = await remove();
    expect(path.dirname(movedTo)).toBe(path.join(tmpUserData, 'user-samples', 'drums', '.removed'));
    expect(fs.readdirSync(movedTo, { recursive: true })).toEqual(files);
    expect(await UserSampleLibraryService.getPackRoots('drums')).toEqual([]);
    expect(await UserSampleLibraryService.listRemoved()).toMatchObject([{ packId: ID, rootPath: movedTo }]);

    expect(await UserSampleLibraryService.putBack(ID)).toMatchObject({ success: true });
    expect(await UserSampleLibraryService.getPackRoots('drums')).toEqual([root]);
    expect(fs.readdirSync(root, { recursive: true })).toEqual(files);
    expect(await UserSampleLibraryService.listRemoved()).toEqual([]);
    expect(await UserSampleLibraryService.putBack(ID)).toMatchObject({ success: false });
  });

  it('never overwrites another: two with one name both stay, and none is put over an imported one', async () => {
    seedPack('drums', 'alpha', ID);
    const first = await remove();
    const root = seedPack('drums', 'alpha', ID);
    expect(await UserSampleLibraryService.putBack(ID)).toMatchObject({ success: false, error: expect.stringContaining('imported again') });
    expect(fs.existsSync(root) && fs.existsSync(first)).toBe(true);
    const second = await remove();
    expect((await UserSampleLibraryService.listRemoved()).map((p) => p.rootPath)).toEqual([second, first]);
  });

  it('is deleted for good only by the purge, counted from the day it was removed', async () => {
    const old = seedPack('drums', 'alpha', ID);
    // Old files, removed today
    fs.utimesSync(old, new Date(0), new Date(0));
    const movedTo = await remove();
    const kept = seedPack('drums', 'beta', 'user-drums-beta');
    expect(await UserSampleLibraryService.purgeRemoved(30)).toEqual({ purged: 0, failed: [] });
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 31 * 86_400_000);
    try {
      expect(await UserSampleLibraryService.purgeRemoved(30)).toEqual({ purged: 1, failed: [] });
    } finally {
      now.mockRestore();
    }
    expect(fs.existsSync(movedTo)).toBe(false);
    expect(fs.existsSync(kept)).toBe(true);
  });

  it('is in no backup', async () => {
    seedPack('drums', 'alpha', ID);
    await remove();
    seedPack('drums', 'beta', 'user-drums-beta');
    const zip = path.join(tmpUserData, 'backup.zip');
    expect(await UserSampleLibraryService.backupToZip(zip)).toMatchObject({ success: true });
    const bytes = fs.readFileSync(zip).toString('latin1');
    expect(bytes).toContain('drums/beta/_import-manifest.json');
    expect(bytes).not.toContain('.removed');
  });
});

describe('bumpPackVersion', () => {
  it('increments the marker version (cache-busts the resolver)', async () => {
    const root = seedPack('instruments', 'inst', 'user-instruments-inst');
    await UserSampleLibraryService.bumpPackVersion(root, 'user-instruments-inst');
    const marker = JSON.parse(fs.readFileSync(path.join(root, '_pack-version.json'), 'utf-8'));
    expect(marker.version).toBe('2');
    expect(marker.userPack).toBe(true);
  });
});

describe('alias overrides', () => {
  it('round-trips learned mappings per kind', async () => {
    await UserSampleLibraryService.mergeAliasOverrides('drums', { smacks: 'clap' });
    await UserSampleLibraryService.mergeAliasOverrides('drums', { thuds: 'kick' });
    const all = await UserSampleLibraryService.readAliasOverrides();
    expect(all.drums).toEqual({ smacks: 'clap', thuds: 'kick' });
    expect(all.instruments).toEqual({});
  });
});

describe('backup / restore round-trip', () => {
  it('backs up the whole library, survives a wipe, and restores it', async () => {
    seedPack('drums', 'alpha', 'user-drums-alpha');
    seedPack('instruments', 'piano-pack', 'user-instruments-piano-pack');
    await UserSampleLibraryService.mergeAliasOverrides('drums', { smacks: 'clap' });

    const zip = path.join(tmpUserData, 'backup.zip');
    const backup = await UserSampleLibraryService.backupToZip(zip);
    expect(backup.success).toBe(true);
    expect(fs.existsSync(zip)).toBe(true);

    // Wipe the live library entirely.
    fs.rmSync(path.join(tmpUserData, 'user-samples'), { recursive: true, force: true });
    expect(await UserSampleLibraryService.listPacks()).toEqual([]);

    const restore = await UserSampleLibraryService.restoreFromZip(zip);
    expect(restore.success).toBe(true);
    expect(restore.imported).toBe(2);

    const packs = await UserSampleLibraryService.listPacks();
    expect(packs.map((p) => p.packId).sort()).toEqual([
      'user-drums-alpha',
      'user-instruments-piano-pack',
    ]);
    // Learned aliases came back too.
    const aliases = await UserSampleLibraryService.readAliasOverrides();
    expect(aliases.drums.smacks).toBe('clap');
  });

  it('skips packs already present on a re-restore (idempotent)', async () => {
    seedPack('drums', 'alpha', 'user-drums-alpha');
    const zip = path.join(tmpUserData, 'backup.zip');
    await UserSampleLibraryService.backupToZip(zip);

    // Restore onto a library that already has the pack → skipped, not duplicated.
    const restore = await UserSampleLibraryService.restoreFromZip(zip);
    expect(restore.imported).toBe(0);
    expect(restore.skipped).toBe(1);
    expect(await UserSampleLibraryService.listPacks()).toHaveLength(1);
  });
});
