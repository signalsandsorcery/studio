/** @jest-environment node */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { writeExportBeside } from '../core-scene-export';
import { insideStudio } from '../studio-folder';
import { parseExportParams } from '../../tools/arrangement-export-tools';

const [platform, program] = [process.platform, process.execPath];
let top: string, studio: string;
beforeEach(() => {
  top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sas-studio-')));
  studio = path.join(top, 'Studio');
  fs.mkdirSync(studio);
  fs.mkdirSync(path.join(top, 'Studio 2'));
  Object.defineProperty(process, 'platform', { value: 'win32' });
  process.execPath = path.join(studio, 'Studio.exe');
});
afterEach(() => {
  Object.defineProperty(process, 'platform', { value: platform });
  process.execPath = program;
  fs.rmSync(top, { recursive: true, force: true });
});

it('is the folder of the program and all that is in it, on Windows only', () => {
  const places = [studio, path.join(studio, 'a', 'b.wav'), top, path.join(top, 'Studio 2', 'a.wav')];
  expect(places.map(insideStudio)).toEqual([true, true, false, false]);
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  expect(places.map(insideStudio)).toEqual([false, false, false, false]);
});

// Not covered: the export to Ableton, and a file that a panel writes where its own save dialog was told to.
it('takes no export: nothing is written there, and it is said why', async () => {
  const write = jest.fn(async (staged: string) => fs.writeFileSync(staged, 'x'));
  const why = /^An export can't be kept in the folder that .* the next update deletes everything there\. Choose another folder\.$/;
  await expect(writeExportBeside(path.join(studio, 'a.wav'), write)).rejects.toThrow(why);
  expect([write.mock.calls.length, fs.readdirSync(studio)]).toEqual([0, []]);
  expect(parseExportParams({ path: path.join(studio, 'Songs') }, top)).toEqual({ ok: false, message: expect.stringMatching(why) });
  await writeExportBeside(path.join(top, 'Studio 2', 'a.wav'), write);
  expect(fs.readdirSync(path.join(top, 'Studio 2'))).toEqual(['a.wav']);
  expect(parseExportParams({ path: top }, top)).toMatchObject({ ok: true });
});
