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

describe('recording store original peer', () => {
  const take = () => engine.captureStoreRecordingPeer(() => live);
  const sid = 'a'.repeat(32);
  const replaceSocket = () => { (engine as unknown as { socket: unknown }).socket = new Socket(); };

  const finalTake = { durationMs: 415.5, chunkIndex: 1, finalChunkPath: '/generated/take.wav', sampleRate: 48000, channels: 1 };
  it('observes a slow Stop on its original socket without sending a second request', async () => {
    jest.useFakeTimers();
    const pending = take().stopRecording();
    await jest.advanceTimersByTimeAsync(6100);
    respond(sock(), 0, finalTake);
    expect(await pending).toMatchObject({ ok: true, data: finalTake });
    expect(sock().written).toHaveLength(1);
  });

  it('never accepts delayed Stop evidence for a superseded take', async () => {
    jest.useFakeTimers();
    const pending = take().stopRecording();
    await jest.advanceTimersByTimeAsync(6100);
    live = false;
    respond(sock(), 0, finalTake);
    expect(await pending).toMatchObject({ ok: false, errorCode: 'RECORDING_UNCERTAIN' });
  });

  it('bounds the Stop observation window and ignores later replies', async () => {
    jest.useFakeTimers();
    const pending = take().stopRecording();
    await jest.advanceTimersByTimeAsync(15001);
    expect(await pending).toMatchObject({ ok: false, errorCode: 'RECORDING_UNCERTAIN' });
    respond(sock(), 0, finalTake);
    expect(sock().written).toHaveLength(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('does not extend the send deadline of a queued Stop', async () => {
    const socket = sock();
    socket.writeReturns = [false];
    const first = capture().getOnce();
    await tick();
    respond(socket, 0, { samples: 0 });
    await first;
    jest.useFakeTimers();
    const pending = take().stopRecording();
    await jest.advanceTimersByTimeAsync(5001);
    socket.emit('drain');
    await jest.advanceTimersByTimeAsync(10000);
    expect(await pending).toMatchObject({ ok: false, errorCode: 'RECORDING_UNCERTAIN' });
    expect(socket.written).toHaveLength(1);
  });

  it.each([{}, { success: false, ...finalTake }, { ...finalTake, durationMs: -1 }, { ...finalTake, chunkIndex: 1.25 }])(
    'never treats malformed Stop evidence as completion: %j', async reply => {
      const stop = take().stopRecording();
      await tick();
      respond(sock(), 0, reply);
      expect(await stop).toMatchObject({ ok: false, errorCode: 'RECORDING_UNCERTAIN', retryable: false });
      expect(sock().written).toHaveLength(1);
    });

  it('preserves the complete final chunk receipt', async () => {
    const stop = take().stopRecording();
    await tick();
    respond(sock(), 0, finalTake);
    expect(await stop).toEqual({ ok: true, data: finalTake });
  });

  it('does not mistake a remote error for a local refusal before write', async () => {
    const stop = take().stopRecording();
    await tick();
    respond(sock(), 0, null, { code: -32603, message: 'lost', data: { errorCode: 'RECORDING_UNSENT' } });
    expect(await stop).toMatchObject({ ok: false, errorCode: 'RECORDING_UNCERTAIN', retryable: false });
  });

  it('keeps store-only parameters and propagates engine refusal details', async () => {
    const peer = take();
    const socket = sock();
    const start = peer.startStoreRecording('fake');
    await tick();
    expect(JSON.parse(socket.written[0])).toMatchObject({ method: 'audio.startRecording',
      params: { deviceId: 'fake', store: true, bitDepth: 16, channels: 1, sampleRate: 48000 } });
    const details = { why: 'storeBlocked' };
    respond(socket, 0, null, { code: -32603, message: 'opening', data: { errorCode: 'RECORDING_REFUSED', retryable: true, details } });
    expect(await start).toEqual({ ok: false, error: 'opening', errorCode: 'RECORDING_REFUSED', retryable: true, details });
    const next = peer.startStoreRecording('fake', { bitDepth: 24, channels: 2, sampleRate: 44100 });
    await tick();
    expect(JSON.parse(socket.written[1]).params).toEqual({ deviceId: 'fake', store: true, bitDepth: 24, channels: 2, sampleRate: 44100 });
    respond(socket, 1, { success: true, sessionId: sid });
    expect(await next).toMatchObject({ ok: true, data: { sessionId: sid } });
    const stop = peer.stopRecording();
    await tick();
    expect(JSON.parse(socket.written[2])).toMatchObject({ method: 'audio.stopRecording', params: {} });
    respond(socket, 2, null, { code: -32603, message: 'already stopped', data: { errorCode: 'NOT_RECORDING' } });
    expect(await stop).toMatchObject({ ok: false, errorCode: 'NOT_RECORDING' });
    expect(socket.written).toHaveLength(3);
  });

  it.each(['owner', 'reconnect', 'disconnect', 'kind'])('does not stop on a changed %s', async change => {
    const original = sock();
    const peer = take();
    if (change === 'owner') live = false;
    if (change === 'reconnect') replaceSocket();
    if (change === 'disconnect') original.destroyed = true;
    if (change === 'kind') __resetEnginePeerKindsForTesting();
    expect(await peer.stopRecording()).toMatchObject({ ok: false, errorCode: 'RECORDING_UNSENT', retryable: false });
    expect(original.written).toHaveLength(0);
    expect(sock().written).toHaveLength(0);
  });

  it('does not adopt a successful reply from a retired socket', async () => {
    const old = sock();
    const pending = take().startStoreRecording('fake');
    await tick();
    respond(old, 0, { success: true, sessionId: sid });
    replaceSocket();
    expect(await pending).toMatchObject({ ok: false, errorCode: 'RECORDING_UNCERTAIN' });
    expect(sock().written).toHaveLength(0);
  });

  it('checks the request owner again before draining a paused write', async () => {
    const original = sock();
    original.writeReturns = [false];
    const first = capture().getOnce();
    await tick();
    const pending = take().startStoreRecording('fake');
    await tick();
    live = false;
    original.emit('drain');
    respond(original, 0, { samples: 0 });
    await first;
    expect(await pending).toMatchObject({ ok: false, retryable: false });
    expect(original.written).toHaveLength(1);
  });

  it('expires a blocked request so late drain cannot start an abandoned recording', async () => {
    const original = sock();
    original.writeReturns = [false];
    const first = capture().getOnce();
    await tick();
    respond(original, 0, { samples: 0 });
    await first;
    jest.useFakeTimers();
    const pending = take().startStoreRecording('fake');
    await jest.advanceTimersByTimeAsync(5001);
    expect(await pending).toMatchObject({ ok: false, errorCode: 'RECORDING_UNCERTAIN', retryable: false });
    original.emit('drain');
    await jest.advanceTimersByTimeAsync(1);
    expect(original.written).toHaveLength(1);
  });
});

it('cancels a queued start on project change and preserves Stop on the same peer', async () => {
  let mayStart = true;
  const peer = engine.captureStoreRecordingPeer(() => true, () => mayStart);
  const original = sock();
  original.writeReturns = [false];
  const first = capture().getOnce();
  await tick();
  const pending = peer.startStoreRecording('fake');
  await tick();
  mayStart = false;
  original.emit('drain');
  respond(original, 0, { samples: 0 });
  await first;
  await tick();
  if (original.written.length > 1) respond(original, 1, { success: true, sessionId: 'e'.repeat(32) });
  expect(await pending).toMatchObject({ ok: false, retryable: false });
  expect(original.written).toHaveLength(1);
  const stop = peer.stopRecording();
  await tick();
  expect(JSON.parse(original.written[1]).method).toBe('audio.stopRecording');
  respond(original, 1, null, { code: -32603, message: 'idle', data: { errorCode: 'NOT_RECORDING' } });
  expect(await stop).toMatchObject({ errorCode: 'NOT_RECORDING' });
});

it('processes a start already sent before a move on the original peer', async () => {
  let mayStart = true;
  const peer = engine.captureStoreRecordingPeer(() => true, () => mayStart);
  const pending = peer.startStoreRecording('fake');
  await tick();
  mayStart = false;
  respond(sock(), 0, { success: true, sessionId: 'e'.repeat(32) });
  expect(await pending).toMatchObject({ ok: true, data: { sessionId: 'e'.repeat(32) } });
});
