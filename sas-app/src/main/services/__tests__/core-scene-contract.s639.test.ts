/** @jest-environment node */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { FakeCoreS6, installFakeCoreS6, uninstallFakeCoreS6 } from './fixtures/core-s6-fake-core';
import { IDS } from './fixtures/core-s3-transcripts';
import { _setCoreAppDataClientForTests, makeCoreAppDataClient } from '../core-app-data';
import { activeCoreDocument, coreCurrentProjectResponse } from '../core-document-runtime';
import { getCurrentCoreProject, setCurrentCoreProject } from '../core-project-state';
import { hydrateCoreSceneContract, coreSceneContractSnapshot, reconcileCoreSceneContracts, requireCoreSceneContract, watchCoreSceneContracts } from '../core-scene-contract-service';
import { runInCoreOperationGuard } from '../core-operation-guard';
import { coreContractViewFields } from '../../../music-engine/services/core-scene-contract-view';
const REF = 'data/' + 'a'.repeat(64) + '.json'; const NEXT = 'data/' + 'b'.repeat(64) + '.json';
let reads: string[][]; let refresh: ReturnType<typeof jest.fn>;
const scene = () => activeCoreDocument()!.doc.project.decks.flatMap(d => d.scenes).find(s => s.id === IDS.verse)!;
function setRef(ref: string | null): void { if (ref === null) delete scene().data['app/scene-contract']; else scene().data['app/scene-contract'] = { ref, undo: true }; reconcileCoreSceneContracts(); }
beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined); installFakeCoreS6(new FakeCoreS6()); reads = []; refresh = jest.fn(); watchCoreSceneContracts(refresh);
  _setCoreAppDataClientForTests(makeCoreAppDataClient(async () => ({ coreAppDataCall: async (_method, params) => { reads.push(params.refs as string[]); return { ok: true, data: { values: { [REF]: { version: 1, prompt: 'original' }, [NEXT]: { version: 1, prompt: 'replacement' } }, missing: [] } }; } })));
});
afterEach(() => { uninstallFakeCoreS6(); jest.restoreAllMocks(); });
describe('core prompt authoritative captured-ref hydration', () => {
  it('hydrates once per ref and publishes ready without changing document seq', async () => {
    const seq = activeCoreDocument()!.doc.seq; setRef(REF); await hydrateCoreSceneContract(IDS.verse);
    expect(coreSceneContractSnapshot(scene())).toMatchObject({ status: 'ready', prompt: 'original', ref: REF }); expect(refresh).toHaveBeenCalledWith(IDS.verse);
    reconcileCoreSceneContracts(); await hydrateCoreSceneContract(IDS.verse); expect(reads).toHaveLength(1); expect(activeCoreDocument()!.doc.seq).toBe(seq);
    expect(coreCurrentProjectResponse()).toMatchObject({ success: true, project: { scenes: expect.arrayContaining([expect.objectContaining({ id: IDS.verse, contract_prompt: 'original', coreContract: expect.objectContaining({ status: 'ready' }) })]) } });
  });
  it('ref deletion and undo/redo clear/restore through the real DTO mapping', async () => {
    setRef(REF); await hydrateCoreSceneContract(IDS.verse); setRef(null);
    expect({ contractPrompt: 'previous', ...coreContractViewFields({ coreContract: coreSceneContractSnapshot(scene()) }) }.contractPrompt).toBeNull();
    setRef(REF); await hydrateCoreSceneContract(IDS.verse); expect(coreSceneContractSnapshot(scene()).prompt).toBe('original'); setRef(null); expect(coreSceneContractSnapshot(scene()).status).toBe('absent');
  });
  it('discarded old-ref completion cannot replace current text', async () => {
    let release!: (r: unknown) => void;
    const client = makeCoreAppDataClient(async () => ({ coreAppDataCall: async (_method, params) => {
      if ((params.refs as string[])[0] === REF) return await new Promise(resolve => { release = resolve as typeof release; }) as { ok: true; data: unknown };
      return { ok: true, data: { values: { [NEXT]: { version: 1, prompt: 'new' } }, missing: [] } };
    } })); _setCoreAppDataClientForTests(client);
    setRef(REF); const old = hydrateCoreSceneContract(IDS.verse); await Promise.resolve(); await Promise.resolve();
    setRef(NEXT); await hydrateCoreSceneContract(IDS.verse); release({ ok: true, data: { values: { [REF]: { version: 1, prompt: 'old' } }, missing: [] } }); await old;
    expect(coreSceneContractSnapshot(scene())).toMatchObject({ ref: NEXT, prompt: 'new' });
  });
  it('shared hydration survives caller cancellation, but caller read still refuses', async () => {
    let cancelled = false; let release!: (r: unknown) => void;
    _setCoreAppDataClientForTests(makeCoreAppDataClient(async () => ({ coreAppDataCall: async () => await new Promise(resolve => { release = resolve as typeof release; }) as { ok: true; data: unknown } })));
    scene().data['app/scene-contract'] = { ref: REF, undo: true };
    const reading = runInCoreOperationGuard(() => { if (cancelled) throw new Error('job cancelled'); }, () => requireCoreSceneContract(IDS.verse));
    await Promise.resolve(); await Promise.resolve(); cancelled = true;
    release({ ok: true, data: { values: { [REF]: { version: 1, prompt: 'shared' } }, missing: [] } });
    await expect(reading).rejects.toThrow('job cancelled'); expect(coreSceneContractSnapshot(scene())).toMatchObject({ status: 'ready', prompt: 'shared' });
  });
  it.each(['missing', 'invalid', 'error'])('keeps %s unavailable, never absent, without retry spin', async status => {
    _setCoreAppDataClientForTests(makeCoreAppDataClient(async () => ({ coreAppDataCall: async () => { reads.push([REF]); return status === 'error' ? { ok: false, errorCode: 'ENGINE_BUSY', error: 'read failed' } : { ok: true, data: { values: status === 'missing' ? {} : { [REF]: { version: 999, prompt: 'bad' } }, missing: status === 'missing' ? [REF] : [] } }; } })));
    setRef(REF); await hydrateCoreSceneContract(IDS.verse); expect(coreSceneContractSnapshot(scene()).status).toBe(status);
    await expect(requireCoreSceneContract(IDS.verse)).rejects.toThrow('CONTRACT_PROMPT_UNAVAILABLE'); expect(reads).toHaveLength(1);
    expect(coreContractViewFields({ coreContract: coreSceneContractSnapshot(scene()) }).contractPrompt).toBeNull();
  });
  it('same-package reopen discards old session completion', async () => {
    let release!: (r: unknown) => void; let n = 0;
    _setCoreAppDataClientForTests(makeCoreAppDataClient(async () => ({ coreAppDataCall: async () => { if (++n === 1) return await new Promise(resolve => { release = resolve as typeof release; }) as { ok: true; data: unknown }; return { ok: true, data: { values: { [REF]: { version: 1, prompt: 'reopened' } }, missing: [] } }; } })));
    setRef(REF); const old = hydrateCoreSceneContract(IDS.verse); await Promise.resolve(); await Promise.resolve();
    const p = getCurrentCoreProject()!; setCurrentCoreProject({ ...p, openedAt: p.openedAt + 1 }); await hydrateCoreSceneContract(IDS.verse);
    release({ ok: true, data: { values: { [REF]: { version: 1, prompt: 'stale' } }, missing: [] } }); await old;
    expect(coreSceneContractSnapshot(scene()).prompt).toBe('reopened');
  });
});

it('keeps the active prompt ready over the byte cap while bounding hydration concurrency', async () => {
  const doc = activeCoreDocument()!.doc; const template = scene();
  const refs = Array.from({ length: 10 }, (_, i) => 'data/' + i.toString(16).repeat(64) + '.json');
  const scenes = refs.map((ref, i) => ({ ...JSON.parse(JSON.stringify(template)) as typeof template, id: i === 0 ? IDS.verse : `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, data: { 'app/scene-contract': { ref, undo: true } } }));
  doc.project.decks[0].scenes = scenes; doc.session.decks['loop-a'].activeSceneId = IDS.verse;
  let active = 0; let peak = 0;
  _setCoreAppDataClientForTests(makeCoreAppDataClient(async () => ({ coreAppDataCall: async (_method, p) => {
    active++; peak = Math.max(peak, active); await new Promise(resolve => setImmediate(resolve)); active--;
    const ref = (p.refs as string[])[0]; return { ok: true, data: { values: { [ref]: { version: 1, prompt: ref + 'x'.repeat(900 * 1024) } }, missing: [] } };
  } })));
  reconcileCoreSceneContracts(); expect(coreSceneContractSnapshot(scenes[1]).status).toBe('unrequested');
  await Promise.all(scenes.map(s => hydrateCoreSceneContract(s.id)));
  expect(peak).toBeLessThanOrEqual(4); expect(coreSceneContractSnapshot(scenes[0]).status).toBe('ready');
  doc.session.decks['loop-a'].activeSceneId = scenes[1].id; reconcileCoreSceneContracts(); await hydrateCoreSceneContract(scenes[1].id);
  expect(coreSceneContractSnapshot(scenes[1]).status).toBe('ready');
});

it('pins the concrete scene across focus changes during context hydration', async () => {
  const { readCoreMusicalContextFor } = await import('../core-musical-context');
  const doc = activeCoreDocument()!.doc; doc.session.decks['loop-a'].activeSceneId = IDS.verse;
  scene().data['app/scene-contract'] = { ref: REF, undo: true };
  let release!: (r: unknown) => void;
  _setCoreAppDataClientForTests(makeCoreAppDataClient(async () => ({ coreAppDataCall: async () => await new Promise(resolve => { release = resolve as typeof release; }) as { ok: true; data: unknown } })));
  const read = readCoreMusicalContextFor(undefined); await Promise.resolve(); await Promise.resolve();
  doc.session.decks['loop-a'].activeSceneId = IDS.chorus;
  release({ ok: true, data: { values: { [REF]: { version: 1, prompt: 'Verse original' } }, missing: [] } });
  expect((await read)?.contractPrompt).toBe('Verse original');
});

it('a new unread ref during the context await is unavailable, never fabricated absence', async () => {
  const { readCoreMusicalContextFor } = await import('../core-musical-context');
  scene().data['app/scene-contract'] = { ref: REF, undo: true }; let release!: (r: unknown) => void;
  _setCoreAppDataClientForTests(makeCoreAppDataClient(async () => ({ coreAppDataCall: async () => await new Promise(resolve => { release = resolve as typeof release; }) as { ok: true; data: unknown } })));
  const read = readCoreMusicalContextFor(IDS.verse); await Promise.resolve(); await Promise.resolve();
  scene().data['app/scene-contract'] = { ref: NEXT, undo: true };
  release({ ok: true, data: { values: { [REF]: { version: 1, prompt: 'old' } }, missing: [] } });
  await expect(read).rejects.toThrow('CONTRACT_PROMPT_UNAVAILABLE');
});
