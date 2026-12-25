/** @jest-environment node */
import { createHash } from 'crypto';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { BUS_SHAPE_WORKLET, FX_RACK_WORKLET, LOAD_WATCH_WORKLET, PAGE_HOME, RECORDER_WORKLET, SURGE_WORKLET, TRACK_RENDER } from '../browserWorklets';

it.each([BUS_SHAPE_WORKLET, FX_RACK_WORKLET, LOAD_WATCH_WORKLET, RECORDER_WORKLET, SURGE_WORKLET, TRACK_RENDER])('%s names the file as it is: after a change of the file, change its address', (address) => {
  const [file, version] = address.split('?v=');
  const code = readFileSync(join(__dirname, '../../../../public', file!.slice(PAGE_HOME.length)));
  expect(version).toBe(createHash('sha256').update(code).digest('hex').slice(0, 8));
});

it.each([BUS_SHAPE_WORKLET, FX_RACK_WORKLET, LOAD_WATCH_WORKLET, RECORDER_WORKLET, SURGE_WORKLET, TRACK_RENDER])('%s is found from the page opened without its last slash', (address) => {
  const from = (page: string): string => new URL(address, page).href;
  expect(from('https://signalsandsorceryapi.com/lab')).toBe(from('https://signalsandsorceryapi.com/lab/'));
});

it('no service asks for a file by a relative address, or by the home written out: the page can move', () => {
  const folder = join(__dirname, '..');
  const asks = readdirSync(folder).filter((name) => name.endsWith('.ts')).flatMap((name) => readFileSync(join(folder, name), 'utf8')
    .split('\n').filter((line) => /(fetch|addModule|Worker|URL)\([`'"](\.\/|\/(studio|lab)\/)|= [`'"]\/(studio|lab)\//.test(line)).map((line) => `${name}: ${line.trim()}`));
  expect(asks).toEqual([]);
});
