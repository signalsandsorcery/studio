/** @jest-environment node */
import type { ChildProcess } from 'child_process';
import { spawn, execSync } from 'child_process';
import { Socket } from 'net';
import { EventEmitter } from 'events';
import { requestOverFreshSocket } from '../engine-handshake';
import { PackagedSmokeLifecycle, installSmokeLifecycle, assertSmokeRpc, type SmokeLaunchIO, type SmokeChild } from '../packaged-smoke-lifecycle';
import type { SmokeLayout } from '../../packaged-smoke-guard';
import { AudioEngineManager } from '../audio-engine-manager';
import { CORE_PROFILE } from '../engine-profile';
import { EngineClientCore } from '../../../audio-engine/engine-client-core';
import { freshSocketGate } from '../fresh-socket-gate';
import { trialCoreModeOn } from '../trial-core-guards';
import { TrackPoolService } from '../track-pool-service';
import type { EngineClient } from '../../../audio-engine/engine-client';

jest.mock('electron', () => ({ app: { isPackaged: true, getAppPath: () => '/mock/app', getPath: () => '/mock/owned' } }));
jest.mock('../analytics', () => new Proxy({}, { get: () => jest.fn() }));
jest.mock('electron-store', () => ({ __esModule: true, default: class { get(): undefined { return undefined; } } }));
jest.mock('child_process', () => ({ spawn: jest.fn(), execSync: jest.fn(), execFile: jest.fn() }));
jest.mock('net', () => ({ Socket: jest.fn(() => { throw new Error('unexpected socket'); }) }));
jest.mock('../../../audio-engine/port-utils', () => ({ findAvailablePort: jest.fn(() => { throw new Error('unexpected fallback'); }) }));

const layout: SmokeLayout = {
  root: '/mock/owned', home: '/mock/owned/home', temp: '/mock/owned/tmp', appData: '/mock/owned/data',
  userData: '/mock/owned/data/app', projects: '/mock/owned/data/app/projects', logs: '/mock/owned/logs', cache: '/mock/owned/cache',
  ports: [21843, ...Array.from({ length: 13 }, (_, i) => 21850 + i), 21870],
};
function child(identity = 'pid-start-binary-identity'): SmokeChild {
  return { identity, process: { pid: 24680, killed: false } as ChildProcess };
}
function harness(): { io: jest.Mocked<SmokeLaunchIO>; runtime: PackagedSmokeLifecycle; owned: SmokeChild } {
  const owned = child();
  const io = { assertPortsFree: jest.fn().mockResolvedValue(undefined), launch: jest.fn().mockResolvedValue(owned),
    ownsEndpoint: jest.fn().mockReturnValue(true), terminate: jest.fn().mockResolvedValue(undefined) };
  return { io, owned, runtime: new PackagedSmokeLifecycle(layout, io, 100) };
}
let remove: (() => void) | undefined;
beforeEach(() => { process.env.SAS_PACKAGED_SMOKE = '1'; jest.clearAllMocks(); });
afterEach(() => { remove?.(); remove = undefined; delete process.env.SAS_PACKAGED_SMOKE; jest.useRealTimers(); jest.restoreAllMocks(); });
function manager(): AudioEngineManager {
  const value = new AudioEngineManager(21850);
  jest.spyOn(value as unknown as { getBinaryPath(): string }, 'getBinaryPath').mockReturnValue('/mock/App/Contents/Resources/engine-core/arm64/sas-core');
  return value;
}

test('real manager routes core start/status/stop to injected ownership lifecycle, never old spawn/orphan/fallback', async () => {
  const h = harness(); remove = installSmokeLifecycle(h.runtime);
  const m = manager();
  expect(await m.start()).toMatchObject({ status: 'running', port: 21850, pid: 24680 });
  expect(h.io.assertPortsFree).toHaveBeenCalledWith(layout.ports);
  expect(h.io.launch).toHaveBeenCalledTimes(1);
  expect(await m.getStatus()).toMatchObject({ status: 'running' });
  await m.stop();
  expect(h.io.terminate).toHaveBeenCalledWith(h.owned);
  expect(await m.getStatus()).toEqual({ status: 'stopped' });
  expect(spawn).not.toHaveBeenCalled(); expect(execSync).not.toHaveBeenCalled(); expect(Socket).not.toHaveBeenCalled();
});

test('real manager runs the core profile only and has no profile switch (S-880 P10b)', async () => {
  const m = manager();
  expect(m.getProfile()).toBe(CORE_PROFILE);
  expect((m as unknown as Record<string, unknown>).switchProfile).toBeUndefined();
  await expect(m.start()).rejects.toThrow('adapter unavailable');
  expect(spawn).not.toHaveBeenCalled(); expect(execSync).not.toHaveBeenCalled();
});

test('real manager cannot use unconfined check-only, orphan kill or external attach', async () => {
  const m = manager();
  const internal = m as unknown as { checkedCoreLaunch(p: unknown, port: number, log: boolean): Promise<unknown>; killProcessOnPort(): Promise<void> };
  await expect(internal.checkedCoreLaunch(CORE_PROFILE, 21850, false)).rejects.toThrow('confined lifecycle');
  await expect(internal.killProcessOnPort()).rejects.toThrow('orphan killing');
  await m.getStatus();
  expect(m.snapshotOwnedProcesses()).toEqual([]);
  expect(spawn).not.toHaveBeenCalled(); expect(execSync).not.toHaveBeenCalled(); expect(Socket).not.toHaveBeenCalled();
});

test('real manager reports missing adapter and clears rejected startup for retry', async () => {
  const m = manager();
  await expect(m.start()).rejects.toThrow('adapter unavailable');
  const h = harness(); remove = installSmokeLifecycle(h.runtime);
  expect(await m.start()).toMatchObject({ status: 'running' });
  await m.stop();
});

test('occupied-port or failed inspection stops manager before any launch', async () => {
  const h = harness(); h.io.assertPortsFree.mockRejectedValue(new Error('occupied 21851'));
  remove = installSmokeLifecycle(h.runtime);
  await expect(manager().start()).rejects.toThrow('occupied');
  expect(h.io.launch).not.toHaveBeenCalled(); expect(execSync).not.toHaveBeenCalled(); expect(spawn).not.toHaveBeenCalled();
});

test('cleanup failure propagates from real manager and poisons later starts', async () => {
  const h = harness(); remove = installSmokeLifecycle(h.runtime); const m = manager();
  await m.start(); h.io.terminate.mockRejectedValue(new Error('descendant still alive'));
  await expect(m.stop()).rejects.toThrow('descendant still alive');
  expect(() => h.runtime.assertConnect(21850)).toThrow('owned');
  await expect(h.runtime.start('core', 21850, '/core')).rejects.toThrow('failed');
});

test.each([9998, 21851, 7655])('no fallback/attach port %i', async port => {
  const h = harness();
  await expect(h.runtime.start('core', port, '/core')).rejects.toThrow('exact port');
  expect(h.io.launch).not.toHaveBeenCalled();
});

test('single-flight start, owned reconnect and loss of ownership', async () => {
  const h = harness();
  const one = h.runtime.start('core', 21850, '/core'); const two = h.runtime.start('core', 21850, '/core');
  expect(one).toBe(two); await one;
  h.runtime.assertConnect(21850); h.runtime.assertConnect(21850);
  h.io.ownsEndpoint.mockReturnValue(false);
  expect(() => h.runtime.assertConnect(21850)).toThrow('owned');
  expect(h.io.launch).toHaveBeenCalledTimes(1);
  await h.runtime.stop();
});

test.each(['false', 'throw'])('failed initial identity %s cleans child before refusal', async mode => {
  const h = harness();
  if (mode === 'false') h.io.ownsEndpoint.mockReturnValue(false);
  else h.io.ownsEndpoint.mockImplementation(() => { throw new Error('identity inspection failed'); });
  await expect(h.runtime.start('core', 21850, '/core')).rejects.toThrow();
  expect(h.io.terminate).toHaveBeenCalledWith(h.owned);
});

test('stop revokes connection before async cleanup completes', async () => {
  const h = harness(); await h.runtime.start('core', 21850, '/core');
  let finish!: () => void; h.io.terminate.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const stopped = h.runtime.stop();
  expect(() => h.runtime.assertConnect(21850)).toThrow('owned');
  finish(); await stopped;
});

test('timed-out launch cleans a late child and cannot turn into success', async () => {
  jest.useFakeTimers(); const h = harness(); let late!: (c: SmokeChild) => void;
  h.io.launch.mockImplementation(() => new Promise(resolve => { late = resolve; }));
  const started = h.runtime.start('core', 21850, '/core');
  const failure = expect(started).rejects.toThrow('TIMEOUT');
  await jest.advanceTimersByTimeAsync(101); await failure;
  late(h.owned); await jest.advanceTimersByTimeAsync(0);
  expect(h.io.terminate).toHaveBeenCalledWith(h.owned);
  expect(() => h.runtime.assertConnect(21850)).toThrow('owned');
});

test('cleanup timeout fails teardown', async () => {
  jest.useFakeTimers(); const h = harness(); await h.runtime.start('core', 21850, '/core');
  h.io.terminate.mockImplementation(() => new Promise(() => undefined));
  const failure = expect(h.runtime.stop()).rejects.toThrow('TIMEOUT');
  await jest.advanceTimersByTimeAsync(101); await failure;
});

test('stop during launch cleans late child and never grants ownership', async () => {
  const h = harness(); let late!: (c: SmokeChild) => void;
  h.io.launch.mockImplementation(() => new Promise(resolve => { late = resolve; }));
  const started = h.runtime.start('core', 21850, '/core');
  // Allow port check to finish and launch to begin.
  for (let n = 0; n < 6; n++) await Promise.resolve();
  const stopped = h.runtime.stop();
  const a = expect(started).rejects.toThrow('cancelled');
  const b = expect(stopped).rejects.toThrow('cancelled');
  late(h.owned); await Promise.all([a, b]);
  expect(h.io.terminate).toHaveBeenCalledTimes(1);
});

test('packaged scan suppression and track-pool preload apply without legacy trial opt-ins', async () => {
  expect(trialCoreModeOn()).toBe(true);
  const engine = { getOrCreateScene: jest.fn(), loadPlugin: jest.fn() };
  await new TrackPoolService().initialize(engine as unknown as EngineClient);
  expect(engine.getOrCreateScene).not.toHaveBeenCalled(); expect(engine.loadPlugin).not.toHaveBeenCalled();
});

test.each(['plugin.scan', 'plugin.load', 'plugin.setEnabled', 'track.materializeChain', 'project.open', 'future.unknown'])('shared and fresh RPC writers deny %s before any socket write', async method => {
  const client = new EngineClientCore({ enginePort: 21850 });
  const writer = client as unknown as { sendRequestUnmarked(m: string, p: object, t: number): Promise<unknown> };
  await expect(writer.sendRequestUnmarked(method, {}, 100)).rejects.toThrow('not allowed');
  expect(() => freshSocketGate(21850, method, {}, 'handshake')).toThrow('not allowed');
  expect(Socket).not.toHaveBeenCalled();
});

test('shared initial connect and reconnect cannot attach without owned endpoint', async () => {
  const client = new EngineClientCore({ enginePort: 21850 });
  const wire = client as unknown as { connect(): Promise<void> };
  await expect(wire.connect()).rejects.toThrow('adapter unavailable');
  await expect(wire.connect()).rejects.toThrow('adapter unavailable');
  expect(Socket).not.toHaveBeenCalled();
});

test('approved bootstrap reads still require ownership, including after teardown', async () => {
  const h = harness(); remove = installSmokeLifecycle(h.runtime);
  expect(() => assertSmokeRpc(21850, 'system.version')).toThrow('owned');
  await h.runtime.start('core', 21850, '/core');
  expect(() => assertSmokeRpc(21850, 'system.version')).not.toThrow();
  await h.runtime.stop();
  expect(() => assertSmokeRpc(21850, 'system.version')).toThrow('owned');
});


test('synchronous launch failure poisons retries and calls launch only once', async () => {
  const h = harness(); h.io.launch.mockImplementation(() => { throw new Error('sync spawn failure'); });
  await expect(h.runtime.start('core', 21850, '/core')).rejects.toThrow('sync spawn failure');
  await expect(h.runtime.start('core', 21850, '/core')).rejects.toThrow('failed');
  expect(h.io.launch).toHaveBeenCalledTimes(1);
});


function fakeSocket(): EventEmitter & { write: jest.Mock; destroy: jest.Mock; fireConnect(): void } {
  const socket = new EventEmitter() as EventEmitter & { write: jest.Mock; destroy: jest.Mock; connect: jest.Mock; fireConnect(): void };
  let callback = (): void => undefined;
  socket.connect = jest.fn((_port, _host, cb) => { callback = cb; });
  socket.write = jest.fn(() => false);
  socket.destroy = jest.fn();
  socket.fireConnect = () => callback();
  (Socket as unknown as jest.Mock).mockImplementationOnce(() => socket);
  return socket;
}

test.each(['stop', 'lease-loss', 'replacement'])('shared connect callback refuses %s before accepting the connection', async cause => {
  const h = harness(); remove = installSmokeLifecycle(h.runtime); await h.runtime.start('core', 21850, '/core');
  const socket = fakeSocket();
  const client = new EngineClientCore({ enginePort: 21850 }) as unknown as { connect(): Promise<void> };
  const connecting = client.connect();
  const failed = expect(connecting).rejects.toThrow();
  if (cause === 'lease-loss') h.io.ownsEndpoint.mockReturnValue(false);
  else {
    await h.runtime.stop();
    if (cause === 'replacement') { h.io.launch.mockResolvedValue(child('replacement')); await h.runtime.start('core', 21850, '/core'); }
  }
  socket.fireConnect(); await failed;
  expect(socket.write).not.toHaveBeenCalled(); expect(socket.destroy).toHaveBeenCalled();
});

test.each(['stop', 'lease-loss', 'replacement'])('backpressure drain writes no queued bytes after %s', async cause => {
  const h = harness(); remove = installSmokeLifecycle(h.runtime); await h.runtime.start('core', 21850, '/core');
  const socket = fakeSocket();
  const client = new EngineClientCore({ enginePort: 21850 }) as unknown as { connect(): Promise<void>; enqueueWrite(id: number, s: string): Promise<void> };
  const connecting = client.connect(); socket.fireConnect(); await connecting;
  await client.enqueueWrite(1, 'first-owned-request');
  const queued = client.enqueueWrite(2, 'must-never-write');
  const failed = expect(queued).rejects.toThrow();
  if (cause === 'lease-loss') h.io.ownsEndpoint.mockReturnValue(false);
  else {
    await h.runtime.stop();
    if (cause === 'replacement') { h.io.launch.mockResolvedValue(child('replacement')); await h.runtime.start('core', 21850, '/core'); }
  }
  socket.emit('drain'); await failed;
  expect(socket.write.mock.calls).toEqual([['first-owned-request']]); expect(socket.destroy).toHaveBeenCalled();
});

test.each(['stop', 'lease-loss', 'replacement'])('fresh handshake sends no bytes after %s before its connect callback', async cause => {
  const h = harness(); remove = installSmokeLifecycle(h.runtime); await h.runtime.start('core', 21850, '/core');
  const socket = fakeSocket();
  const reply = requestOverFreshSocket(21850, 'system.version');
  if (cause === 'lease-loss') h.io.ownsEndpoint.mockReturnValue(false);
  else {
    await h.runtime.stop();
    if (cause === 'replacement') { h.io.launch.mockResolvedValue(child('replacement')); await h.runtime.start('core', 21850, '/core'); }
  }
  socket.fireConnect(); expect(await reply).toMatchObject({ ok: false });
  expect(socket.write).not.toHaveBeenCalled(); expect(socket.destroy).toHaveBeenCalled();
});


test('missing packaged core refuses boot: there is no other engine', () => {
  const m = manager();
  jest.spyOn(m, 'binaryExists').mockReturnValue(false);
  expect(() => m.assertCoreStaged()).toThrow('there is no other engine to start');
  expect(m.getProfile().kind).toBe('core');
  expect(spawn).not.toHaveBeenCalled(); expect(execSync).not.toHaveBeenCalled();
});
