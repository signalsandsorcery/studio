/** @jest-environment node */
import { EventEmitter } from 'events';
import type { ChildProcess, spawn } from 'child_process';
import * as fs from 'fs';
import { ownedSmokeLaunchIO, smokeCoreRenderCacheDir, type OwnedLaunchSystem, type SmokeProcessIdentity } from '../packaged-smoke-owned-launch';
import { CORE_RENDER_CACHE_ENV, LEGACY_RENDER_CACHE_ENV } from '../core-render-cache';
import { readSmokeContract } from '../../packaged-smoke-contract';
import { smokeFixture } from '../../__tests__/smoke-contract-fixture';
import { notOnWindows } from '../../../test/helpers/not-on-windows';

const itOnMac = notOnWindows('the packaged smoke is a macOS tool');
let f: ReturnType<typeof smokeFixture>;
beforeEach(() => { f = smokeFixture(); }); afterEach(() => { f.dispose(); });
function fake(): { io: OwnedLaunchSystem; rows: SmokeProcessIdentity[]; child: ChildProcess; spawnMock: jest.Mock; listen: jest.Mock } {
  const rows: SmokeProcessIdentity[] = [{ pid: 1234, ppid: 4321, pgid: 4321, uid: f.contract.claim.uid, realUid: f.contract.claim.uid, startSec: 1, startUsec: 0, executable: f.contract.executable }];
  const child = Object.assign(new EventEmitter(), { pid: 1235, exitCode: null, signalCode: null, kill: jest.fn(() => { rows.splice(1); child.emit('exit'); return true; }) }) as unknown as ChildProcess;
  const spawnMock = jest.fn(() => { rows.push({ pid: 1235, ppid: 1234, pgid: 4321, uid: f.contract.claim.uid, realUid: f.contract.claim.uid, startSec: 2, startUsec: 0, executable: f.contract.engine.executable }); return child; });
  const listen = jest.fn((port: number) => port === 21850 && rows.length > 1 ? [1235] : []);
  let now = 0;
  const io: OwnedLaunchSystem = { spawn: spawnMock as unknown as typeof spawn, processes: () => [...rows], listeners: listen, sleep: async ms => { now += ms; }, now: () => now, checkBinary: jest.fn() };
  return { io, rows, child, spawnMock, listen };
}
itOnMac('launches exact core/dummy device in inherited group, validates endpoint, cleans only its handle', async () => {
  const v = readSmokeContract(f.env, f.identity); const x = fake(); const io = ownedSmokeLaunchIO(v, 1234, x.io);
  await io.assertPortsFree(v.layout.ports);
  const child = await io.launch(f.contract.engine.executable, v.layout);
  expect(x.spawnMock.mock.calls[0][0]).toBe(f.contract.engine.executable);
  expect(x.spawnMock.mock.calls[0][1]).toContain('--use-dummy-device');
  expect(x.spawnMock.mock.calls[0][1]).not.toContain('--plugin-host');
  expect(x.spawnMock.mock.calls[0][2]).toMatchObject({ detached: false, shell: false, cwd: f.contract.runtime });
  expect(io.ownsEndpoint(child, 21850)).toBe(true);
  await io.terminate(child);
  expect(x.child.kill).toHaveBeenCalledWith('SIGKILL');
});
itOnMac('phase-aware port check permits same app API/MCP but rejects foreign or core occupancy', async () => {
  const v = readSmokeContract(f.env, f.identity); const x = fake(); const io = ownedSmokeLaunchIO(v, 1234, x.io);
  x.listen.mockImplementation((p: number) => [21843, 21870].includes(p) ? [1234] : []);
  await expect(io.assertPortsFree(v.layout.ports)).resolves.toBeUndefined();
  x.listen.mockReturnValue([999]);
  await expect(io.assertPortsFree(v.layout.ports)).rejects.toThrow('OWNERSHIP_REFUSED');
  expect(x.spawnMock).not.toHaveBeenCalled();
});
itOnMac('same PID replacement revokes ownership and is never killed', async () => {
  const v = readSmokeContract(f.env, f.identity); const x = fake(); const io = ownedSmokeLaunchIO(v, 1234, x.io);
  const child = await io.launch(f.contract.engine.executable, v.layout);
  x.rows[1].startUsec = 1;
  expect(io.ownsEndpoint(child, 21850)).toBe(false);
  await expect(io.terminate(child)).rejects.toThrow('OWNERSHIP_REFUSED');
  expect(x.child.kill).not.toHaveBeenCalled();
});
itOnMac('unconfirmed cleanup is rejected, never a successful owned teardown', async () => {
  const v = readSmokeContract(f.env, f.identity); const x = fake(); const io = ownedSmokeLaunchIO(v, 1234, x.io);
  const child = await io.launch(f.contract.engine.executable, v.layout);
  jest.mocked(x.child.kill).mockImplementation(() => true);
  await expect(io.terminate(child)).rejects.toThrow('CLEANUP_INCOMPLETE');
});

itOnMac('denied metadata inspection propagates without spawning or assuming the endpoint is free', async () => {
  const v = readSmokeContract(f.env, f.identity); const x = fake();
  x.io.processes = () => { throw Object.assign(new Error('inspection denied'), { code: 'EPERM' }); };
  const io = ownedSmokeLaunchIO(v, 1234, x.io);
  await expect(io.launch(f.contract.engine.executable, v.layout)).rejects.toMatchObject({ code: 'EPERM' });
  expect(x.spawnMock).not.toHaveBeenCalled();
});

itOnMac.each(['reparented', 'late'] as const)('%s child prevents successful teardown without additional signals', async mode => {
  const v = readSmokeContract(f.env, f.identity); const x = fake(); const io = ownedSmokeLaunchIO(v, 1234, x.io);
  const child = await io.launch(f.contract.engine.executable, v.layout);
  const descendant = { pid: 1236, ppid: 1235, pgid: 4321, uid: f.contract.claim.uid, realUid: f.contract.claim.uid, startSec: 3, startUsec: 0, executable: '/owned/child' };
  if (mode === 'reparented') x.rows.push(descendant);
  jest.mocked(x.child.kill).mockImplementation(() => {
    x.rows.splice(x.rows.findIndex(row => row.pid === 1235), 1);
    if (mode === 'late') x.rows.push(descendant);
    descendant.ppid = 1;
    return true;
  });
  await expect(io.terminate(child)).rejects.toThrow('CLEANUP_INCOMPLETE');
  expect(x.child.kill).toHaveBeenCalledTimes(1);
  expect(x.child.kill).toHaveBeenCalledWith('SIGKILL');
  expect(x.rows).toContain(descendant);
});

itOnMac('disappearance without captured-handle exit witness is not successful cleanup', async()=>{
 const v=readSmokeContract(f.env,f.identity),x=fake(),io=ownedSmokeLaunchIO(v,1234,x.io);const child=await io.launch(f.contract.engine.executable,v.layout);
 jest.mocked(x.child.kill).mockImplementation(()=>{x.rows.splice(1);return true;});
 await expect(io.terminate(child)).rejects.toThrow('CLEANUP_INCOMPLETE');expect(x.child.listenerCount('exit')).toBe(0);
});
itOnMac('unwitnessed descendant disappearing from group still leaves cleanup uncertain',async()=>{
 const v=readSmokeContract(f.env,f.identity),x=fake(),io=ownedSmokeLaunchIO(v,1234,x.io);const child=await io.launch(f.contract.engine.executable,v.layout);
 x.rows.push({...x.rows[1],pid:1236,ppid:1235,startSec:3});
 await expect(io.terminate(child)).rejects.toThrow('CLEANUP_INCOMPLETE');expect(x.child.kill).toHaveBeenCalledTimes(1);expect(x.child.listenerCount('exit')).toBe(0);
});

// S-871 P12: the packaged core refused <userData>/render-cache (the C++ engine's folder, D-452). The smoke core gets its
// own cache under the owned home, made by the same helpers as the ordinary core launch.
itOnMac('S-871 P12 core render cache is the core-owned folder under the smoke home, never userData/render-cache', async () => {
  const v = readSmokeContract(f.env, f.identity); const x = fake(); const io = ownedSmokeLaunchIO(v, 1234, x.io);
  const child = await io.launch(f.contract.engine.executable, v.layout);
  const env = (x.spawnMock.mock.calls[0] as unknown[])[2] as { env: Record<string, string> };
  const expected = `${f.contract.paths.home}/Library/Application Support/sas-core/render-cache-core`;
  expect(env.env[CORE_RENDER_CACHE_ENV]).toBe(expected);
  expect(env.env[LEGACY_RENDER_CACHE_ENV]).toBeUndefined();
  expect(env.env[CORE_RENDER_CACHE_ENV]).not.toBe(f.contract.paths.cache);
  expect(env.env[CORE_RENDER_CACHE_ENV].startsWith(f.contract.paths.userData)).toBe(false);
  expect((fs.statSync(expected).mode & 0o777)).toBe(0o700);
  await io.terminate(child);
});
test('S-871 P12 core render cache outside the owned runtime is refused before spawn', () => {
  expect(() => smokeCoreRenderCacheDir(f.contract.paths.home, '/private/tmp/sas-packaged-smoke-' + 'f'.repeat(32))).toThrow('OWNERSHIP_REFUSED');
});
