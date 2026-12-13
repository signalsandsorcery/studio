/** Injected S-669 supervisor. No engine singleton, project/store access, job runner, filesystem or public route. */
import { makeCoreCheckpointClient, checkpointModelSeqAsNumber, type CheckpointClientResult, type CheckpointEvidence, type CheckpointTransportResult, type PreparedCheckpointCall } from './core-checkpoint-client';
import type { CheckpointAuth, CheckpointHeads, CheckpointMutationArgs, CheckpointOwnedRoute, CheckpointReply, CheckpointRequest } from '../../shared/types/core-checkpoints';
type Guard = () => void;
type Params = Record<string, unknown>;
type Reason = 'success' | 'failed' | 'cancelled';
export interface CheckpointOperationSnapshot {
    stage: 'preparing' | 'capturing' | 'applying' | 'sealing' | 'completing' | 'restoring' | 'cleanup' | 'settled';
    outcome: 'not_started' | 'completed' | 'rolled_back' | 'refused' | 'unknown';
    cancelled: boolean;
    durable: boolean;
    checkpointId?: string;
    operationId?: string;
    pinId?: string;
    retainedPin: 'none' | 'possible' | 'known' | 'released';
    rollback: 'not_needed' | 'completed' | 'blocked_foreign' | 'unknown';
    lifecycleClosed: boolean;
    inFlight: CheckpointRequest | null;
    requests: CheckpointRequest[];
    receipts: Readonly<CheckpointEvidence>[];
    diagnostic?: string;
}
export interface CheckpointOperationOptions {
    context: {
        logicalProjectId: string;
        firstOpenEpoch: string;
    };
    actor: string;
    assertSession: Guard;
    assertMusic: Guard;
    /** Adapter uses the existing generic operation guard; no second global guard or cleanup bypass. */
    scope: {
        run<T>(guard: Guard, work: () => T): T;
        current(): Guard | undefined;
    };
    transport(method: string, params: Readonly<Params>, check: Guard): Promise<CheckpointTransportResult>;
    nextRequestId(): string;
    scheduler: {
        setTimeout(work: () => void, ms: number): unknown;
        clearTimeout(token: unknown): void;
    };
    deadlineMs: number;
    pollMs: number;
    awaitProjection(seq: number, check: Guard): Promise<void>;
    onEvidence?(snapshot: Readonly<CheckpointOperationSnapshot>): void;
}
export interface CheckpointOperationResult {
    ok: boolean;
    reply?: CheckpointReply;
    error?: string;
}
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
function freeze<T>(v: T): T {
    if (v && typeof v === 'object') {
        Object.values(v).forEach(freeze);
        Object.freeze(v);
    }
    return v;
}
function sameEvidence(a: unknown, b: unknown): boolean {
    if (Array.isArray(a) && Array.isArray(b))
        return a.length === b.length && a.every((v, i) => sameEvidence(v, b[i]));
    if (a && b && typeof a === 'object' && typeof b === 'object') {
        const left = a as Record<string, unknown>;
        const right = b as Record<string, unknown>;
        return Object.keys(left).length === Object.keys(right).length && Object.keys(left).every(k => Object.prototype.hasOwnProperty.call(right, k) && sameEvidence(left[k], right[k]));
    }
    return a === b;
}
function terminalFacts(e: Readonly<CheckpointEvidence>) {
    return {
        request: e.request, method: e.method, paramsDigest: e.paramsDigest, state: e.state, durable: e.durable, commit: e.commit, value: e.value, errorCode: e.errorCode
    };
}
const routeKey = (r: CheckpointOwnedRoute) => `${r.method}/${r.command}/${r.variant}`;
const equalHeads = (a: CheckpointHeads, b: CheckpointHeads) => a.coveredRevision === b.coveredRevision && a.guardRevision === b.guardRevision && a.scopeDigest === b.scopeDigest;
/** One original operation. The public surface never exposes the client, capability, or a privileged callback. */
export function createCoreCheckpointOperation(options: CheckpointOperationOptions) {
    if (!Number.isSafeInteger(options.deadlineMs) || options.deadlineMs < 1 || options.deadlineMs > 120000 || !Number.isSafeInteger(options.pollMs) || options.pollMs < 1 || options.pollMs > options.deadlineMs)
        throw new Error('Invalid checkpoint settlement budget.');
    const original = freeze(clone(options.context));
    const actor = options.actor;
    const deadlineMs = options.deadlineMs;
    const pollMs = options.pollMs;
    let stage: CheckpointOperationSnapshot['stage'] = 'preparing';
    let outcome: CheckpointOperationSnapshot['outcome'] = 'not_started';
    let rollback: CheckpointOperationSnapshot['rollback'] = 'not_needed';
    let retainedPin: CheckpointOperationSnapshot['retainedPin'] = 'none';
    let cancelled = false;
    let musicClosed = false;
    let lifecycleClosed = false;
    let disposed = false;
    let durable = false;
    let checkpointId: string | undefined;
    let operationId: string | undefined;
    let pinId: string | undefined;
    let grant: CheckpointAuth | undefined;
    let diagnostic: string | undefined;
    let captureStarted = false;
    let captureRefused = false;
    let completeDispatched = false;
    let evidenceConflict = false;
    let captureHandle: PreparedCheckpointCall | undefined;
    let sealHandle: PreparedCheckpointCall | undefined;
    let terminalHandle: PreparedCheckpointCall | undefined;
    let inFlight: PreparedCheckpointCall | undefined;
    let reason: Reason = 'success';
    let finishPromise: Promise<Readonly<CheckpointOperationSnapshot>> | undefined;
    let resolveFinish: ((value: Readonly<CheckpointOperationSnapshot>) => void) | undefined;
    let deadline: unknown;
    const waits = new Map<unknown, () => void>();
    const receipts = new Map<string, Readonly<CheckpointEvidence>>();
    const identities: CheckpointRequest[] = [];
    const routes = new Set<string>();
    const session = (): void => {
        options.assertSession();
        if (evidenceConflict)
            throw new Error('Conflicting terminal checkpoint evidence.');
    };
    const music = (): void => {
        session();
        if (disposed || musicClosed || cancelled)
            throw new Error('Checkpoint music admission is closed.');
        options.assertMusic();
    };
    const lifecycle = (): void => {
        session();
        if (disposed || lifecycleClosed)
            throw new Error('Checkpoint lifecycle admission is closed.');
    };
    const snapshot = (): Readonly<CheckpointOperationSnapshot> => freeze(clone({
        stage, outcome, cancelled, durable, ...(checkpointId ? {
            checkpointId
        } : {}), ...(operationId ? {
            operationId
        } : {}), ...(pinId ? {
            pinId
        } : {}), retainedPin, rollback, lifecycleClosed, inFlight: inFlight?.request ?? null, requests: identities, receipts: [...receipts.values()], ...(diagnostic ? {
            diagnostic
        } : {})
    }));
    const publish = (): void => {
        try {
            options.onEvidence?.(snapshot());
        }
        catch { /* Sink failure cannot authorize music or restart cleanup. */
        }
    };
    const received = (item: Readonly<CheckpointEvidence>): void => {
        // Only requests minted by this supervisor enter its bounded history. No payload or grant is retained here.
        if (!identities.some(i => i.requestId === item.request.requestId))
            return;
        const previous = receipts.get(item.request.requestId);
        if (previous && (previous.state === 'committed' || previous.state === 'refused')) {
            if ((item.state === 'committed' || item.state === 'refused') && !sameEvidence(terminalFacts(previous), terminalFacts(item))) {
                evidenceConflict = true;
                diagnostic = 'Conflicting terminal checkpoint evidence; original receipt retained and admission stopped.';
                publish();
            }
            return;
        }
        receipts.set(item.request.requestId, item);
        if (item.method === 'project.checkpoint.capture' && item.state === 'committed' && item.value) {
            checkpointId = item.value.checkpointId as string;
            operationId = item.value.operationId as string;
            pinId = item.value.pinId as string;
            if (pinId && retainedPin !== 'released')
                retainedPin = 'known';
        }
        publish();
    };
    const client = makeCoreCheckpointClient({
        context: original, assertCurrent: session, onEvidence: received, transport: (method, params) => {
            const check = options.scope.current();
            if (!check)
                throw new Error('Checkpoint dispatch has no captured guard.');
            check();
            if (method === 'project.operation.complete') {
                // No external callback or await lies between this decision and the transport handoff.
                if (cancelled || reason !== 'success')
                    throw new Error('Complete cancelled before dispatch.');
                completeDispatched = true;
            }
            return options.transport(method, params, check);
        }
    });
    const scoped = <T>(guard: Guard, work: () => T): T => options.scope.run(guard, () => {
        guard();
        return work();
    });
    const requestId = (): string => {
        if (identities.length >= 256)
            throw new Error('Checkpoint request evidence capacity reached.');
        return options.nextRequestId();
    };
    const remember = (handle: PreparedCheckpointCall): PreparedCheckpointCall => {
        identities.push({
            ...handle.request
        });
        return handle;
    };
    const prepare = <M extends keyof CheckpointMutationArgs>(method: M, args: CheckpointMutationArgs[M]): PreparedCheckpointCall => remember(client.prepare(method, args, requestId(), actor));
    const stopTimers = (): void => {
        if (deadline !== undefined)
            options.scheduler.clearTimeout(deadline);
        deadline = undefined;
        for (const [token, resolve] of waits) {
            options.scheduler.clearTimeout(token);
            resolve();
        }
        waits.clear();
    };
    const settle = (): void => {
        lifecycleClosed = true;
        musicClosed = true;
        stopTimers();
        stage = 'settled';
        if (outcome === 'not_started' && captureHandle)
            outcome = 'unknown';
        const resolve = resolveFinish;
        resolveFinish = undefined;
        const value = snapshot();
        publish();
        resolve?.(value);
    };
    const pause = (): Promise<void> => new Promise(resolve => {
        lifecycle();
        const token = options.scheduler.setTimeout(() => {
            waits.delete(token);
            resolve();
        }, pollMs);
        waits.set(token, resolve);
    });
    const isTerminal = (r: CheckpointReply): boolean => r.receipt.state === 'committed' || r.receipt.state === 'refused';
    const originalReceipt = (r: CheckpointReply): boolean => !r.receipt.historical && r.context.openEpoch === original.firstOpenEpoch;
    const committed = (r: CheckpointReply, method: string, needsDurable = true): boolean => originalReceipt(r) && r.receipt.method === method && r.receipt.state === 'committed' && (!needsDurable || r.receipt.durable);
    const status = async (handle: PreparedCheckpointCall): Promise<CheckpointClientResult<CheckpointReply>> => scoped(lifecycle, () => client.reconcile(handle));
    async function reconcile(handle: PreparedCheckpointCall, initial?: CheckpointClientResult<CheckpointReply>): Promise<CheckpointClientResult<CheckpointReply>> {
        let result = initial;
        for (;;) {
            lifecycle();
            if (!result)
                result = await status(handle);
            lifecycle();
            if (result.ok) {
                if (isTerminal(result.data) || !originalReceipt(result.data) || result.data.receipt.reason === 'notRetained')
                    return result;
            }
            else if (result.kind === 'refused' || result.kind === 'cancelled' || result.kind === 'invalid')
                return result;
            await pause();
            lifecycle();
            result = undefined;
        }
    }
    async function dispatchLifecycle(handle: PreparedCheckpointCall): Promise<CheckpointClientResult<CheckpointReply>> {
        lifecycle();
        const result = await scoped(lifecycle, () => client.dispatch(handle));
        lifecycle();
        return reconcile(handle, result);
    }
    function adoptGrant(reply: CheckpointReply): boolean {
        if (!committed(reply, 'project.checkpoint.capture') || !reply.operationGrant || reply.operationGrant.firstOpenEpoch !== original.firstOpenEpoch)
            return false;
        const value = reply.receipt.value!;
        if (reply.operationGrant.operationId !== value.operationId || !value.pinId)
            return false;
        session();
        grant = {
            operationId: reply.operationGrant.operationId, capability: reply.operationGrant.capability
        };
        return true;
    }
    async function recoverCapture(): Promise<boolean> {
        if (grant)
            return true;
        if (!captureHandle || captureRefused)
            return false;
        // A read miss never first-executes capture. The exact capture replay is permitted only after ACTIVE proof.
        const known = await reconcile(captureHandle);
        lifecycle();
        if (!known.ok || !committed(known.data, 'project.checkpoint.capture'))
            return false;
        const op = known.data.receipt.value?.operationId;
        if (typeof op !== 'string')
            return false;
        const active = await scoped(lifecycle, () => client.operationStatus(op));
        lifecycle();
        if (!active.ok || active.data.operation.state !== 'ACTIVE' || active.data.operation.firstOpenEpoch !== original.firstOpenEpoch || active.data.operation.checkpointId !== checkpointId || active.data.operation.pinId !== pinId)
            return false;
        const replay = await scoped(lifecycle, () => client.dispatch(captureHandle!));
        lifecycle();
        return replay.ok && adoptGrant(replay.data);
    }
    async function releasePin(): Promise<void> {
        if (!operationId || !checkpointId || !pinId)
            return;
        stage = 'cleanup';
        publish();
        const terminal = await scoped(lifecycle, () => client.operationStatus(operationId!));
        lifecycle();
        if (!terminal.ok || terminal.data.operation.firstOpenEpoch !== original.firstOpenEpoch || terminal.data.operation.checkpointId !== checkpointId || terminal.data.operation.pinId !== pinId || !['COMPLETED', 'ROLLED_BACK'].includes(terminal.data.operation.state)) {
            diagnostic = 'Terminal operation pin ownership is unconfirmed.';
            return;
        }
        for (let attempt = 0; attempt < 2; attempt++) {
            const catalog = await scoped(lifecycle, () => client.get(checkpointId!));
            lifecycle();
            if (!catalog.ok) {
                diagnostic = 'Checkpoint pin catalog is unavailable.';
                return;
            }
            const pin = catalog.data.pins.find(p => p.pinId === pinId && p.checkpointId === checkpointId);
            if (!pin || pin.owner.kind !== 'operation' || pin.opaque || pin.origin !== null) {
                diagnostic = 'Exact ordinary operation pin owner is unavailable.';
                return;
            }
            const handle = prepare('project.checkpoint.unpin', {
                pinId, owner: pin.owner, ifCatalogRevision: catalog.data.catalogRevision, confirm: true
            });
            const result = await dispatchLifecycle(handle);
            lifecycle();
            if (result.ok && committed(result.data, 'project.checkpoint.unpin')) {
                retainedPin = 'released';
                return;
            }
            const conflict = (!result.ok && result.kind === 'refused' && result.errorCode === 'CHECKPOINT_CATALOG_CONFLICT') || (result.ok && result.data.receipt.state === 'refused' && result.data.receipt.error?.errorCode === 'CHECKPOINT_CATALOG_CONFLICT');
            if (!conflict) {
                diagnostic = 'Unpin is unresolved or refused; preserve its original request identity.';
                return;
            }
        }
        diagnostic = 'Unpin catalog changed repeatedly; pin retained.';
    }
    async function drive(): Promise<void> {
        lifecycle();
        if (!captureHandle) {
            outcome = 'not_started';
            return;
        }
        if (!await recoverCapture()) {
            lifecycle();
            outcome = captureRefused ? 'refused' : 'unknown';
            diagnostic = 'Capture authority is unresolved; no music or fresh capture is admitted.';
            return;
        }
        lifecycle();
        stage = 'sealing';
        publish();
        sealHandle = prepare('project.operation.seal', {
            operation: grant!
        });
        const sealed = await dispatchLifecycle(sealHandle);
        lifecycle();
        if (!sealed.ok || !committed(sealed.data, 'project.operation.seal')) {
            outcome = 'unknown';
            diagnostic = 'Seal is unresolved or refused.';
            return;
        }
        const value = sealed.data.receipt.value!;
        const sealedHeads = value.heads as unknown as CheckpointHeads;
        // A successful seal is native proof that outstanding tickets settled; it does not fabricate their step results.
        if (inFlight) {
            const observed = await status(inFlight);
            lifecycle();
            if (observed.ok && isTerminal(observed.data) && originalReceipt(observed.data))
                inFlight = undefined;
        }
        if (reason === 'success' && !cancelled) {
            stage = 'completing';
            terminalHandle = prepare('project.operation.complete', {
                operation: grant!, sealRequest: {
                    ...sealHandle.request
                }, expectedHeads: sealedHeads
            });
            lifecycle(); // Cancellation before this dispatch latch still selects the failure branch below.
            if (reason === 'success' && !cancelled) {
                publish();
                const handle = terminalHandle;
                const initial = await scoped(lifecycle, () => client.dispatch(handle));
                lifecycle();
                if (completeDispatched) {
                    const completed = await reconcile(handle, initial);
                    lifecycle();
                    if (!completed.ok || !committed(completed.data, 'project.operation.complete')) {
                        outcome = 'unknown';
                        diagnostic = 'Dispatched complete is unresolved/refused; never race an automatic restore.';
                        return;
                    }
                    outcome = 'completed';
                    durable = true;
                    await releasePin();
                    return;
                }
                // Cancellation won before handoff. No status/replay may first-execute the unsent complete.
            }
        }
        if (completeDispatched) {
            outcome = 'unknown';
            return;
        }
        if (value.foreignChanged === true) {
            outcome = 'unknown';
            rollback = 'blocked_foreign';
            diagnostic = 'Foreign changes block automatic restore; checkpoint and edits retained.';
            return;
        }
        stage = 'restoring';
        rollback = 'unknown';
        terminalHandle = prepare('project.checkpoint.restore', {
            checkpointId: checkpointId!, scopeVersion: 1, expectedHeads: sealedHeads, mode: 'automatic', operation: grant!, sealRequest: {
                ...sealHandle.request
            }
        });
        publish();
        const restored = await dispatchLifecycle(terminalHandle);
        lifecycle();
        if (!restored.ok || !committed(restored.data, 'project.checkpoint.restore')) {
            outcome = 'unknown';
            diagnostic = 'Automatic restore is unresolved/refused; no inverse cleanup.';
            return;
        }
        outcome = 'rolled_back';
        rollback = 'completed';
        durable = true;
        await releasePin();
    }
    function finish(next: Reason): Promise<Readonly<CheckpointOperationSnapshot>> {
        if (next === 'cancelled') {
            cancelled = true;
            reason = 'cancelled';
        }
        else if (next === 'failed' && reason === 'success')
            reason = 'failed';
        musicClosed = true;
        if (finishPromise)
            return finishPromise;
        if (next === 'success' && inFlight) {
            reason = 'failed';
            diagnostic = 'Completion requested before the owned step settled.';
        }
        finishPromise = new Promise(resolve => {
            resolveFinish = resolve;
        });
        if (disposed || lifecycleClosed) {
            settle();
            return finishPromise;
        }
        deadline = options.scheduler.setTimeout(() => {
            diagnostic = 'Checkpoint settlement deadline exhausted; unresolved identities and pin risk retained.';
            settle();
        }, deadlineMs);
        void drive().catch(() => {
            diagnostic = 'Original checkpoint lifecycle is unavailable; retained evidence only.';
        }).finally(() => {
            if (!lifecycleClosed)
                settle();
        });
        return finishPromise;
    }
    function cancel(): void {
        cancelled = true;
        reason = 'cancelled';
        musicClosed = true;
        void finish('cancelled');
    }
    async function capture(args: Omit<CheckpointMutationArgs['project.checkpoint.capture'], 'beginOperation'>): Promise<CheckpointOperationResult> {
        if (captureStarted)
            return {
                ok: false, error: 'Checkpoint capture was already admitted.'
            };
        captureStarted = true;
        const preparedInput = freeze(clone(args));
        try {
            music();
            const inspection = await scoped(music, () => client.inspect());
            music();
            if (!inspection.ok || !inspection.data.writable || !inspection.data.eligible || !inspection.data.heads || !equalHeads(preparedInput.expectedHeads, inspection.data.heads)) {
                musicClosed = true;
                outcome = 'refused';
                diagnostic = 'Checkpoint preparation heads or eligibility changed.';
                return {
                    ok: false, error: diagnostic
                };
            }
            for (const route of inspection.data.supportedOwnedRoutes)
                routes.add(routeKey(route));
            captureHandle = prepare('project.checkpoint.capture', {
                ...preparedInput, beginOperation: true
            });
            stage = 'capturing';
            retainedPin = 'possible';
            publish();
            const result = await scoped(music, () => client.dispatch(captureHandle!));
            // Retain the private original-session grant before a job cancellation check can discard it.
            if (result.ok)
                adoptGrant(result.data);
            else if (result.kind === 'refused' && result.admitted === false) {
                captureRefused = true;
                retainedPin = 'none';
            }
            music();
            if (!result.ok || !committed(result.data, 'project.checkpoint.capture') || !grant || !equalHeads(preparedInput.expectedHeads, result.data.receipt.value!.heads as unknown as CheckpointHeads)) {
                if (result.ok && result.data.receipt.state === 'refused') {
                    captureRefused = true;
                    retainedPin = 'none';
                }
                musicClosed = true;
                void finish('failed');
                return {
                    ok: false, error: 'Capture did not establish current owned authority.'
                };
            }
            stage = 'applying';
            publish();
            const publicReply = clone(result.data);
            delete publicReply.operationGrant;
            return {
                ok: true, reply: freeze(publicReply)
            };
        }
        catch {
            musicClosed = true;
            void finish(cancelled ? 'cancelled' : 'failed');
            return {
                ok: false, error: 'Original checkpoint capture was interrupted.'
            };
        }
    }
    async function applyOwned(route: CheckpointOwnedRoute, params: Params): Promise<CheckpointOperationResult> {
        try {
            music();
            if (!grant || !routes.has(routeKey(route)))
                return {
                    ok: false, error: 'Owned route is not prepared/advertised.'
                };
            if (inFlight)
                return {
                    ok: false, error: 'Another owned mutation is still in flight.'
                };
            // Reserve seal + terminal + an unsent complete/restore transition + two catalog-CAS unpins.
            // Cleanup must remain possible when the bounded music/evidence budget is exhausted.
            if (identities.length >= 256 - 5) {
                musicClosed = true;
                diagnostic = 'Checkpoint music identity capacity reached; lifecycle credits are reserved.';
                void finish('failed');
                return {
                    ok: false, error: diagnostic
                };
            }
            const handle = remember(client.prepareOwned(route, params, grant, requestId()));
            inFlight = handle;
            publish();
            const result = await scoped(music, () => client.dispatch(handle));
            music();
            if (!result.ok || !committed(result.data, route.method, false) || result.data.receipt.value?.settled !== true) {
                musicClosed = true;
                void finish('failed');
                return {
                    ok: false, error: 'Owned mutation is unresolved or refused.'
                };
            }
            const seq = checkpointModelSeqAsNumber(result.data.receipt.value.observedModelSeq as string);
            await scoped(music, () => options.awaitProjection(seq, music));
            music();
            inFlight = undefined;
            publish();
            return {
                ok: true, reply: result.data
            };
        }
        catch {
            musicClosed = true;
            void finish(cancelled ? 'cancelled' : 'failed');
            return {
                ok: false, error: 'Original owned mutation was interrupted.'
            };
        }
    }
    function dispose(): void {
        disposed = true;
        musicClosed = true;
        lifecycleClosed = true;
        if (!finishPromise)
            finishPromise = new Promise(resolve => {
                resolveFinish = resolve;
            });
        settle();
        grant = undefined;
    }
    return {
        capture, applyOwned, finish, cancel, snapshot, dispose
    };
}
