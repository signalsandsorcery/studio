/** @jest-environment node */
/** `sas command` on Windows, on a registry key of the test's own: the PATH of this computer is only read, never written. */
import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { main } from '../sas';
import { stateOf, windowsCommand } from '../windows-command';

describe('which sas a new console runs', () => {
  const bin = 'C:\\Studio\\bin';
  const state = (user: string, files: string[] = [], system = 'C:\\Windows') => stateOf(bin, { system, user }, (file) => files.includes(file));

  it('is ours when our folder is on the PATH, however it is written', () => {
    for (const written of [bin, 'c:\\studio\\BIN\\', '"C:\\Studio\\bin"', ` ${bin} `]) expect(state(`C:\\a;${written};C:\\b`)).toMatchObject({ installed: true, hiddenBy: null });
    expect(state('C:\\a;C:\\Studio\\bin2')).toEqual({ installed: false, command: 'C:\\Studio\\bin\\sas.cmd', hiddenBy: null });
  });
  it('is another one when that stands before ours, and not when it stands after', () => {
    expect(state(`C:\\stats;${bin}`, ['C:\\stats\\sas.exe'])).toMatchObject({ installed: true, hiddenBy: 'C:\\stats\\sas.exe' });
    expect(state(bin, ['C:\\stats\\sas.exe'], 'C:\\stats').hiddenBy).toBe('C:\\stats\\sas.exe');
    expect(state(`${bin};C:\\stats`, ['C:\\stats\\sas.exe']).hiddenBy).toBeNull();
  });
});

it('says its version without Studio running', async () => {
  const write = jest.spyOn(process.stdout, 'write').mockReturnValue(true);
  try {
    expect(await main(['--version'])).toBe(0);
    expect(write.mock.calls).toEqual([[`${(jest.requireActual('../../package.json') as { version: string }).version}\n`]]);
  } finally { write.mockRestore(); }
});

(process.platform === 'win32' ? describe : describe.skip)('an installed Studio', () => {
  const key = `Software\\sas-command-test-${process.pid}`;
  let top: string, studio: string, bin: string;
  const shell = path.join(process.env.SystemRoot ?? '', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  /** The key's value as it is written, with its type. */
  const written = (): string => execFileSync(shell, ['-NoProfile', '-Command', `
    $k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('${key}')
    if ($k.GetValueNames() -notcontains 'Path') { 'none'; exit }
    [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$k.GetValueKind('Path') + ' ' + $k.GetValue('Path', '', 'DoNotExpandEnvironmentNames')))`]).toString().trim();
  const text = (): string => { const said = written(); return said === 'none' ? said : Buffer.from(said, 'base64').toString(); };
  const write = (kind: string, value: string): void => {
    execFileSync(shell, ['-NoProfile', '-Command', `[Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('${key}').SetValue('Path', [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(value).toString('base64')}')), '${kind}')`]);
  };

  beforeAll(() => {
    top = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-command-'));
    const folder = path.join(top, 'Stüdio & Söhne (x86)');
    studio = path.join(folder, 'Signals & Sorcery.exe');
    bin = path.join(folder, 'bin');
    fs.mkdirSync(bin, { recursive: true });
    const shipped = path.join(__dirname, '..', '..', 'build', 'windows-command');
    for (const name of fs.readdirSync(shipped)) fs.copyFileSync(path.join(shipped, name), path.join(bin, name));
    fs.copyFileSync(process.execPath, studio); // Node, which Studio's program is when it is told to be
    const cli = path.join(folder, 'resources', 'app.asar', 'dist', 'cli');
    fs.mkdirSync(cli, { recursive: true });
    fs.writeFileSync(path.join(cli, 'sas.js'), 'console.log(JSON.stringify([process.env.ELECTRON_RUN_AS_NODE, ...process.argv.slice(2)])); process.exit(7);');
  });
  beforeEach(() => { execFileSync('reg', ['add', `HKCU\\${key}`, '/f'], { stdio: 'ignore' }); });
  afterEach(() => { execFileSync('reg', ['delete', `HKCU\\${key}`, '/f'], { stdio: 'ignore' }); });
  afterAll(() => { fs.rmSync(top, { recursive: true, maxRetries: 20, retryDelay: 100 }); });

  it('goes on a long PATH once, at its end, and comes off it; nothing else changes', async () => {
    const long = `%USERPROFILE%\\tools;C:\\Müsik;;${Array.from({ length: 300 }, (_, i) => `C:\\folder number ${i}`).join(';')}`;
    for (const kind of ['ExpandString', 'String']) {
      write(kind, long);
      expect(await windowsCommand(['add'], studio, key)).toMatchObject({ installed: true, command: path.join(bin, 'sas.cmd') });
      expect(text()).toBe(`${kind} ${long};${bin}`);
      await windowsCommand(['add'], studio, key);
      expect(text()).toBe(`${kind} ${long};${bin}`);
      expect((await windowsCommand(['status'], studio, key)).installed).toBe(true);
      expect((await windowsCommand(['remove'], studio, key)).installed).toBe(false);
      expect(text()).toBe(`${kind} ${long}`);
    }
  }, 60_000);

  it('makes the PATH where there is none, and leaves none behind', async () => {
    expect((await windowsCommand(['status'], studio, key)).installed).toBe(false);
    await windowsCommand(['add'], studio, key);
    expect(text()).toBe(`ExpandString ${bin}`);
    await windowsCommand(['remove'], studio, key);
    expect(text()).toBe('none');
  }, 60_000);

  it('moves with Studio to another folder, at the same place on the PATH, unless the old folder still has one', () => {
    const old = path.join(top, 'Söhne (old)', 'bin');
    const moved = (before: string): string => {
      write('ExpandString', before);
      execFileSync(shell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(bin, 'user-path.ps1'), 'replace', bin, key, old]);
      return text().replace('ExpandString ', '');
    };
    expect(moved(`%X%\\a;${old};;C:\\b`)).toBe(`%X%\\a;${bin};;C:\\b`);
    expect(moved(`"${old.toUpperCase()}\\";C:\\b;${old}`)).toBe(`${bin};C:\\b`);
    expect(moved(`${old};C:\\b;${bin}`)).toBe(`C:\\b;${bin}`);
    expect(moved('C:\\b')).toBe('C:\\b'); // nobody asked for the command
    fs.mkdirSync(old, { recursive: true });
    fs.writeFileSync(path.join(old, 'sas.cmd'), '');
    expect(moved(`${old};C:\\b`)).toBe(`${old};C:\\b`);
  }, 60_000);

  it('says why when it cannot, and changes nothing', async () => {
    await expect(windowsCommand(['add'], studio, `${key}\\nowhere`)).rejects.toThrow("The PATH was not changed: the user's environment cannot be opened");
    await expect(windowsCommand(['add'], process.execPath, key)).rejects.toThrow('does not belong to an installed Studio');
    for (const words of [[], ['put'], ['toString'], ['add', 'twice']]) await expect(windowsCommand(words, studio, key)).rejects.toThrow('add, remove or status');
    expect(text()).toBe('none');
  }, 60_000);

  it('is found by a new cmd, PowerShell and Git Bash, and gets every word as it was typed', async () => {
    await windowsCommand(['add'], studio, key);
    const user = text().replace('ExpandString ', '');
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: undefined, Path: undefined, PATH: `${process.env.SystemRoot}\\System32;${user}` };
    const words = ['scene', 'a b', 'x & y', 'Söhne', '--key=1;2'];
    const typed = words.map((word) => `"${word}"`).join(' ');
    const bash = 'C:\\Program Files\\Git\\bin\\bash.exe';
    const consoles: Array<[string, string[]]> = [
      ['cmd.exe', ['/d', '/s', '/c', `"sas ${typed}"`]],
      [shell, ['-NoProfile', '-Command', `sas ${typed}; exit $LASTEXITCODE`]],
      ...(fs.existsSync(bash) ? [[bash, ['-c', `sas ${typed}`]] as [string, string[]]] : []),
    ];
    for (const [exe, args] of consoles) {
      const ran = spawnSync(exe, args, { env, windowsVerbatimArguments: exe === 'cmd.exe' });
      expect([exe, ran.stderr.toString(), ran.stdout.toString().trim(), ran.status]).toEqual([exe, '', JSON.stringify(['1', ...words]), 7]);
    }
  }, 60_000);
});
