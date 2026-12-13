/**
 * @jest-environment node
 *
 * S-175: at quit the app killed every process whose command line contained "sas-audio-engine"
 * (`pkill -f`; Windows `taskkill /IM`). Now it takes ITS OWN engine tree — our engine child and its
 * descendants, plus a direct child of ours running our engine binary — and kills only the
 * survivors with an unchanged command line. Canned process tables: another S&S instance's engine,
 * a ctest binary, a script mentioning the path and a reused PID are never touched.
 */
import { describe, it, expect, jest, afterEach } from '@jest/globals';
import { killOwnedSurvivors, ownedEngineTree, parsePsRows, parseWin32Rows, runsBinary, survivors } from '../engine-process-cleanup';

const BIN = '/Applications/Signals & Sorcery.app/Contents/Resources/audio-engine/arm64/sas-audio-engine';
const PS = `
  100     1 /Applications/Signals & Sorcery.app/Contents/MacOS/Signals & Sorcery
  200   100 ${BIN} --port 9998 --project-dir /tmp/p
  300   200 /Applications/Signals & Sorcery.app/Contents/Resources/audio-engine/arm64/sas-plugin-host --control /tmp/c --parent 200
  301   300 /System/Library/Frameworks/AudioToolbox.framework/XPCServices/AUHostingService
  210   100 ${BIN} --port 9998 --project-dir /tmp/old
  220   100 node /Users/x/sas-app/mcp/start-server.js
  400   500 ${BIN} --port 10200 --project-dir /tmp/harness
  500     1 /tmp/sas-live-electron/Electron
  600   700 /Users/x/sas-platform/sas-audio-engine/build-tests/sas_engine_tests
  700     1 zsh -c tail -f /Users/x/sas-platform/sas-audio-engine/logs/engine.log
garbage line
`;
const rows = parsePsRows(PS);
const owned = (): number[] => ownedEngineTree(rows, { enginePid: 200, appPid: 100, engineBinary: BIN }).map((r) => r.pid).sort((a, b) => a - b);

describe('S-175: only our own engine tree', () => {
  it('our engine, its plugin hosts (and theirs), a lingering engine child of ours — nothing else', () => {
    expect(rows).toHaveLength(10);
    expect(owned()).toEqual([200, 210, 300, 301]);
  });

  it('never: another instance\'s engine (same binary, not our child), a ctest binary, a script naming the path, our MCP child', () => {
    for (const pid of [400, 500, 600, 700, 220, 100]) expect(owned()).not.toContain(pid);
  });

  it('our engine already gone (no pid, not in the table): a direct child of ours running our binary is still ours', () => {
    const without200 = rows.filter((r) => r.pid !== 200);
    expect(ownedEngineTree(without200, { enginePid: null, appPid: 100, engineBinary: BIN }).map((r) => r.pid).sort()).toEqual([210]);
  });

  it('survivors: same pid AND same command line — a reused pid is not ours any more', () => {
    const snap = ownedEngineTree(rows, { enginePid: 200, appPid: 100, engineBinary: BIN });
    const now = parsePsRows(`  200     1 ${BIN} --port 9998 --project-dir /tmp/p\n  300     1 /usr/bin/vim notes.txt\n`);
    expect(survivors(snap, now).map((r) => r.pid)).toEqual([200]);
  });
});

describe('Windows rows and the quoted executable', () => {
  const WIN = 'C:\\Program Files\\Signals & Sorcery\\resources\\audio-engine\\x86_64\\sas-audio-engine.exe';
  it('Win32_Process JSON (array or one object; a null CommandLine)', () => {
    const json = JSON.stringify([
      { ProcessId: 10, ParentProcessId: 1, CommandLine: 'C:\\S\\Signals & Sorcery.exe' },
      { ProcessId: 20, ParentProcessId: 10, CommandLine: `"${WIN}" --port 9998` },
      { ProcessId: 30, ParentProcessId: 20, CommandLine: null },
    ]);
    const w = parseWin32Rows(json);
    expect(w.map((r) => r.pid)).toEqual([10, 20, 30]);
    expect(ownedEngineTree(w, { enginePid: null, appPid: 10, engineBinary: WIN }).map((r) => r.pid).sort()).toEqual([20, 30]);
    expect(parseWin32Rows(JSON.stringify({ ProcessId: 5, ParentProcessId: 4, CommandLine: 'x' }))).toHaveLength(1);
    expect(parseWin32Rows('not json')).toEqual([]);
  });

  it('runsBinary: exact path (POSIX and quoted), never a mere mention', () => {
    expect(runsBinary(`${BIN} --port 1`, BIN)).toBe(true);
    expect(runsBinary(`"${WIN}" --port 1`, WIN)).toBe(true);
    expect(runsBinary(`tail -f ${BIN}.log`, BIN)).toBe(false);
    expect(runsBinary(`${BIN}-old --port 1`, BIN)).toBe(false);
  });
});

describe('killOwnedSurvivors', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });
  it('kills only the survivors (by pid), and nothing when the snapshot is empty', () => {
    if (process.platform === 'win32') return; // the POSIX branch (process.kill) is the one exercised here
    const kill = jest.spyOn(process, 'kill').mockImplementation(() => true);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const snap = ownedEngineTree(rows, { enginePid: 200, appPid: 100, engineBinary: BIN });
    const killed = killOwnedSurvivors(snap, () => parsePsRows(`  300   200 ${rows.find((r) => r.pid === 300)?.command}\n  400   500 ${BIN} --port 10200\n`));
    expect(killed.map((r) => r.pid)).toEqual([300]);
    expect(kill).toHaveBeenCalledTimes(1);
    expect(kill).toHaveBeenCalledWith(300, 'SIGKILL');
    expect(killOwnedSurvivors([], () => rows)).toEqual([]);
    expect(kill).toHaveBeenCalledTimes(1);
  });
});
