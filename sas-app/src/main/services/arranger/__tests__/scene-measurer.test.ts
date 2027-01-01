/** @jest-environment node */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { sceneMeasurer } from '../player-song-export';
import { WavReader } from '../wav-stream';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scenes-')); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** A tool that keeps what it was given, and answers with `reply`. */
function tool(reply: string): { command: string; prefixArgs: string[] } {
  const script = path.join(dir, 'tool.js');
  fs.writeFileSync(script, `const fs = require('fs'), args = process.argv.slice(2);
    fs.writeFileSync(${JSON.stringify(path.join(dir, 'args.json'))}, JSON.stringify(args));
    fs.copyFileSync(args[2], ${JSON.stringify(path.join(dir, 'given.wav'))});
    ${reply}`);
  return { command: process.execPath, prefixArgs: [script] };
}
const side = (frames: number, value: number): Int16Array => new Int16Array(frames).fill(value);
const scenes = [{ sound: [side(3, 100), side(3, -100)] as [Int16Array, Int16Array], ticks: 7 }, { sound: [side(2, 50), side(2, 60)] as [Int16Array, Int16Array], ticks: 5 }];

it('the tool gets the scenes one after the other, and its answer is theirs', async () => {
  const answer = [1, 2].map((n) => ({ expression: { energy: n / 10, density: 0, tension: 0, warmth: 0 }, occupancy: {} }));
  const file = path.join(dir, 'scenes.wav');
  expect(await sceneMeasurer(tool(`console.log(JSON.stringify({ type: 'song-scenes', success: true, scenes: ${JSON.stringify(answer)} }))`), file)(scenes, 120)).toEqual(answer);
  expect(JSON.parse(fs.readFileSync(path.join(dir, 'args.json'), 'utf8'))).toEqual(['song-scenes', '--input', file, '--bpm', '120', '--scenes', '3:7,2:5']);
  const given = new WavReader(path.join(dir, 'given.wav'));
  expect(given.info).toMatchObject({ frames: 5, channels: 2, sampleRate: 48_000 });
  expect([...given.read(0, 5)].map((value) => Math.round(value * 32768))).toEqual([100, -100, 100, -100, 100, -100, 50, 60, 50, 60]);
  given.close();
  expect(fs.existsSync(file)).toBe(false);
});

it('a refusal is told in the words of the tool, and nothing is left behind', async () => {
  const file = path.join(dir, 'scenes.wav');
  const broken = tool(`console.error(JSON.stringify({ type: 'error', code: 'AUDIO_FILE_ERROR', message: 'Scene 1: no sound' })); process.exitCode = 1`);
  await expect(sceneMeasurer(broken, file)(scenes, 120)).rejects.toThrow('Scene 1: no sound');
  expect(fs.existsSync(file)).toBe(false);
});
