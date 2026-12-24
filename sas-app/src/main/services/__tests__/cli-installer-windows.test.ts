/** @jest-environment node */
/** What the wizard and Settings are told, with a stand-in for `sas command` run as a real program. */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { windowsChange, windowsStatus } from '../cli-installer-windows';

let dir: string;
const sas = (body: string) => {
  const cliEntry = path.join(dir, 'sas.js');
  fs.writeFileSync(cliEntry, `const [verb, ...more] = process.argv.slice(3); if (process.env.ELECTRON_RUN_AS_NODE !== '1' || process.argv[2] !== 'command' || more.length) process.exit(9);\n${body}`);
  return { appExe: process.execPath, cliEntry, version: '6.1.0' };
};
const says = (state: object) => sas(`console.log(JSON.stringify({ ...${JSON.stringify(state)}, command: 'C:\\\\S\\\\bin\\\\sas.cmd ' + verb }))`);

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-windows-')); });
afterEach(() => fs.rmSync(dir, { recursive: true }));

it('tells whether the command is there, and which other one runs first', async () => {
  expect(await windowsStatus(says({ installed: false, hiddenBy: null }))).toEqual({ state: 'not-installed' });
  expect(await windowsStatus(says({ installed: true, hiddenBy: 'C:\\stats\\sas.exe' }))).toMatchObject({
    state: 'installed', location: 'user', installedAt: 'C:\\S\\bin\\sas.cmd status', version: '6.1.0', requiresPathManualAdd: false, hiddenBy: 'C:\\stats\\sas.exe',
  });
});

it('adds and removes it, and hands on the reason when that fails', async () => {
  expect(await windowsChange('add', says({}))).toEqual({ ok: true, location: 'user', installedAt: 'C:\\S\\bin\\sas.cmd add' });
  expect(await windowsChange('remove', says({}))).toEqual({ ok: true, location: 'user', installedAt: 'C:\\S\\bin\\sas.cmd remove' });
  const refused = sas("console.error('sas: The PATH was not changed: no.'); process.exit(1)");
  expect(await windowsChange('add', refused)).toEqual({ ok: false, code: 'write-failed', error: 'The PATH was not changed: no.' });
});
