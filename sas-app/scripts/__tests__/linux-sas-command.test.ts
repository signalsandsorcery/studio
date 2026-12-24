/** @jest-environment node */
/** The sas command of the Linux package, run by sh with a program of the test's own in place of Studio. */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { notOnWindows } from '../../src/test/helpers/not-on-windows';

const app = path.join(__dirname, '..', '..');
const read = (file: string): string => fs.readFileSync(path.join(app, file), 'utf8');

notOnWindows('it is a script of the Linux package')('runs the CLI by Studio\'s program, and gives on every word and the exit code', () => {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'sas command-'));
  try {
    const script = read('build/linux/sas');
    const { LINUX_INSTALL_NAME } = jest.requireActual('../release-linux-deb') as { LINUX_INSTALL_NAME: string };
    const home = `studio=/opt/${LINUX_INSTALL_NAME}\n`;
    expect(script).toContain(home);
    fs.writeFileSync(path.join(top, 'sas'), script.replace(home, `studio='${top}'\n`), { mode: 0o755 });
    fs.writeFileSync(path.join(top, LINUX_INSTALL_NAME), '#!/bin/sh\nprintf "%s\\n" "$ELECTRON_RUN_AS_NODE" "$@"\nexit 7\n', { mode: 0o755 });
    const words = ['scene', 'a b', '$HOME & "y"', '', 'Söhne', '--key=1;2'];
    const ran = spawnSync(path.join(top, 'sas'), words, { encoding: 'utf8', timeout: 10_000 });
    expect([ran.stderr, ran.status]).toEqual(['', 7]);
    expect(ran.stdout.split('\n').slice(0, -1)).toEqual(['1', path.join(top, 'resources/app.asar/dist/cli/sas.js'), ...words]);
  } finally { fs.rmSync(top, { recursive: true }); }
});

it('is a file of the package, so that it goes when the package goes', () => {
  const { build } = JSON.parse(read('package.json')) as { build: { deb: { fpm: string[] } } };
  expect(build.deb.fpm).toContain('build/linux/sas=/usr/bin/sas');
});
