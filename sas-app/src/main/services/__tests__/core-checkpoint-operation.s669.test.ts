/** @jest-environment node */
import { AsyncLocalStorage } from 'async_hooks';
import { createCoreCheckpointOperation, type CheckpointOperationOptions } from '../core-checkpoint-operation';
import { CHECKPOINT_LIMITS, CHECKPOINT_OWNED_ROUTES, type CheckpointReply } from '../../../shared/types/core-checkpoints';
import type { CheckpointTransportResult } from '../core-checkpoint-client';
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const epoch = '0000000000000001', hash = 'a'.repeat(64), secret = 'b'.repeat(64);
const context = {
    logicalProjectId: id(1), openEpoch: epoch, admission: 'ready'
};
const heads = {
    coveredRevision: '1', guardRevision: '1', scopeDigest: hash
};
const midi = CHECKPOINT_OWNED_ROUTES[0];
const captureArgs = {
    name: 'before', scopeVersion: 1 as const, expectedHeads: heads, ttlSeconds: null
};
const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const flush = async () => {
    for (let i = 0; i < 40; i++)
        await Promise.resolve();
};
function deferred<T>() {
    let resolve!: (v: T) => void;
    const promise = new Promise<T>(r => {
        resolve = r;
    });
    return {
        promise, resolve
    };
}
function harness() {
    const scope = new AsyncLocalStorage<() => void>();
    let session = true, serial = 100, state = 'ACTIVE', foreign = false, catalog = '1';
    const rows = new Map<string, CheckpointReply>();
    const calls: Array<{
        method: string;
        params: Record<string, unknown>;
        check: () => void;
    }> = [];
    const evidence: unknown[] = [];
    const projection = jest.fn(async () => {
    });
    let intercept: ((method: string, params: Record<string, unknown>, check: () => void) => Promise<CheckpointTransportResult> | undefined) | undefined;
    const pin = {
        pinId: id(4), checkpointId: id(3), owner: {
            kind: 'operation', id: 'native-owner-not-operation-id'
        }, createdAt: '2026-11-15T00:00:00Z', opaque: false, origin: null
    };
    const native = (method: string, params: Record<string, unknown>): CheckpointTransportResult => {
        if (method === 'project.checkpoint.inspect')
            return {
                ok: true, data: {
                    apiVersion: 1, context, scopeVersion: 1, requiredFormatStep: 15, writable: true, eligible: true, reasons: [], heads, catalogRevision: catalog, supportedOwnedRoutes: CHECKPOINT_OWNED_ROUTES, limits: CHECKPOINT_LIMITS
                }
            };
        if (method === 'project.operation.status')
            return {
                ok: true, data: {
                    apiVersion: 1, context, operation: {
                        operationId: id(5), checkpointId: id(3), firstOpenEpoch: epoch, state, foreignChanged: foreign, pendingTickets: 0, settledHeads: heads, sealRequest: null, pinId: id(4)
                    }
                }
            };
        if (method === 'project.checkpoint.get')
            return {
                ok: true, data: {
                    apiVersion: 1, context, catalogRevision: catalog, checkpoint: {
                        checkpointId: id(3), name: 'before', notes: '', createdAt: pin.createdAt, expiresAt: null, scopeVersion: 1, captureDigest: hash, pinCount: 1, availability: 'complete', origin: null
                    }, pins: [pin], resources: {
                        count: 0, bytes: '0'
                    }, restorable: true, reasons: []
                }
            };
        const request = (params.request ?? {
            logicalProjectId: id(1), firstOpenEpoch: epoch, requestId: (params.checkpointOperation as Record<string, unknown>).stepId
        }) as CheckpointReply['receipt']['request'];
        if (method === 'project.checkpoint.status') {
            const saved = rows.get(request.requestId);
            if (saved) {
                const r = copy(saved);
                delete r.operationGrant;
                return {
                    ok: true, data: r
                };
            }
            return {
                ok: true, data: {
                    apiVersion: 1, context, receipt: {
                        request, method: null, paramsDigest: null, state: 'unknown', durable: false, historical: false, commit: null, value: null, error: null, reason: 'notRetained'
                    }
                }
            };
        }
        const prior = rows.get(request.requestId);
        if (prior)
            return {
                ok: true, data: copy(prior)
            };
        let value: Record<string, unknown> = {};
        switch (method) {
            case 'project.checkpoint.capture':
                value = {
                    checkpointId: id(3), captureDigest: hash, heads, pinId: id(4), operationId: id(5)
                };
                break;
            case 'project.operation.seal':
                state = 'SEALED';
                value = {
                    operationId: id(5), state, heads, foreignChanged: foreign, pendingTickets: 0
                };
                break;
            case 'project.operation.complete':
                state = 'COMPLETED';
                value = {
                    operationId: id(5), state, heads, foreignChanged: foreign
                };
                break;
            case 'project.checkpoint.restore':
                state = 'ROLLED_BACK';
                value = {
                    checkpointId: id(3), heads, musicalChanged: true, historyBarrier: true, operationId: id(5)
                };
                break;
            case 'project.checkpoint.unpin':
                value = {
                    pinId: id(4), released: true
                };
                break;
            case 'intent.submit':
                value = {
                    operationId: id(5), stepId: request.requestId, route: midi, settled: true, effect: 'applied', observedModelSeq: '4', heads, result: {
                        clipId: id(7)
                    }
                };
                break;
            default: throw new Error(`Unexpected synthetic method ${method}`);
        }
        const r: CheckpointReply = {
            apiVersion: 1, context: context as CheckpointReply['context'], receipt: {
                request, method: method as CheckpointReply['receipt']['method'], paramsDigest: hash, state: 'committed', durable: method !== 'intent.submit', historical: false, commit: method === 'intent.submit' ? null : {
                    generation: '1', modelSeq: '4', catalogRevision: catalog
                }, value: value as never, error: null, reason: 'retained'
            }, ...(method === 'project.checkpoint.capture' ? {
                operationGrant: {
                    operationId: id(5), capability: secret, firstOpenEpoch: epoch
                }
            } : {})
        };
        rows.set(request.requestId, copy(r));
        return {
            ok: true, data: r
        };
    };
    const options: CheckpointOperationOptions = {
        context: {
            logicalProjectId: id(1), firstOpenEpoch: epoch
        }, actor: 'agent:test', assertSession: () => {
            if (!session)
                throw new Error('reopened');
        }, assertMusic: () => {
        }, scope: {
            run: (guard, work) => scope.run(guard, work), current: () => scope.getStore()
        }, transport: async (method, params, check) => {
            check();
            calls.push({
                method, params: copy(params), check
            });
            return intercept?.(method, params as Record<string, unknown>, check) ?? native(method, params as Record<string, unknown>);
        }, nextRequestId: () => id(serial++), scheduler: {
            setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: token => clearTimeout(token as ReturnType<typeof setTimeout>)
        }, deadlineMs: 50, pollMs: 5, awaitProjection: projection, onEvidence: s => evidence.push(s)
    };
    const op = createCoreCheckpointOperation(options);
    return {
        op, calls, rows, evidence, projection, native, pin, options, setIntercept: (fn: typeof intercept) => {
            intercept = fn;
        }, reopen: () => {
            session = false;
        }, setForeign: () => {
            foreign = true;
        }, bumpCatalog: () => {
            catalog = '2';
        }, methods: () => calls.map(c => c.method)
    };
}
beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());
describe('S669 injected lifecycle supervisor', () => {
    test('capture, settled owned step, projection, durable complete and exact native owner unpin', async () => {
        const h = harness();
        const capture = await h.op.capture(captureArgs);
        expect(capture.ok).toBe(true);
        expect(JSON.stringify(capture)).not.toContain(secret);
        expect(await h.op.applyOwned(midi, {
            command: 'clip.editNotes', params: {
                clipId: id(7), remove: [], add: []
            }
        })).toMatchObject({
            ok: true
        });
        expect(h.projection).toHaveBeenCalledWith(4, expect.any(Function));
        const result = await h.op.finish('success');
        expect(result).toMatchObject({
            outcome: 'completed', durable: true, retainedPin: 'released', cancelled: false
        });
        expect(h.calls.find(c => c.method === 'project.checkpoint.unpin')?.params.owner).toEqual(h.pin.owner);
        expect(JSON.stringify(h.evidence)).not.toContain(secret);
    });
    test('cancel before capture creates nothing, disposal settles finish and permanently revokes admission', async () => {
        const h = harness();
        h.op.cancel();
        await h.op.finish('cancelled');
        expect(await h.op.capture(captureArgs)).toMatchObject({
            ok: false
        });
        expect(h.calls).toEqual([]);
        h.op.dispose();
        expect((await h.op.finish('success')).lifecycleClosed).toBe(true);
        expect(await h.op.applyOwned(midi, {})).toMatchObject({
            ok: false
        });
    });
    test('cancel while seal is pending chooses restore, never complete', async () => {
        const h = harness();
        await h.op.capture(captureArgs);
        const gate = deferred<CheckpointTransportResult>();
        let p: Record<string, unknown> | undefined;
        h.setIntercept((method, params) => {
            if (method === 'project.operation.seal') {
                p = params;
                return gate.promise;
            }
        });
        const finishing = h.op.finish('success');
        await flush();
        h.op.cancel();
        gate.resolve(h.native('project.operation.seal', p!));
        expect(await finishing).toMatchObject({
            outcome: 'rolled_back', durable: true, cancelled: true
        });
        expect(h.methods()).not.toContain('project.operation.complete');
    });
    test('cancel after complete dispatch with lost reply reconciles that handle and never restores', async () => {
        const h = harness();
        await h.op.capture(captureArgs);
        h.setIntercept((method, params) => {
            if (method === 'project.operation.complete') {
                const native = h.native(method, params);
                h.op.cancel();
                expect(native.ok).toBe(true);
                return Promise.resolve({
                    ok: false, error: 'lost'
                });
            }
        });
        const finishing = h.op.finish('success');
        await flush();
        await jest.advanceTimersByTimeAsync(5);
        const result = await finishing;
        expect(result).toMatchObject({
            outcome: 'completed', cancelled: true, durable: true
        });
        expect(h.methods()).not.toContain('project.checkpoint.restore');
        const complete = h.calls.find(c => c.method === 'project.operation.complete')!;
        expect(h.calls.filter(c => c.method === 'project.checkpoint.status').some(c => JSON.stringify(c.params.request) === JSON.stringify(complete.params.request))).toBe(true);
    });
    test('never-resolving music transport cannot block lifecycle; deadline preserves unresolved gate and pin', async () => {
        const h = harness();
        await h.op.capture(captureArgs);
        const gate = deferred<CheckpointTransportResult>();
        let original: Record<string, unknown> | undefined;
        h.setIntercept((method, params) => {
            if (method === 'intent.submit') {
                original = params;
                return gate.promise;
            }
            if (method === 'project.operation.seal')
                return new Promise(() => {
                });
        });
        const music = h.op.applyOwned(midi, {
            command: 'clip.editNotes', params: {
                clipId: id(7), remove: [], add: []
            }
        });
        await flush();
        h.op.cancel();
        const finishing = h.op.finish('cancelled');
        await flush();
        expect(h.methods()).toContain('project.operation.seal');
        await jest.advanceTimersByTimeAsync(50);
        const result = await finishing;
        expect(result).toMatchObject({
            outcome: 'unknown', cancelled: true, retainedPin: 'known'
        });
        expect(result.inFlight).not.toBeNull();
        const count = h.calls.length;
        h.op.cancel();
        h.op.dispose();
        gate.resolve(h.native('intent.submit', original!));
        await music;
        await flush();
        expect(h.calls).toHaveLength(count);
        expect(h.op.snapshot().receipts.some(r => r.method === 'intent.submit' && r.state === 'committed')).toBe(true);
    });
    test('unknown in-flight capture uses status first and a miss never first-executes capture again', async () => {
        const h = harness();
        const gate = deferred<CheckpointTransportResult>();
        h.setIntercept(method => method === 'project.checkpoint.capture' ? gate.promise : undefined);
        const capture = h.op.capture(captureArgs);
        await flush();
        h.op.cancel();
        const result = await h.op.finish('cancelled');
        expect(result).toMatchObject({
            outcome: 'unknown', retainedPin: 'possible'
        });
        expect(h.methods().filter(x => x === 'project.checkpoint.capture')).toHaveLength(1);
        expect(h.methods()).toContain('project.checkpoint.status');
        h.op.dispose();
        gate.resolve({
            ok: false, error: 'lost'
        });
        await capture;
    });
    test('received capture grant survives cancellation before music continuation and permits seal/restore', async () => {
        const h = harness();
        h.setIntercept((method, params) => {
            if (method === 'project.checkpoint.capture') {
                const result = h.native(method, params);
                h.op.cancel();
                return Promise.resolve(result);
            }
        });
        expect(await h.op.capture(captureArgs)).toMatchObject({
            ok: false
        });
        const result = await h.op.finish('cancelled');
        expect(result).toMatchObject({
            outcome: 'rolled_back', retainedPin: 'released'
        });
        expect(h.methods()).not.toContain('intent.submit');
    });
    test('project reopen blocks queued original dispatch and all cleanup without losing received evidence', async () => {
        const h = harness();
        await h.op.capture(captureArgs);
        h.setIntercept((method, params) => {
            if (method === 'intent.submit') {
                const result = h.native(method, params);
                h.reopen();
                return Promise.resolve(result);
            }
        });
        expect(await h.op.applyOwned(midi, {
            command: 'clip.editNotes', params: {
                clipId: id(7), remove: [], add: []
            }
        })).toMatchObject({
            ok: false
        });
        await h.op.finish('failed');
        expect(h.methods()).not.toContain('project.operation.seal');
        expect(h.projection).not.toHaveBeenCalled();
        expect(h.op.snapshot().receipts.some(r => r.method === 'intent.submit')).toBe(true);
        expect(() => h.calls[0].check()).toThrow();
    });
    test('foreign change latch retains checkpoint and refuses automatic rollback', async () => {
        const h = harness();
        await h.op.capture(captureArgs);
        h.setForeign();
        expect(await h.op.finish('failed')).toMatchObject({
            rollback: 'blocked_foreign', retainedPin: 'known', durable: false
        });
        expect(h.methods()).not.toContain('project.checkpoint.restore');
    });
    test('imported or opaque pin cannot be unpinned even after durable completion', async () => {
        const h = harness();
        await h.op.capture(captureArgs);
        h.pin.opaque = true;
        const result = await h.op.finish('success');
        expect(result).toMatchObject({
            outcome: 'completed', durable: true, retainedPin: 'known'
        });
        expect(h.methods()).not.toContain('project.checkpoint.unpin');
    });
    test('definite catalog conflict rereads and prepares a new unpin identity, never patches an old handle', async () => {
        const h = harness();
        await h.op.capture(captureArgs);
        let once = true;
        h.setIntercept(method => {
            if (method === 'project.checkpoint.unpin' && once) {
                once = false;
                h.bumpCatalog();
                return Promise.resolve({
                    ok: false, errorCode: 'CHECKPOINT_CATALOG_CONFLICT', details: {
                        admitted: false, retrySameEnvelope: false
                    }
                });
            }
        });
        expect(await h.op.finish('success')).toMatchObject({
            retainedPin: 'released'
        });
        const unpins = h.calls.filter(c => c.method === 'project.checkpoint.unpin');
        expect(unpins.map(c => c.params.ifCatalogRevision)).toEqual(['1', '2']);
        expect(unpins[0].params.request).not.toEqual(unpins[1].params.request);
    });
    test('dispatched complete refusal remains retained and never switches to restore after cancellation', async () => {
        const h = harness();
        await h.op.capture(captureArgs);
        h.setIntercept(method => {
            if (method === 'project.operation.complete') {
                h.op.cancel();
                return Promise.resolve({
                    ok: false, errorCode: 'ENGINE_BUSY', details: {
                        admitted: false, retrySameEnvelope: true
                    }
                });
            }
        });
        expect(await h.op.finish('success')).toMatchObject({
            outcome: 'unknown', cancelled: true
        });
        expect(h.methods()).not.toContain('project.checkpoint.restore');
    });
    test('lost capture reply recovers only the exact ACTIVE committed capture identity, then restores', async () => {
        const h = harness();
        let once = true;
        h.setIntercept((method, params) => {
            if (method === 'project.checkpoint.capture' && once) {
                once = false;
                h.native(method, params);
                return Promise.resolve({
                    ok: false, error: 'lost grant'
                });
            }
        });
        expect(await h.op.capture(captureArgs)).toMatchObject({
            ok: false
        });
        const result = await h.op.finish('failed');
        expect(result).toMatchObject({
            outcome: 'rolled_back', retainedPin: 'released'
        });
        const captures = h.calls.filter(c => c.method === 'project.checkpoint.capture');
        expect(captures).toHaveLength(2);
        expect(captures[1].params).toEqual(captures[0].params);
        const replayIndex = h.calls.indexOf(captures[1]);
        expect(h.methods().slice(0, replayIndex)).toContain('project.checkpoint.status');
        expect(h.methods().slice(0, replayIndex)).toContain('project.operation.status');
    });
    test('cancellation immediately before complete dispatch chooses restore and shares the finish promise', async () => {
        const h = harness();
        await h.op.capture(captureArgs);
        const next = h.options.nextRequestId;
        let terminal = false;
        h.options.nextRequestId = () => {
            const request = next();
            if (h.op.snapshot().stage === 'completing' && !terminal) {
                terminal = true;
                h.op.cancel();
            }
            return request;
        };
        const first = h.op.finish('success');
        expect(h.op.finish('success')).toBe(first);
        expect(await first).toMatchObject({
            outcome: 'rolled_back', cancelled: true
        });
        expect(h.methods()).not.toContain('project.operation.complete');
    });
    test('ambiguous unpin reconciles its same envelope and never prepares a new catalog identity', async () => {
        const h = harness();
        await h.op.capture(captureArgs);
        let once = true;
        h.setIntercept((method, params) => {
            if (method === 'project.checkpoint.unpin' && once) {
                once = false;
                h.native(method, params);
                return Promise.resolve({
                    ok: false, error: 'lost unpin'
                });
            }
        });
        const finish = h.op.finish('success');
        await flush();
        await jest.advanceTimersByTimeAsync(5);
        expect(await finish).toMatchObject({
            outcome: 'completed', retainedPin: 'released'
        });
        const unpins = h.calls.filter(c => c.method === 'project.checkpoint.unpin');
        expect(unpins).toHaveLength(1);
        expect(h.calls.filter(c => c.method === 'project.checkpoint.status').some(c => JSON.stringify(c.params.request) === JSON.stringify(unpins[0].params.request))).toBe(true);
    });
    test('durable complete survives an unpin deadline; queued cleanup guard is revoked', async () => {
        const h = harness();
        await h.op.capture(captureArgs);
        const pending = deferred<CheckpointTransportResult>();
        let unpin: Record<string, unknown> | undefined;
        h.setIntercept((method, params) => {
            if (method === 'project.checkpoint.unpin') {
                unpin = params;
                return pending.promise;
            }
        });
        const finish = h.op.finish('success');
        await flush();
        await jest.advanceTimersByTimeAsync(50);
        expect(await finish).toMatchObject({
            outcome: 'completed', durable: true, retainedPin: 'known'
        });
        const last = h.calls.find(c => c.method === 'project.checkpoint.unpin')!;
        expect(() => last.check()).toThrow();
        const count = h.calls.length;
        pending.resolve(h.native('project.checkpoint.unpin', unpin!));
        await flush();
        expect(h.calls).toHaveLength(count);
        expect(h.op.snapshot().retainedPin).toBe('known');
        expect(h.op.snapshot().receipts.some(r => r.method === 'project.checkpoint.unpin' && r.state === 'committed')).toBe(true);
    });
    test('a second owned step cannot pass the in-flight gate before projection finishes', async () => {
        const h = harness();
        await h.op.capture(captureArgs);
        const projection = deferred<void>();
        h.projection.mockImplementation(() => projection.promise);
        const first = h.op.applyOwned(midi, {
            command: 'clip.editNotes', params: {
                clipId: id(7), remove: [], add: []
            }
        });
        await flush();
        expect(await h.op.applyOwned(midi, {
            command: 'clip.editNotes', params: {
                clipId: id(7), remove: [], add: []
            }
        })).toMatchObject({
            ok: false
        });
        expect(h.methods().filter(m => m === 'intent.submit')).toHaveLength(1);
        projection.resolve();
        expect(await first).toMatchObject({
            ok: true
        });
        expect(await h.op.finish('success')).toMatchObject({
            outcome: 'completed'
        });
    });
    test('capture input and original heads cannot change during asynchronous inspection', async () => {
        const h = harness();
        const gate = deferred<CheckpointTransportResult>();
        h.setIntercept(method => method === 'project.checkpoint.inspect' ? gate.promise : undefined);
        const args = {
            ...captureArgs, name: 'original', expectedHeads: {
                ...heads
            }
        };
        const capture = h.op.capture(args);
        args.name = 'changed';
        args.expectedHeads.coveredRevision = '9';
        gate.resolve(h.native('project.checkpoint.inspect', {}));
        expect(await capture).toMatchObject({
            ok: true
        });
        expect(h.calls.find(c => c.method === 'project.checkpoint.capture')?.params).toMatchObject({
            name: 'original', expectedHeads: heads
        });
        h.op.dispose();
    });
    test('synchronous evidence-sink cancellation before transport handoff never sends complete', async () => {
        const h = harness();
        await h.op.capture(captureArgs);
        let once = true;
        h.options.onEvidence = s => {
            if (once && s.stage === 'completing') {
                once = false;
                h.op.cancel();
            }
        };
        expect(await h.op.finish('success')).toMatchObject({
            outcome: 'rolled_back', cancelled: true
        });
        expect(h.methods()).not.toContain('project.operation.complete');
    });
    test('late original capture acknowledgement cannot regress released pin evidence', async () => {
        const h = harness();
        const delayed = deferred<CheckpointTransportResult>();
        let original: CheckpointTransportResult | undefined;
        let first = true;
        h.setIntercept((method, params) => {
            if (method === 'project.checkpoint.capture' && first) {
                first = false;
                original = h.native(method, params);
                return delayed.promise;
            }
        });
        const capture = h.op.capture(captureArgs);
        await flush();
        h.op.cancel();
        expect(await h.op.finish('cancelled')).toMatchObject({
            outcome: 'rolled_back', retainedPin: 'released'
        });
        const count = h.calls.length;
        delayed.resolve(original!);
        await capture;
        await flush();
        expect(h.op.snapshot().retainedPin).toBe('released');
        expect(h.calls).toHaveLength(count);
    });
    test('music capacity refuses before consuming the reserved lifecycle identities', async () => {
        const h = harness();
        h.options.onEvidence = () => {
        };
        await h.op.capture(captureArgs);
        for (let i = 0; i < 250; i++)
            expect(await h.op.applyOwned(midi, {
                command: 'clip.editNotes', params: {
                    clipId: id(7), remove: [], add: []
                }
            })).toMatchObject({
                ok: true
            });
        expect(await h.op.applyOwned(midi, {
            command: 'clip.editNotes', params: {
                clipId: id(7), remove: [], add: []
            }
        })).toMatchObject({
            ok: false
        });
        expect(await h.op.finish('failed')).toMatchObject({
            outcome: 'rolled_back', retainedPin: 'released'
        });
        expect(h.methods().filter(m => m === 'intent.submit')).toHaveLength(250);
        expect(h.op.snapshot().requests.length).toBeLessThanOrEqual(256);
    });
    test('all reserved credits cover unsent-complete cancellation and a catalog-conflict unpin retry', async () => {
        const h = harness();
        h.options.onEvidence = () => {
        };
        await h.op.capture(captureArgs);
        for (let i = 0; i < 250; i++)
            expect(await h.op.applyOwned(midi, {
                command: 'clip.editNotes', params: {
                    clipId: id(7), remove: [], add: []
                }
            })).toMatchObject({
                ok: true
            });
        const next = h.options.nextRequestId;
        let cancel = true;
        h.options.nextRequestId = () => {
            const n = next();
            if (cancel && h.op.snapshot().stage === 'completing') {
                cancel = false;
                h.op.cancel();
            }
            return n;
        };
        let conflict = true;
        h.setIntercept(method => {
            if (method === 'project.checkpoint.unpin' && conflict) {
                conflict = false;
                h.bumpCatalog();
                return Promise.resolve({
                    ok: false, errorCode: 'CHECKPOINT_CATALOG_CONFLICT', details: {
                        admitted: false, retrySameEnvelope: false
                    }
                });
            }
        });
        expect(await h.op.finish('success')).toMatchObject({
            outcome: 'rolled_back', retainedPin: 'released'
        });
        expect(h.op.snapshot().requests).toHaveLength(256);
        expect(h.methods()).not.toContain('project.operation.complete');
    });
    test.each(['pending', 'conflicting_terminal'] as const)('late %s capture reply cannot replace terminal history after cleanup', async (kind) => {
        const h = harness();
        const delayed = deferred<CheckpointTransportResult>();
        let original: CheckpointTransportResult | undefined;
        let first = true;
        h.setIntercept((method, params) => {
            if (method === 'project.checkpoint.capture' && first) {
                first = false;
                original = h.native(method, params);
                return delayed.promise;
            }
        });
        const capture = h.op.capture(captureArgs);
        await flush();
        h.op.cancel();
        expect(await h.op.finish('cancelled')).toMatchObject({
            outcome: 'rolled_back', retainedPin: 'released'
        });
        if (!original?.ok)
            throw new Error('Missing fixture');
        const late = copy(original.data) as CheckpointReply;
        if (kind === 'pending') {
            delete late.operationGrant;
            late.receipt.state = 'pending';
            late.receipt.durable = false;
            late.receipt.commit = null;
            late.receipt.reason = 'inFlight';
        }
        else
            late.receipt.value!.checkpointId = id(99);
        const count = h.calls.length;
        delayed.resolve({
            ok: true, data: late
        });
        await capture;
        await flush();
        const saved = h.op.snapshot().receipts.find(r => r.method === 'project.checkpoint.capture')!;
        expect(saved).toMatchObject({
            state: 'committed', durable: true, value: {
                checkpointId: id(3)
            }
        });
        expect(h.op.snapshot()).toMatchObject({
            checkpointId: id(3), retainedPin: 'released'
        });
        expect(h.calls).toHaveLength(count);
        if (kind === 'conflicting_terminal')
            expect(h.op.snapshot().diagnostic).toContain('Conflicting terminal');
    });
});
