/** @jest-environment node */
// In-memory scripted socket only; no real port, engine, settings or audio.
jest.mock('net', () => {
  const { EventEmitter } = jest.requireActual('events') as typeof import('events');
  class Socket extends EventEmitter {
    written: string[] = [];
    writeReturns: boolean[] = [];
    destroyed = false;
    connect(_port: number, _host: string, ready: () => void) { queueMicrotask(ready); return this; }
    write(value: string) { this.written.push(value); return this.writeReturns.shift() ?? true; }
    destroy() { this.destroyed = true; }
  }
  return { Socket };
});
jest.mock('../../main/services/analytics', () => ({ trackEngineConnected: jest.fn(), trackEngineDisconnected: jest.fn() }));
jest.mock('../../main/services/diagnostics/diag-log', () => ({ appDiag: jest.fn() }));
jest.mock('../plugin-quiet-period', () => ({ markPluginInstancesChanged: jest.fn(), quietScopeOf: jest.fn(() => ({ kind: 'all' })) }));
jest.mock('../sound-activity', () => ({ noteSoundCallAnswered: jest.fn(), noteSoundCallSent: jest.fn(), noteSoundCallUnserved: jest.fn(), noteSoundEngineEvent: jest.fn() }));
import { EngineClientCore } from '../engine-client-core';
import { noteEnginePeerKind, __resetEnginePeerKindsForTesting } from '../engine-peer-kind';
import { runInCoreOperationGuard } from '../../main/services/core-operation-guard';
import { Socket } from 'net';
interface FakeSocket { written: string[]; writeReturns: boolean[]; destroyed: boolean; emit(event: string, ...args: unknown[]): boolean }
const port = 19447;
let engine: EngineClientCore;
let live: boolean;
const tick = () => new Promise<void>(r => setImmediate(r));
const sock = () => (engine as unknown as { socket: FakeSocket }).socket;
const guard = () => { if (!live) throw new Error('original project changed'); };
const capture = () => runInCoreOperationGuard(guard, () => engine.captureCoreRecordingLatencyPeer());
function respond(socket: FakeSocket, index: number, result: unknown, error?: unknown) {
  const req = JSON.parse(socket.written[index]);
  socket.emit('data', Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: req.id, ...(error ? { error } : { result }) }) + '\n'));
}
beforeEach(async () => {
  __resetEnginePeerKindsForTesting(); noteEnginePeerKind(port, 'core'); live = true;
  engine = new EngineClientCore({ enginePort: port }); await engine.initialize(); jest.clearAllMocks();
});
afterEach(() => { jest.useRealTimers(); engine.shutdown(); __resetEnginePeerKindsForTesting(); jest.restoreAllMocks(); });
it('requires caller authority and a live core peer', () => {
  expect(() => engine.captureCoreRecordingLatencyPeer()).toThrow('authority');
  __resetEnginePeerKindsForTesting();
  expect(capture).toThrow('peer');
});
it('sends exactly the bounded setter/getter and preserves raw acknowledgment', async () => {
  const peer = capture(); const socket = sock();
  const set = peer.setOnce(64); await tick();
  expect(JSON.parse(socket.written[0])).toMatchObject({ method: 'audio.setRecordingLatencyOffset', params: { samples: 64 } });
  respond(socket, 0, { success: true }); expect(await set).toEqual({ ok: true, data: { success: true } });
  const get = peer.getOnce(); await tick();
  expect(JSON.parse(socket.written[1])).toMatchObject({ method: 'audio.getRecordingLatencyOffset', params: {} });
  respond(socket, 1, { samples: 64 }); expect(await get).toEqual({ ok: true, data: { samples: 64 } });
  expect(socket.written).toHaveLength(2);
});
it.each([-1, 1.5, Infinity, 2147483648])('rejects out-of-contract samples %p before socket write', async samples => {
  expect(await capture().setOnce(samples)).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });
  expect(sock().written).toHaveLength(0);
});
it.each(['project', 'socket', 'port', 'peer'] as const)('queued write rechecks original %s before drain', async change => {
  const peer = capture(); const socket = sock(); socket.writeReturns = [false];
  const first = peer.getOnce(); await tick();
  const queued = peer.setOnce(64); await tick();
  if (change === 'project') live = false;
  if (change === 'socket') (engine as unknown as { socket: unknown }).socket = new Socket();
  if (change === 'port') (engine as unknown as { config: { enginePort: number } }).config.enginePort = 19448;
  if (change === 'peer') __resetEnginePeerKindsForTesting();
  socket.emit('drain');
  expect(await queued).toMatchObject({ ok: false, errorCode: 'LATENCY_TRANSPORT_UNAVAILABLE', retryable: false });
  expect(socket.written).toHaveLength(1);
  if (change === 'socket') { await engine.shutdown(); await first; }
  else { respond(socket, 0, { samples: 0 }); await first; }
});
it('retains B125 uncertain error details without reconnect or replay', async () => {
  const peer = capture(); const socket = sock(); const details = { applied: false, persisted: 'unknown', reason: 'sync failure', phase: 'DirectorySync' };
  const pending = peer.setOnce(64); await tick();
  respond(socket, 0, null, { code: -32603, message: 'sync failure', data: { errorCode: 'SETTINGS_COMMIT_UNCERTAIN', details } });
  expect(await pending).toEqual({ ok: false, error: 'sync failure', errorCode: 'SETTINGS_COMMIT_UNCERTAIN', details });
  expect(socket.written).toHaveLength(1);
});
it('retains a returned acknowledgment when original project changed while awaiting it', async () => {
  const peer = capture(); const socket = sock(); const pending = peer.setOnce(64); await tick(); live = false;
  respond(socket, 0, { success: true });
  expect(await pending).toEqual({ ok: true, data: { success: true } });
  expect(() => peer.assertCurrent()).toThrow('project changed');
});
it('a transport timeout is unknown and sends once', async () => {
  const peer = capture(); jest.useFakeTimers(); const pending = peer.setOnce(64);
  await jest.advanceTimersByTimeAsync(5001);
  expect(await pending).toMatchObject({ ok: false, errorCode: 'RPC_TIMEOUT', details: { applied: 'unknown', persisted: 'unknown' }, retryable: false });
  expect(sock().written).toHaveLength(1);
});
it('does not reconnect even for an unsent disconnected request', async () => {
  const peer = capture(); const socket = sock(); socket.destroyed = true;
  expect(await peer.setOnce(64)).toMatchObject({ ok: false, errorCode: 'LATENCY_TRANSPORT_UNAVAILABLE' });
  expect(socket.written).toHaveLength(0);
});
