/**
 * Windows-simulation regression tests for the dev-startup preflight.
 *
 * Two Windows-only failure modes are locked down here:
 * 1. isOwnedByThisRepo matched command lines case- and separator-sensitively,
 *    but WMI command lines legitimately differ from path.resolve output in
 *    drive-letter case and separator style — every Vite holder was classified
 *    "foreign" and preflight permanently blocked `npm run electron:dev`.
 * 2. describePid shelled out to `wmic`, which is deprecated and REMOVED by
 *    default on Windows 11 24H2+ — the throw returned null with the same
 *    "everything is foreign" endgame. The netstat parsing also substring-
 *    matched `:5173` (hitting `:51730` and remote-address columns), which is
 *    lethal in killProcessOnPort.
 */

// eslint-disable-next-line @typescript-eslint/no-var-requires
const portChecker = require('../utils/port-checker');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const preflight = require('../preflight-dev');

interface ProcInfo {
  pid: number;
  ppid: number;
  command: string;
}

const WIN_ROOT = 'C:\\Users\\FixtureUser\\sas-platform\\sas-app';

describe('isOwnedByThisRepo on win32', () => {
  it('matches despite drive-letter case differences', () => {
    expect(
      preflight.isOwnedByThisRepo(
        'node c:\\users\\fixtureuser\\sas-platform\\sas-app\\node_modules\\vite\\bin\\vite.js',
        WIN_ROOT,
        'win32',
      ),
    ).toBe(true);
  });

  it('matches despite forward-slash separators in the command line', () => {
    expect(
      preflight.isOwnedByThisRepo(
        'node C:/Users/FixtureUser/sas-platform/sas-app/node_modules/vite/bin/vite.js',
        WIN_ROOT,
        'win32',
      ),
    ).toBe(true);
  });

  it('still rejects foreign processes', () => {
    expect(
      preflight.isOwnedByThisRepo('node C:\\other-project\\server.js', WIN_ROOT, 'win32'),
    ).toBe(false);
  });

  it('stays exact-match on POSIX (case differences are distinct paths there)', () => {
    expect(
      preflight.isOwnedByThisRepo('node /users/dev/repo/vite.js', '/Users/dev/repo', 'darwin'),
    ).toBe(false);
  });
});

describe('collectRepoProcessChain on win32', () => {
  it('walks a mixed-case WMI chain instead of stopping at the first entry', () => {
    const procs: Record<number, ProcInfo> = {
      100: { pid: 100, ppid: 50, command: `node c:/users/fixtureuser/sas-platform/sas-app/node_modules/vite/bin/vite.js` },
      50: { pid: 50, ppid: 10, command: `npm run dev  C:\\USERS\\FIXTUREUSER\\SAS-PLATFORM\\SAS-APP` },
      10: { pid: 10, ppid: 1, command: 'C:\\Windows\\explorer.exe' },
    };
    const describe = (pid: number): ProcInfo | null => procs[pid] ?? null;

    const chain = preflight.collectRepoProcessChain(100, WIN_ROOT, describe, 'win32');
    expect(chain.map((p: ProcInfo) => p.pid)).toEqual([100, 50]);
  });
});

describe('platform-appropriate hints', () => {
  it('suggests netstat/taskkill on win32 and lsof/kill elsewhere', () => {
    expect(preflight.inspectPortHint(5173, 'win32')).toContain('netstat');
    expect(preflight.inspectPortHint(5173, 'darwin')).toContain('lsof');
    expect(preflight.killHint([12, 34], 'win32')).toBe('taskkill /F /PID 12 /PID 34');
    expect(preflight.killHint([12, 34], 'darwin')).toBe('kill 12 34');
    expect(preflight.killHint([], 'darwin')).toBe('kill <pid>');
  });
});

describe('parseNetstatListeners', () => {
  const NETSTAT = [
    '  Proto  Local Address          Foreign Address        State           PID',
    '  TCP    0.0.0.0:5173           0.0.0.0:0              LISTENING       4242',
    '  TCP    [::1]:5173             [::]:0                 LISTENING       4242',
    '  TCP    0.0.0.0:51730          0.0.0.0:0              LISTENING       6666', // near-miss port
    '  TCP    127.0.0.1:63200        127.0.0.1:5173         ESTABLISHED     7777', // remote column match
    '  TCP    0.0.0.0:5173           0.0.0.0:0              TIME_WAIT       8888', // not listening
    '  UDP    0.0.0.0:5173           *:*                                    9999', // not TCP
  ].join('\r\n');

  it('returns only PIDs LISTENING on exactly the requested local port', () => {
    expect(portChecker.parseNetstatListeners(NETSTAT, 5173)).toEqual([4242]);
  });

  it('does not match the near-miss port or remote-address column (the findstr bug)', () => {
    const pids = portChecker.parseNetstatListeners(NETSTAT, 5173);
    expect(pids).not.toContain(6666);
    expect(pids).not.toContain(7777);
  });

  it('finds nothing for a port with no listeners', () => {
    expect(portChecker.parseNetstatListeners(NETSTAT, 9999)).toEqual([]);
  });
});

describe('describePidWin32', () => {
  it('parses Get-CimInstance JSON output', () => {
    const exec = jest.fn(
      () =>
        '{"ProcessId":4242,"ParentProcessId":50,"CommandLine":"node C:\\\\repo\\\\vite.js"}',
    );
    expect(portChecker.describePidWin32(4242, exec)).toEqual({
      pid: 4242,
      ppid: 50,
      command: 'node C:\\repo\\vite.js',
    });
    // execFileSync with an args array — no cmd.exe, no wmic.
    expect(exec).toHaveBeenCalledWith(
      'powershell.exe',
      expect.arrayContaining(['-NoProfile', '-Command', expect.stringContaining('Get-CimInstance')]),
      expect.objectContaining({ windowsHide: true }),
    );
  });

  it('handles ConvertTo-Json array form', () => {
    const exec = jest.fn(() => '[{"ProcessId":1,"ParentProcessId":0,"CommandLine":"x"}]');
    expect(portChecker.describePidWin32(1, exec)?.command).toBe('x');
  });

  it('returns null when PowerShell fails (instead of classifying the holder as foreign)', () => {
    const exec = jest.fn(() => {
      throw new Error('powershell not found');
    });
    expect(portChecker.describePidWin32(4242, exec)).toBeNull();
  });

  it('returns null on empty output and invalid pids', () => {
    expect(portChecker.describePidWin32(4242, jest.fn(() => ''))).toBeNull();
    expect(portChecker.describePidWin32(-1, jest.fn())).toBeNull();
    expect(portChecker.describePidWin32(1.5, jest.fn())).toBeNull();
  });
});
