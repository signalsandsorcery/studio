/** @jest-environment node */
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { importInTurn } from '../long-import';
import { soundFilesOf } from '../sound-file-for-engine';

const LATE = { ok: false, errorCode: 'IMPORT_TIMEOUT' };
const DONE = { ok: true };

describe('a long import', () => {
  let folder: string;
  beforeEach(() => { folder = mkdtempSync(path.join(os.tmpdir(), 'long-import-')); });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  /** Every request takes the engine's 4 seconds. */
  const engine = (answers: () => object) => {
    let time = 0;
    const ask = jest.fn(async () => { time += 4000; return answers() as typeof LATE; });
    return { ask, now: () => time };
  };

  it('is asked for again until the copy is done', async () => {
    const answers = [LATE, LATE, LATE, DONE];
    const { ask, now } = engine(() => answers.shift()!);
    await expect(importInTurn(['/none'], ask, now)).resolves.toEqual(DONE);
    expect(ask).toHaveBeenCalledTimes(4);
  });

  it('is not asked for again after another answer', async () => {
    for (const answer of [DONE, { ok: false, errorCode: 'IMPORT_FAILED' }, { ok: false }]) {
      const { ask, now } = engine(() => answer);
      await expect(importInTurn(['/none'], ask, now)).resolves.toBe(answer);
      expect(ask).toHaveBeenCalledTimes(1);
    }
  });

  it('ends in time: later for a larger file', async () => {
    const requests = async (bytes: number) => {
      const file = path.join(folder, `${bytes}.wav`);
      writeFileSync(file, '');
      truncateSync(file, bytes);
      const { ask, now } = engine(() => LATE);
      await expect(importInTurn([file], ask, now)).resolves.toEqual(LATE);
      return ask.mock.calls.length;
    };
    expect(await requests(0)).toBe(9); // 4 s, then 30 s
    expect(await requests(200_000_000)).toBe(34); // 4 s, then 130 s
  });

  it('comes after the one before it: another file would end a copy that takes long', async () => {
    const order: string[] = [];
    const file = (name: string, answers: object[]) => importInTurn(['/none'], async () => {
      order.push(name);
      await new Promise((done) => setImmediate(done));
      return answers.shift() as typeof LATE;
    });
    await Promise.all([file('long', [LATE, LATE, DONE]), file('small', [DONE])]);
    expect(order).toEqual(['long', 'long', 'long', 'small']);
  });

  it('does not hold up the next one when its project is gone', async () => {
    const gone = importInTurn(['/none'], async () => { throw new Error('another project is open'); });
    const next = importInTurn(['/none'], async () => DONE);
    await expect(gone).rejects.toThrow('another project is open');
    await expect(next).resolves.toEqual(DONE);
  });

  it('is known by its files', () => {
    expect(soundFilesOf('audio.import', { filePath: '/a.wav' })).toEqual(['/a.wav']);
    expect(soundFilesOf('sampler.setMultiZone', { zones: [{ samplePath: '/a.wav' }, { samplePath: '/b.wav' }, {}] })).toEqual(['/a.wav', '/b.wav']);
    expect(soundFilesOf('track.create', { filePath: '/a.wav' })).toEqual([]);
  });
});
