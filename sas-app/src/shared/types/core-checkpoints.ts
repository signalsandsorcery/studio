/** S-669 checkpoint API v1 mirror (native docs/checkpoints.md, e94723b9).
 * No feature advertisement: these declarations alone do not enable checkpoints or owned routes. */
export type CheckpointU64 = string;
export type CheckpointJson = null | boolean | number | string | CheckpointJson[] | {
    [key: string]: CheckpointJson;
};
export type CheckpointObject = {
    [key: string]: CheckpointJson;
};
export interface CheckpointRequest {
    logicalProjectId: string;
    firstOpenEpoch: string;
    requestId: string;
}
export interface CheckpointContext {
    logicalProjectId: string;
    openEpoch: string;
    admission: 'ready' | 'reopenRequired' | 'recoveryReadOnly' | 'busy';
}
export interface CheckpointHeads {
    coveredRevision: CheckpointU64;
    guardRevision: CheckpointU64;
    scopeDigest: string;
}
export interface CheckpointCommit {
    generation: CheckpointU64;
    modelSeq: CheckpointU64;
    catalogRevision: CheckpointU64;
}
export interface CheckpointOwner {
    kind: 'app' | 'operation' | 'imported';
    id: string;
}
export interface CheckpointAuth {
    operationId: string;
    capability: string;
}
export interface CheckpointOwnedEnvelope extends CheckpointAuth {
    logicalProjectId: string;
    firstOpenEpoch: string;
    stepId: string;
}
export interface CheckpointIssue {
    code: string;
    pointer: string;
    message: string;
}
export const CHECKPOINT_OWNED_ROUTES = [
    { method: 'intent.submit', command: 'clip.editNotes', variant: 'midiNotesV1' },
    { method: 'intent.submit', command: 'scene.insert', variant: 'emptySceneV1' },
    { method: 'intent.submit', command: 'track.insert', variant: 'emptyMidiTrackV1' },
    { method: 'intent.submit', command: 'scene.setLength', variant: 'sceneLengthV1' },
    { method: 'intent.submit', command: 'scene.setMeter', variant: 'sceneMeterV1' },
    { method: 'intent.submit', command: 'scene.setKey', variant: 'sceneKeyV1' },
    { method: 'intent.submit', command: 'scene.setChords', variant: 'sceneChordsV1' },
    { method: 'intent.submit', command: 'meta.patch', variant: 'musicalMetaV1' },
    { method: 'intent.submit', command: 'entity.setData', variant: 'entityTruthRefV1' },
    { method: 'intent.submit', command: 'intent.batch', variant: 'musicalBatchV1' },
    { method: 'data.put', command: null, variant: 'stagedDataV1' },
    { method: 'entity.putData', command: null, variant: 'entityTruthV1' },
    { method: 'pluginData.put', command: null, variant: 'arrangementPanelV1' },
    { method: 'plugin.setState', command: null, variant: 'externalInstrumentStateV1' },
    { method: 'plugin.load', command: null, variant: 'externalInstrumentLoadV1' },
    { method: 'plugin.remove', command: null, variant: 'externalInstrumentRemoveV1' },
] as const;
export type CheckpointOwnedRoute = typeof CHECKPOINT_OWNED_ROUTES[number];
export type CheckpointTarget = {
    kind: 'project';
} | {
    kind: 'scene' | 'track' | 'audioClip';
    id: string;
};
export type CheckpointOwnedResult = {
    clipId: string;
} | {
    sceneId: string;
} | {
    trackId: string;
    clipId: string;
} | {
    target: CheckpointTarget;
} | {
    members: Array<{
        index: number;
        command: string;
        entityIds: string[];
    }>;
} | {
    ref: string;
} | {
    target: CheckpointTarget;
    key: string;
    ref: string | null;
} | {
    pluginId: string;
    scopeId: string;
    key: string;
    sha: string | null;
} | {
    trackId: string;
    slotId: string;
    pluginIndex: number;
    stateRef: string;
} | {
    trackId: string;
    slotId: string;
    pluginIndex: number;
};
export interface CheckpointOwnedValue {
    operationId: string;
    stepId: string;
    route: CheckpointOwnedRoute;
    settled: boolean;
    effect: 'none' | 'applied' | 'unchanged' | 'staged' | 'partial' | 'unknown';
    observedModelSeq: CheckpointU64;
    heads: CheckpointHeads | null;
    /** Only committed successful steps require the complete per-route result. */
    result: CheckpointOwnedResult | Partial<CheckpointOwnedResult> | null;
}
export const CHECKPOINT_LIMITS = {
    captures: 64, captureBytes: 536870912, dataClosureBytes: 268435456, resourcePaths: 65536, edgeVisits: 1048576, closureDepth: 32,
    retainedBytes: 2147483648, recoveryBytes: 2147483648, pins: 1024, pinsPerCheckpoint: 16, admissionEntries: 8192,
    admissionBytes: 33554432, terminalRows: 8192, terminalBytes: 33554432, receiptBytes: 4096, catalogHeadBytes: 1048576,
    fenceRecords: 6097, fenceBytes: 16777216, listEntries: 50, listBytes: 262144, pruneEntries: 32, drainMs: 2000, prepareMs: 30000,
} as const;
export type CheckpointLimits = {
    [K in keyof typeof CHECKPOINT_LIMITS]: number;
};
export interface CheckpointSummary {
    checkpointId: string;
    name: string;
    notes: string;
    createdAt: string;
    expiresAt: string | null;
    scopeVersion: 1;
    captureDigest: string;
    pinCount: number;
    availability: 'complete' | 'recoveryHeld' | 'unsupported';
    origin: {
        logicalProjectId: string;
        checkpointId: string;
        captureDigest: string;
    } | null;
}
export interface CheckpointPin {
    pinId: string;
    checkpointId: string;
    owner: CheckpointOwner;
    createdAt: string;
    opaque: boolean;
    origin: {
        logicalProjectId: string;
        pinId: string;
        owner: CheckpointOwner;
    } | null;
}
export type CheckpointOperationState = 'CAPTURING' | 'ACTIVE' | 'SEALED_DRAINING' | 'SEALED' | 'RESTORE_PREPARING' | 'RESTORE_COMMITTING' | 'ROLLED_BACK' | 'FINALIZING' | 'COMPLETED' | 'SUSPENDED' | 'INVALIDATED';
export interface CheckpointOperation {
    operationId: string;
    checkpointId: string;
    firstOpenEpoch: string;
    state: CheckpointOperationState;
    foreignChanged: boolean;
    pendingTickets: number;
    settledHeads: CheckpointHeads | null;
    sealRequest: CheckpointRequest | null;
    pinId: string;
}
export type CheckpointLifecycleMethod = 'project.checkpoint.capture' | 'project.checkpoint.delete' | 'project.checkpoint.prune' | 'project.checkpoint.pin' | 'project.checkpoint.unpin' | 'project.operation.seal' | 'project.operation.complete' | 'project.checkpoint.restore';
export type CheckpointReceiptMethod = CheckpointLifecycleMethod | CheckpointOwnedRoute['method'];
export interface CheckpointReceipt {
    request: CheckpointRequest;
    method: CheckpointReceiptMethod | null;
    paramsDigest: string | null;
    state: 'pending' | 'committed' | 'refused' | 'unknown';
    durable: boolean;
    historical: boolean;
    commit: CheckpointCommit | null;
    value: CheckpointObject | null;
    error: {
        errorCode: string;
        details: CheckpointObject;
    } | null;
    reason: 'inFlight' | 'retained' | 'notRetained' | 'reopened' | 'recoveryUncertain' | 'replyNotKept' | null;
}
export interface CheckpointReply {
    apiVersion: 1;
    context: CheckpointContext;
    receipt: CheckpointReceipt;
    operationGrant?: CheckpointAuth & {
        firstOpenEpoch: string;
    };
}
export interface CheckpointInspect {
    apiVersion: 1;
    context: CheckpointContext;
    scopeVersion: 1;
    requiredFormatStep: 15;
    writable: boolean;
    eligible: boolean;
    reasons: CheckpointIssue[];
    heads: CheckpointHeads | null;
    catalogRevision: CheckpointU64;
    supportedOwnedRoutes: CheckpointOwnedRoute[];
    limits: CheckpointLimits;
}
export interface CheckpointGet {
    apiVersion: 1;
    context: CheckpointContext;
    catalogRevision: CheckpointU64;
    checkpoint: CheckpointSummary;
    pins: CheckpointPin[];
    resources: {
        count: number;
        bytes: CheckpointU64;
    };
    restorable: boolean;
    reasons: CheckpointIssue[];
}
export interface CheckpointList {
    apiVersion: 1;
    context: CheckpointContext;
    catalogRevision: CheckpointU64;
    entries: CheckpointSummary[];
    nextCursor: string | null;
    recoveryHold: boolean;
}
export interface CheckpointOperationStatus {
    apiVersion: 1;
    context: CheckpointContext;
    operation: CheckpointOperation;
}
export interface CheckpointMutationArgs {
    'project.checkpoint.capture': {
        name: string;
        notes?: string;
        scopeVersion: 1;
        expectedHeads: CheckpointHeads;
        ttlSeconds: number | null;
        beginOperation: boolean;
    };
    'project.checkpoint.delete': {
        checkpointId: string;
        ifCatalogRevision: CheckpointU64;
        confirm: true;
    };
    'project.checkpoint.prune': {
        checkpointIds: string[];
        ifCatalogRevision: CheckpointU64;
        expiredOnly: true;
        confirm: true;
    };
    'project.checkpoint.pin': {
        checkpointId: string;
        owner: CheckpointOwner;
        ifCatalogRevision: CheckpointU64;
    };
    'project.checkpoint.unpin': {
        pinId: string;
        owner: CheckpointOwner;
        ifCatalogRevision: CheckpointU64;
        confirm: true;
    };
    'project.operation.seal': {
        operation: CheckpointAuth;
    };
    'project.operation.complete': {
        operation: CheckpointAuth;
        sealRequest: CheckpointRequest;
        expectedHeads: CheckpointHeads;
    };
    'project.checkpoint.restore': {
        checkpointId: string;
        scopeVersion: 1;
        expectedHeads: CheckpointHeads;
    } & ({
        mode: 'explicitUser';
        confirm: true;
    } | {
        mode: 'automatic';
        operation: CheckpointAuth;
        sealRequest: CheckpointRequest;
    });
}
export const CHECKPOINT_ERROR_CODES = [
    'CHECKPOINT_IDENTITY_MISMATCH', 'CHECKPOINT_REOPEN_REQUIRED', 'CHECKPOINT_REQUEST_REUSED', 'CHECKPOINT_CAPACITY',
    'CHECKPOINT_HEAD_CONFLICT', 'CHECKPOINT_CATALOG_CONFLICT', 'CHECKPOINT_SCOPE_UNSUPPORTED', 'CHECKPOINT_TOO_LARGE',
    'CHECKPOINT_RESOURCE_UNAVAILABLE', 'CHECKPOINT_DEPENDENCY_CONFLICT', 'CHECKPOINT_PINNED', 'CHECKPOINT_NOT_FOUND',
    'CHECKPOINT_NAME_CONFLICT', 'CHECKPOINT_NOT_EXPIRED', 'CHECKPOINT_RECOVERY_HOLD', 'CHECKPOINT_CURSOR_STALE',
    'CHECKPOINT_OPERATION_SEALED', 'CHECKPOINT_OPERATION_FOREIGN', 'CHECKPOINT_OPERATION_UNSETTLED', 'CHECKPOINT_OPERATION_AUTH',
    'CHECKPOINT_OPERATION_ROUTE_UNSUPPORTED',
] as const;
