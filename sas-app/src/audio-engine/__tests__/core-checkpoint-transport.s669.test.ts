/** @jest-environment node */
// Scripted in-memory socket only. No listener, engine process, plugin, or filesystem settings.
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
import { SceneProjectMidiMethods } from '../engine-mixins/scene-project-midi';
import { noteEnginePeerKind, __resetEnginePeerKindsForTesting } from '../engine-peer-kind';
import { runInCoreOperationGuard, currentCoreOperationGuard } from '../../main/services/core-operation-guard';
import { markPluginInstancesChanged } from '../plugin-quiet-period';
import { noteSoundCallAnswered, noteSoundCallSent } from '../sound-activity';
import { makeCoreCheckpointClient } from '../../main/services/core-checkpoint-client';
import { CHECKPOINT_OWNED_ROUTES } from '../../shared/types/core-checkpoints';
import { Socket } from 'net';
interface FakeSocket {
    written: string[];
    writeReturns: boolean[];
    destroyed: boolean;
    emit(event: string, ...args: unknown[]): boolean;
}
class Engine extends SceneProjectMidiMethods(EngineClientCore) {
    ordinary(method: string) { return this.callMethod(method, {}, 0, 100); }
    shortCheckpoint(lease: ReturnType<Engine['captureCoreCheckpointPeerLease']>) { return this.callCheckpointMethodOnce('project.operation.seal', {}, lease, 20); }
}
const port = 19443;
const epoch = '0000000000000001';
const hash = 'a'.repeat(64);
const secret = 'b'.repeat(64);
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const tick = () => new Promise<void>(r => setImmediate(r));
const sock = (engine: Engine) => (engine as unknown as {
    socket: FakeSocket;
}).socket;
function respond(socket: FakeSocket, index: number, result: unknown) { const request = JSON.parse(socket.written[index]); socket.emit('data', Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\n')); }
let engine: Engine;
beforeEach(async () => { __resetEnginePeerKindsForTesting(); noteEnginePeerKind(port, 'core'); engine = new Engine({ enginePort: port }); await engine.initialize(); jest.clearAllMocks(); });
afterEach(() => { jest.useRealTimers(); engine.shutdown(); __resetEnginePeerKindsForTesting(); jest.restoreAllMocks(); });
describe('S669 original socket lease and raw checkpoint handoff', () => {
    test('actual owned plugin.load envelope reaches strict parser without integer coercion or quiet/sound effects', async () => {
        const lease = engine.captureCoreCheckpointPeerLease();
        const events: unknown[] = [];
        const route = CHECKPOINT_OWNED_ROUTES.find(r => r.method === 'plugin.load')!;
        const client = makeCoreCheckpointClient({ context: { logicalProjectId: id(1), firstOpenEpoch: epoch }, assertCurrent: lease.assertCurrent, onEvidence: r => events.push(r), transport: async (method, params) => { const reply = await engine.coreCheckpointCall(method, { ...params }, lease); return reply.ok ? { ok: true, data: reply.data } : { ok: false, errorCode: reply.errorCode }; } });
        const call = client.prepareOwned(route, { trackId: id(2), pluginId: 'synthetic', index: 0 }, { operationId: id(3), capability: secret }, id(4));
        const pending = runInCoreOperationGuard(lease.assertCurrent, () => client.dispatch(call));
        await tick();
        const wire = JSON.parse(sock(engine).written[0]);
        expect(wire.params.checkpointOperation).toMatchObject({ stepId: id(4), firstOpenEpoch: epoch });
        respond(sock(engine), 0, { apiVersion: 1, context: { logicalProjectId: id(1), openEpoch: epoch, admission: 'ready' }, receipt: { request: call.request, method: 'plugin.load', paramsDigest: hash, state: 'committed', durable: false, historical: false, commit: null, value: { operationId: id(3), stepId: id(4), route, settled: true, effect: 'applied', observedModelSeq: '2', heads: { coveredRevision: '1', guardRevision: '1', scopeDigest: hash }, result: { trackId: id(2), slotId: id(5), pluginIndex: 0 } }, error: null, reason: 'retained' } });
        expect(await pending).toMatchObject({ ok: true });
        expect(events).toHaveLength(1);
        expect(JSON.stringify(events)).not.toContain(secret);
        expect(markPluginInstancesChanged).not.toHaveBeenCalled();
        expect(noteSoundCallSent).not.toHaveBeenCalled();
        expect(noteSoundCallAnswered).not.toHaveBeenCalled();
    });
    test('backpressure captures each original music/lifecycle guard; cancellation blocks music but permits same-session cleanup', async () => {
        const lease = engine.captureCoreCheckpointPeerLease();
        let cancelled = false;
        const music = () => {
            lease.assertCurrent();
            if (cancelled)
                throw new Error('cancelled');
        };
        const socket = sock(engine);
        socket.writeReturns = [false];
        const first = runInCoreOperationGuard(lease.assertCurrent, () => engine.coreCheckpointCall('project.snapshot', {}, lease));
        await tick();
        const queued = runInCoreOperationGuard(music, () => engine.coreCheckpointCall('plugin.setState', { checkpointOperation: {}, trackId: id(1) }, lease));
        await tick();
        cancelled = true;
        socket.emit('drain');
        expect(await queued).toMatchObject({ ok: false });
        expect(socket.written).toHaveLength(1);
        respond(socket, 0, { seq: 1 });
        await first;
        const cleanup = runInCoreOperationGuard(lease.assertCurrent, () => engine.coreCheckpointCall('project.operation.seal', { request: {} }, lease));
        await tick();
        expect(socket.written).toHaveLength(2);
        respond(socket, 1, { receipt: 'synthetic' });
        expect(await cleanup).toMatchObject({ ok: true });
    });
    test.each(['socket', 'port', 'peer'] as const)('same-instance %s replacement revokes queued lifecycle authority', async (change) => {
        const lease = engine.captureCoreCheckpointPeerLease();
        const socket = sock(engine);
        socket.writeReturns = [false];
        const first = runInCoreOperationGuard(lease.assertCurrent, () => engine.coreCheckpointCall('project.snapshot', {}, lease));
        await tick();
        const queued = runInCoreOperationGuard(lease.assertCurrent, () => engine.coreCheckpointCall('project.operation.seal', {}, lease));
        await tick();
        if (change === 'socket')
            (engine as unknown as {
                socket: unknown;
            }).socket = new Socket();
        if (change === 'port')
            (engine as unknown as {
                config: {
                    enginePort: number;
                };
            }).config.enginePort = 19444;
        if (change === 'peer')
            __resetEnginePeerKindsForTesting();
        socket.emit('drain');
        expect(await queued).toMatchObject({ ok: false });
        expect(socket.written).toHaveLength(1);
        expect(() => lease.assertCurrent()).toThrow();
        // Reply already delivered on the old socket remains raw evidence; no post-response current-state effects.
        if (change === 'socket') {
            // Existing reader correctly ignores a replaced socket; settle its original request without advancing wall time.
            await engine.shutdown();
            expect(await first).toMatchObject({ ok: false });
        }
        else {
            respond(socket, 0, { seq: 1 });
            await first;
        }
    });
    test('deadline scope invalidation blocks queued cleanup and unscoped ordinary calls remain unchanged', async () => {
        const lease = engine.captureCoreCheckpointPeerLease();
        let live = true;
        const guard = () => {
            lease.assertCurrent();
            if (!live)
                throw new Error('deadline');
        };
        const socket = sock(engine);
        socket.writeReturns = [false];
        const first = runInCoreOperationGuard(guard, () => engine.coreCheckpointCall('project.snapshot', {}, lease));
        await tick();
        const queued = runInCoreOperationGuard(guard, () => engine.coreCheckpointCall('project.operation.seal', {}, lease));
        await tick();
        live = false;
        socket.emit('drain');
        expect(await queued).toMatchObject({ ok: false });
        respond(socket, 0, {});
        await first;
        const ordinary = engine.ordinary('unknown.synthetic');
        await tick();
        respond(socket, 1, { normal: true });
        expect(await ordinary).toMatchObject({ ok: true, data: { normal: true } });
        expect(noteSoundCallSent).toHaveBeenCalled();
        expect(markPluginInstancesChanged).toHaveBeenCalled();
    });
    test('missing scope, wrong-instance lease, or unowned facade never sends', async () => {
        const lease = engine.captureCoreCheckpointPeerLease();
        expect(await engine.coreCheckpointCall('project.snapshot', {}, lease)).toMatchObject({ ok: false });
        expect(await runInCoreOperationGuard(lease.assertCurrent, () => engine.coreCheckpointCall('plugin.load', {}, lease))).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });
        const forged = { assertCurrent: () => { } };
        expect(await runInCoreOperationGuard(() => { }, () => engine.coreCheckpointCall('project.snapshot', {}, forged))).toMatchObject({ ok: false });
        expect(sock(engine).written).toEqual([]);
    });
    test('connection error and shutdown do not reconnect or replay', async () => {
        const lease = engine.captureCoreCheckpointPeerLease();
        const socket = sock(engine);
        const reconnect = jest.spyOn(engine as any, 'reconnectAfterDrop');
        const call = runInCoreOperationGuard(lease.assertCurrent, () => engine.coreCheckpointCall('project.operation.seal', {}, lease));
        await tick();
        jest.useFakeTimers();
        socket.emit('error', new Error('ECONNRESET'));
        await engine.shutdown();
        expect(await call).toMatchObject({ ok: false });
        expect(socket.written).toHaveLength(1);
        expect(reconnect).not.toHaveBeenCalled();
        jest.useRealTimers();
    });
    test('unanswered one-send request times out without reconnect or another write', async () => {
        const lease = engine.captureCoreCheckpointPeerLease();
        const reconnect = jest.spyOn(engine as any, 'reconnectAfterDrop');
        const response = await runInCoreOperationGuard(lease.assertCurrent, () => engine.shortCheckpoint(lease));
        expect(response).toMatchObject({ ok: false, errorCode: 'RPC_TIMEOUT' });
        expect(sock(engine).written).toHaveLength(1);
        expect(reconnect).not.toHaveBeenCalled();
    });
    test('shared reconnect callbacks do not inherit operation cancellation', async () => {
        let observed: unknown = 'not called';
        EngineClientCore.setLinkObserver(() => { observed = currentCoreOperationGuard(); });
        try {
            (engine as unknown as {
                connected: boolean;
            }).connected = false;
            await runInCoreOperationGuard(() => { throw new Error('old operation'); }, () => engine.initialize());
            expect(observed).toBeUndefined();
        }
        finally {
            EngineClientCore.setLinkObserver(null);
        }
    });
});
