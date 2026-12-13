/** Opt-in original-session adapter. Never acquires/starts an engine or uses the default store reader. */
import { randomUUID } from 'crypto';
import type { CheckpointTransportResult } from './core-checkpoint-client';
import { parseCoreSnapshot, type CoreDocument } from './core-document';
import { peekSharedEngine } from '../../audio-engine/engine-client';
import { activeCoreDocument } from './core-document-runtime';
import { getCurrentCoreProject } from './core-project-state';
import { captureCoreOperationGuard, currentCoreOperationGuard, runInCoreOperationGuard } from './core-operation-guard';
import { noteCoreCheckpointWrite } from './core-write-context';
import { createCoreCheckpointOperation, type CheckpointOperationSnapshot } from './core-checkpoint-operation';
type DeepReadonly<T> = T extends object ? {
    readonly [K in keyof T]: DeepReadonly<T[K]>;
} : T;
/** Internal read port only. This never implies activeCoreDocument or its reactive consumers were refreshed. */
export interface CoreCheckpointProjection {
    readonly document: DeepReadonly<CoreDocument>;
    readonly projectId: string;
    readonly logicalProjectId: string;
    readonly openEpoch: string;
    readonly seq: number;
}
function detachedDocument(document: CoreDocument): DeepReadonly<CoreDocument> {
    const copy: CoreDocument = structuredClone(document);
    const freeze = (value: unknown): void => {
        if (value === null || typeof value !== 'object')
            return;
        for (const child of Object.values(value))
            freeze(child);
        Object.freeze(value);
    };
    freeze(copy);
    return copy;
}
export function captureCoreCheckpointRuntime() {
    const originalSession = captureCoreOperationGuard('Original checkpoint project was closed or reopened.');
    originalSession();
    const project = getCurrentCoreProject();
    const active = activeCoreDocument();
    const engine = peekSharedEngine();
    if (!project || !active || !engine || !engine.isConnected() || !project.uuid || !project.openEpoch) {
        throw new Error('A connected original core project and document are required for checkpoints.');
    }
    const context = Object.freeze({ logicalProjectId: project.uuid, firstOpenEpoch: project.openEpoch });
    const store = active.store;
    const peer = engine.captureCoreCheckpointPeerLease();
    const identity = store.captureCheckpointIdentity(context.logicalProjectId, context.firstOpenEpoch);
    const assertSession = (): void => {
        originalSession();
        const current = getCurrentCoreProject();
        if (current?.uuid !== context.logicalProjectId || current.openEpoch !== context.firstOpenEpoch ||
            peekSharedEngine() !== engine || activeCoreDocument()?.store !== store) {
            throw new Error('Original checkpoint runtime was replaced.');
        }
        peer.assertCurrent();
        identity.assertCurrent();
    };
    assertSession();
    let privateView: CoreCheckpointProjection = Object.freeze({
        document: detachedDocument(active.doc),
        projectId: project.id,
        logicalProjectId: context.logicalProjectId,
        openEpoch: context.firstOpenEpoch,
        seq: active.doc.seq,
    });
    const projection = (): CoreCheckpointProjection => {
        assertSession();
        return privateView;
    };
    const callOnce = (method: string, params: Readonly<Record<string, unknown>>, check: () => void): Promise<CheckpointTransportResult> => runInCoreOperationGuard(check, async (): Promise<CheckpointTransportResult> => {
        check();
        const reply = await engine.coreCheckpointCall(method, { ...params }, peer);
        // Do not check the guard here: the strict client records a received original acknowledgement first.
        return reply.ok
            ? { ok: true, data: reply.data }
            : { ok: false, error: reply.error, errorCode: reply.errorCode, details: reply.details };
    });
    return Object.freeze({
        assertSession,
        projection,
        createOperation(actor: string, assertMusic: () => void, onEvidence: (snapshot: Readonly<CheckpointOperationSnapshot>) => void) {
            assertSession();
            return createCoreCheckpointOperation({
                context, actor, assertSession, assertMusic, onEvidence,
                scope: { run: runInCoreOperationGuard, current: currentCoreOperationGuard },
                transport: callOnce,
                nextRequestId: randomUUID,
                scheduler: { setTimeout: (work, ms) => setTimeout(work, ms), clearTimeout: token => clearTimeout(token as ReturnType<typeof setTimeout>) },
                deadlineMs: 60000,
                pollMs: 25,
                awaitProjection: async (seq, check) => {
                    const guard = (): void => { check(); assertSession(); };
                    guard();
                    if (!Number.isSafeInteger(seq) || seq < 0)
                        throw new Error('Invalid checkpoint projection sequence.');
                    if (privateView.seq < seq) {
                        let next = store.getDocument();
                        if (!next || next.project.id !== context.logicalProjectId || next.openEpoch !== context.firstOpenEpoch || next.seq < seq) {
                            const reply = await callOnce('project.snapshot', {}, check);
                            guard();
                            if (!reply.ok)
                                throw new Error('Original checkpoint snapshot is unavailable.');
                            const parsed = parseCoreSnapshot(reply.data, Date.now());
                            if (!parsed.ok)
                                throw new Error('Checkpoint snapshot has an invalid shape.');
                            next = parsed.value;
                        }
                        guard();
                        if (next.project.id !== context.logicalProjectId || next.openEpoch !== context.firstOpenEpoch || next.seq < seq) {
                            throw new Error('Checkpoint snapshot does not prove the original projection.');
                        }
                        // No shared adopt/noteReply/seenSeq/clip invalidation or reactive publication here.
                        // Keep the highest private sequence even if another eligible reader finished later.
                        if (next.seq > privateView.seq) {
                            const document = detachedDocument(next);
                            guard();
                            privateView = Object.freeze({ ...privateView, document, seq: next.seq });
                        }
                    }
                    guard();
                    noteCoreCheckpointWrite(seq, check);
                },
            });
        },
    });
}
