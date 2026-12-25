/**
 * @jest-environment node
 *
 * Integration tests for the user-sample import pipeline (scan → review →
 * commit) against REAL temp directories and REAL files.
 *
 * Approach mirrors pack-download-service.integration.test.ts:
 *  - Mock `paths` so the library lands under a per-test temp `<userData>/`.
 *  - Stub `electron` BrowserWindow (broadcasts are dropped on the floor).
 *  - Provide a REAL streaming md5 for computeMD5 (so dedup is genuine) without
 *    loading the heavy sample-ingestion-service module.
 *
 * Covers the user's stated requirements:
 *  - bulk whole-folder import (not one-at-a-time)
 *  - imported content lands ONLY under user-samples/ (never mixed with stock)
 *  - non-WAV files are reported, not silently dropped (v1 WAV-only)
 *  - re-importing the same pack is detected as duplicates
 *  - a user's role correction is learned for next time
 *  - commit is atomic (no staging dir left behind)
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

let tmpUserData: string;
let tmpSource: string;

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

// Real streaming md5, but without importing the heavy ingestion module.
jest.mock('../sample-ingestion-service', () => ({
  computeMD5: (filePath: string): Promise<string> =>
    new Promise((resolve, reject) => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const c = require('crypto');
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const f = require('fs');
      const hash = c.createHash('md5');
      const stream = f.createReadStream(filePath);
      stream.on('data', (chunk: Buffer) => hash.update(chunk));
      stream.on('end', () => resolve(hash.digest('hex')));
      stream.on('error', reject);
    }),
}));

/** What a copy that takes long finds when it writes. */
const mockSlowOnes: string[] = [];
jest.mock('../audio-tool-installer', () => ({ AudioToolInstallerService: { getBinaryPath: () => 'the-tool' } }));
jest.mock('../arranger/audio-tool-master', () => ({
  ...(jest.requireActual('../arranger/audio-tool-master') as object),
  // The tool: a WAV at the output, or its refusal.
  runAudioTool: async (_tool: unknown, [, , input, , output]: string[]) => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const f = require('fs'), name = require('path').basename(input);
    const sound = f.readFileSync(input, 'utf8');
    const refuse = (code: string, message: string) => ({ code: 1, stdout: '', stderr: JSON.stringify({ type: 'error', code, message }), timedOut: false, aborted: false });
    if (sound === 'broken') return refuse('AUDIO_FILE_ERROR', `"${name}" is damaged at 1.5 seconds.`);
    if (sound === 'no room') return refuse('OUTPUT_WRITE_ERROR', `There is not enough room on the disk for "${name}".`);
    if (sound === 'slow') {
      await new Promise(done => setTimeout(done, 100));
      mockSlowOnes.push(f.existsSync(require('path').dirname(output)) ? 'its folder is there' : 'its folder is gone');
    }
    f.writeFileSync(output, `wav of ${sound}`);
    return { code: 0, stdout: '{}', stderr: '', timedOut: false, aborted: false };
  },
}));

import { UserSampleImportService } from '../user-sample-import-service';
import { UserSampleLibraryService } from '../user-sample-library-service';

/** Write a tiny file with unique bytes so md5s differ per file. A WAV holds them as its sound. */
function writeFile(abs: string, contents: string): void {
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, abs.endsWith('.wav') && contents !== 'broken' ? wavOf(contents) : contents);
}
function wavOf(sound: string): Buffer {
  const head = Buffer.alloc(44);
  head.write('RIFF\0\0\0\0WAVEfmt ', 0, 'latin1');
  head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22); head.writeUInt32LE(8000, 24);
  head.writeUInt32LE(8000, 28); head.writeUInt16LE(1, 32); head.writeUInt16LE(8, 34); head.write('data', 36, 'latin1');
  head.writeUInt32LE(sound.length, 40);
  return Buffer.concat([head, Buffer.from(sound)]);
}

/** Build the synthetic source pack. Returns the root the user would pick. */
function buildSource(): string {
  const root = path.join(tmpSource, 'My Drum Pack');
  writeFile(path.join(root, 'Kicks', 'kick1.wav'), 'KICK-ONE-bytes');
  writeFile(path.join(root, 'Kicks', 'kick2.wav'), 'KICK-TWO-bytes');
  writeFile(path.join(root, 'Snares', 'snare1.wav'), 'SNARE-ONE-bytes');
  writeFile(path.join(root, 'Claps', 'clap1.wav'), 'CLAP-ONE-bytes');
  writeFile(path.join(root, 'Weird Folder', 'odd1.wav'), 'ODD-ONE-bytes');
  // Non-WAV audio → reported, not imported.
  writeFile(path.join(root, 'loops', 'loop1.aiff'), 'AIFF-bytes');
  // Non-audio → "other".
  writeFile(path.join(root, 'cover.jpg'), 'JPG-bytes');
  // Dot/underscore dirs must be ignored.
  writeFile(path.join(root, '.git', 'config'), 'gitstuff');
  writeFile(path.join(root, '_MACOSX', 'junk.wav'), 'junk');
  return root;
}

beforeEach(() => {
  tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'usi-ud-'));
  tmpSource = fs.mkdtempSync(path.join(os.tmpdir(), 'usi-src-'));
});

afterEach(() => {
  fs.rmSync(tmpUserData, { recursive: true, force: true });
  fs.rmSync(tmpSource, { recursive: true, force: true });
});

describe('UserSampleImportService.scanSource', () => {
  it('groups by folder, suggests roles, and reports skipped non-WAV / non-audio', async () => {
    const source = buildSource();
    const scan = await UserSampleImportService.scanSource(source, 'drums');

    expect(scan.totalImportableFiles).toBe(5); // 2 kick + 1 snare + 1 clap + 1 odd
    const byName = Object.fromEntries(scan.groups.map((g) => [g.folderName, g]));
    expect(Object.keys(byName).sort()).toEqual(['Claps', 'Kicks', 'Snares', 'Weird Folder']);
    expect(byName.Kicks.suggestedRole).toBe('kick');
    expect(byName.Snares.suggestedRole).toBe('snare-standard');
    expect(byName.Claps.suggestedRole).toBe('clap');
    expect(byName['Weird Folder'].suggestedRole).toBeNull();
    expect(byName.Kicks.fileCount).toBe(2);

    // Skip report — nothing dropped silently.
    expect(scan.skipped.nonWavAudio).toBe(1);
    expect(scan.skipped.nonWavFormats).toEqual(['aiff']);
    expect(scan.skipped.other).toBe(1); // cover.jpg (.git/_MACOSX ignored entirely)

    expect(scan.validTargets).toContain('kick');
    expect(scan.suggestedPackName).toBe('My Drum Pack');
  });
});

describe('a folder with FLAC files among the WAV files', () => {
  const folder = (files: Record<string, string>): string => {
    for (const [name, sound] of Object.entries(files)) writeFile(path.join(tmpSource, 'Mixed', name), sound);
    return path.join(tmpSource, 'Mixed');
  };
  const take = async (kind: 'drums' | 'instruments', files: Record<string, string>, folderRoles: Record<string, string>) => {
    const scan = await UserSampleImportService.scanSource(folder(files), kind);
    expect([scan.totalImportableFiles, scan.skipped.nonWavAudio]).toEqual([Object.keys(files).length, 0]);
    const result = await UserSampleImportService.commitImport({ scanId: scan.scanId, packName: 'Mixed', folderRoles, skipDuplicates: true });
    const root = path.join(tmpUserData, 'user-samples', kind, 'mixed');
    const there = fs.existsSync(root) ? (fs.readdirSync(root, { recursive: true }) as string[]).map(f => f.split(path.sep).join('/')).filter(f => !path.basename(f).startsWith('_')).sort() : [];
    return { scan, result, root, there };
  };

  it('a FLAC is a WAV in the pack, a damaged one is named and left out, and all the others are in', async () => {
    const { result, root, there } = await take('drums',
      { 'Kicks/dry.wav': 'one', 'Kicks/dry.flac': 'two', 'Kicks/hurt.flac': 'broken', 'Kicks/cut.wav': 'broken', 'Claps/bad.flac': 'broken' }, { Kicks: 'kick', Claps: 'clap' });
    expect(result).toMatchObject({ success: true, importedFiles: 2 });
    expect([...result.unreadable!].sort()).toEqual(['"bad.flac" is damaged at 1.5 seconds.', expect.stringMatching(/^"cut\.wav" is damaged: /), '"hurt.flac" is damaged at 1.5 seconds.']);
    expect(there).toEqual(['kick', 'kick/dry (2).txt', 'kick/dry (2).wav', 'kick/dry.txt', 'kick/dry.wav']);
    expect(['kick/dry.wav', 'kick/dry (2).wav'].map(f => fs.readFileSync(path.join(root, f), 'latin1').replace(/^RIFF[^]{40}/, '')).sort()).toEqual(['one', 'wav of two']);
    // The same folder again: what is in the pack is known by the file it came from.
    const again = await UserSampleImportService.scanSource(path.join(tmpSource, 'Mixed'), 'drums');
    expect(again.groups.find(g => g.sourceFolder === 'Kicks')).toMatchObject({ fileCount: 4, duplicateCount: 2 });
  });

  it('a WAV that is cut short comes in, with a word about it', async () => {
    const source = folder({ 'Kicks/cut.wav': 'one sound', 'Kicks/dry.wav': 'two' });
    const cut = path.join(source, 'Kicks', 'cut.wav');
    const bytes = fs.readFileSync(cut);
    bytes.writeUInt32LE(4000, 40);
    fs.writeFileSync(cut, bytes);
    const scan = await UserSampleImportService.scanSource(source, 'drums');
    const result = await UserSampleImportService.commitImport({ scanId: scan.scanId, packName: 'Mixed', folderRoles: { Kicks: 'kick' }, skipDuplicates: true });
    expect(result).toMatchObject({ success: true, importedFiles: 2, notes: [expect.stringMatching(/^"cut\.wav" is shorter than its header says: /)] });
    expect(result.unreadable).toBeUndefined();
    expect(fs.readFileSync(path.join(tmpUserData, 'user-samples', 'drums', 'mixed', 'kick', 'cut.wav'))).toEqual(bytes);
  });

  it('an instrument from a FLAC names its WAV, and a damaged one leaves no folder', async () => {
    const { result, root, there } = await take('instruments', { 'Pianos/Bell C3.flac': 'bell', 'Pianos/hurt.flac': 'broken' }, { Pianos: 'pianos' });
    expect(result).toMatchObject({ success: true, importedFiles: 1, unreadable: [expect.stringContaining('hurt.flac')] });
    const wav = there.filter(f => f.endsWith('.wav'));
    expect([wav.length, there.length]).toEqual([1, 4]);
    expect(fs.readFileSync(path.join(root, wav[0]), 'utf8')).toBe('wav of bell');
    const { zones } = JSON.parse(fs.readFileSync(path.join(root, path.dirname(wav[0]), 'manifest.json'), 'utf8'));
    expect(zones).toMatchObject([{ sample: path.basename(wav[0]), root_midi: 48 }]);
  });

  it.each([
    ['none can be read', 'broken', /^Nothing was imported\. "a\.flac" is damaged/],
    ['the disk is full', 'no room', /not enough room on the disk/],
  ])('%s: the library stays as it was', async (_what, sound, words) => {
    const { result, there } = await take('drums', { 'Kicks/a.flac': sound, ...(sound === 'no room' ? Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`Kicks/b${i}.wav`, `b${i}`])) : {}) }, { Kicks: 'kick' });
    expect(result).toEqual({ success: false, error: expect.stringMatching(words) });
    expect(there).toEqual([]);
    expect(fs.readdirSync(path.join(tmpUserData, 'user-samples', 'drums')).filter(f => f.startsWith('.staging'))).toEqual([]);
  });
});

it('an import that ends early waits for the copies that still run before it clears its folder away', async () => {
  const source = path.join(tmpSource, 'Full');
  writeFile(path.join(source, 'Kicks', 'a.flac'), 'slow');
  writeFile(path.join(source, 'Kicks', 'b.flac'), 'no room');
  const scan = await UserSampleImportService.scanSource(source, 'drums');
  expect(await UserSampleImportService.commitImport({ scanId: scan.scanId, packName: 'Full', folderRoles: { Kicks: 'kick' }, skipDuplicates: true })).toMatchObject({ success: false });
  expect(mockSlowOnes).toEqual(['its folder is there']);
  expect(fs.readdirSync(path.join(tmpUserData, 'user-samples', 'drums'))).toEqual([]);
});

describe('UserSampleImportService.commitImport', () => {
  it('materializes the pack under user-samples/ with sidecars + manifest + marker', async () => {
    const source = buildSource();
    const scan = await UserSampleImportService.scanSource(source, 'drums');
    const folderRoles: Record<string, string> = {};
    for (const g of scan.groups) {
      // Map known folders to their suggestion; user-correct "Weird Folder" → hit.
      folderRoles[g.sourceFolder] = g.suggestedRole ?? 'hit';
    }

    const result = await UserSampleImportService.commitImport({
      scanId: scan.scanId,
      packName: 'My Drum Pack',
      folderRoles,
      skipDuplicates: false,
    });

    expect(result.success).toBe(true);
    expect(result.importedFiles).toBe(5);
    expect(result.slug).toBe('my-drum-pack');

    const packRoot = path.join(tmpUserData, 'user-samples', 'drums', 'my-drum-pack');
    // Files landed in role folders.
    expect(fs.existsSync(path.join(packRoot, 'kick', 'kick1.wav'))).toBe(true);
    expect(fs.existsSync(path.join(packRoot, 'kick', 'kick2.wav'))).toBe(true);
    expect(fs.existsSync(path.join(packRoot, 'snare-standard', 'snare1.wav'))).toBe(true);
    expect(fs.existsSync(path.join(packRoot, 'clap', 'clap1.wav'))).toBe(true);
    expect(fs.existsSync(path.join(packRoot, 'hit', 'odd1.wav'))).toBe(true);

    // Sidecar prompt next to each wav, with useful tokens.
    const sidecar = fs.readFileSync(path.join(packRoot, 'kick', 'kick1.txt'), 'utf-8');
    expect(sidecar).toContain('kick');
    expect(sidecar.trim().endsWith('one shot')).toBe(true);

    // Marker + manifest present and well-formed.
    const marker = JSON.parse(fs.readFileSync(path.join(packRoot, '_pack-version.json'), 'utf-8'));
    expect(marker).toMatchObject({ version: '1', userPack: true, packId: 'user-drums-my-drum-pack' });
    const manifest = JSON.parse(fs.readFileSync(path.join(packRoot, '_import-manifest.json'), 'utf-8'));
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.files).toHaveLength(5);
    expect(manifest.stats.fileCount).toBe(5);

    // Nothing leaked outside user-samples/ (never mixed with stock).
    expect(fs.existsSync(path.join(tmpUserData, 'sample-packs'))).toBe(false);
    // No staging dir left behind (atomic).
    const drumsDir = fs.readdirSync(path.join(tmpUserData, 'user-samples', 'drums'));
    expect(drumsDir.some((d) => d.startsWith('.staging'))).toBe(false);

    // The pack lists cleanly.
    const packs = await UserSampleLibraryService.listPacks('drums');
    expect(packs.map((p) => p.packId)).toContain('user-drums-my-drum-pack');
  });

  it('learns a user role correction for next time (_alias-overrides.json)', async () => {
    const source = buildSource();
    const scan = await UserSampleImportService.scanSource(source, 'drums');
    const folderRoles: Record<string, string> = {};
    for (const g of scan.groups) folderRoles[g.sourceFolder] = g.suggestedRole ?? 'hit';

    await UserSampleImportService.commitImport({
      scanId: scan.scanId,
      packName: 'Pack A',
      folderRoles,
      skipDuplicates: false,
    });

    const overrides = await UserSampleLibraryService.readAliasOverrides();
    // "Weird Folder" → normalized "weirdfolder" learned as "hit".
    expect(overrides.drums.weirdfolder).toBe('hit');

    // A fresh scan now suggests "hit" for that folder.
    const scan2 = await UserSampleImportService.scanSource(source, 'drums');
    const weird = scan2.groups.find((g) => g.folderName === 'Weird Folder');
    expect(weird?.suggestedRole).toBe('hit');
    expect(weird?.suggestionSource).toBe('learned');
  });

  it('detects duplicates on re-import and refuses an all-duplicate commit', async () => {
    const source = buildSource();
    const first = await UserSampleImportService.scanSource(source, 'drums');
    const roles1: Record<string, string> = {};
    for (const g of first.groups) roles1[g.sourceFolder] = g.suggestedRole ?? 'hit';
    await UserSampleImportService.commitImport({
      scanId: first.scanId,
      packName: 'Pack A',
      folderRoles: roles1,
      skipDuplicates: false,
    });

    // Re-scan the SAME source — every file is now a known md5.
    const second = await UserSampleImportService.scanSource(source, 'drums');
    expect(second.groups.every((g) => g.duplicateCount === g.fileCount)).toBe(true);

    const roles2: Record<string, string> = {};
    for (const g of second.groups) roles2[g.sourceFolder] = g.suggestedRole ?? 'hit';
    const result = await UserSampleImportService.commitImport({
      scanId: second.scanId,
      packName: 'Pack A Again',
      folderRoles: roles2,
      skipDuplicates: true,
    });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/duplicate/i);

    // Only the first pack exists.
    const packs = await UserSampleLibraryService.listPacks('drums');
    expect(packs).toHaveLength(1);
  });

  it('rejects a commit referencing an expired scanId', async () => {
    const result = await UserSampleImportService.commitImport({
      scanId: 'does-not-exist',
      packName: 'X',
      folderRoles: {},
      skipDuplicates: false,
    });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/expired/i);
  });

  it('suffixes the slug when a pack name collides', async () => {
    const source = buildSource();
    const s1 = await UserSampleImportService.scanSource(source, 'drums');
    const r1: Record<string, string> = {};
    for (const g of s1.groups) r1[g.sourceFolder] = 'kick'; // all into one role, fine
    const c1 = await UserSampleImportService.commitImport({
      scanId: s1.scanId, packName: 'Dupe', folderRoles: r1, skipDuplicates: false,
    });
    expect(c1.slug).toBe('dupe');

    const s2 = await UserSampleImportService.scanSource(source, 'drums');
    const r2: Record<string, string> = {};
    for (const g of s2.groups) r2[g.sourceFolder] = 'kick';
    const c2 = await UserSampleImportService.commitImport({
      scanId: s2.scanId, packName: 'Dupe', folderRoles: r2, skipDuplicates: false,
    });
    expect(c2.slug).toBe('dupe-2');
  });
});
