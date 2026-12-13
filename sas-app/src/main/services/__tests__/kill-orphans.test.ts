/**
 * S-481 (doc 12 §1.2, `killProcessOnPort`; Steve, D-335: "Yes, always clean up (Recommended)"): orphan reaping on the
 * engine port. A stray sas-core is reaped, and so is a retired sas-audio-engine an older install left behind (S-880
 * P10b, D5: the name is kept for one release for upgraders); an unrelated listener never is. The process table is
 * mocked: nothing is killed, no port is read.
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

let execSyncImpl: (cmd: string) => string = () => '';
const execSyncCalls: string[] = [];

jest.mock('../analytics', () => new Proxy({}, { get: () => jest.fn() }));
jest.mock('electron', () => ({ app: { isPackaged: false, getAppPath: (): string => '/mock/app' } }));
jest.mock('child_process', () => ({
  spawn: jest.fn(),
  execFile: jest.fn(),
  execSync: jest.fn((cmd: string) => {
    execSyncCalls.push(cmd);
    return execSyncImpl(cmd);
  }),
}));

import { AudioEngineManager } from '../audio-engine-manager';
const OUR_PID = String(process.pid);

async function reap(port = 9998): Promise<void> {
  const m = new AudioEngineManager(port);
  await (m as unknown as { killProcessOnPort(): Promise<void> }).killProcessOnPort();
}

const killed = (): string[] => execSyncCalls.filter((c) => /^kill -15 /.test(c) || /^taskkill /.test(c));

describe('killProcessOnPort reaps the core and a retired engine (posix)', () => {
  const originalPlatform = process.platform;
  let logSpy: ReturnType<typeof jest.spyOn>;

  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    execSyncCalls.length = 0;
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const comm: Record<string, string> = {
      '111': '/Applications/Signals & Sorcery.app/Contents/Resources/audio-engine/arm64/sas-audio-engine',
      '222': '/Applications/Signals & Sorcery.app/Contents/Resources/sas-core/arm64/sas-core',
      '333': '/usr/local/bin/node',
      [OUR_PID]: '/x/Electron',
    };
    execSyncImpl = (cmd: string): string => {
      if (cmd.startsWith('lsof -ti:9998')) return `111\n222\n333\n${OUR_PID}\n`;
      const comm1 = /^ps -p (\d+) -o comm=/.exec(cmd);
      if (comm1) return comm[comm1[1]] ?? '';
      if (/^ps -p \d+ -o pid=/.test(cmd)) return ''; // exited after SIGTERM
      return '';
    };
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
    logSpy.mockRestore();
  });

  it('kills a retired sas-audio-engine (D5) and the core, spares the rest', async () => {
    await reap();
    expect(killed()).toEqual(['kill -15 111', 'kill -15 222']);
    expect(execSyncCalls).not.toContain('kill -15 333');
    expect(execSyncCalls).not.toContain(`kill -15 ${OUR_PID}`);
    // NIT 2 / N10: a retired engine keeps its blocking 0.2 s; the core is polled (never a blocking `sleep`)
    const after111 = execSyncCalls[execSyncCalls.indexOf('kill -15 111') + 1];
    const after222 = execSyncCalls[execSyncCalls.indexOf('kill -15 222') + 1];
    expect(after111).toBe('sleep 0.2');
    expect(after222).toMatch(/^ps -p 222 -o pid=/);
    expect(execSyncCalls.filter((c) => c.startsWith('sleep')).length).toBe(1);
  });

  it('NIT 1: spares a process that only lives under a path containing "sas-core"', async () => {
    const before = execSyncImpl;
    execSyncImpl = (cmd: string): string =>
      cmd.startsWith('ps -p 333 -o comm=') ? '/Users/fixture-user/sas-core/tools/node' : before(cmd);
    await reap();
    expect(execSyncCalls).not.toContain('kill -15 333');
  });

  it('N10: a core that takes a while to exit is polled every 100 ms up to 2 s, then SIGKILLed', async () => {
    const before = execSyncImpl;
    execSyncImpl = (cmd: string): string => (cmd.startsWith('ps -p 222 -o pid=') ? '222' : before(cmd));
    const t0 = Date.now();
    await reap();
    const polls = execSyncCalls.filter((c) => c.startsWith('ps -p 222 -o pid=')).length;
    expect(polls).toBeGreaterThan(5);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(1900);
    expect(execSyncCalls).toContain('kill -9 222');
  });

  it('escalates to SIGKILL for a core that survives SIGTERM', async () => {
    const before = execSyncImpl;
    execSyncImpl = (cmd: string): string => (cmd.startsWith('ps -p 222 -o pid=') ? '222' : before(cmd));
    await reap();
    expect(execSyncCalls).toContain('kill -9 222');
    expect(execSyncCalls).not.toContain('kill -9 111');
  });

  it('kills nothing when nothing listens', async () => {
    execSyncImpl = (): string => '';
    await reap();
    expect(killed()).toEqual([]);
  });
});

describe('killProcessOnPort reaps the core and a retired engine (win32)', () => {
  const originalPlatform = process.platform;
  // The reaper excludes this process and its parent. Keep every mock listener clear of both PIDs.
  const firstFixturePid = Math.max(process.pid, process.ppid) + 1;
  const retiredPid = firstFixturePid;
  const corePid = firstFixturePid + 1;
  const unrelatedPid = firstFixturePid + 2;
  const otherPortPid = firstFixturePid + 3;
  let logSpy: ReturnType<typeof jest.spyOn>;

  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    execSyncCalls.length = 0;
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    execSyncImpl = (cmd: string): string => {
      if (cmd.startsWith('netstat')) {
        return [
          `  TCP    127.0.0.1:9998   0.0.0.0:0   LISTENING   ${retiredPid}`,
          `  TCP    127.0.0.1:9998   0.0.0.0:0   LISTENING   ${corePid}`,
          `  TCP    127.0.0.1:9998   0.0.0.0:0   LISTENING   ${unrelatedPid}`,
          `  TCP    127.0.0.1:7655   0.0.0.0:0   LISTENING   ${otherPortPid}`,
        ].join('\n');
      }
      if (cmd.includes(`"PID eq ${retiredPid}"`)) return `"sas-audio-engine.exe","${retiredPid}","Console","1","50,000 K"`;
      if (cmd.includes(`"PID eq ${corePid}"`)) return `"sas-core.exe","${corePid}","Console","1","20,000 K"`;
      if (cmd.includes(`"PID eq ${unrelatedPid}"`)) return `"postgres.exe","${unrelatedPid}","Services","0","9,000 K"`;
      return '';
    };
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
    logSpy.mockRestore();
  });

  it('taskkills the core and a retired sas-audio-engine only', async () => {
    await reap();
    expect(killed()).toEqual([`taskkill /PID ${retiredPid} /T /F`, `taskkill /PID ${corePid} /T /F`]);
  });
});
