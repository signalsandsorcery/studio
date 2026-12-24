/**
 * @jest-environment node
 *
 * A stem pack and a song for the player are written in a thread of their own: the same bytes as here, the app answers
 * meanwhile, and a stop or an error leaves nothing behind.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

jest.mock('worker_threads', () => jest.requireActual<object>('./song-files-thread-source'));

import { writeInThread } from '../song-files';
import { writePlayerSongFile } from '../player-song-export';
import { writeStempack, type StempackTimelineInput } from '../stempack-export';
import { writeFloatWavSync, writeStemsAndMix } from './stempack-fixtures';

const RATE = 48_000;
const timeline: StempackTimelineInput = { bpm: 120, pickupBars: 0, sections: [{ instanceId: 'i1', label: 'Verse', lengthBars: 2, meter: { num: 4, den: 4 }, sceneId: 's1' }, { instanceId: 'i2', label: 'Chorus', lengthBars: 2, meter: { num: 4, den: 4 }, sceneId: 's2' }] };
const copy = async (input: string, output: string): Promise<void> => fs.copyFileSync(input, output);
let dir: string;
let source: { mix: string; stems: string[] };
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'song-files-'));
  source = writeStemsAndMix(dir, ['Drums', 'Bass', 'Lead', 'Pad'], 8 * RATE);
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const pack = (folder: string, more: object = {}) => ({
  folder: path.join(dir, folder), mixWav: source.mix, timeline, sas: { projectId: 'p' }, title: 'Night',
  stems: source.stems.map((wavPath, i) => ({ wavPath, label: `Stem ${i + 1}`, role: 'lead' as const })), ...more,
});
const song = (name: string, more: object = {}) => ({
  file: path.join(dir, name), mixWav: source.mix, timeline, sceneNames: new Map([['s1', 'Verse'], ['s2', 'Chorus']]), resample: copy, master: copy, ...more,
});
/** Every file under a folder, by its place in it. */
const contents = (folder: string): Record<string, string> => Object.fromEntries((fs.readdirSync(folder, { recursive: true }) as string[]).sort()
  .filter((name) => fs.statSync(path.join(folder, name)).isFile()).map((name) => [name, fs.readFileSync(path.join(folder, name)).toString('base64')]));

/** The longest time in which nothing else could run here while this was done. */
async function longestWait(work: () => Promise<unknown>): Promise<number> {
  let [last, longest] = [performance.now(), 0];
  const timer = setInterval(() => { const now = performance.now(); longest = Math.max(longest, now - last); last = now; }, 2);
  await work();
  longest = Math.max(longest, performance.now() - last);
  clearInterval(timer);
  return longest;
}

it('a stem pack is the same as when it is written here, and the app answers meanwhile', async () => {
  await writeInThread('writeStempack', pack('first', { onProgress: () => undefined })); // starts the thread's file once
  const here = await longestWait(() => writeStempack(pack('here')));
  const steps: number[] = [];
  let report: unknown;
  const apart = await longestWait(async () => { report = await writeInThread('writeStempack', pack('apart', { onProgress: (share: number) => steps.push(share) })); });
  expect(contents(path.join(dir, 'apart'))).toEqual(contents(path.join(dir, 'here')));
  expect(report).toMatchObject({ folder: path.join(dir, 'apart'), nullTest: { pass: true }, files: { length: 6 } });
  expect(steps.length).toBeGreaterThan(5);
  expect(steps[steps.length - 1]).toBe(1);
  console.info(`longest wait: ${here.toFixed(0)} ms here, ${apart.toFixed(0)} ms with the thread`);
  expect(apart).toBeLessThan(here / 2);
}, 60_000);

it('a song for the player is the same too, with the loudness made by the app', async () => {
  const master = jest.fn(copy);
  const here = await writePlayerSongFile(song('here.sasplay'));
  const report = await writeInThread('writePlayerSongFile', song('apart.sasplay', { master }));
  expect(fs.readFileSync(path.join(dir, 'apart.sasplay')).equals(fs.readFileSync(path.join(dir, 'here.sasplay')))).toBe(true);
  expect(report).toEqual({ ...here, path: path.join(dir, 'apart.sasplay') });
  expect(master).toHaveBeenCalledWith(source.mix, expect.any(String), expect.any(Number), expect.any(Number), undefined);
}, 60_000);

it('a stop reaches the thread, and the part of a pack that was written is gone', async () => {
  const control = new AbortController();
  const folder = path.join(dir, 'stopped');
  const seen: boolean[] = [];
  const onProgress = (_: number, what: string): void => {
    if (what !== 'Encoding Stem 2') return;
    seen.push(fs.existsSync(folder));
    control.abort();
  };
  await expect(writeInThread('writeStempack', pack('stopped', { signal: control.signal, onProgress }))).rejects.toThrow('cancelled');
  expect([seen, fs.existsSync(folder)]).toEqual([[true], false]);
}, 60_000);

it('an error is told in its own words, whoever makes it', async () => {
  const other = path.join(dir, 'other-rate.wav');
  writeFloatWavSync(other, new Float32Array(44_100 * 2), 2, 44_100);
  const resample = async (): Promise<void> => { throw new Error('the audio tool is missing'); };
  await expect(writeInThread('writePlayerSongFile', song('never.sasplay', { mixWav: other, resample }))).rejects.toThrow('the audio tool is missing');
  await expect(writeInThread('writeStempack', pack('never', { stems: [] }))).rejects.toThrow('The export has no stems to package.');
  expect(fs.readdirSync(dir).filter((name) => name.startsWith('never'))).toEqual([]);
}, 60_000);
