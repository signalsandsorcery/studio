/** @jest-environment node */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { IntentInFlightStore, _setIntentInFlightStoreForTests } from '../core-intent-inflight';
import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';
import { JobManager } from '../job-manager';
import { runInCoreOperationGuard, composeCoreOperationGuards } from '../core-operation-guard';
import { beginCoreMutation, observeCoreMutations, inheritCoreMutationObserver, type CoreMutationEvidence } from '../core-mutation-evidence';
import { makeCoreIntentClient, type CoreIntentEngine } from '../core-intents';
import { coreState } from './fixtures/core-s4-fake-core';
import { setCurrentCoreProject } from '../core-project-state';
const EPOCH = 'aaaaaaaaaaaaaaaa';
let scratch: string;
beforeEach(() => { scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'composition-evidence-')); _setIntentInFlightStoreForTests(new IntentInFlightStore(path.join(scratch, 'outbox.json'))); });
afterEach(() => { setCurrentCoreProject(null); _setIntentInFlightStoreForTests(null); fs.rmSync(scratch, { recursive: true, force: true }); });
function scope(): { guard: () => void; cancel: () => void; evidence: CoreMutationEvidence[] } {
  setCurrentCoreProject(coreState({ openEpoch: EPOCH })); let cancelled = false;
  const guard = (): void => { if (cancelled) throw new Error('cancelled'); };
  const evidence: CoreMutationEvidence[] = []; observeCoreMutations(guard, e => { const i = evidence.findIndex(x => x.request === e.request); if (i < 0) evidence.push(e); else evidence[i] = e; });
  return { guard, cancel: () => { cancelled = true; }, evidence };
}
describe('core monotonic jobs and attributed received mutations', () => {
  it('prevents every late status mutation and keeps failure payload; a default job that was cancelled stays cancelled too', () => {
    const m = new JobManager(); const id = m.createJob({ operation: 'core', terminalPolicy: 'monotonic' });
    m.cancel(id); m.updateProgress(id, 80); m.complete(id, {}); m.completeWithNextSteps(id, {}, [{ description: 'late', priority: 'primary', cli: 'late' }]); m.fail(id, 'late');
    expect(m.getJob(id)).toMatchObject({ status: 'cancelled' }); expect(m.getJob(id)?.terminalNextSteps).toBeUndefined();
    m.retainEvidence(id, { sceneId: 'acknowledged' }); expect(m.getJob(id)?.result).toEqual({ sceneId: 'acknowledged' });
    expect(() => m.assertActiveMonotonic(id)).toThrow(); m.cleanup(-1); m.retainEvidence(id, { later: true }); expect(m.getJob(id)).toBeUndefined();
    const plain = m.createJob('plain'); m.cancel(plain); m.complete(plain, { legacy: true }); expect(m.getJob(plain)?.status).toBe('cancelled');
    const failed = m.createJob('failure'); m.fail(failed, 'no', undefined, { retained: true }); expect(m.getJob(failed)?.result).toEqual({ retained: true });
  });
  it('records valid scene acknowledgment before cancellation refuses client continuation', async () => {
    const s = scope();
    const client = makeCoreIntentClient(async () => ({ coreIntentSubmit: async () => { s.cancel(); return { ok: true, data: { seq: 4, scope: ['scene:created'], result: { sceneId: 'requested' }, openEpoch: EPOCH } }; } }) as unknown as CoreIntentEngine);
    const r = await runInCoreOperationGuard(s.guard, () => client.submit({ command: 'scene.insert', params: { scene: { id: 'requested' } } }, { actor: 'agent:test', group: 'plan:test' }));
    expect(r.ok).toBe(false); expect(s.evidence).toEqual([expect.objectContaining({ outcome: 'accepted', requestedIds: { sceneId: 'requested' }, ids: { sceneId: 'requested' }, actor: 'agent:test', group: 'plan:test' })]);
  });
  it('keeps lost reply requested IDs separate from accepted resources', async () => {
    const s = scope(); const client = makeCoreIntentClient(async () => ({ coreIntentSubmit: async () => ({ ok: false, errorCode: 'RPC_TIMEOUT', error: 'lost' }) }) as unknown as CoreIntentEngine);
    await runInCoreOperationGuard(s.guard, () => client.submit({ command: 'track.insert', params: { track: { id: 'requested-track' } } }, { actor: 'app' }));
    expect(s.evidence[0]).toMatchObject({ outcome: 'unknown', requestedIds: { trackId: 'requested-track' } }); expect(s.evidence[0].ids).toBeUndefined();
  });
  it('retains integer plugin.load acknowledgment and rejects malformed or wrong-session replies', () => {
    const s = scope();
    runInCoreOperationGuard(s.guard, () => {
      beginCoreMutation('plugin.load', { trackId: 'track' })!({ ok: true, data: 0 });
      expect(() => beginCoreMutation('plugin.load')!({ ok: true, data: {} })).toThrow('UNCERTAIN');
      expect(() => beginCoreMutation('scene.insert')!({ ok: true, data: { seq: 4, openEpoch: 'bbbbbbbbbbbbbbbb' } })).toThrow('UNCERTAIN');
    });
    expect(s.evidence.map(e => e.outcome)).toEqual(['accepted', 'unknown', 'unknown']); expect(s.evidence[0].pluginIndex).toBe(0);
  });
  it.each([
    { seq: 4, scope: ['track:t:data'], ref: 'data/' + 'a'.repeat(64) + '.json', openEpoch: EPOCH },
    { changed: false, headSeq: 4, ref: 'data/' + 'a'.repeat(64) + '.json', openEpoch: EPOCH },
  ])('accepts only applied/unchanged panel truth acknowledgments %#', raw => {
    const s = scope(); runInCoreOperationGuard(s.guard, () => beginCoreMutation('entity.putData', { target: { kind: 'track', id: 't' }, value: 'prompt' })!({ ok: true, data: { raw, ref: raw.ref, seq: 'seq' in raw ? raw.seq : null } }));
    expect(s.evidence[0].outcome).toBe('accepted');
  });
  it.each([{ cached: true }, { queued: true }, { seq: -1, scope: [], ref: null }, { seq: 4, scope: ['track:other:data'], ref: 'data/' + 'a'.repeat(64) + '.json', openEpoch: EPOCH }, { seq: 4, scope: ['track:t:data'], ref: 'data/' + 'a'.repeat(64) + '.json', openEpoch: 'bbbbbbbbbbbbbbbb' }])('refuses unknown/misattributed panel acknowledgment %#', raw => {
    const s = scope(); expect(() => runInCoreOperationGuard(s.guard, () => beginCoreMutation('entity.putData', { target: { kind: 'track', id: 't' }, value: 'prompt' })!({ ok: true, data: { raw, seq: 4, ref: null } }))).toThrow('UNCERTAIN'); expect(s.evidence[0].outcome).toBe('unknown');
  });
  it('explicitly inherits receipts only into operation-child guards, not shared hydration replacement', () => {
    const s = scope(); const child = composeCoreOperationGuards(s.guard, () => undefined); inheritCoreMutationObserver(s.guard, child);
    runInCoreOperationGuard(child, () => beginCoreMutation('data.put')!({ ok: true, data: { ref: 'data/' + 'a'.repeat(64) + '.json' } }));
    runInCoreOperationGuard(() => undefined, () => expect(beginCoreMutation('data.put')).toBeUndefined());
    expect(s.evidence).toHaveLength(1);
  });
});

it('composition panel writes await applied mapping/large-field offload and preserve actor/group/undo', async () => {
  const { FakeCoreS6, installFakeCoreS6, uninstallFakeCoreS6 } = await import('./fixtures/core-s6-fake-core');
  const { makeCorePanelDataStorage } = await import('../core-panel-data-storage');
  const { IDS } = await import('./fixtures/core-s3-transcripts');
  const fake = installFakeCoreS6(new FakeCoreS6(), { openEpoch: EPOCH });
  const put = fake.coreEntityPutData.bind(fake);
  jest.spyOn(fake, 'coreEntityPutData').mockImplementation(async params => { const r = await put(params); return r.ok ? { ok: true, data: { ...(r.data as Record<string, unknown>), openEpoch: EPOCH } } : r; });
  try {
    const s = scope(); const storage = makeCorePanelDataStorage();
    await runInCoreOperationGuard(s.guard, () => storage.set({ pluginId: 'sas-synth', actor: 'agent:original', group: 'plan:original' }, { kind: 'scene', sceneId: IDS.verse }, `track:${IDS.lead}:prompt`, 'prompt'));
    expect(fake.calls.filter(c => c.method === 'entity.putData').at(-1)?.params).toMatchObject({ target: { kind: 'track', id: IDS.lead }, key: 'sas-synth/prompt', actor: 'agent:original', group: 'plan:original', undo: true, value: 'prompt' });
    await runInCoreOperationGuard(s.guard, () => storage.set({ pluginId: 'sas-synth', actor: 'agent:original', group: 'plan:original' }, { kind: 'scene', sceneId: IDS.verse }, `track:${IDS.lead}:presetState`, { state: 'A'.repeat(300 * 1024) }));
    expect(fake.calls.some(c => c.method === 'data.put')).toBe(true);
    expect(s.evidence.filter(e => e.method === 'entity.putData').every(e => e.outcome === 'accepted')).toBe(true);
    expect(JSON.stringify(s.evidence).length).toBeLessThan(4096);
  } finally { uninstallFakeCoreS6(); jest.restoreAllMocks(); }
});

it('composition panel wrong-epoch reply cannot mark write context or run later writes', async () => {
  const { FakeCoreS6, installFakeCoreS6, uninstallFakeCoreS6 } = await import('./fixtures/core-s6-fake-core');
  const { makeCorePanelDataStorage } = await import('../core-panel-data-storage'); const { runInCoreWrite } = await import('../core-write-context'); const { IDS } = await import('./fixtures/core-s3-transcripts');
  const fake = installFakeCoreS6(new FakeCoreS6(), { openEpoch: EPOCH }); const put = fake.coreEntityPutData.bind(fake);
  jest.spyOn(fake, 'coreEntityPutData').mockImplementation(async params => { const r = await put(params); return r.ok ? { ok: true, data: { ...(r.data as Record<string, unknown>), openEpoch: 'bbbbbbbbbbbbbbbb' } } : r; });
  try {
    const s = scope(); const storage = makeCorePanelDataStorage(); const context = { actor: 'app', seqs: [] as number[], wrote: false };
    await expect(runInCoreOperationGuard(s.guard, () => runInCoreWrite(context, () => storage.set({ pluginId: 'sas-synth', actor: 'app' }, { kind: 'scene', sceneId: IDS.verse }, `track:${IDS.lead}:prompt`, 'prompt')))).rejects.toThrow('UNCERTAIN');
    expect(context.wrote).toBe(false); expect(s.evidence[0].outcome).toBe('unknown');
  } finally { uninstallFakeCoreS6(); jest.restoreAllMocks(); }
});

it('real save client records received durable acknowledgment before cancellation, with no subsequent continuation', async () => {
  const { makeCoreProjectClient } = await import('../core-project-client');
  const s = scope();
  const client = makeCoreProjectClient(async () => ({ coreProjectSave: async () => { s.cancel(); return { ok: true, data: { success: true, openEpoch: EPOCH } }; } }) as unknown as import('../core-project-client').CoreProjectEngine, () => () => undefined);
  await expect(runInCoreOperationGuard(s.guard, () => client.save())).rejects.toThrow('cancelled');
  expect(s.evidence).toEqual([expect.objectContaining({ method: 'project.save', outcome: 'accepted' })]);
});
it.each([{ ok: true, data: {} }, { ok: false, errorCode: 'RPC_TIMEOUT', error: 'lost' }, { ok: true, data: { success: true, openEpoch: 'bbbbbbbbbbbbbbbb' } }])('real save client never claims unknown or wrong-session save %#', async reply => {
  const { makeCoreProjectClient } = await import('../core-project-client'); const s = scope();
  const client = makeCoreProjectClient(async () => ({ coreProjectSave: async () => reply }) as unknown as import('../core-project-client').CoreProjectEngine, () => () => undefined);
  const result = await runInCoreOperationGuard(s.guard, () => client.save()).catch(e => String(e));
  expect(typeof result === 'string' || !result.ok).toBe(true); expect(s.evidence[0].outcome).toBe('unknown');
});

it('real intent client requires the native creation result ID, preserving default parser behavior outside scope', async () => {
  const s = scope(); const client = makeCoreIntentClient(async () => ({ coreIntentSubmit: async () => ({ ok: true, data: { seq: 4, scope: ['scene:requested'], result: {}, openEpoch: EPOCH } }) }) as unknown as CoreIntentEngine);
  const intent = { command: 'scene.insert', params: { scene: { id: 'requested' } } };
  expect(await runInCoreOperationGuard(s.guard, () => client.submit(intent, { actor: 'app' }))).toMatchObject({ ok: false, errorCode: 'UNCERTAIN' });
  expect(s.evidence[0]).toMatchObject({ outcome: 'unknown', requestedIds: { sceneId: 'requested' } });
  expect((await client.submit(intent, { actor: 'app' })).ok).toBe(true);
});
