/** @jest-environment node */
// Pure transport fixtures. No project/runtime/DB/host imports or real sockets.
import { makeCoreCheckpointClient, parseCheckpointReply, checkpointModelSeqAsNumber, type CheckpointTransportResult } from '../core-checkpoint-client';
import { CHECKPOINT_LIMITS, CHECKPOINT_OWNED_ROUTES, type CheckpointRequest, type CheckpointReply, type CheckpointOwnedRoute } from '../../../shared/types/core-checkpoints';
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const epoch = '0000000000000001';
const newer = '0000000000000002';
const hash = 'a'.repeat(64);
const secret = 'b'.repeat(64);
const context = { logicalProjectId: id(1), openEpoch: epoch, admission: 'ready' as const };
const identity = { logicalProjectId: id(1), firstOpenEpoch: epoch, requestId: id(2) };
const heads = { coveredRevision: '1', guardRevision: '2', scopeDigest: hash };
const captureArgs = { name: 'before', scopeVersion: 1 as const, expectedHeads: heads, ttlSeconds: null, beginOperation: true };
function reply(request: CheckpointRequest = identity): CheckpointReply { return { apiVersion: 1, context: { ...context }, receipt: { request: { ...request }, method: 'project.checkpoint.capture', paramsDigest: hash, state: 'committed', durable: true, historical: false, commit: { generation: '1', modelSeq: '4', catalogRevision: '1' }, value: { checkpointId: id(3), captureDigest: hash, heads: { ...heads }, pinId: id(4), operationId: id(5) }, error: null, reason: 'retained' }, operationGrant: { operationId: id(5), capability: secret, firstOpenEpoch: epoch } }; }
const rt = (variant: CheckpointOwnedRoute['variant']) => CHECKPOINT_OWNED_ROUTES.find(r => r.variant === variant)!;
function owned(route: CheckpointOwnedRoute, result: Record<string, unknown>, request = identity): CheckpointReply { const r = reply(request); delete r.operationGrant; r.receipt.method = route.method; r.receipt.durable = false; r.receipt.commit = null; r.receipt.value = { operationId: id(5), stepId: request.requestId, route: { ...route }, settled: true, effect: 'applied', observedModelSeq: '4', heads: { ...heads }, result: result as never }; return r; }
function setup(next: CheckpointTransportResult = { ok: true, data: reply() }) {
    let current = true;
    const events: unknown[] = [];
    const transport = jest.fn<Promise<CheckpointTransportResult>, [
        string,
        Readonly<Record<string, unknown>>
    ]>(async () => next);
    const client = makeCoreCheckpointClient({ context: { logicalProjectId: id(1), firstOpenEpoch: epoch }, transport, assertCurrent: () => {
            if (!current)
                throw new Error('stale');
        }, onEvidence: e => events.push(e) });
    return { client, transport, events, cancel: () => { current = false; } };
}
const prepare = (client: ReturnType<typeof makeCoreCheckpointClient>) => client.prepare('project.checkpoint.capture', captureArgs, id(2), 'agent:test');
describe('S669 strict checkpoint client foundation', () => {
    test('immutable opaque envelopes preserve exact replay identity and keep capabilities out of serialization', async () => { const s = setup(); const args = { ...captureArgs, expectedHeads: { ...heads } }; const call = s.client.prepare('project.checkpoint.capture', args, id(2), 'agent:test'); args.expectedHeads.coveredRevision = '999'; await s.client.dispatch(call); await s.client.dispatch(call); expect(s.transport).toHaveBeenCalledTimes(2); expect(s.transport.mock.calls[0]).toEqual(s.transport.mock.calls[1]); expect(JSON.stringify(call)).not.toContain(secret); expect(s.events).toHaveLength(2); expect(JSON.stringify(s.events)).not.toContain(secret); expect(s.transport.mock.calls[0][1]).toMatchObject({ expectedHeads: heads, request: identity }); });
    test('records attributable received acknowledgement before cancellation and performs no retry', async () => { const s = setup(); s.transport.mockImplementation(async () => { s.cancel(); return { ok: true, data: reply() }; }); const result = await s.client.dispatch(prepare(s.client)); expect(result).toMatchObject({ ok: false, kind: 'cancelled' }); expect(s.events).toHaveLength(1); expect(s.events[0]).toMatchObject({ state: 'committed', durable: true, request: identity }); expect(s.transport).toHaveBeenCalledTimes(1); });
    test('cancel before admission sends nothing and records no invented receipt', async () => { const s = setup(); const call = prepare(s.client); s.cancel(); expect(await s.client.dispatch(call)).toMatchObject({ kind: 'cancelled' }); expect(s.transport).not.toHaveBeenCalled(); expect(s.events).toEqual([]); });
    test('unknown transport stays unknown; reconciliation only asks status using original request', async () => { const s = setup({ ok: false, error: 'secret error payload' }); const call = prepare(s.client); expect(await s.client.dispatch(call)).toMatchObject({ kind: 'transport', errorCode: 'CORE_CHECKPOINT_UNKNOWN' }); const miss = reply(); delete miss.operationGrant; Object.assign(miss.receipt, { method: null, paramsDigest: null, state: 'unknown', durable: false, commit: null, value: null, error: null, reason: 'notRetained' }); s.transport.mockResolvedValue({ ok: true, data: miss }); expect(await s.client.reconcile(call)).toMatchObject({ ok: true, data: { receipt: { state: 'unknown', method: null } } }); expect(s.transport.mock.calls[1]).toEqual(['project.checkpoint.status', { request: identity }]); expect(s.transport).toHaveBeenCalledTimes(2); });
    test('old-epoch mutation miss is unknown reopened evidence, never fresh permission', () => { const r = reply(); delete r.operationGrant; r.context.openEpoch = newer; Object.assign(r.receipt, { method: null, paramsDigest: null, state: 'unknown', durable: false, historical: true, commit: null, value: null, error: null, reason: 'reopened' }); expect(parseCheckpointReply(r, { request: identity }).receipt).toMatchObject({ state: 'unknown', reason: 'reopened', historical: true }); expect(() => parseCheckpointReply(r, { request: identity, status: true })).toThrow(); r.context.openEpoch = epoch; r.receipt.historical = false; expect(() => parseCheckpointReply(r, { request: identity })).toThrow(); });
    test('typed before-admission refusal differs from unknown transport and unsupported method', async () => { const s = setup({ ok: false, errorCode: 'CHECKPOINT_HEAD_CONFLICT', details: { admitted: false, retrySameEnvelope: false } }); expect(await s.client.dispatch(prepare(s.client))).toMatchObject({ kind: 'refused', admitted: false, retrySameEnvelope: false }); const old = setup({ ok: false, errorCode: 'METHOD_NOT_FOUND' }); expect(await old.client.inspect()).toMatchObject({ kind: 'refused', errorCode: 'CHECKPOINT_UNSUPPORTED' }); const fabricated = setup({ ok: false, errorCode: 'ANYTHING', details: { admitted: false, retrySameEnvelope: true } }); expect(await fabricated.client.dispatch(prepare(fabricated.client))).toMatchObject({ kind: 'transport' }); });
    test('malformed/wrong identity receipts never enter evidence', async () => { const wrong = reply({ ...identity, requestId: id(90) }); const s = setup({ ok: true, data: wrong }); expect(await s.client.dispatch(prepare(s.client))).toMatchObject({ kind: 'invalid' }); expect(s.events).toEqual([]); });
    test.each(['logicalProjectId', 'firstOpenEpoch', 'requestId'] as const)('rejects mismatched original %s', field => { const r = reply(); r.receipt.request[field] = field === 'firstOpenEpoch' ? newer : id(99); expect(() => parseCheckpointReply(r, { request: identity })).toThrow(); });
    test('historical evidence retains original epoch and cannot expose a grant', () => { const r = reply(); delete r.operationGrant; r.context.openEpoch = newer; r.receipt.historical = true; expect(parseCheckpointReply(r, { request: identity, status: true }).receipt.request).toEqual(identity); r.operationGrant = { operationId: id(5), capability: secret, firstOpenEpoch: epoch }; expect(() => parseCheckpointReply(r, { request: identity, status: true })).toThrow(); });
    test('strict closed objects, receipt caps, U64 grammar and exact safe conversion', () => {
        const r = reply();
        expect(() => parseCheckpointReply({ ...r, extra: true }, { request: identity })).toThrow();
        expect(() => parseCheckpointReply({ ...r, constructor: 1 }, { request: identity })).toThrow();
        r.receipt.error = { errorCode: 'x', details: { large: 'x'.repeat(4096) } };
        expect(() => parseCheckpointReply(r, { request: identity })).toThrow();
        expect(checkpointModelSeqAsNumber('9007199254740991')).toBe(Number.MAX_SAFE_INTEGER);
        for (const v of ['01', '-1', '18446744073709551616', '9007199254740992'])
            expect(() => checkpointModelSeqAsNumber(v)).toThrow();
    });
    test('a settled owned receipt is not a durable operation completion', async () => { const route = rt('externalInstrumentLoadV1'); const s = setup({ ok: true, data: owned(route, { trackId: id(6), slotId: id(7), pluginIndex: 0 }) }); const call = s.client.prepareOwned(route, { trackId: id(6), pluginId: 'surge' }, { operationId: id(5), capability: secret }, id(2)); expect(JSON.stringify(call)).not.toContain(secret); expect(await s.client.dispatch(call)).toMatchObject({ ok: true, data: { receipt: { state: 'committed', durable: false, commit: null } } }); expect(s.events[0]).toMatchObject({ value: { observedModelSeq: '4', result: { slotId: id(7) } } }); });
    test('owned full results require actual applied IDs and original route/operation/step correlation', () => {
        const route = rt('emptySceneV1');
        const params = { command: 'scene.insert', params: { scene: { id: id(6) } }, checkpointOperation: { operationId: id(5) } };
        const r = owned(route, { sceneId: id(6) });
        expect(parseCheckpointReply(r, { request: identity, route, params }).receipt.value).toBeDefined();
        for (const result of [{}, { sceneId: id(99) }, { sceneId: id(6), extra: true }])
            expect(() => parseCheckpointReply(owned(route, result), { request: identity, route, params })).toThrow();
    });
    test('empty MIDI tracks accept explicit busId null and correlate separate clip.id', async () => { const route = rt('emptyMidiTrackV1'); const s = setup({ ok: true, data: owned(route, { trackId: id(6), clipId: id(7) }) }); const call = s.client.prepareOwned(route, { command: 'track.insert', params: { sceneId: id(8), track: { id: id(6), busId: null }, clip: { id: id(7) } }, batchId: id(2), firstBaseEpoch: epoch }, { operationId: id(5), capability: secret }, id(2)); expect(await s.client.dispatch(call)).toMatchObject({ ok: true }); });
    test('partial and pending evidence is retained without inventing IDs or successful settlement', () => { const route = rt('externalInstrumentStateV1'); const r = owned(route, { trackId: id(6) }); r.receipt.state = 'unknown'; Object.assign(r.receipt.value!, { settled: false, effect: 'partial' }); const parsed = parseCheckpointReply(r, { request: identity, route }); expect(parsed.receipt.value?.result).toEqual({ trackId: id(6) }); r.receipt.value!.settled = true; expect(() => parseCheckpointReply(r, { request: identity, route })).toThrow(); });
    test('D27 null deletion stays distinct from a non-null data ref', () => { const route = rt('entityTruthRefV1'); const params = { command: 'entity.setData', params: { target: { kind: 'scene', id: id(6) }, key: 'app/scene-prompt', ref: null }, checkpointOperation: { operationId: id(5) } }; const r = owned(route, { target: { kind: 'scene', id: id(6) }, key: 'app/scene-prompt', ref: null }); expect(() => parseCheckpointReply(r, { request: identity, route, params })).not.toThrow(); (r.receipt.value!.result as Record<string, unknown>).ref = `data/${hash}.json`; expect(() => parseCheckpointReply(r, { request: identity, route, params })).toThrow(); });
    test('inspect validates advertised routes/caps and original open without inventing availability', async () => {
        const good = { apiVersion: 1, context, scopeVersion: 1, requiredFormatStep: 15, writable: true, eligible: true, reasons: [], heads, catalogRevision: '1', supportedOwnedRoutes: CHECKPOINT_OWNED_ROUTES, limits: CHECKPOINT_LIMITS };
        const s = setup({ ok: true, data: good });
        expect(await s.client.inspect()).toMatchObject({ ok: true });
        for (const change of [{ limits: { ...CHECKPOINT_LIMITS, receiptBytes: 4097 } }, { supportedOwnedRoutes: [rt('midiNotesV1'), { ...rt('midiNotesV1') }] }, { context: { ...context, openEpoch: newer } }]) {
            s.transport.mockResolvedValue({ ok: true, data: { ...good, ...change } });
            expect(await s.client.inspect()).toMatchObject({ kind: 'invalid' });
        }
    });
    test('get exposes exact pin owner, origin and catalog; never substitutes operation ID as owner', async () => { const pin = { pinId: id(4), checkpointId: id(3), owner: { kind: 'operation', id: 'native-owner-token' }, createdAt: '2026-11-15T01:00:00Z', opaque: false, origin: null }; const checkpoint = { checkpointId: id(3), name: 'before', notes: '', createdAt: pin.createdAt, expiresAt: null, scopeVersion: 1, captureDigest: hash, pinCount: 1, availability: 'complete', origin: null }; const s = setup({ ok: true, data: { apiVersion: 1, context, catalogRevision: '9', checkpoint, pins: [pin], resources: { count: 0, bytes: '0' }, restorable: true, reasons: [] } }); expect(await s.client.get(id(3))).toMatchObject({ ok: true, data: { catalogRevision: '9', pins: [pin] } }); });
    test('rejects fresh identity reuse, foreign handles, changed digest and capability-bearing status', async () => { const s = setup(); const call = prepare(s.client); expect(() => prepare(s.client)).toThrow(); expect(await setup().client.dispatch(call)).toMatchObject({ errorCode: 'CORE_CHECKPOINT_FOREIGN_HANDLE' }); await s.client.dispatch(call); const r = reply(); delete r.operationGrant; r.receipt.paramsDigest = 'c'.repeat(64); s.transport.mockResolvedValue({ ok: true, data: r }); expect(await s.client.reconcile(call)).toMatchObject({ kind: 'invalid' }); s.transport.mockResolvedValue({ ok: true, data: reply() }); expect(await s.client.reconcile(call)).toMatchObject({ kind: 'invalid' }); });
    test('opaque JSON key names remain data without prototype pollution or accessor invocation', async () => { const s = setup(); const value = JSON.parse('{"constructor":{"prototype":{"polluted":true}},"__proto__":{"polluted":true}}'); const call = s.client.prepareOwned(rt('stagedDataV1'), { value }, { operationId: id(5), capability: secret }, id(2)); await s.client.dispatch(call); expect(s.transport.mock.calls[0][1].value).toEqual(value); expect(Object.prototype).not.toHaveProperty('polluted'); const getter = jest.fn(() => 42); const unsafe = Object.defineProperty({}, 'x', { enumerable: true, get: getter }); expect(() => s.client.prepareOwned(rt('stagedDataV1'), { value: unsafe }, { operationId: id(5), capability: secret }, id(99))).toThrow(); expect(getter).not.toHaveBeenCalled(); });
    test('capture null pairs and caller authority/epoch validators fail closed', () => { const s = setup(); expect(() => s.client.prepare('project.checkpoint.pin', { checkpointId: id(3), owner: { kind: 'operation', id: 'invented' }, ifCatalogRevision: '1' }, id(2), 'app')).toThrow(); expect(() => s.client.prepareOwned(rt('stagedDataV1'), { value: {}, firstBaseEpoch: newer }, { operationId: id(5), capability: secret }, id(2))).toThrow(); const r = reply(); delete r.operationGrant; r.receipt.value!.operationId = null; expect(() => parseCheckpointReply(r, { request: identity, params: { beginOperation: false } })).toThrow(); });
    test.each(CHECKPOINT_OWNED_ROUTES)('parses native-shaped bounded $variant evidence', route => {
        const results: Record<CheckpointOwnedRoute['variant'], Record<string, unknown>> = {
            midiNotesV1: { clipId: id(7) }, emptySceneV1: { sceneId: id(6) },
            emptyMidiTrackV1: { trackId: id(6), clipId: id(7) }, sceneLengthV1: { sceneId: id(6) },
            sceneMeterV1: { sceneId: id(6) }, sceneKeyV1: { sceneId: id(6) }, sceneChordsV1: { sceneId: id(6) },
            musicalMetaV1: { target: { kind: 'track', id: id(6) } },
            musicalBatchV1: { members: [{ index: 0, command: 'clip.editNotes', entityIds: [id(7)] }] },
            stagedDataV1: { ref: `data/${hash}.json` },
            entityTruthRefV1: { target: { kind: 'scene', id: id(6) }, key: 'app/scene-prompt', ref: null },
            entityTruthV1: { target: { kind: 'scene', id: id(6) }, key: 'app/scene-prompt', ref: `data/${hash}.json` },
            arrangementPanelV1: { pluginId: 'sas:test', scopeId: id(8), key: 'panels', sha: hash },
            externalInstrumentStateV1: { trackId: id(6), slotId: id(7), pluginIndex: 0, stateRef: `plugin-state/${hash}.vstpreset` },
            externalInstrumentLoadV1: { trackId: id(6), slotId: id(7), pluginIndex: 0 },
            externalInstrumentRemoveV1: { trackId: id(6), slotId: id(7), pluginIndex: 0 },
        };
        const response = owned(route, results[route.variant]);
        expect(parseCheckpointReply(response, { request: identity, route }).receipt.value?.result).toEqual(results[route.variant]);
        response.receipt.value!.result = {};
        expect(() => parseCheckpointReply(response, { request: identity, route })).toThrow();
    });
    test('batch result IDs cannot be attributed to a different member or unrelated entity', () => {
        const route = rt('musicalBatchV1');
        const params = { command: 'intent.batch', params: { intents: [{ command: 'clip.editNotes', params: { clipId: id(7), remove: [], add: [] } }, { command: 'scene.setLength', params: { sceneId: id(6), bars: 8 } }] }, checkpointOperation: { operationId: id(5) } };
        const response = owned(route, { members: [{ index: 0, command: 'clip.editNotes', entityIds: [id(7)] }, { index: 1, command: 'scene.setLength', entityIds: [id(6)] }] });
        expect(() => parseCheckpointReply(response, { request: identity, route, params })).not.toThrow();
        response.receipt.value!.result = { members: [{ index: 0, command: 'clip.editNotes', entityIds: [id(6)] }, { index: 1, command: 'scene.setLength', entityIds: [id(7)] }] };
        expect(() => parseCheckpointReply(response, { request: identity, route, params })).toThrow();
        response.receipt.state = 'unknown';
        response.receipt.value!.settled = false;
        response.receipt.value!.effect = 'partial';
        response.receipt.value!.result = { members: [{ index: 1, command: 'scene.setLength', entityIds: [id(99)] }] };
        expect(() => parseCheckpointReply(response, { request: identity, route, params })).toThrow();
    });
    test('D28 arrangement writes and explicit deletes preserve tuple and nullness without null-value deletion', async () => {
        const route = rt('arrangementPanelV1');
        const params = { pluginId: 'sas:test', scope: 'arrangement', scopeId: id(8), key: 'panels', value: { items: [] }, ifSha: null };
        const s = setup({ ok: true, data: owned(route, { pluginId: 'sas:test', scopeId: id(8), key: 'panels', sha: hash }) });
        expect(await s.client.dispatch(s.client.prepareOwned(route, params, { operationId: id(5), capability: secret }, id(2)))).toMatchObject({ ok: true });
        const response = owned(route, { pluginId: 'sas:test', scopeId: id(8), key: 'panels', sha: null }, { ...identity, requestId: id(9) });
        s.transport.mockResolvedValue({ ok: true, data: response });
        const deleting = { pluginId: 'sas:test', scope: 'arrangement', scopeId: id(8), key: 'panels', delete: true, ifSha: hash };
        const call = s.client.prepareOwned(route, deleting, { operationId: id(5), capability: secret }, id(9));
        expect(await s.client.dispatch(call)).toMatchObject({ ok: true });
        response.receipt.value!.result = { pluginId: 'sas:test', scopeId: id(8), key: 'panels', sha: hash };
        expect(await s.client.dispatch(call)).toMatchObject({ kind: 'invalid' });
        for (const bad of [{ ...params, value: null }, { ...params, scope: 'scene' }, { ...params, delete: true }, { ...params, scopeId: 'x'.repeat(129) }])
            expect(() => s.client.prepareOwned(route, bad, { operationId: id(5), capability: secret }, id(99))).toThrow();
    });
    test('full batch results contain every known affected ID while partial evidence may contain a subset', () => {
        const route = rt('musicalBatchV1');
        const params = { command: 'intent.batch', params: { intents: [{ command: 'track.insert', params: { sceneId: id(8), track: { id: id(6) }, clip: { id: id(7) } } }] }, checkpointOperation: { operationId: id(5) } };
        const response = owned(route, { members: [{ index: 0, command: 'track.insert', entityIds: [id(7), id(6)] }] });
        expect(() => parseCheckpointReply(response, { request: identity, route, params })).not.toThrow();
        response.receipt.value!.result = { members: [{ index: 0, command: 'track.insert', entityIds: [id(6)] }] };
        expect(() => parseCheckpointReply(response, { request: identity, route, params })).toThrow();
        response.receipt.state = 'unknown';
        response.receipt.value!.settled = false;
        response.receipt.value!.effect = 'partial';
        expect(() => parseCheckpointReply(response, { request: identity, route, params })).not.toThrow();
    });
    test.each([
        ['project.checkpoint.delete', { checkpointId: id(3), removed: true }],
        ['project.checkpoint.prune', { removed: [id(3)] }],
        ['project.checkpoint.pin', { pin: { pinId: id(4), checkpointId: id(3), owner: { kind: 'app', id: 'owner' }, createdAt: '2026-11-15T01:00:00Z', opaque: false, origin: null } }],
        ['project.checkpoint.unpin', { pinId: id(4), released: true }],
        ['project.operation.seal', { operationId: id(5), state: 'SEALED', heads, foreignChanged: false, pendingTickets: 0 }],
        ['project.operation.complete', { operationId: id(5), state: 'COMPLETED', heads, foreignChanged: true }],
        ['project.checkpoint.restore', { checkpointId: id(3), heads, musicalChanged: false, historyBarrier: true, operationId: id(5) }],
    ] as const)('validates exact durable %s lifecycle values', (method, value) => {
        const response = reply();
        delete response.operationGrant;
        response.receipt.method = method;
        response.receipt.value = JSON.parse(JSON.stringify(value));
        expect(() => parseCheckpointReply(response, { request: identity, method })).not.toThrow();
        response.receipt.durable = false;
        response.receipt.commit = null;
        expect(() => parseCheckpointReply(response, { request: identity, method })).toThrow();
    });
    test('prior-open operation status is suspended/terminal evidence with exact original seal request', async () => {
        const operation = { operationId: id(5), checkpointId: id(3), firstOpenEpoch: '0000000000000000', state: 'SUSPENDED', foreignChanged: false, pendingTickets: 0, settledHeads: null, sealRequest: null, pinId: id(4) };
        const s = setup({ ok: true, data: { apiVersion: 1, context, operation } });
        expect(await s.client.operationStatus(id(5))).toMatchObject({ ok: true });
        s.transport.mockResolvedValue({ ok: true, data: { apiVersion: 1, context, operation: { ...operation, state: 'ACTIVE' } } });
        expect(await s.client.operationStatus(id(5))).toMatchObject({ kind: 'invalid' });
        s.transport.mockResolvedValue({ ok: true, data: { apiVersion: 1, context, operation: { ...operation, sealRequest: { ...identity, logicalProjectId: id(99), firstOpenEpoch: operation.firstOpenEpoch } } } });
        expect(await s.client.operationStatus(id(5))).toMatchObject({ kind: 'invalid' });
    });
    test('batch request notes use the request cap rather than the 4 KiB receipt cap', async () => {
        const route = rt('musicalBatchV1');
        const notes = Array.from({ length: 256 }, (_, i) => ({ start: i * 48000, dur: 24000, pitch: 60, vel: 100 }));
        const member = { command: 'clip.editNotes', params: { clipId: id(7), remove: [], add: notes } };
        expect(Buffer.byteLength(JSON.stringify(member))).toBeGreaterThan(4096);
        const s = setup({ ok: true, data: owned(route, { members: [{ index: 0, command: 'clip.editNotes', entityIds: [id(7)] }] }) });
        const call = s.client.prepareOwned(route, { command: 'intent.batch', params: { intents: [member] } }, { operationId: id(5), capability: secret }, id(2));
        expect(await s.client.dispatch(call)).toMatchObject({ ok: true });
        expect(s.transport.mock.calls[0][1]).toMatchObject({ params: { intents: [member] } });
        expect(JSON.stringify(s.events)).not.toContain('pitch');
    });
    test.each(['pending', 'unknown', 'refused'] as const)('owned %s requires its exact settled/effect contract', state => {
        const route = rt('externalInstrumentStateV1');
        const response = owned(route, { trackId: id(6) });
        response.receipt.state = state;
        response.receipt.error = state === 'refused' ? { errorCode: 'CHECKPOINT_OPERATION_FOREIGN', details: {} } : null;
        response.receipt.value!.settled = state === 'refused';
        response.receipt.value!.effect = 'partial';
        expect(() => parseCheckpointReply(response, { request: identity, route })).not.toThrow();
        response.receipt.value!.settled = state !== 'refused';
        expect(() => parseCheckpointReply(response, { request: identity, route })).toThrow();
        response.receipt.value!.settled = state === 'refused';
        response.receipt.value!.effect = state === 'refused' ? 'unknown' : 'none';
        expect(() => parseCheckpointReply(response, { request: identity, route })).toThrow();
    });
});
