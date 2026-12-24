/** The main process reads every built-in panel, and all that a panel's package asks for, before the window is there. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileStamp } from '../crash-logger';

const APP = path.resolve(__dirname, '../../..');
const read = (file: string): string => fs.readFileSync(path.join(APP, file), 'utf8');

it('no built-in panel brings a whole icon collection along', () => {
  const folders = Object.entries(JSON.parse(read('package.json')).dependencies as Record<string, string>)
    .filter(([name]) => read('src/plugins/index.ts').includes(`from '${name}'`)).map(([, at]) => at.replace(/^file:/, ''));
  expect(folders.length).toBeGreaterThan(10);
  expect(folders.filter((folder) => 'react-icons' in (JSON.parse(read(`${folder}/package.json`)).dependencies ?? {}))).toEqual([]);
});

it("a session's log is named by the local time", () => {
  expect(fileStamp(new Date(2026, 0, 2, 3, 4, 5))).toBe('2026-01-02_03-04-05');
  expect(fileStamp(new Date(2026, 11, 24, 23, 59, 58))).toBe('2026-12-24_23-59-58');
});
