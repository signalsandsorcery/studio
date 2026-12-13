/**
 * #608 PR 2: the Loop & Sample Library index (loop-library-index.ts): the metadata-only build, the atomic write, the
 * whole-bar rule, and the key pass (bounded, resumable, cancellable, an unsure key recorded as unknown).
 */
import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  analyzeKeys,
  buildInitialIndex,
  libraryEntryId,
  libraryEntryToDbSample,
  LIBRARY_INDEX_FILE,
  readLibraryIndex,
  wholeBars,
  writeLibraryIndex,
  type KeyEstimateLike,
} from '../loop-library-index';

/** A 16-bit mono PCM WAV of `seconds` at 1000 Hz (small, valid header). */
function writeWav(file: string, seconds: number): void {
  const sr = 1000;
  const data = Buffer.alloc(Math.round(seconds * sr) * 2);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVE', 8);
  h.write('fmt ', 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(sr, 24);
  h.writeUInt32LE(sr * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(data.length, 40);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.concat([h, data]));
}

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-loop-index-'));
  writeWav(path.join(root, '120', 'drum-loop.wav'), 8); // 4 bars at 120
  writeWav(path.join(root, '90', 'bass-groove.wav'), 10.67); // 4 bars at 90 (within 2%)
  writeWav(path.join(root, 'one-shots', 'snare-hit.wav'), 0.5); // no tempo folder
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('buildInitialIndex', () => {
  it('lists every WAV with tempo from its folder, duration from its header, whole bars, keys pending, stable ids', () => {
    const index = buildInitialIndex(root, 'sas-loop-library', '1');
    expect(index).toMatchObject({ schema: 1, packId: 'sas-loop-library', packVersion: '1' });
    const rows = Object.fromEntries(index.entries.map((e) => [e.relPath, e]));
    expect(Object.keys(rows).sort()).toEqual(['120/drum-loop.wav', '90/bass-groove.wav', 'one-shots/snare-hit.wav']);
    expect(rows['120/drum-loop.wav']).toMatchObject({ bpm: 120, durationBars: 4, keyTonic: null, keyAnalyzed: false });
    expect(rows['120/drum-loop.wav'].durationSeconds).toBeCloseTo(8, 3);
    expect(rows['90/bass-groove.wav']).toMatchObject({ bpm: 90, durationBars: 4 });
    expect(rows['one-shots/snare-hit.wav']).toMatchObject({ bpm: null, durationBars: null });
    expect(rows['120/drum-loop.wav'].id).toBe(libraryEntryId('sas-loop-library', '120/drum-loop.wav'));
  });

  it('whole bars only within 2% of a whole number', () => {
    expect(wholeBars(8, 120)).toBe(4);
    expect(wholeBars(8.1, 120)).toBe(4);
    expect(wholeBars(9, 120)).toBeNull();
    expect(wholeBars(null, 120)).toBeNull();
    expect(wholeBars(8, null)).toBeNull();
  });
});

describe('the index file', () => {
  it('writes atomically and reads back; another schema or a broken file reads as missing', () => {
    const index = buildInitialIndex(root, 'p', '1');
    writeLibraryIndex(root, index);
    expect(readLibraryIndex(root)).toEqual(index);
    expect(fs.readdirSync(root).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    fs.writeFileSync(path.join(root, LIBRARY_INDEX_FILE), JSON.stringify({ ...index, schema: 2 }));
    expect(readLibraryIndex(root)).toBeNull();
    fs.writeFileSync(path.join(root, LIBRARY_INDEX_FILE), '{ half');
    expect(readLibraryIndex(root)).toBeNull();
  });

  it('a row reads as a library sample at its file under the pack root', () => {
    const index = buildInitialIndex(root, 'p', '1');
    const row = index.entries.find((e) => e.relPath === '120/drum-loop.wav')!;
    const s = libraryEntryToDbSample(root, row, index.builtAt);
    expect(s).toMatchObject({ id: row.id, filename: 'drum-loop.wav', filePath: path.join(root, '120', 'drum-loop.wav'), bpm: 120, origin: 'pack' });
  });
});

describe('analyzeKeys', () => {
  const sure = (key: string): KeyEstimateLike => ({ success: true, estimate: { key, mode: 'minor', confidence: 0.8 } });

  beforeEach(() => writeLibraryIndex(root, buildInitialIndex(root, 'p', '1')));

  it('fills every key, an unsure or failed estimate as unknown, and saves the index', async () => {
    const detect = async (abs: string): Promise<KeyEstimateLike> =>
      abs.includes('snare') ? { success: true, estimate: { key: 'C', mode: 'major', confidence: 0.2 } } : abs.includes('bass') ? { success: false } : sure('A');
    const progress: number[] = [];
    expect(await analyzeKeys(root, { detect, workers: 2, onProgress: (d) => progress.push(d) })).toBe(3);
    const rows = Object.fromEntries(readLibraryIndex(root)!.entries.map((e) => [e.relPath, e]));
    expect(rows['120/drum-loop.wav']).toMatchObject({ keyTonic: 'A', keyMode: 'minor', keyAnalyzed: true });
    expect(rows['one-shots/snare-hit.wav']).toMatchObject({ keyTonic: null, keyAnalyzed: true }); // below 0.4: unknown
    expect(rows['90/bass-groove.wav']).toMatchObject({ keyTonic: null, keyAnalyzed: true }); // failed: unknown
    expect(progress.sort()).toEqual([1, 2, 3]);
  });

  it('resumes: an analysed row is never analysed again', async () => {
    const seen: string[] = [];
    const detect = async (abs: string): Promise<KeyEstimateLike> => {
      seen.push(path.basename(abs));
      return sure('D');
    };
    await analyzeKeys(root, { detect, workers: 1 });
    expect(seen).toHaveLength(3);
    seen.length = 0;
    expect(await analyzeKeys(root, { detect, workers: 1 })).toBe(0);
    expect(seen).toEqual([]);
  });

  it('cancels: the signal stops new work, what finished is saved, the rest resumes later', async () => {
    const controller = new AbortController();
    let calls = 0;
    const detect = async (): Promise<KeyEstimateLike> => {
      calls++;
      if (calls === 1) controller.abort();
      return sure('E');
    };
    expect(await analyzeKeys(root, { detect, workers: 1, signal: controller.signal })).toBe(1);
    expect(readLibraryIndex(root)!.entries.filter((e) => e.keyAnalyzed)).toHaveLength(1);
    expect(await analyzeKeys(root, { detect: async () => sure('E'), workers: 1 })).toBe(2);
    expect(readLibraryIndex(root)!.entries.every((e) => e.keyAnalyzed)).toBe(true);
  });
});
