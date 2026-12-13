/** @jest-environment node */
// All engine/store inputs below are synthetic. Acquisition and default readers fail fast.
jest.mock('../../../audio-engine/engine-client', () => ({
    peekSharedEngine: jest.fn(),
    getSharedEngine: jest.fn(() => { throw new Error('Engine acquisition is forbidden'); }),
}));
jest.mock('../core-document-runtime', () => ({ activeCoreDocument: jest.fn() }));
import { peekSharedEngine, getSharedEngine } from '../../../audio-engine/engine-client';
import { activeCoreDocument } from '../core-document-runtime';
import { CoreDocumentStore } from '../core-document-store';
import { getCurrentCoreProject, setCurrentCoreProject, type CoreProjectState } from '../core-project-state';
import { startCoreCheckpointWorkflow, type CoreCheckpointJobControl } from '../core-checkpoint-job';
import { captureCoreCheckpointRuntime } from '../core-checkpoint-runtime';
import { JobManager } from '../job-manager';
import { currentCoreWrite, runInCoreWrite, type CoreWriteContext } from '../core-write-context';
import { getCurrentExecuteContext, runInExecuteContext, type ExecuteAsyncContext } from '../execute-context';
import { currentCoreRoutedTool, runCoreRouted } from '../core-routed-call';
import { currentCoreOperationGuard, runInCoreOperationGuard } from '../core-operation-guard';
import { DomainEventBus } from '../domain-event-bus';
import { makeDomainEvent, type DomainEvent } from '../../../shared/types/domain-events';
import type { OperationResult } from '../../../shared/types/tool-registry.types';
import { CHECKPOINT_LIMITS, CHECKPOINT_OWNED_ROUTES, type CheckpointReply } from '../../../shared/types/core-checkpoints';
import type { CheckpointTransportResult } from '../core-checkpoint-client';
import { IDS, PACKAGE_PATH, PROJECT_REF_ID, snapshot } from './fixtures/core-s3-transcripts';
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const epoch = '0000000000000001';
const hash = 'a'.repeat(64);
const secret = 'b'.repeat(64);
const context = { logicalProjectId: IDS.project, openEpoch: epoch, admission: 'ready' as const };
const heads = { coveredRevision: '1', guardRevision: '1', scopeDigest: hash };
const midi = CHECKPOINT_OWNED_ROUTES[0];
const captureArgs = { name: 'before', scopeVersion: 1 as const, expectedHeads: heads, ttlSeconds: null };
const rawSnapshot = (seq = 3, openEpoch = epoch) => ({ ...snapshot({ seq }), openEpoch });
const flush = async () => {
    for (let i = 0; i < 100; i++)
        await Promise.resolve();
};
function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(r => { resolve = r; });
    return { promise, resolve };
}
function state(): CoreProjectState {
    return { id: PROJECT_REF_ID, path: PACKAGE_PATH, uuid: IDS.project, name: 'Synthetic', tempo: 120, mode: 'readWrite',
        readOnly: false, readOnlyWhy: null, seq: 3, openEpoch: epoch, committed: { generation: 1, lastSeq: 3 }, notices: [], openedAt: 1 };
}
function makeStore(now: () => number = () => Date.now()) {
    const defaultRead = jest.fn(async () => { throw new Error('Default snapshot reader is forbidden'); });
    const emittedGuards: unknown[] = [];
    const emit = jest.fn(() => { emittedGuards.push(currentCoreOperationGuard()); });
    const store = new CoreDocumentStore({ fetchSnapshot: defaultRead, fetchClips: async () => { throw new Error('Clips forbidden'); },
        emit, now, warn: jest.fn() });
    expect(store.reset(rawSnapshot(), PROJECT_REF_ID).ok).toBe(true);
    return { store, defaultRead, emit, emittedGuards };
}
function harness() {
    const manager = new JobManager();
    jest.spyOn(JobManager, 'getInstance').mockReturnValue(manager);
    setCurrentCoreProject(state());
    const projection = makeStore();
    const { store } = projection;
    (activeCoreDocument as jest.Mock).mockImplementation(() => ({ state: getCurrentCoreProject(), store, doc: store.getDocument() }));
    let session = true;
    let operationState = 'ACTIVE';
    const rows = new Map<string, CheckpointReply>();
    const pin = { pinId: id(4), checkpointId: id(3), owner: { kind: 'operation', id: 'native-exact-pin-owner' },
        createdAt: '2026-11-15T00:00:00Z', opaque: false, origin: null };
    const calls: Array<{
        method: string;
        params: Record<string, unknown>;
        check: () => void;
    }> = [];
    let intercept: ((method: string, params: Record<string, unknown>) => Promise<CheckpointTransportResult> | undefined) | undefined;
    const native = (method: string, params: Record<string, unknown>): CheckpointTransportResult => {
        if (method === 'project.snapshot')
            return { ok: true, data: rawSnapshot(4) };
        if (method === 'project.checkpoint.inspect')
            return { ok: true, data: { apiVersion: 1, context, scopeVersion: 1,
                    requiredFormatStep: 15, writable: true, eligible: true, reasons: [], heads, catalogRevision: '1', supportedOwnedRoutes: CHECKPOINT_OWNED_ROUTES, limits: CHECKPOINT_LIMITS } };
        if (method === 'project.operation.status')
            return { ok: true, data: { apiVersion: 1, context, operation: {
                        operationId: id(5), checkpointId: id(3), firstOpenEpoch: epoch, state: operationState, foreignChanged: false,
                        pendingTickets: 0, settledHeads: heads, sealRequest: null, pinId: id(4)
                    } } };
        if (method === 'project.checkpoint.get')
            return { ok: true, data: { apiVersion: 1, context, catalogRevision: '1',
                    checkpoint: { checkpointId: id(3), name: 'before', notes: '', createdAt: pin.createdAt, expiresAt: null, scopeVersion: 1,
                        captureDigest: hash, pinCount: 1, availability: 'complete', origin: null }, pins: [pin], resources: { count: 0, bytes: '0' }, restorable: true, reasons: [] } };
        const extension = params.checkpointOperation as Record<string, unknown> | undefined;
        const request = (params.request ?? { logicalProjectId: IDS.project, firstOpenEpoch: epoch, requestId: extension?.stepId }) as CheckpointReply['receipt']['request'];
        if (method === 'project.checkpoint.status') {
            const saved = rows.get(request.requestId);
            if (saved) {
                const copy = { ...saved };
                delete copy.operationGrant;
                return { ok: true, data: copy };
            }
            return { ok: true, data: { apiVersion: 1, context, receipt: { request, method: null, paramsDigest: null,
                        state: 'unknown', durable: false, historical: false, commit: null, value: null, error: null, reason: 'notRetained' } } };
        }
        let value: Record<string, unknown>;
        switch (method) {
            case 'project.checkpoint.capture':
                value = { checkpointId: id(3), captureDigest: hash, heads, pinId: id(4), operationId: id(5) };
                break;
            case 'project.operation.seal':
                operationState = 'SEALED';
                value = { operationId: id(5), state: operationState, heads, foreignChanged: false, pendingTickets: 0 };
                break;
            case 'project.operation.complete':
                operationState = 'COMPLETED';
                value = { operationId: id(5), state: operationState, heads, foreignChanged: false };
                break;
            case 'project.checkpoint.restore':
                operationState = 'ROLLED_BACK';
                value = { checkpointId: id(3), heads, musicalChanged: true, historyBarrier: true, operationId: id(5) };
                break;
            case 'project.checkpoint.unpin':
                value = { pinId: id(4), released: true };
                break;
            case 'intent.submit':
                value = { operationId: id(5), stepId: request.requestId, route: midi, settled: true,
                    effect: 'applied', observedModelSeq: '4', heads, result: { clipId: IDS.clipBass } };
                break;
            default: throw new Error(`Unexpected synthetic call ${method}`);
        }
        const reply: CheckpointReply = { apiVersion: 1, context, receipt: { request, method: method as CheckpointReply['receipt']['method'],
                paramsDigest: hash, state: 'committed', durable: method !== 'intent.submit', historical: false,
                commit: method === 'intent.submit' ? null : { generation: '1', modelSeq: '4', catalogRevision: '1' },
                value: value as never, error: null, reason: 'retained' },
            ...(method === 'project.checkpoint.capture' ? { operationGrant: { operationId: id(5), capability: secret, firstOpenEpoch: epoch } } : {}) };
        rows.set(request.requestId, reply);
        return { ok: true, data: reply };
    };
    const peer = { assertCurrent: () => {
            if (!session)
                throw new Error('Peer replaced');
        } };
    const engine = {
        isConnected: () => true,
        captureCoreCheckpointPeerLease: () => peer,
        coreCheckpointCall: jest.fn(async (method: string, params: Record<string, unknown>, lease: unknown) => {
            expect(lease).toBe(peer);
            const check = currentCoreOperationGuard();
            expect(check).toBeDefined();
            check!();
            calls.push({ method, params, check: check! });
            return intercept?.(method, params) ?? native(method, params);
        }),
    };
    (peekSharedEngine as jest.Mock).mockReturnValue(engine);
    const write: CoreWriteContext = { actor: 'agent:original', group: 'original-group', projectRef: PROJECT_REF_ID, seqs: [] };
    const execute: ExecuteAsyncContext = { provenance: 'agent', actor: { kind: 'agent', runId: 'original', participantId: 'synthetic-agent', surface: 'internal', verified: true }, intentId: id(91) };
    const start = (work: (control: CoreCheckpointJobControl) => Promise<OperationResult>, dependencies?: string[], inherited?: () => void) => runInCoreOperationGuard(inherited, () => runInExecuteContext(execute, () => runInCoreWrite(write, () => runCoreRouted('original-route', () => startCoreCheckpointWorkflow('checkpoint-test', dependencies, work)))));
    return { ...projection, manager, engine, native, calls, rows, write, execute, start,
        methods: () => calls.map(call => call.method),
        intercept: (fn: typeof intercept) => { intercept = fn; },
        replacePeer: () => { session = false; },
        reopen: () => { setCurrentCoreProject({ ...state(), openedAt: 2 }); },
    };
}
const jobId = (result: OperationResult): string => result.changes!.jobId as string;
const successfulWork = async (control: CoreCheckpointJobControl): Promise<OperationResult> => {
    if (!(await control.capture(captureArgs)).ok)
        return { success: false, action: 'test', message: 'Capture failed', error: 'capture_failed' };
    if (!(await control.applyOwned(midi, { command: 'clip.editNotes', params: { clipId: IDS.clipBass, remove: [], add: [] } })).ok)
        return { success: false, action: 'test', message: 'Owned step failed', error: 'owned_failed' };
    return { success: true, action: 'test', message: 'Completed synthetic work', events: [makeDomainEvent('workflow:completed', { workflow: 'checkpoint-test' } as never)] };
};
beforeEach(() => { jest.useFakeTimers(); jest.clearAllMocks(); });
afterEach(() => { setCurrentCoreProject(null); jest.restoreAllMocks(); jest.useRealTimers(); });
describe('S669 opt-in job and captured projection', () => {
    test('dependency-delayed actual job restores actor/group/context; projection uses captured reader and completion stamps actual bus', async () => {
        const h = harness();
        const dependency = h.manager.createJob('dependency');
        const events: DomainEvent[] = [];
        const unsubscribe = DomainEventBus.getInstance().subscribeAll(event => events.push(event));
        const result = h.start(async (control) => {
            expect(currentCoreWrite()).toBe(h.write);
            expect(getCurrentExecuteContext()).toBe(h.execute);
            expect(currentCoreRoutedTool()).toBe('original-route');
            return successfulWork(control);
        }, [dependency]);
        const key = jobId(result);
        expect(h.manager.getJob(key)?.status).toBe('queued');
        expect(h.calls).toEqual([]);
        h.manager.complete(dependency);
        await flush();
        expect(h.methods()).toContain('intent.submit');
        await jest.advanceTimersByTimeAsync(25);
        await flush();
        expect(h.manager.getJob(key)?.status).toBe('completed');
        expect(h.calls.find(call => call.method === 'intent.submit')?.params).toMatchObject({ actor: h.write.actor, group: h.write.group });
        expect(h.write).toMatchObject({ seqs: [4], wrote: true });
        expect(h.defaultRead).not.toHaveBeenCalled();
        expect(getSharedEngine).not.toHaveBeenCalled();
        expect(h.emittedGuards).toEqual([]);
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ actor: h.execute.actor, provenance: h.execute.provenance, intentId: h.execute.intentId });
        expect(JSON.stringify(h.manager.getJob(key)?.result)).not.toContain(secret);
        unsubscribe();
        h.store.clear();
    });
    test.each(['failed', 'cancelled'] as const)('a %s dependency runs no capture or work', async (status) => {
        const h = harness();
        const dependency = h.manager.createJob('dependency');
        const work = jest.fn(successfulWork);
        const key = jobId(h.start(work, [dependency]));
        if (status === 'failed')
            h.manager.fail(dependency, 'synthetic');
        else
            h.manager.cancel(dependency);
        await flush();
        expect(h.manager.getJob(key)?.status).toBe('failed');
        expect(work).not.toHaveBeenCalled();
        expect(h.calls).toEqual([]);
        expect((h.manager as unknown as {
            listeners: Set<unknown>;
        }).listeners.size).toBe(0);
    });
    test('cancellation reconciles and restores independently of a never-settling owned transport; late music cannot resurrect', async () => {
        const h = harness();
        const late = deferred<CheckpointTransportResult>();
        h.intercept((method, params) => {
            if (method !== 'intent.submit')
                return;
            h.native(method, params); // The fake native settled it; only the original response is lost.
            return late.promise;
        });
        const key = jobId(h.start(successfulWork));
        await flush();
        expect(h.methods()).toContain('intent.submit');
        h.manager.cancel(key);
        await flush();
        expect(h.methods()).toContain('project.checkpoint.status');
        expect(h.methods()).toContain('project.checkpoint.restore');
        expect(h.manager.getJob(key)).toMatchObject({ status: 'cancelled', result: { changes: { checkpointOutcome: { outcome: 'rolled_back', retainedPin: 'released' } } } });
        const request = h.calls.find(call => call.method === 'intent.submit')!;
        late.resolve(h.native(request.method, request.params));
        await flush();
        expect(h.manager.getJob(key)?.status).toBe('cancelled');
        expect(h.methods()).not.toContain('project.operation.complete');
        expect(h.defaultRead).not.toHaveBeenCalled();
    });
    test('deadline ends cleanup/history listeners while unresolved music remains pinned and cannot be revived after pruning', async () => {
        const h = harness();
        const late = deferred<CheckpointTransportResult>();
        h.intercept(method => ['intent.submit', 'project.operation.seal'].includes(method) ? late.promise : undefined);
        const key = jobId(h.start(successfulWork));
        await flush();
        h.manager.cancel(key);
        await jest.advanceTimersByTimeAsync(60001);
        await flush();
        expect(h.manager.getJob(key)).toMatchObject({ status: 'cancelled', result: { changes: { checkpointOutcome: { outcome: 'unknown', retainedPin: 'known' } } } });
        expect((h.manager as unknown as {
            listeners: Set<unknown>;
        }).listeners.size).toBe(0);
        h.manager.cleanup(0);
        expect(h.manager.getJob(key)).toBeUndefined();
        late.resolve({ ok: false, errorCode: 'RPC_TIMEOUT' });
        await flush();
        expect(h.manager.getJob(key)).toBeUndefined();
    });
    test.each(['reopen', 'peer'] as const)('%s after a received mutation retains evidence but does not read or adopt another projection', async (change) => {
        const h = harness();
        const original = h.native;
        h.intercept((method, params) => {
            if (method !== 'intent.submit')
                return;
            const receipt = original(method, params);
            if (change === 'reopen')
                h.reopen();
            else
                h.replacePeer();
            return Promise.resolve(receipt);
        });
        const key = jobId(h.start(successfulWork));
        await flush();
        expect(h.manager.getJob(key)?.status).toBe('failed');
        expect(h.methods()).not.toContain('project.snapshot');
        expect(h.store.getDocument()?.seq).toBe(3);
        expect(h.write.seqs).toEqual([]);
        expect(JSON.stringify(h.manager.getJob(key)?.result)).toContain('committed');
    });
    test('inherited caller revocation while dependency waits blocks all capture without changing current session', async () => {
        const h = harness();
        const dependency = h.manager.createJob('dependency');
        let permitted = true;
        const work = jest.fn(successfulWork);
        const key = jobId(h.start(work, [dependency], () => {
            if (!permitted)
                throw new Error('caller revoked');
        }));
        permitted = false;
        h.manager.complete(dependency);
        await flush();
        expect(h.manager.getJob(key)?.status).toBe('failed');
        expect(h.calls).toEqual([]);
        expect(work).not.toHaveBeenCalled();
    });
    test.each(['before', 'after'] as const)('cancellation %s complete handoff never emits success or resurrects the job', async (boundary) => {
        const h = harness();
        const events: DomainEvent[] = [];
        const unsubscribe = DomainEventBus.getInstance().subscribeAll(event => events.push(event));
        let key = '';
        let cancelled = false;
        if (boundary === 'before') {
            h.manager.addListener(job => {
                const stage = (job.result as OperationResult | undefined)?.changes?.checkpointOutcome as {
                    stage?: string;
                } | undefined;
                if (job.id === key && stage?.stage === 'completing' && !cancelled) {
                    cancelled = true;
                    h.manager.cancel(key);
                }
            });
        }
        else {
            h.intercept((method, params) => {
                if (method !== 'project.operation.complete')
                    return;
                const reply = h.native(method, params);
                h.manager.cancel(key);
                return Promise.resolve(reply);
            });
        }
        key = jobId(h.start(successfulWork));
        await flush();
        await jest.advanceTimersByTimeAsync(25);
        await flush();
        expect(h.manager.getJob(key)?.status).toBe('cancelled');
        expect(events).toEqual([]);
        if (boundary === 'before') {
            expect(h.methods()).not.toContain('project.operation.complete');
            expect(h.methods()).toContain('project.checkpoint.restore');
        }
        else {
            expect(h.methods()).toContain('project.operation.complete');
            expect(h.methods()).not.toContain('project.checkpoint.restore');
            expect(h.manager.getJob(key)).toMatchObject({ result: { changes: { checkpointOutcome: { outcome: 'completed', durable: true, cancelled: true } } } });
        }
        unsubscribe();
        h.store.clear();
    });
    test('absence or unsupported core refuses without engine acquisition, mutation, or false durable completion', async () => {
        const h = harness();
        (peekSharedEngine as jest.Mock).mockReturnValue(null);
        expect(h.start(successfulWork)).toMatchObject({ success: false, error: 'core_checkpoint_unavailable' });
        (peekSharedEngine as jest.Mock).mockReturnValue(h.engine);
        h.intercept(method => method === 'project.checkpoint.inspect' ? Promise.resolve({ ok: false, errorCode: 'METHOD_NOT_FOUND' }) : undefined);
        const key = jobId(h.start(successfulWork));
        await flush();
        expect(h.manager.getJob(key)?.status).toBe('failed');
        expect(h.methods()).toEqual(['project.checkpoint.inspect']);
        expect(getSharedEngine).not.toHaveBeenCalled();
    });
    test('synchronous create-job cancellation is observed before any music work', async () => {
        const h = harness();
        const work = jest.fn(successfulWork);
        const cancel = (job: {
            id: string;
            status: string;
        }) => {
            if (job.status === 'queued')
                h.manager.cancel(job.id);
        };
        h.manager.addListener(cancel);
        const key = jobId(h.start(work));
        await flush();
        expect(h.manager.getJob(key)?.status).toBe('cancelled');
        expect(work).not.toHaveBeenCalled();
        expect(h.calls).toEqual([]);
        h.manager.removeListener(cancel);
        expect((h.manager as unknown as {
            listeners: Set<unknown>;
        }).listeners.size).toBe(0);
    });
    test('reopen in a synchronous creation observer leaves a failed job, not a queued orphan', () => {
        const h = harness();
        h.manager.addListener(job => {
            if (job.status === 'queued')
                h.reopen();
        });
        expect(h.start(successfulWork)).toMatchObject({ success: false, error: 'core_checkpoint_unavailable' });
        expect(h.manager.listJobs()[0].status).toBe('failed');
        expect(h.calls).toEqual([]);
    });
});
describe('S669 private parsed-document projection', () => {
    async function operation(_h: ReturnType<typeof harness>) {
        const runtime = captureCoreCheckpointRuntime();
        const op = runtime.createOperation('agent:private', () => { }, () => { });
        expect(await op.capture(captureArgs)).toMatchObject({ ok: true });
        return { runtime, op, apply: () => op.applyOwned(midi, { command: 'clip.editNotes', params: { clipId: IDS.clipBass, remove: [], add: [] } }) };
    }
    test('real parser/supervisor dependent callback resolves the acknowledged created scene from the private view only', async () => {
        const h = harness();
        const sceneId = id(30);
        const sceneRoute = CHECKPOINT_OWNED_ROUTES[1];
        const raw = rawSnapshot(4);
        const project = (raw as Record<string, unknown>).project as {
            decks: Array<{
                scenes: Array<Record<string, unknown>>;
            }>;
        };
        const scene = { ...structuredClone(project.decks[0].scenes[0]), id: sceneId, name: 'Acknowledged scene', tracks: [], buses: [] };
        project.decks[0].scenes.push(scene);
        h.intercept((method, params) => {
            if (method === 'project.snapshot')
                return Promise.resolve({ ok: true, data: raw });
            if (method === 'intent.submit') {
                const reply = h.native(method, params);
                if (reply.ok) {
                    const receipt = (reply.data as CheckpointReply).receipt;
                    receipt.value = { ...receipt.value!, route: sceneRoute, result: { sceneId } } as never;
                }
                return Promise.resolve(reply);
            }
        });
        let nextDependency: string | undefined;
        let controlAfter!: CoreCheckpointJobControl;
        const before = h.store.getDocument();
        const key = jobId(h.start(async (control) => {
            controlAfter = control;
            expect(await control.capture(captureArgs)).toMatchObject({ ok: true });
            const applied = await control.applyOwned(sceneRoute, { command: 'scene.insert', params: { scene: { id: sceneId } } });
            expect(applied).toMatchObject({ ok: true, reply: { receipt: { value: { result: { sceneId } } } } });
            const view = control.projection();
            nextDependency = view.document.project.decks.flatMap(deck => deck.scenes).find(s => s.id === sceneId)?.name;
            expect(view).toMatchObject({ seq: 4, openEpoch: epoch, logicalProjectId: IDS.project });
            expect(h.store.getDocument()).toBe(before);
            expect(h.store.getSeenSeq()).toBe(3);
            expect(h.store.basePoint()).toEqual({ seq: 3, openEpoch: epoch });
            return { success: true, action: 'test', message: 'Private dependency resolved' };
        }));
        await flush();
        expect(nextDependency).toBe('Acknowledged scene');
        expect(h.manager.getJob(key)?.status).toBe('completed');
        expect(() => controlAfter.projection()).toThrow();
        expect(h.emit).not.toHaveBeenCalled();
        expect(h.defaultRead).not.toHaveBeenCalled();
    });
    test('barrier preserves shared pending notices, seq, populated clip cache and derived publication; ordinary refresh still publishes later', async () => {
        const h = harness();
        const clips = { ok: true as const, data: { clips: [{ id: IDS.clipBass, notes: [{ start: 0, dur: 48000, pitch: 48, vel: 100 }] }] } };
        const deps = (h.store as unknown as {
            deps: {
                fetchClips: () => Promise<unknown>;
            };
        }).deps;
        deps.fetchClips = async () => clips;
        expect((await h.store.getClips([IDS.clipBass])).ok).toBe(true);
        const ordinary = deferred<{
            ok: true;
            data: unknown;
        }>();
        h.defaultRead.mockImplementation(() => ordinary.promise as never);
        h.store.handleEvent('intentApplied', { seq: 4, openEpoch: epoch, scope: [`track:${IDS.lead}:name`], actor: 'external' });
        await flush();
        const shared = h.store.getDocument();
        const pending = JSON.stringify((h.store as unknown as {
            pending: unknown[];
        }).pending);
        const seen = h.store.getSeenSeq();
        const cache = h.store.getClipCacheSize();
        const derived = jest.fn();
        h.emit.mockImplementation(() => { derived(); });
        const { runtime, apply } = await operation(h);
        expect(await apply()).toMatchObject({ ok: true });
        expect(runtime.projection().seq).toBe(4);
        expect(h.store.getDocument()).toBe(shared);
        expect(h.store.getSeenSeq()).toBe(seen);
        expect(h.store.getClipCacheSize()).toEqual(cache);
        expect(JSON.stringify((h.store as unknown as {
            pending: unknown[];
        }).pending)).toBe(pending);
        expect(derived).not.toHaveBeenCalled();
        ordinary.resolve({ ok: true, data: rawSnapshot(4) });
        await flush();
        expect(h.store.getDocument()?.seq).toBe(4);
        expect(h.emit).toHaveBeenCalledTimes(1);
        expect(derived).toHaveBeenCalledTimes(1); // Genuine ordinary path stays reactive; not claimed isolated.
        h.store.clear();
    });
    test('already-current shared view is detached, deeply readonly, and never freezes shared model objects', async () => {
        const h = harness();
        const { runtime, apply } = await operation(h);
        h.defaultRead.mockImplementation(async () => ({ ok: true, data: rawSnapshot(4) } as never));
        await h.store.resync();
        expect(await apply()).toMatchObject({ ok: true });
        const view = runtime.projection();
        const shared = h.store.getDocument()!;
        expect(h.methods()).not.toContain('project.snapshot');
        expect(view.document).not.toBe(shared);
        expect(Object.isFrozen(view.document.project.decks[0].scenes)).toBe(true);
        expect(Object.isFrozen(shared.project.decks[0].scenes)).toBe(false);
        expect(() => { (view.document.project as {
            name: string;
        }).name = 'tampered'; }).toThrow();
        expect(() => { (view.document.project.decks[0].scenes as unknown[]).pop(); }).toThrow();
        expect(runtime.projection().document.project.name).toBe('Song');
        expect(shared.project.name).toBe('Song');
        h.store.clear();
    });
    test('an older eligible shared snapshot and lower subsequent receipt cannot regress the private base', async () => {
        const h = harness();
        h.intercept(method => method === 'project.snapshot' ? Promise.resolve({ ok: true, data: rawSnapshot(6) }) : undefined);
        const { runtime, apply } = await operation(h);
        expect(await apply()).toMatchObject({ ok: true });
        expect(runtime.projection().seq).toBe(6);
        h.defaultRead.mockImplementation(async () => ({ ok: true, data: rawSnapshot(5) } as never));
        await h.store.resync();
        expect(await apply()).toMatchObject({ ok: true });
        expect(runtime.projection().seq).toBe(6);
        expect(h.calls.filter(call => call.method === 'project.snapshot')).toHaveLength(1);
        h.store.clear();
    });
    test.each(['epoch', 'project', 'behind', 'malformed'] as const)('%s reply leaves prior private view and shared store unchanged', async (kind) => {
        const h = harness();
        const raw = rawSnapshot(kind === 'behind' ? 3 : 4, kind === 'epoch' ? '0000000000000002' : epoch);
        if (kind === 'project')
            (raw as Record<string, unknown>).project = { ...(raw as Record<string, unknown>).project as object, id: id(999) };
        h.intercept(method => method === 'project.snapshot' ? Promise.resolve({ ok: true, data: kind === 'malformed' ? {} : raw }) : undefined);
        const { runtime, apply } = await operation(h);
        const before = runtime.projection();
        expect(await apply()).toMatchObject({ ok: false });
        expect(runtime.projection()).toBe(before);
        expect(h.store.getDocument()?.seq).toBe(3);
        expect(h.emit).not.toHaveBeenCalled();
    });
    test.each(['same-store', 'active-store', 'reopen', 'peer', 'cancel'] as const)('%s during the raw snapshot blocks private replacement and later control access', async (change) => {
        const h = harness();
        const read = deferred<CheckpointTransportResult>();
        h.intercept(method => method === 'project.snapshot' ? read.promise : undefined);
        let control!: CoreCheckpointJobControl;
        let prior: ReturnType<CoreCheckpointJobControl['projection']> | undefined;
        let subsequent = false;
        const key = jobId(h.start(async (c) => {
            control = c;
            prior = c.projection();
            await c.capture(captureArgs);
            await c.applyOwned(midi, { command: 'clip.editNotes', params: { clipId: IDS.clipBass, remove: [], add: [] } });
            c.projection();
            subsequent = true;
            return { success: true, action: 'test', message: 'must not happen' };
        }));
        await flush();
        expect(h.methods()).toContain('project.snapshot');
        if (change === 'same-store')
            h.store.reset(rawSnapshot(8), PROJECT_REF_ID);
        if (change === 'active-store') {
            const newer = makeStore();
            (activeCoreDocument as jest.Mock).mockReturnValue({ state: getCurrentCoreProject(), store: newer.store, doc: newer.store.getDocument() });
        }
        if (change === 'reopen')
            h.reopen();
        if (change === 'peer')
            h.replacePeer();
        if (change === 'cancel')
            h.manager.cancel(key);
        read.resolve({ ok: true, data: rawSnapshot(4) });
        await flush();
        expect(subsequent).toBe(false);
        expect(() => control.projection()).toThrow();
        expect(prior?.seq).toBe(3);
        expect(h.emit).not.toHaveBeenCalled();
        expect(h.write.seqs).toEqual([]);
    });
    test('unchanged/staged sequence records evidence without inventing a projection advance or reading', async () => {
        const h = harness();
        h.intercept((method, params) => {
            if (method !== 'intent.submit')
                return;
            const reply = h.native(method, params);
            if (reply.ok)
                (reply.data as CheckpointReply).receipt.value!.observedModelSeq = '3';
            return Promise.resolve(reply);
        });
        const { runtime, apply } = await operation(h);
        expect(await apply()).toMatchObject({ ok: true });
        expect(runtime.projection().seq).toBe(3);
        expect(h.methods()).not.toContain('project.snapshot');
        expect(h.store.getSeenSeq()).toBe(3);
        expect(h.emit).not.toHaveBeenCalled();
    });
    test('last-boundary cancellation after parse but before private assignment refuses dependent work', async () => {
        const h = harness();
        let cancelled = false;
        h.intercept(method => method === 'project.snapshot' ? Promise.resolve({ ok: true, data: rawSnapshot(4) }) : undefined);
        const runtime = captureCoreCheckpointRuntime();
        const op = runtime.createOperation('agent:boundary', () => { if (cancelled)
            throw new Error('cancelled'); }, () => { });
        await op.capture(captureArgs);
        const now = jest.spyOn(Date, 'now').mockImplementation(() => { cancelled = true; return 0; });
        expect(await op.applyOwned(midi, { command: 'clip.editNotes', params: { clipId: IDS.clipBass, remove: [], add: [] } })).toMatchObject({ ok: false });
        now.mockRestore();
        expect(runtime.projection().seq).toBe(3);
        expect(h.store.getDocument()?.seq).toBe(3);
        expect(h.emit).not.toHaveBeenCalled();
    });
});
