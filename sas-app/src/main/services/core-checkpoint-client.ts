/** Transport-injected S-669 foundation. No runtime engine, project, DB, filesystem, retry timer or feature switch. */
import { CHECKPOINT_OWNED_ROUTES, CHECKPOINT_LIMITS, CHECKPOINT_ERROR_CODES, type CheckpointObject, type CheckpointRequest, type CheckpointReceipt, type CheckpointReply, type CheckpointInspect, type CheckpointGet, type CheckpointList, type CheckpointOperationStatus, type CheckpointLifecycleMethod, type CheckpointMutationArgs, type CheckpointOwnedRoute, type CheckpointAuth, type CheckpointPin, } from '../../shared/types/core-checkpoints';
type Obj = Record<string, unknown>;
type Check = (v: unknown, path: string) => void;
export class CheckpointProtocolError extends Error {
}
const reject = (path: string): never => { throw new CheckpointProtocolError(`Invalid checkpoint contract at ${path}`); };
const isObject = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const obj = (v: unknown, p = '$'): Obj => isObject(v) ? v : reject(p);
const own = (o: object, key: string): boolean => Object.prototype.hasOwnProperty.call(o, key);
const utf8 = (s: string): number => Buffer.byteLength(s, 'utf8');
const str = (min = 0, max = 4096): Check => (v, p) => {
    if (typeof v !== 'string' || utf8(v) < min || utf8(v) > max)
        reject(p);
};
const pattern = (re: RegExp, max: number): Check => (v, p) => {
    str(1, max)(v, p);
    if (!re.test(v as string))
        reject(p);
};
const uuid = pattern(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, 36);
const epoch = pattern(/^[0-9a-f]{16}$/, 16);
const sha = pattern(/^[0-9a-f]{64}$/, 64);
const cap = sha;
const bool: Check = (v, p) => {
    if (typeof v !== 'boolean')
        reject(p);
};
const literal = (value: unknown): Check => (v, p) => {
    if (v !== value)
        reject(p);
};
const one = (...values: unknown[]): Check => (v, p) => {
    if (!values.includes(v))
        reject(p);
};
const count = (max = Number.MAX_SAFE_INTEGER, min = 0): Check => (v, p) => {
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > max)
        reject(p);
};
const u64: Check = (v, p) => {
    pattern(/^(0|[1-9][0-9]*)$/, 20)(v, p);
    if (BigInt(v as string) > 18446744073709551615n)
        reject(p);
};
const nullable = (check: Check): Check => (v, p) => {
    if (v !== null)
        check(v, p);
};
function shape(required: Record<string, Check>, optional: Record<string, Check> = {}): Check {
    return (v, p) => {
        const o = obj(v, p);
        for (const key of Object.keys(o))
            if (!own(required, key) && !own(optional, key))
                reject(`${p}.${key}`);
        for (const [key, check] of Object.entries(required)) {
            if (!Object.prototype.hasOwnProperty.call(o, key))
                reject(`${p}.${key}`);
            check(o[key], `${p}.${key}`);
        }
        for (const [key, check] of Object.entries(optional))
            if (Object.prototype.hasOwnProperty.call(o, key))
                check(o[key], `${p}.${key}`);
    };
}
const array = (check: Check, max: number, min = 0): Check => (v, p) => {
    if (!Array.isArray(v) || v.length < min || v.length > max)
        reject(p);
    (v as unknown[]).forEach((x, i) => check(x, `${p}[${i}]`));
};
function json(v: unknown, maxBytes: number, path = '$'): void {
    let nodes = 0;
    const visiting = new Set<object>();
    const walk = (x: unknown, depth: number): void => {
        if (++nodes > 1048576 || depth > 32)
            reject(path);
        if (x === null || typeof x === 'boolean' || typeof x === 'string')
            return;
        if (typeof x === 'number') {
            if (!Number.isFinite(x))
                reject(path);
            return;
        }
        if ((!Array.isArray(x) && !isObject(x)) || visiting.has(x as object))
            reject(path);
        visiting.add(x as object);
        const descriptors = Object.getOwnPropertyDescriptors(x);
        if (Object.getOwnPropertySymbols(x).length)
            reject(path);
        if (Array.isArray(x) && Object.keys(x).length !== x.length)
            reject(path);
        for (const [key, d] of Object.entries(descriptors)) {
            if (Array.isArray(x) && key === 'length')
                continue;
            if (!own(d, 'value') || d.enumerable !== true)
                reject(path);
            walk(d.value, depth + 1);
        }
        visiting.delete(x as object);
    };
    walk(v, 0);
    if (utf8(JSON.stringify(v)) > maxBytes)
        reject(path);
}
const objectJson: Check = (v, p) => { obj(v, p); json(v, 4096, p); };
const date: Check = (v, p) => {
    pattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/, 64)(v, p);
    if (!Number.isFinite(Date.parse(v as string)))
        reject(p);
};
const request = shape({ logicalProjectId: uuid, firstOpenEpoch: epoch, requestId: uuid });
const context = shape({ logicalProjectId: uuid, openEpoch: epoch, admission: one('ready', 'reopenRequired', 'recoveryReadOnly', 'busy') });
const heads = shape({ coveredRevision: u64, guardRevision: u64, scopeDigest: sha });
const commit = shape({ generation: u64, modelSeq: u64, catalogRevision: u64 });
const owner = shape({ kind: one('app', 'operation', 'imported'), id: str(1, 128) });
const auth = shape({ operationId: uuid, capability: cap });
const target: Check = (v, p) => { const o = obj(v, p); (o.kind === 'project' ? shape({ kind: literal('project') }) : shape({ kind: one('scene', 'track', 'audioClip'), id: uuid }))(v, p); };
const sideName = (max: number): Check => (v, p) => {
    str(1, max)(v, p);
    if (Array.from(v as string).some(c => c.charCodeAt(0) <= 31 || (c.charCodeAt(0) >= 127 && c.charCodeAt(0) <= 159)))
        reject(p);
};
const dataRef = pattern(/^data\/[0-9a-f]{64}\.json$/, 74);
const stateRef = pattern(/^plugin-state\/[0-9a-f]{64}\.[a-z0-9]{1,16}$/, 94);
const pin = shape({ pinId: uuid, checkpointId: uuid, owner, createdAt: date, opaque: bool, origin: nullable(shape({ logicalProjectId: uuid, pinId: uuid, owner })) });
const checkpoint = shape({ checkpointId: uuid, name: str(1, 128), notes: str(0, 2048), createdAt: date, expiresAt: nullable(date), scopeVersion: literal(1), captureDigest: sha, pinCount: count(16), availability: one('complete', 'recoveryHeld', 'unsupported'), origin: nullable(shape({ logicalProjectId: uuid, checkpointId: uuid, captureDigest: sha })) });
const issues: Check = (v, p) => { array(shape({ code: str(1), pointer: str(), message: str() }), 32)(v, p); json(v, 16384, p); };
const operation = shape({ operationId: uuid, checkpointId: uuid, firstOpenEpoch: epoch, state: one('CAPTURING', 'ACTIVE', 'SEALED_DRAINING', 'SEALED', 'RESTORE_PREPARING', 'RESTORE_COMMITTING', 'ROLLED_BACK', 'FINALIZING', 'COMPLETED', 'SUSPENDED', 'INVALIDATED'), foreignChanged: bool, pendingTickets: count(), settledHeads: nullable(heads), sealRequest: nullable(request), pinId: uuid });
const route: Check = (v, p) => {
    shape({ method: str(), command: nullable(str()), variant: str() })(v, p);
    if (!CHECKPOINT_OWNED_ROUTES.some(r => same(r, v)))
        reject(p);
};
function same(a: unknown, b: unknown): boolean {
    if (Array.isArray(a) && Array.isArray(b))
        return a.length === b.length && a.every((v, i) => same(v, b[i]));
    if (isObject(a) && isObject(b))
        return Object.keys(a).length === Object.keys(b).length && Object.keys(a).every(k => Object.prototype.hasOwnProperty.call(b, k) && same(a[k], b[k]));
    return a === b;
}
function freeze<T>(v: T): T {
    if (v && typeof v === 'object') {
        Object.values(v).forEach(freeze);
        Object.freeze(v);
    }
    return v;
}
const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const lifecycleValues: Record<CheckpointLifecycleMethod, Check> = {
    'project.checkpoint.capture': shape({ checkpointId: uuid, captureDigest: sha, heads, pinId: nullable(uuid), operationId: nullable(uuid) }),
    'project.checkpoint.delete': shape({ checkpointId: uuid, removed: literal(true) }),
    'project.checkpoint.prune': shape({ removed: array(uuid, 32, 1) }),
    'project.checkpoint.pin': shape({ pin }),
    'project.checkpoint.unpin': shape({ pinId: uuid, released: literal(true) }),
    'project.operation.seal': shape({ operationId: uuid, state: literal('SEALED'), heads, foreignChanged: bool, pendingTickets: literal(0) }),
    'project.operation.complete': shape({ operationId: uuid, state: literal('COMPLETED'), heads, foreignChanged: bool }),
    'project.checkpoint.restore': shape({ checkpointId: uuid, heads, musicalChanged: bool, historyBarrier: literal(true), operationId: nullable(uuid) }),
};
const lifecycleArgs: Record<CheckpointLifecycleMethod, Check> = {
    'project.checkpoint.capture': shape({ name: str(1, 128), scopeVersion: literal(1), expectedHeads: heads, ttlSeconds: nullable(count(2592000, 3600)), beginOperation: bool }, { notes: str(0, 2048) }),
    'project.checkpoint.delete': shape({ checkpointId: uuid, ifCatalogRevision: u64, confirm: literal(true) }),
    'project.checkpoint.prune': shape({ checkpointIds: array(uuid, 32, 1), ifCatalogRevision: u64, expiredOnly: literal(true), confirm: literal(true) }),
    'project.checkpoint.pin': shape({ checkpointId: uuid, owner, ifCatalogRevision: u64 }),
    'project.checkpoint.unpin': shape({ pinId: uuid, owner, ifCatalogRevision: u64, confirm: literal(true) }),
    'project.operation.seal': shape({ operation: auth }),
    'project.operation.complete': shape({ operation: auth, sealRequest: request, expectedHeads: heads }),
    'project.checkpoint.restore': (v, p) => { const o = obj(v, p); shape({ checkpointId: uuid, scopeVersion: literal(1), expectedHeads: heads, ...(o.mode === 'automatic' ? { mode: literal('automatic'), operation: auth, sealRequest: request } : { mode: literal('explicitUser'), confirm: literal(true) }) })(v, p); },
};
function ownedResultChecks(r: CheckpointOwnedRoute): Record<string, Check> {
    switch (r.variant) {
        case 'midiNotesV1': return { clipId: uuid };
        case 'emptySceneV1':
        case 'sceneLengthV1':
        case 'sceneMeterV1':
        case 'sceneKeyV1':
        case 'sceneChordsV1': return { sceneId: uuid };
        case 'emptyMidiTrackV1': return { trackId: uuid, clipId: uuid };
        case 'musicalMetaV1': return { target };
        case 'musicalBatchV1': return { members: array(shape({ index: count(7), command: str(1, 128), entityIds: array(uuid, 2) }), 8, 1) };
        case 'stagedDataV1': return { ref: dataRef };
        case 'entityTruthRefV1':
        case 'entityTruthV1': return { target, key: str(1, 4096), ref: nullable(dataRef) };
        case 'arrangementPanelV1': return { pluginId: sideName(121), scopeId: sideName(128), key: sideName(256), sha: nullable(sha) };
        case 'externalInstrumentStateV1': return { trackId: uuid, slotId: uuid, pluginIndex: count(31), stateRef };
        case 'externalInstrumentLoadV1':
        case 'externalInstrumentRemoveV1': return { trackId: uuid, slotId: uuid, pluginIndex: count(31) };
    }
}
function ownedValue(v: unknown, p: string, state: CheckpointReceipt['state']): void {
    shape({ operationId: uuid, stepId: uuid, route, settled: bool, effect: one('none', 'applied', 'unchanged', 'staged', 'partial', 'unknown'), observedModelSeq: u64, heads: nullable(heads), result: nullable(objectJson) })(v, p);
    const o = obj(v, p);
    const success = state === 'committed';
    if (success && (o.settled !== true || o.heads === null || o.result === null || !['applied', 'unchanged', 'staged'].includes(String(o.effect))))
        reject(p);
    if ((state === 'pending' || state === 'unknown') && (o.settled !== false || !['partial', 'unknown'].includes(String(o.effect))))
        reject(p);
    if (state === 'refused' && (o.settled !== true || !['none', 'partial'].includes(String(o.effect))))
        reject(p);
    if (o.result !== null) {
        const checks = ownedResultChecks(o.route as CheckpointOwnedRoute);
        (success ? shape(checks) : shape({}, checks))(o.result, `${p}.result`);
    }
}
export interface CheckpointReplyExpectation {
    request: CheckpointRequest;
    method?: string;
    route?: CheckpointOwnedRoute;
    params?: Readonly<Obj>;
    status?: boolean;
}
/** Parse without consulting global/current app state; caller records evidence, then checks its own guard. */
export function parseCheckpointReply(raw: unknown, expected: CheckpointReplyExpectation): CheckpointReply {
    request(expected.request, 'expected.request');
    json(raw, 8192);
    shape({ apiVersion: literal(1), context, receipt: objectJson }, expected.status ? {} : { operationGrant: shape({ operationId: uuid, capability: cap, firstOpenEpoch: epoch }) })(raw, '$');
    const outer = obj(raw);
    const c = obj(outer.context);
    const r = obj(outer.receipt);
    json(r, 4096, '$.receipt');
    shape({ request, method: nullable(str(1, 128)), paramsDigest: nullable(sha), state: one('pending', 'committed', 'refused', 'unknown'), durable: bool, historical: bool, commit: nullable(commit), value: nullable(objectJson), error: nullable(shape({ errorCode: str(1, 128), details: objectJson })), reason: nullable(one('inFlight', 'retained', 'notRetained', 'reopened', 'recoveryUncertain', 'replyNotKept')) })(r, '$.receipt');
    if (!same(r.request, expected.request) || c.logicalProjectId !== expected.request.logicalProjectId || r.historical !== (expected.request.firstOpenEpoch !== c.openEpoch))
        reject('$.receipt.identity');
    if (r.method === null || r.paramsDigest === null) {
        if (r.method !== null || r.paramsDigest !== null || r.state !== 'unknown' || !(r.reason === 'notRetained' || (expected.status !== true && r.reason === 'reopened' && r.historical === true)) || r.durable !== false || r.commit !== null || r.value !== null || r.error !== null || outer.operationGrant !== undefined)
            reject('$.receipt.missing');
        return freeze(copy(raw as CheckpointReply));
    }
    if (expected.method !== undefined && r.method !== expected.method)
        reject('$.receipt.method');
    if (!(own(lifecycleValues, r.method as string)) && !CHECKPOINT_OWNED_ROUTES.some(x => x.method === r.method))
        reject('$.receipt.method');
    if ((r.state === 'pending' || r.state === 'unknown') && (r.durable !== false || r.commit !== null))
        reject('$.receipt.durable');
    if ((r.durable === true) !== (r.commit !== null))
        reject('$.receipt.commit');
    if (r.state === 'committed' && (r.error !== null || r.value === null))
        reject('$.receipt.committed');
    if (r.state === 'refused' && r.error === null)
        reject('$.receipt.error');
    if (r.value !== null) {
        if (own(lifecycleValues, r.method as string)) {
            lifecycleValues[r.method as CheckpointLifecycleMethod](r.value, '$.receipt.value');
            if (r.state === 'committed' && r.durable !== true)
                reject('$.receipt.lifecycleDurability');
        }
        else {
            ownedValue(r.value, '$.receipt.value', r.state as CheckpointReceipt['state']);
            const v = obj(r.value);
            const rt = obj(v.route);
            if (rt.method !== r.method || v.stepId !== expected.request.requestId || (expected.route && !same(v.route, expected.route)))
                reject('$.receipt.ownedIdentity');
        }
    }
    if (outer.operationGrant !== undefined) {
        const g = obj(outer.operationGrant);
        const v = obj(r.value);
        if (r.method !== 'project.checkpoint.capture' || r.state !== 'committed' || r.historical !== false || g.firstOpenEpoch !== expected.request.firstOpenEpoch || g.operationId !== v.operationId || v.pinId === null)
            reject('$.operationGrant');
    }
    if (expected.params && r.value !== null)
        correlate(r as unknown as CheckpointReceipt, expected.params, expected.route);
    return freeze(copy(raw as CheckpointReply));
}
function correlate(receipt: CheckpointReceipt, params: Readonly<Obj>, rt?: CheckpointOwnedRoute): void {
    const value = obj(receipt.value);
    const check = (a: unknown, b: unknown, p: string): void => {
        if (a !== undefined && !same(a, b))
            reject(`$.receipt.value.${p}`);
    };
    if (rt) {
        const ownership = obj(params.checkpointOperation);
        check(value.operationId, ownership.operationId, 'operationId');
        if (value.result === null)
            return;
        const result = obj(value.result);
        const p = rt.method === 'intent.submit' ? obj(params.params) : params;
        check(result.target, p.target, 'target');
        check(result.key, p.key, 'key');
        check(result.pluginId, p.pluginId, 'pluginId');
        check(result.scopeId, p.scopeId, 'scopeId');
        if (rt.variant === 'emptySceneV1')
            check(result.sceneId, obj(p.scene).id, 'sceneId');
        else if (result.sceneId !== undefined)
            check(result.sceneId, p.sceneId, 'sceneId');
        if (rt.variant === 'emptyMidiTrackV1') {
            check(result.trackId, obj(p.track).id, 'trackId');
            check(result.clipId, obj(p.clip).id, 'clipId');
        }
        else {
            check(result.trackId, p.trackId, 'trackId');
            check(result.clipId, p.clipId, 'clipId');
        }
        if (rt.variant.startsWith('externalInstrument') && (p.pluginIndex ?? p.index) !== undefined)
            check(result.pluginIndex, p.pluginIndex ?? p.index, 'pluginIndex');
        if (rt.variant === 'entityTruthRefV1')
            check(result.ref, p.ref, 'ref');
        if (rt.variant === 'arrangementPanelV1' && result.sha !== undefined && ((p.delete === true) !== (result.sha === null)))
            reject('$.receipt.value.result.sha');
        if (rt.variant === 'entityTruthV1' && result.ref !== undefined && ((p.value === null) !== (result.ref === null)))
            reject('$.receipt.value.result.ref');
        if (rt.variant === 'musicalBatchV1' && result.members !== undefined) {
            const intents = p.intents as Obj[];
            const members = result.members as Obj[];
            if (receipt.state === 'committed' && members.length !== intents.length)
                reject('$.receipt.value.result.members');
            let previous = -1;
            for (const m of members) {
                const i = m.index as number;
                if (i <= previous || !intents[i] || m.command !== intents[i].command)
                    reject('$.receipt.value.result.members');
                const input = obj(intents[i].params);
                const known = m.command === 'scene.insert' ? [obj(input.scene).id]
                    : m.command === 'track.insert' ? [obj(input.track).id, obj(input.clip).id]
                        : m.command === 'clip.editNotes' ? [input.clipId]
                            : m.command === 'meta.patch' ? [obj(input.target).id] : [input.sceneId];
                const ids = m.entityIds as unknown[];
                if (new Set(ids).size !== ids.length || ids.some(id => !known.includes(id)) || (receipt.state === 'committed' && ids.length !== new Set(known).size))
                    reject('$.receipt.value.result.members.entityIds');
                previous = i;
            }
        }
    }
    else {
        check(value.checkpointId, params.checkpointId ?? value.checkpointId, 'checkpointId');
        check(value.pinId, params.pinId ?? value.pinId, 'pinId');
        if (params.operation)
            check(value.operationId, obj(params.operation).operationId, 'operationId');
        if (receipt.method === 'project.checkpoint.capture' && receipt.state === 'committed' && (params.beginOperation === true ? value.pinId === null || value.operationId === null : value.pinId !== null || value.operationId !== null))
            reject('$.receipt.value.capture');
        if (receipt.method === 'project.checkpoint.prune' && !same(value.removed, params.checkpointIds))
            reject('$.receipt.value.removed');
        if (receipt.method === 'project.checkpoint.pin') {
            const p = obj(value.pin);
            check(p.owner, params.owner, 'pin.owner');
            check(p.checkpointId, params.checkpointId, 'pin.checkpointId');
        }
    }
}
/** Never infer seq from covered/guard revisions, and never round a U64 to fit existing document APIs. */
export function checkpointModelSeqAsNumber(value: string): number {
    u64(value, 'observedModelSeq');
    const n = BigInt(value);
    if (n > BigInt(Number.MAX_SAFE_INTEGER))
        reject('observedModelSeq.unsafeNumber');
    return Number(n);
}
export type CheckpointTransportResult = {
    ok: true;
    data: unknown;
} | {
    ok: false;
    errorCode?: string;
    details?: unknown;
    error?: string;
};
export interface CheckpointEvidence {
    request: CheckpointRequest;
    method: CheckpointReceipt['method'];
    paramsDigest: string | null;
    state: CheckpointReceipt['state'];
    durable: boolean;
    historical: boolean;
    commit: CheckpointReceipt['commit'];
    value: CheckpointObject | null;
    errorCode: string | null;
    reason: CheckpointReceipt['reason'];
}
export type CheckpointClientResult<T> = {
    ok: true;
    data: T;
} | {
    ok: false;
    kind: 'invalid' | 'cancelled' | 'transport' | 'refused';
    errorCode: string;
    error: string;
    admitted?: false;
    retrySameEnvelope?: boolean;
};
export interface CheckpointClientOptions {
    context: {
        logicalProjectId: string;
        firstOpenEpoch: string;
    };
    transport: (method: string, params: Readonly<Obj>) => Promise<CheckpointTransportResult>;
    assertCurrent: () => void;
    /** Bounded original-job history only. No capabilities, payloads, raw error details or current-store effects. */
    onEvidence?: (evidence: Readonly<CheckpointEvidence>) => void;
}
/** Opaque call handle: serialization reveals identity only, never its capability or musical/preset payload. */
export interface PreparedCheckpointCall {
    readonly method: string;
    readonly request: Readonly<CheckpointRequest>;
    readonly route?: Readonly<CheckpointOwnedRoute>;
}
interface CallRecord {
    params: Readonly<Obj>;
    expected: CheckpointReplyExpectation;
    digest?: string;
}
const actor = pattern(/^(app|user|cli|mcp|agent:.+|plugin:.+)$/, 128);
function validateOwnedParams(rt: CheckpointOwnedRoute, p: Obj): void {
    json(p, 16 * 1024 * 1024 - 1024, 'params');
    if (Object.prototype.hasOwnProperty.call(p, 'checkpointOperation'))
        reject('params.checkpointOperation');
    if (rt.method === 'intent.submit') {
        if (p.command !== rt.command)
            reject('params.command');
        const args = obj(p.params, 'params.params');
        if (rt.variant === 'musicalBatchV1') {
            array((v, path) => { obj(v, path); }, 8, 1)(args.intents, 'params.params.intents');
            for (const item of args.intents as Obj[]) {
                shape({ command: str(1, 128), params: (v, path) => { obj(v, path); } })(item, 'batch.member');
                if (!CHECKPOINT_OWNED_ROUTES.slice(0, 8).some(r => r.command === item.command))
                    reject('batch.member.command');
            }
        }
        if (rt.variant === 'entityTruthRefV1' && p.baseSeq !== undefined)
            reject('params.baseSeq');
        if (rt.variant === 'emptyMidiTrackV1') {
            const track = obj(args.track);
            if (track.busId !== null)
                uuid(track.busId, 'params.track.busId');
        }
    }
    if (rt.variant === 'arrangementPanelV1') {
        const deleting = p.delete === true;
        shape({ pluginId: sideName(121), scope: literal('arrangement'), scopeId: sideName(128), key: sideName(256), ...(deleting ? { delete: literal(true) } : { value: (v, path) => {
                    if (v === null)
                        reject(path);
                    json(v, 1 << 20, path);
                } }) }, { actor, group: str(1, 256), ifSha: nullable(sha), ...(!deleting ? { delete: literal(false) } : {}) })(p, 'params');
    }
    if (rt.variant === 'entityTruthV1' && p.persist !== undefined && p.persist !== 'truth')
        reject('params.persist');
    if (rt.variant === 'stagedDataV1' || rt.variant === 'entityTruthV1')
        json(p.value, 1 << 20, 'params.value');
}
const failure = (kind: 'invalid' | 'cancelled' | 'transport' | 'refused', errorCode: string, error: string): CheckpointClientResult<never> => ({ ok: false, kind, errorCode, error });
/** Caller supplies IDs explicitly. This client never creates authority, retries, polls, resaves or resumes work. */
export function makeCoreCheckpointClient(options: CheckpointClientOptions) {
    shape({ logicalProjectId: uuid, firstOpenEpoch: epoch })(options.context, 'context');
    const original = freeze(copy(options.context));
    const calls = new WeakMap<PreparedCheckpointCall, CallRecord>();
    const preparedIds = new Set<string>(); // local API misuse guard; native remains the authority
    const make = (method: string, params: Obj, identity: CheckpointRequest, rt?: CheckpointOwnedRoute): PreparedCheckpointCall => {
        options.assertCurrent();
        request(identity, 'request');
        json(params, 16 * 1024 * 1024 - 1024, 'params');
        if (identity.logicalProjectId !== original.logicalProjectId || identity.firstOpenEpoch !== original.firstOpenEpoch)
            reject('request.originalContext');
        if (preparedIds.has(identity.requestId))
            reject('request.reused');
        if (preparedIds.size >= CHECKPOINT_LIMITS.admissionEntries)
            reject('request.localCapacity');
        const frozen = freeze(copy(params));
        const id = freeze(copy(identity));
        const handle = freeze({ method, request: id, ...(rt ? { route: freeze(copy(rt)) } : {}) });
        preparedIds.add(id.requestId);
        calls.set(handle, { params: frozen, expected: { request: id, method, params: frozen, ...(rt ? { route: handle.route } : {}) } });
        return handle;
    };
    const prepare = <M extends CheckpointLifecycleMethod>(method: M, args: CheckpointMutationArgs[M], requestId: string, who: string): PreparedCheckpointCall => {
        const check = lifecycleArgs[method];
        if (!Object.prototype.hasOwnProperty.call(lifecycleArgs, method))
            reject('method');
        check(args, 'params');
        actor(who, 'actor');
        const a = args as unknown as Obj;
        if (method === 'project.checkpoint.pin' && obj(a.owner).kind !== 'app')
            reject('params.owner.kind');
        if (method === 'project.checkpoint.prune' && new Set(a.checkpointIds as string[]).size !== (a.checkpointIds as string[]).length)
            reject('params.checkpointIds');
        if (a.sealRequest) {
            const seal = obj(a.sealRequest);
            if (seal.logicalProjectId !== original.logicalProjectId || seal.firstOpenEpoch !== original.firstOpenEpoch)
                reject('params.sealRequest');
        }
        const id = { ...original, requestId };
        return make(method, { ...copy(a), request: id, actor: who }, id);
    };
    const prepareOwned = (rt: CheckpointOwnedRoute, params: Obj, operation: CheckpointAuth, stepId: string): PreparedCheckpointCall => {
        route(rt, 'route');
        auth(operation, 'operation');
        validateOwnedParams(rt, params);
        if (params.batchId !== undefined && params.batchId !== stepId)
            reject('params.batchId');
        if (params.firstBaseEpoch !== undefined && params.firstBaseEpoch !== original.firstOpenEpoch)
            reject('params.firstBaseEpoch');
        const id = { ...original, requestId: stepId };
        return make(rt.method, { ...copy(params), checkpointOperation: { ...original, ...operation, stepId } }, id, rt);
    };
    const send = async <T>(method: string, params: Readonly<Obj>, parse: (v: unknown) => T, receiptExpected?: CheckpointReplyExpectation): Promise<CheckpointClientResult<T>> => {
        try {
            options.assertCurrent();
        }
        catch {
            return failure('cancelled', 'CORE_CHECKPOINT_CANCELLED', 'Original checkpoint context is no longer current.');
        }
        let wire: CheckpointTransportResult;
        try {
            wire = await options.transport(method, params);
        }
        catch {
            return failure('transport', 'CORE_CHECKPOINT_UNKNOWN', 'Checkpoint transport outcome is unknown; reconcile the original identity.');
        }
        if (!wire || typeof wire !== 'object')
            return failure('invalid', 'CORE_CHECKPOINT_MALFORMED', 'Malformed checkpoint transport response.');
        if (wire.ok !== true) {
            try {
                options.assertCurrent();
            }
            catch {
                return failure('cancelled', 'CORE_CHECKPOINT_CANCELLED', 'Original checkpoint context is no longer current.');
            }
            let details: Obj | undefined;
            try {
                if (wire.details !== undefined) {
                    json(wire.details, 4096);
                    details = obj(wire.details);
                }
            }
            catch {
                return failure('invalid', 'CORE_CHECKPOINT_MALFORMED', 'Malformed checkpoint refusal.');
            }
            if (details?.admitted === false && typeof details.retrySameEnvelope === 'boolean' && typeof wire.errorCode === 'string' && [...CHECKPOINT_ERROR_CODES, 'NO_PROJECT', 'READ_ONLY', 'ENGINE_BUSY', 'INVALID_PARAMS'].includes(wire.errorCode))
                return { ok: false, kind: 'refused', errorCode: wire.errorCode, error: 'Checkpoint request refused before admission.', admitted: false, retrySameEnvelope: details.retrySameEnvelope };
            if (wire.errorCode === 'METHOD_NOT_FOUND')
                return failure('refused', 'CHECKPOINT_UNSUPPORTED', 'Core checkpoint method is unavailable.');
            return failure('transport', 'CORE_CHECKPOINT_UNKNOWN', 'Checkpoint transport outcome is unknown; reconcile the original identity.');
        }
        let data: T;
        try {
            data = parse(wire.data);
        }
        catch {
            return failure('invalid', 'CORE_CHECKPOINT_MALFORMED', 'Checkpoint response did not match its original request and contract.');
        }
        if (receiptExpected) {
            const r = (data as unknown as CheckpointReply).receipt;
            const evidence: CheckpointEvidence = { request: r.request, method: r.method, paramsDigest: r.paramsDigest, state: r.state, durable: r.durable, historical: r.historical, commit: r.commit, value: r.value, errorCode: r.error?.errorCode ?? null, reason: r.reason };
            try {
                options.onEvidence?.(freeze(copy(evidence)));
            }
            catch {
                return failure('invalid', 'CORE_CHECKPOINT_EVIDENCE_FAILED', 'Checkpoint evidence sink refused the receipt.');
            }
        }
        try {
            options.assertCurrent();
        }
        catch {
            return failure('cancelled', 'CORE_CHECKPOINT_CANCELLED', 'Original checkpoint context is no longer current.');
        }
        return { ok: true, data };
    };
    const sendCall = async (call: PreparedCheckpointCall, statusOnly: boolean): Promise<CheckpointClientResult<CheckpointReply>> => {
        const stored = calls.get(call);
        if (!stored)
            return failure('invalid', 'CORE_CHECKPOINT_FOREIGN_HANDLE', 'Call was not prepared by this client.');
        const expected = { ...stored.expected, ...(statusOnly ? { status: true } : {}) };
        return send(statusOnly ? 'project.checkpoint.status' : call.method, statusOnly ? freeze({ request: call.request }) : stored.params, v => {
            const parsed = parseCheckpointReply(v, expected);
            const digest = parsed.receipt.paramsDigest;
            if (stored.digest !== undefined && digest !== null && stored.digest !== digest)
                reject('$.receipt.paramsDigest.changed');
            if (digest !== null)
                stored.digest = digest;
            return parsed;
        }, expected);
    };
    function read<T>(method: string, params: Obj, check: Check, correlation: (v: Obj) => void): Promise<CheckpointClientResult<T>> {
        return send(method, freeze(copy(params)), v => {
            json(v, CHECKPOINT_LIMITS.listBytes);
            check(v, '$');
            const o = obj(v);
            const c = obj(o.context);
            if (c.logicalProjectId !== original.logicalProjectId || c.openEpoch !== original.firstOpenEpoch)
                reject('$.context');
            correlation(o);
            return freeze(copy(v as T));
        });
    }
    const reasonFields = { apiVersion: literal(1), context };
    return {
        prepare, prepareOwned,
        /** Dispatch/replay must be explicitly requested by the supervisor; this method never retries itself. */
        dispatch: (call: PreparedCheckpointCall) => sendCall(call, false),
        /** Exactly one read-only status request; it cannot execute even an unseen mutation. */
        reconcile: (call: PreparedCheckpointCall) => sendCall(call, true),
        status: (identity: CheckpointRequest): Promise<CheckpointClientResult<CheckpointReply>> => {
            request(identity, 'request');
            if (identity.logicalProjectId !== original.logicalProjectId)
                reject('request.logicalProjectId');
            const expected = { request: freeze(copy(identity)), status: true };
            return send('project.checkpoint.status', freeze({ request: expected.request }), v => parseCheckpointReply(v, expected), expected);
        },
        inspect: (): Promise<CheckpointClientResult<CheckpointInspect>> => read('project.checkpoint.inspect', { logicalProjectId: original.logicalProjectId }, shape({ ...reasonFields, scopeVersion: literal(1), requiredFormatStep: literal(15), writable: bool, eligible: bool, reasons: issues, heads: nullable(heads), catalogRevision: u64, supportedOwnedRoutes: array(route, CHECKPOINT_OWNED_ROUTES.length), limits: shape(Object.fromEntries(Object.entries(CHECKPOINT_LIMITS).map(([k, n]) => [k, count(n)]))) }), o => {
            if (o.writable === true && obj(o.context).admission !== 'ready')
                reject('$.writable');
            const routes = o.supportedOwnedRoutes as Obj[];
            if (new Set(routes.map(r => `${r.method}/${r.command}/${r.variant}`)).size !== routes.length)
                reject('$.supportedOwnedRoutes');
        }),
        get: (checkpointId: string): Promise<CheckpointClientResult<CheckpointGet>> => {
            uuid(checkpointId, 'checkpointId');
            return read('project.checkpoint.get', { logicalProjectId: original.logicalProjectId, checkpointId }, shape({ ...reasonFields, catalogRevision: u64, checkpoint, pins: array(pin, 16), resources: shape({ count: count(CHECKPOINT_LIMITS.resourcePaths), bytes: u64 }), restorable: bool, reasons: issues }), o => {
                if (obj(o.checkpoint).checkpointId !== checkpointId)
                    reject('$.checkpoint.checkpointId');
                const pins = o.pins as CheckpointPin[];
                if (new Set(pins.map(p => p.pinId)).size !== pins.length)
                    reject('$.pins');
                for (const p of pins)
                    if (p.checkpointId !== checkpointId)
                        reject('$.pins.checkpointId');
            });
        },
        list: (limit = 50, cursor?: string): Promise<CheckpointClientResult<CheckpointList>> => {
            count(50, 1)(limit, 'limit');
            if (cursor !== undefined)
                str(1, 1024)(cursor, 'cursor');
            return read('project.checkpoint.list', { logicalProjectId: original.logicalProjectId, limit, ...(cursor === undefined ? {} : { cursor }) }, shape({ ...reasonFields, catalogRevision: u64, entries: array(checkpoint, limit), nextCursor: nullable(str(1, 1024)), recoveryHold: bool }), o => {
                const entries = o.entries as Obj[];
                if (new Set(entries.map(e => e.checkpointId)).size !== entries.length)
                    reject('$.entries');
            });
        },
        operationStatus: (operationId: string): Promise<CheckpointClientResult<CheckpointOperationStatus>> => {
            uuid(operationId, 'operationId');
            return read('project.operation.status', { logicalProjectId: original.logicalProjectId, operationId }, shape({ ...reasonFields, operation }), o => {
                const op = obj(o.operation);
                if (op.operationId !== operationId)
                    reject('$.operation.operationId');
                if (op.firstOpenEpoch !== original.firstOpenEpoch && !['SUSPENDED', 'COMPLETED', 'ROLLED_BACK'].includes(String(op.state)))
                    reject('$.operation.state');
                if (op.sealRequest && (obj(op.sealRequest).firstOpenEpoch !== op.firstOpenEpoch || obj(op.sealRequest).logicalProjectId !== original.logicalProjectId))
                    reject('$.operation.sealRequest');
            });
        },
    };
}
