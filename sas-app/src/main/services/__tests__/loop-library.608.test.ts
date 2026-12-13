/**
 * #608 PR 2: the library is the installed library packs' indexes (loop-library.ts) behind SampleLibraryService's reads:
 * getSamples / search_samples / the core createSampleTrack read rows from here, never from the retired music DB.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

let packsDir = '';
jest.mock('../pack-download-service', () => ({
  PackDownloadService: { getSampleRoot: (id: string): string | null => (id === 'sas-loop-library' ? path.join(packsDir, 'loops') : null) },
}));
const mockDetectKey = jest.fn(async () => ({ success: true, estimate: { key: 'G', mode: 'minor', keyLabel: 'G minor', confidence: 0.9 } }));
jest.mock('../audio-feature-service', () => ({ detectKey: () => mockDetectKey() }));

import { getSampleLibraryService } from '../sample-library-service';
import { __resetLoopLibraryCacheForTesting, libraryIndexStatus, startLibraryKeyAnalysis } from '../loop-library';
import { buildInitialIndex, LIBRARY_INDEX_FILE, writeLibraryIndex } from '../loop-library-index';

function wav(file: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36, 4); h.write('WAVE', 8); h.write('fmt ', 12); h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(1000, 24); h.writeUInt32LE(2000, 28);
  h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(0, 40);
  fs.writeFileSync(file, h);
}

let root: string;
beforeEach(() => {
  packsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-loop-lib-'));
  root = path.join(packsDir, 'loops');
  wav(path.join(root, '120', 'a.wav'));
  wav(path.join(root, '128', 'b.wav'));
  fs.writeFileSync(path.join(root, '_pack-version.json'), JSON.stringify({ packId: 'sas-loop-library', version: '1' }));
  __resetLoopLibraryCacheForTesting();
});
afterEach(() => fs.rmSync(packsDir, { recursive: true, force: true }));

describe('the sample library is the installed loop pack', () => {
  it('lists the pack rows, filters them, and finds one by id and by path', () => {
    writeLibraryIndex(root, buildInitialIndex(root, 'sas-loop-library', '1'));
    const svc = getSampleLibraryService();
    const all = svc.getAllSamples();
    expect(all.map((s) => [s.filename, s.bpm]).sort()).toEqual([['a.wav', 120], ['b.wav', 128]]);
    expect(svc.getFilteredSamples({ bpm: 120 } as never).map((s) => s.filename)).toContain('a.wav');
    expect(svc.getSampleById(all[0].id)?.id).toBe(all[0].id);
    expect(svc.getSampleByFilePath(all[0].filePath)?.id).toBe(all[0].id);
  });

  it('a missing index is rebuilt from the installed files (metadata only), then served', () => {
    expect(fs.existsSync(path.join(root, LIBRARY_INDEX_FILE))).toBe(false);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(getSampleLibraryService().getAllSamples()).toHaveLength(2);
    expect(fs.existsSync(path.join(root, LIBRARY_INDEX_FILE))).toBe(true);
    warn.mockRestore();
  });

  it('with no pack installed the library is empty (no marker, no rows)', () => {
    fs.rmSync(path.join(root, '_pack-version.json'));
    expect(getSampleLibraryService().getAllSamples()).toEqual([]);
  });

  it('the key pass fills keys and the status counts them', async () => {
    writeLibraryIndex(root, buildInitialIndex(root, 'sas-loop-library', '1'));
    expect(libraryIndexStatus('sas-loop-library')).toEqual({ total: 2, keysAnalysed: 0, running: false });
    expect(await startLibraryKeyAnalysis('sas-loop-library')).toBe(2);
    expect(libraryIndexStatus('sas-loop-library')).toEqual({ total: 2, keysAnalysed: 2, running: false });
    __resetLoopLibraryCacheForTesting();
    expect(getSampleLibraryService().getAllSamples().every((s) => s.keyTonic === 'G' && s.keyMode === 'minor')).toBe(true);
  });
});
