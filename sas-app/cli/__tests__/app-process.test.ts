/** @jest-environment node */
/** `sas start` and `sas quit` against a program of the test's own that stands in for Studio, as a real process. */
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { ApiClient } from '../api-client';
import { spawn } from 'child_process';
import { launchOf, quitApp, startApp } from '../app-process';
import { readDoorToken, readDoorUrl } from '../door';

const at = (over: Partial<Parameters<typeof launchOf>[1] & object> = {}): NonNullable<Parameters<typeof launchOf>[1]> =>
  ({ execPath: '/Applications/Studio.app/Contents/MacOS/Studio', electron: true, platform: 'darwin', cliDir: '/x/dist/cli', env: { ELECTRON_RUN_AS_NODE: '1', HOME: '/h' }, ...over });

describe('which program is started, and how', () => {
  it('the program that runs the installed sas, as itself, with or without its window', () => {
    expect(launchOf([], at())).toEqual({ exe: '/Applications/Studio.app/Contents/MacOS/Studio', args: [], env: { HOME: '/h' } });
    expect(launchOf(['--no-window'], at()).args).toEqual(['--server']);
    expect(launchOf(['--no-window'], at({ platform: 'win32', execPath: 'C:\\S\\Studio.exe' }))).toMatchObject({ exe: 'C:\\S\\Studio.exe', args: ['--server'] });
    expect(launchOf(['--no-window'], at({ platform: 'linux' })).args).toEqual(['--ozone-platform=headless', '--server']);
    // Its program's folder goes when the command ends, and the name `sas` would start the command again.
    expect(launchOf([], at({ platform: 'linux', execPath: '/tmp/.mount_x/studio', env: { HOME: '/h', APPIMAGE: '/h/S.AppImage', ARGV0: 'sas', ELECTRON_RUN_AS_NODE: '1' } })))
      .toEqual({ exe: '/h/S.AppImage', args: [], env: { HOME: '/h', APPIMAGE: '/h/S.AppImage' } });
  });
  it('in the source tree Electron with the folder of the app; else the program must be named', () => {
    expect(launchOf(['--no-window'], at({ execPath: '/n/Electron.app/Contents/MacOS/Electron' })).args).toEqual([path.resolve('/x'), '--server']);
    expect(launchOf(['--app', '/s/Studio'], at({ electron: false })).exe).toBe('/s/Studio');
    expect(() => launchOf([], at({ electron: false }))).toThrow('--app');
    expect(() => launchOf(['--windowless'], at())).toThrow("does not know '--windowless'");
  });
});

describe('a program that stands in for Studio', () => {
  let dir: string, door: string, port: number;
  const was = { ...process.env };
  const connect = (): ApiClient => new ApiClient(readDoorUrl() ?? `http://127.0.0.1:${port}`, readDoorToken());
  const program = (body: string): string => {
    if (process.platform === 'win32') {
      // Windows starts no script as a program. Node under Electron's name is given the app's folder, as Electron is, and
      // runs the stand-in in place of it.
      const [exe, script] = ['electron.exe', 'studio.js'].map((name) => path.join(dir, name));
      fs.copyFileSync(process.execPath, exe);
      fs.writeFileSync(script, `require('module').runMain = () => undefined;\n${body}`);
      process.env.NODE_OPTIONS = `--require "${script.replace(/\\/g, '/')}"`;
      return exe;
    }
    const file = path.join(dir, 'Studio');
    fs.writeFileSync(file, `#!${process.execPath}\n${body}`, { mode: 0o755 });
    return file;
  };
  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-start-'));
    process.env.SAS_API_DISCOVERY_FILE = door = path.join(dir, 'api.json');
    delete process.env.SAS_API_TOKEN;
    port = await new Promise<number>((done) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port: free } = s.address() as net.AddressInfo; s.close(() => done(free)); }); });
  });
  afterEach(() => { process.env = { ...was }; fs.rmSync(dir, { recursive: true, maxRetries: 20, retryDelay: 100 }); });
  /** Its engine is ready a moment after its port; it quits a moment after it has said so. */
  const STUDIO = (quits: boolean): string => `
    const http = require('http'), fs = require('fs'); const born = Date.now();
    fs.writeFileSync(${JSON.stringify(path.join(dir, 'args'))}, JSON.stringify([process.argv.slice(2), process.env.ELECTRON_RUN_AS_NODE ?? null]));
    http.createServer((q, r) => {
      const say = (code, data) => { r.statusCode = code; r.end(JSON.stringify({ success: code < 400, data, error: 'no' })); };
      if (q.url === '/api/v1/health') return say(200, { status: 'ok' });
      if (q.headers.authorization !== 'Bearer secret') return say(401);
      if (q.url === '/api/v1/status') return say(200, { engine: { ok: Date.now() - born > 400 } });
      say(202, { pid: process.pid }); if (${quits}) setTimeout(() => process.exit(0), 300);
    }).listen(${port}, '127.0.0.1', () => fs.writeFileSync(${JSON.stringify(door)}, JSON.stringify({ port: ${port}, token: 'secret', pid: process.pid })));
    setTimeout(() => process.exit(0), 20000);`;

  it('is started, waited for until its engine is there, not started twice, and quit until it is gone', async () => {
    process.env.ELECTRON_RUN_AS_NODE = '1';
    const app = program(STUDIO(true));
    const begun = Date.now();
    const started = await startApp(['--app', app, '--no-window'], connect);
    expect(started).toEqual({ running: true, started: true, pid: expect.any(Number) as number, window: false });
    expect(Date.now() - begun).toBeGreaterThan(400);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'args'), 'utf8'))).toEqual([process.platform === 'linux' ? ['--ozone-platform=headless', '--server'] : ['--server'], null]);
    expect(await startApp(['--app', app], connect)).toMatchObject({ running: true, started: false });
    expect(await quitApp(connect())).toEqual({ running: false });
    expect(() => process.kill(started.pid as number, 0)).toThrow('ESRCH');
    expect(await quitApp(connect())).toMatchObject({ running: false, message: 'Lab does not run.' });
  }, 15_000);

  (process.platform === 'linux' ? it : it.skip)('has quit when it has ended, also where nothing collects it', async () => {
    // As in a container: the parent of the process that ends at once is a program that never asks for it.
    const parent = spawn('sh', ['-c', 'sleep 0 & echo $!; exec sleep 20'], { stdio: ['ignore', 'pipe', 'ignore'] });
    try {
      const pid = await new Promise<number>((done) => parent.stdout.once('data', (d: Buffer) => done(Number(d))));
      const client = { health: () => Promise.resolve(), quit: () => Promise.resolve({ pid }) } as unknown as ApiClient;
      expect(await quitApp(client, 3_000)).toEqual({ running: false });
      expect(() => process.kill(pid, 0)).not.toThrow(); // it is still listed
    } finally { parent.kill(); }
  }, 15_000);

  it('says so when it ends at once, and when it does not quit', async () => {
    await expect(startApp(['--app', program('process.exit(3)')], connect)).rejects.toThrow(/did not start: it ended at once \(3\)\. To see why, run: ".*(Studio"|[^\\]\\electron\.exe" ".*")$/);
    const { pid } = await startApp(['--app', program(STUDIO(false))], connect) as { pid: number };
    try { await expect(quitApp(connect(), 500)).rejects.toThrow('Lab still runs'); } finally { process.kill(pid); }
  }, 15_000);
});
