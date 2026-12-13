/**
 * @jest-environment node
 *
 * The Windows engine owner over sas-core-launch.exe (#562), with a fake launcher process: the pid line is stripped
 * and names the core, the core's output and exit come through, a stop is a `stop` line on stdin, a forced stop kills
 * the launcher (whose job then kills the core), a missing launcher refuses, and the check run collects its output.
 */
import { describe, expect, it, jest } from '@jest/globals';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import type { ChildProcess } from 'child_process';
import { createLauncherOwner, launchThroughLauncher, launcherBeside, type SpawnFn } from '../windows-core-launch-owner';

interface Fake {
  child: ChildProcess;
  stdout: PassThrough;
  stderr: PassThrough;
  stdin: PassThrough;
  written: string[];
  killed: boolean;
  exit: (code: number) => void;
}

function fake(): Fake {
  const em = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdin = new PassThrough();
  const f: Fake = {
    child: Object.assign(em, { pid: 4242, stdout, stderr, stdin, kill: (): boolean => { f.killed = true; return true; } }) as unknown as ChildProcess,
    stdout, stderr, stdin, written: [], killed: false,
    exit: (code: number): void => {
      stdout.end();
      stderr.end();
      em.emit('exit', code, null);
      em.emit('close', code, null);
    },
  };
  stdin.on('data', (c: Buffer) => f.written.push(c.toString()));
  return f;
}

/** A core path in win32 form and the launcher beside it, "staged" (the exists check names it; any OS). */
const CORE = 'C:\\App\\resources\\sas-core\\win32-x64\\sas-core.exe';
const staged = (): string => CORE;
const exists = (p: string): boolean => p === launcherBeside(CORE);

const spawnOf = (f: Fake, seen: { cmd?: string; args?: string[] } = {}): SpawnFn =>
  ((cmd: string, args: string[]): ChildProcess => { seen.cmd = cmd; seen.args = args; return f.child; }) as SpawnFn;

describe('the Windows engine owner over sas-core-launch.exe', () => {
  it('names the launcher beside the core', () => {
    expect(launcherBeside('C:\\App\\resources\\sas-core\\win32-x64\\sas-core.exe'))
      .toBe('C:\\App\\resources\\sas-core\\win32-x64\\sas-core-launch.exe');
  });

  it('strips the pid line, passes the core output and exit, and reports live', async () => {
    const f = fake();
    const seen: { cmd?: string; args?: string[] } = {};
    const core = staged();
    const g = launchThroughLauncher(spawnOf(f, seen), core, ['--port', '12345'], {}, exists);
    expect(seen.cmd).toBe(launcherBeside(core));
    expect(seen.args).toEqual(['--port', '12345']);
    expect(g.pid).toBe(4242);
    let out = '';
    g.stdout?.on('data', (c: Buffer) => { out += c.toString(); });
    g.stderr?.resume(); // the manager reads stderr; an unread stream never ends
    f.stdout.write('sas-core-launch pid=777\r\nhello ');
    f.stdout.write('core\n');
    expect(await g.corePid).toBe(777);
    expect(await g.creator).toBe('live');
    f.exit(3);
    expect(await g.exit).toBe(3);
    await g.streamsClosed;
    await g.jobDrained;
    expect(out).toBe('hello core\n');
  });

  it('a launcher that exits before naming the core: exited, its output kept', async () => {
    const f = fake();
    const g = launchThroughLauncher(spawnOf(f), staged(), [], {}, exists);
    let out = '';
    g.stdout?.on('data', (c: Buffer) => { out += c.toString(); });
    g.stderr?.resume(); // the manager reads stderr; an unread stream never ends
    f.stdout.write('sas-core-launch: no core beside the launcher\n');
    f.exit(70);
    expect(await g.creator).toBe('exited');
    expect(await g.corePid).toBeNull();
    expect(await g.exit).toBe(70);
    await g.streamsClosed;
    expect(out).toContain('no core beside');
  });

  it('a graceful stop writes stop; a forced stop kills the launcher', () => {
    const f = fake();
    const g = launchThroughLauncher(spawnOf(f), staged(), [], {}, exists);
    g.requestStop();
    expect(f.written.join('')).toBe('stop\n');
    g.terminateJob();
    expect(f.killed).toBe(true);
  });

  it('refuses when the launcher is not staged', () => {
    const spawnFn = jest.fn() as unknown as SpawnFn;
    expect(() => launchThroughLauncher(spawnFn, CORE, [], {}, () => false)).toThrow(/launcher is missing/);
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it('the check run collects the core output and exit through the launcher', async () => {
    const f = fake();
    const owner = createLauncherOwner(spawnOf(f), exists);
    const run = owner.checkOnly(staged(), ['--check-only'], {}, 5000);
    f.stdout.write('sas-core-launch pid=9\nbuild production\n');
    f.stderr.write('note\n');
    f.exit(0);
    expect(await run).toEqual({ code: 0, stdout: 'build production\n', stderr: 'note\n' });
  });
});
