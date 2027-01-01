/** @jest-environment node */
/** The `sas` command of an AppImage: when a launch is one, and that words, output and exit code go through. */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { notOnWindows } from '../../test/helpers/not-on-windows';
import { appImageCommand } from '../appimage-command';

const AI = { APPIMAGE: '/home/u/Studio.AppImage', ARGV0: './Studio.AppImage' };
const PROGRAM = '/tmp/.mount_x/signals-and-sorcery';

describe('which launch is the command', () => {
  it.each([
    ['the first word', AI, [PROGRAM, 'sas', 'scene', 'create'], ['scene', 'create']],
    ['the first word behind the launcher\'s own', AI, [PROGRAM, '--no-sandbox', 'sas', 'status'], ['status']],
    ['no more words', AI, [PROGRAM, 'sas'], []],
    ['a link of that name', { ...AI, ARGV0: '/home/u/.local/bin/sas' }, [PROGRAM, 'status'], ['status']],
    ['such a link, with a word of that name', { ...AI, ARGV0: 'sas' }, [PROGRAM, '--no-sandbox', 'sas', 'x'], ['sas', 'x']],
    ['Studio itself', AI, [PROGRAM], null],
    ['Studio itself, sandbox off', AI, [PROGRAM, '--no-sandbox'], null],
    ['a song named on the way', AI, [PROGRAM, '/songs/sas'], null],
    ['a later word', AI, [PROGRAM, '--server', 'sas'], null],
    ['the Debian package', { ARGV0: 'sas' }, [PROGRAM, 'sas', 'status'], null],
  ])('%s', (_name, env, argv, words) => {
    expect(appImageCommand('linux', env as unknown as NodeJS.ProcessEnv, argv)).toEqual(words);
  });

  it('never on macOS or Windows', () => {
    for (const platform of ['darwin', 'win32'] as const) expect(appImageCommand(platform, AI as unknown as NodeJS.ProcessEnv, [PROGRAM, 'sas', 'status'])).toBeNull();
  });
});

notOnWindows('a process cannot become another there')('the command gets the words, and its output and end are this process\'s', () => {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'sas appimage-'));
  try {
    const ts = path.join(__dirname, '..', 'appimage-command.ts');
    const source = (jest.requireActual('typescript') as typeof import('typescript')).transpile(fs.readFileSync(ts, 'utf8'), { module: 1, target: 9, esModuleInterop: true });
    fs.writeFileSync(path.join(top, 'command.js'), source);
    fs.writeFileSync(path.join(top, 'cli.js'), `
      if (process.argv[2] === 'die') process.kill(process.pid, 'SIGKILL');
      else if (process.argv[2] === 'pid') console.log(process.env.OUTER === String(process.pid) ? 'same' : 'another');
      else { console.log(JSON.stringify([process.env.ELECTRON_RUN_AS_NODE, ...process.argv.slice(2)])); process.exit(7); }`);
    const run = (...words: string[]) => spawnSync(process.execPath, ['-e',
      `process.env.OUTER = process.pid; require(${JSON.stringify(path.join(top, 'command.js'))}).becomeAppImageCommand(${JSON.stringify(words)}, ${JSON.stringify(path.join(top, 'cli.js'))})`],
    { encoding: 'utf8', timeout: 20_000 });
    const words = ['scene', 'a b', '$HOME & "y"', '', 'Söhne', '--help'];
    const ran = run(...words);
    expect([ran.status, ran.stderr]).toEqual([7, '']);
    expect(JSON.parse(ran.stdout)).toEqual(['1', ...words]);
    expect(run('die').signal).toBe('SIGKILL');
    expect(run('pid').stdout).toBe('same\n');
  } finally { fs.rmSync(top, { recursive: true }); }
});
