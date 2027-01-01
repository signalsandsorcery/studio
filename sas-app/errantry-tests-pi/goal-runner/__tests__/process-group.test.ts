/** @jest-environment node */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { finish, runGroup } from '../process-group';

const posix = process.platform === 'win32' ? describe.skip : describe;

/** A program that starts a second one, which holds the output open, writes its pid and never ends by itself. */
const PARENT = (after: string): string => `
  const child = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });
  require('fs').writeFileSync(process.env.PID_FILE, String(child.pid));
  ${after}`;

async function gone(pid: number): Promise<boolean> {
  for (let i = 0; i < 100; i += 1) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise((next) => setTimeout(next, 20));
  }
  return false;
}

posix('a program and what it starts', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'process-group-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pidFile = (): string => path.join(dir, 'pid');
  const run = (code: string, signal: AbortSignal) => runGroup(process.execPath, ['-e', code], { env: { ...process.env, PID_FILE: pidFile() }, signal, graceMs: 300 });

  it('comes back when the program is done, and ends what it left running', async () => {
    const out = await run(PARENT("process.stdout.write('done', () => process.exit(3));"), new AbortController().signal);
    expect(out).toMatchObject({ exitCode: 3, stdout: 'done', aborted: false });
    expect(await gone(Number(fs.readFileSync(pidFile(), 'utf8')))).toBe(true);
  });

  it('a stop ends both, also when the program will not listen', async () => {
    const stop = new AbortController();
    const running = run(PARENT("process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"), stop.signal);
    while (!fs.existsSync(pidFile()) || fs.readFileSync(pidFile(), 'utf8') === '') await new Promise((next) => setTimeout(next, 20));
    stop.abort();
    expect(await running).toMatchObject({ aborted: true });
    expect(await gone(Number(fs.readFileSync(pidFile(), 'utf8')))).toBe(true);
  });

  it('leaves no listeners on this process', async () => {
    const count = (): number[] => ['exit', 'SIGINT', 'SIGTERM'].map((name) => process.listenerCount(name));
    const before = count();
    await run('', new AbortController().signal);
    expect(count()).toEqual(before);
  });

  it('a program that is not there is an answer, not an exception', async () => {
    expect(await runGroup('/nowhere/program', [], { env: {}, signal: new AbortController().signal })).toMatchObject({ exitCode: null, stderr: expect.stringContaining('ENOENT') });
  });
});

describe('finish', () => {
  it('sets the exit code at once, and leaves at the deadline when something is still open', async () => {
    const before = process.exitCode;
    try {
      const open = setInterval(() => undefined, 1000);
      const left = await new Promise<number>((exit) => finish(2, exit, 10));
      clearInterval(open);
      expect([process.exitCode, left]).toEqual([2, 2]);
    } finally {
      process.exitCode = before;
    }
  });
});
