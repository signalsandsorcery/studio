/**
 * @jest-environment node
 *
 * A folder of the musician's own loops becomes a library beside the factory one: real folders, real files. Then the
 * reading code of the released 6.0.1 is run over the same user data: it must not see the loops, nor lose anything
 * beside them.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import { createRequire } from 'module';
import * as os from 'os';
import * as path from 'path';
import * as ts from 'typescript';

let userData = '';
let source = '';
jest.mock('../../../shared/paths', () => ({ getConsistentUserDataPath: () => userData, getUserDataSubpath: (...p: string[]) => path.join(userData, ...p) }));
jest.mock('electron', () => ({ BrowserWindow: { getAllWindows: (): unknown[] => [] } }));
jest.mock('../pack-download-service', () => ({ PackDownloadService: { getSampleRoot: () => null } }));
jest.mock('../sample-ingestion-service', () => ({
  computeMD5: async (file: string) => (jest.requireActual('crypto') as typeof import('crypto')).createHash('md5').update(fs.readFileSync(file)).digest('hex'),
}));
/** Stands in for the audio tool: what it is given as a FLAC is a WAV already, or broken. */
jest.mock('../sound-file-for-engine', () => ({
  ...(jest.requireActual('../sound-file-for-engine') as object),
  writeFlacAsWav: async (file: string, output: string) => {
    if (fs.readFileSync(file).toString('latin1', 0, 4) !== 'RIFF') throw Object.assign(new Error(`"${path.basename(file)}" is damaged.`), { code: 'AUDIO_FILE_ERROR' });
    fs.copyFileSync(file, output);
  },
}));
jest.mock('../audio-feature-service', () => ({ detectKey: async () => ({ success: true, estimate: { key: 'G', mode: 'minor', confidence: 0.9 } }) }));

import { __resetLoopLibraryCacheForTesting, libraryIndexStatus, librarySamples } from '../loop-library';
import { UserSampleImportService } from '../user-sample-import-service';
import { UserSampleLibraryService } from '../user-sample-library-service';

/** Two seconds of silence at 1 kHz (one bar at 120), its last sample its own, so that no two files are alike. */
let made = 0;
function wav(file: string): void {
  const b = Buffer.alloc(44 + 4000);
  b.write('RIFF', 0); b.writeUInt32LE(4036, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(1000, 24); b.writeUInt32LE(2000, 28);
  b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(4000, 40);
  b.writeInt16LE(++made, 4042);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, b);
}
const rows = () => librarySamples().map((s) => [path.relative(path.join(userData, 'user-samples', 'loops'), s.filePath).split(path.sep).join('/'), s.bpm, s.category]).sort();
async function take(kind: 'drums' | 'loops', from: string, packName: string, pick?: (folder: string) => string) {
  const scan = await UserSampleImportService.scanSource(from, kind);
  const folderRoles = Object.fromEntries(scan.groups.map((g) => [g.sourceFolder, pick ? pick(g.sourceFolder) : g.suggestedRole ?? '']));
  const done = await UserSampleImportService.commitImport({ scanId: scan.scanId, packName, folderRoles, skipDuplicates: true });
  expect(done).toMatchObject({ success: true });
  return { scan, done };
}
const keysRead = async (packId: string) => {
  for (let i = 0; i < 200 && libraryIndexStatus(packId)?.keysAnalysed !== libraryIndexStatus(packId)?.total; i++) await new Promise((r) => setTimeout(r, 10));
  return libraryIndexStatus(packId);
};

beforeEach(() => {
  userData = fs.mkdtempSync(path.join(os.tmpdir(), 'own-loops-data-'));
  source = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'own-loops-src-')), 'My Loops');
  __resetLoopLibraryCacheForTesting();
  wav(path.join(source, '124', 'Beat.wav'));
  wav(path.join(source, '110bpm', 'Drums', 'Top.wav'));
  wav(path.join(source, 'Bass', 'Low_90bpm.wav'));
  wav(path.join(source, 'Bass', 'NoTempo.wav'));
  fs.writeFileSync(path.join(source, 'Bass', 'take.mp3'), 'x');
});
afterEach(() => {
  fs.rmSync(userData, { recursive: true, force: true });
  fs.rmSync(path.dirname(source), { recursive: true, force: true });
});

describe('a folder of loops', () => {
  it('joins the library with its tempo, from the nearest folder or the file name, and none is guessed', async () => {
    const { scan, done } = await take('loops', source, 'My Loops');
    expect(scan.groups.map((g) => g.suggestedRole)).toEqual(['loops', 'loops', 'loops']);
    expect(scan.skipped).toMatchObject({ nonWavAudio: 1, nonWavFormats: ['mp3'] });
    expect(done).toMatchObject({ packId: 'user-loops-my-loops', importedFiles: 4 });
    expect(rows()).toEqual([
      ['my-loops/110bpm/Drums/110/Top.wav', 110, 'drums'],
      ['my-loops/124/Beat.wav', 124, null],
      ['my-loops/Bass/90/Low_90bpm.wav', 90, 'bass'],
      ['my-loops/Bass/NoTempo.wav', null, 'bass'],
    ]);
    expect(await keysRead('user-loops-my-loops')).toMatchObject({ total: 4, keysAnalysed: 4 });
    expect(librarySamples().map((s) => s.keyTonic)).toEqual(['G', 'G', 'G', 'G']);
  });

  it('a FLAC joins as a WAV, and a broken file is left out without ending the import', async () => {
    wav(path.join(source, '124', 'Hum.flac'));
    fs.writeFileSync(path.join(source, '124', 'Broken.flac'), 'fLaC and then nothing');
    const { done } = await take('loops', source, 'My Loops');
    expect(done).toMatchObject({ importedFiles: 5 });
    expect(done.unreadable).toEqual(['"Broken.flac" is damaged.']);
    expect(rows()).toContainEqual(['my-loops/124/Hum.wav', 124, null]);
  });

  it('a second import skips what is there, a skipped folder stays out, and removing a library takes its loops away', async () => {
    await take('loops', source, 'My Loops');
    wav(path.join(source, '140', 'New.wav'));
    wav(path.join(source, 'Notes', 'Memo.wav'));
    const { done } = await take('loops', source, 'My Loops', (folder) => (folder === 'Notes' ? '' : 'loops'));
    expect(done).toMatchObject({ packId: 'user-loops-my-loops-2', importedFiles: 1, skippedDuplicates: 4 });
    expect(rows()).toHaveLength(5);
    await keysRead('user-loops-my-loops');
    expect(await UserSampleLibraryService.removePack('user-loops-my-loops')).toEqual({ success: true, movedTo: expect.stringContaining('.removed') });
    expect(rows().map(([file, bpm]) => [file, bpm])).toEqual([['my-loops-2/140/New.wav', 140]]);
  });

  it('a restored library under another name keeps its keys, and every loop has an id of its own', async () => {
    await take('loops', source, 'My Loops');
    await keysRead('user-loops-my-loops');
    const zip = path.join(path.dirname(source), 'backup.zip');
    expect(await UserSampleLibraryService.backupToZip(zip)).toMatchObject({ success: true });
    expect(await UserSampleLibraryService.removePack('user-loops-my-loops')).toEqual({ success: true, movedTo: expect.stringContaining('.removed') });
    fs.rmSync(path.join(source, '124'), { recursive: true });
    await take('loops', source, 'My Loops'); // another library took the name
    await keysRead('user-loops-my-loops');
    expect(await UserSampleLibraryService.restoreFromZip(zip)).toMatchObject({ success: true, imported: 1, importedPackIds: ['user-loops-my-loops-2'] });
    const all = librarySamples();
    expect(all).toHaveLength(7);
    expect(new Set(all.map((s) => s.id)).size).toBe(7);
    expect(all.every((s) => s.keyTonic === 'G')).toBe(true);
  });
});

/** The published source of 6.0.1's library service, unchanged since; a shallow clone has no such commit. */
const RELEASED = '60cc732';
const released = (file: string): string | null => {
  try {
    return execFileSync('git', ['show', `${RELEASED}:sas-app/src/${file}`], { cwd: __dirname, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch { return null; }
};
const SERVICE = 'main/services/user-sample-library-service.ts';

describe('6.0.1 and a loops folder', () => {
  (released(SERVICE) ? it : it.skip)('does not see it, and keeps it and all beside it through every write of its own', async () => {
    const load = (file: string): Record<string, unknown> => {
      const code = ts.transpileModule(released(file)!, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText;
      const real = createRequire(__filename);
      const own = (id: string): unknown =>
        id.endsWith('shared/paths') ? { getConsistentUserDataPath: () => userData }
          : id === 'electron' ? { BrowserWindow: { getAllWindows: () => [] } }
            : id.endsWith('constants/user-sample-import') ? load('shared/constants/user-sample-import.ts')
              : id.startsWith('.') ? jest.requireActual(path.join(__dirname, '..', id)) : real(id);
      const module = { exports: {} as Record<string, unknown> };
      new Function('require', 'module', 'exports', code)(own, module, module.exports);
      return module.exports;
    };
    const Old = load(SERVICE).UserSampleLibraryService as typeof UserSampleLibraryService;

    const drums = path.join(path.dirname(source), 'Kit');
    wav(path.join(drums, 'Kicks', 'Boom.wav'));
    await take('drums', drums, 'Kit');
    await take('loops', source, 'My Loops');
    await keysRead('user-loops-my-loops');
    const all = () => (fs.readdirSync(path.join(userData, 'user-samples'), { recursive: true, withFileTypes: true }))
      .filter((e) => e.isFile()).map((e) => { const f = path.join(e.parentPath, e.name); return `${path.relative(userData, f)} ${fs.readFileSync(f).toString('base64')}`; }).sort();
    const loops = () => all().filter((line) => line.startsWith(path.join('user-samples', 'loops')));
    const before = all();
    expect(loops().length).toBe(7); // four loops, the index, the manifest, the marker

    expect((await Old.listPacks()).map((p) => p.packId)).toEqual(['user-drums-kit']);
    expect(await Old.removePack('user-loops-my-loops')).toMatchObject({ success: false });
    expect(all()).toEqual(before);

    const zip = path.join(path.dirname(source), 'old.zip');
    expect(await Old.backupToZip(zip)).toMatchObject({ success: true });
    await Old.mergeAliasOverrides('drums', { thuds: 'kick' });
    expect(await Old.removePack('user-drums-kit')).toEqual({ success: true });
    const kept = loops();
    expect(await Old.restoreFromZip(zip)).toMatchObject({ success: true, imported: 1 });
    expect(loops()).toEqual(kept);
    expect(kept).toEqual(before.filter((line) => line.startsWith(path.join('user-samples', 'loops'))));
    expect((await Old.listPacks()).map((p) => p.packId)).toEqual(['user-drums-kit']);

    // Its backup holds the loops too: this version brings them back from it.
    expect(await UserSampleLibraryService.removePack('user-loops-my-loops')).toEqual({ success: true, movedTo: expect.stringContaining('.removed') });
    expect(await UserSampleLibraryService.restoreFromZip(zip)).toMatchObject({ success: true, importedPackIds: ['user-loops-my-loops'] });
    expect(rows()).toHaveLength(4);
  });
});
