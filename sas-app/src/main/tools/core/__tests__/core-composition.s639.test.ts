/** @jest-environment node */
/** S-639 composition public definitions on a synthetic core: no UI, DB, engine socket, plugins, or live LLM. */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { OperationResult } from '../../../../shared/types/tool-registry.types';

jest.mock('../../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => { throw new Error('legacy engine forbidden'); }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
const mockLegacySavePrompt = jest.fn<(...args: unknown[]) => Promise<void>>();
jest.mock('../../../../music-engine/services/project-binding-service', () => ({ projectBindingService: { getCurrentProject: () => null, listScenesInCurrentProject: () => [], saveSceneContractPrompt: (...args: unknown[]) => mockLegacySavePrompt(...args) } }));
const mockUserData = { dir: '/nonexistent' };
jest.mock('../../../../shared/paths', () => ({ ...jest.requireActual<typeof import('../../../../shared/paths')>('../../../../shared/paths'), getConsistentUserDataPath: () => mockUserData.dir }));
jest.mock('electron-store', () => class { get(): undefined { return undefined; } set(): void {} });
const mockIpcHandlers = new Map<string, (...args: unknown[]) => unknown>();
jest.mock('electron', () => ({ ipcMain: { handle: (name: string, fn: (...args: unknown[]) => unknown) => mockIpcHandlers.set(name, fn), on: jest.fn() }, BrowserWindow: { getAllWindows: () => [] }, app: { getPath: () => mockUserData.dir, getVersion: () => 'test', getName: () => 'sas-test', isPackaged: false, getAppPath: () => '/nonexistent' } }));
const mockLLM = { isAvailable: () => true, generateMIDI: jest.fn<(...args: unknown[]) => Promise<unknown>>(), generate: jest.fn<(...args: unknown[]) => Promise<unknown>>() };
jest.mock('../../../services/llm-service', () => ({ getLLMService: () => mockLLM }));
jest.mock('../../../tracking/midi-generation-tracker', () => ({ midiGenerationTracker: { startGeneration: jest.fn(), setLLMAvailable: jest.fn(), trackGenerationContext: jest.fn(), trackLLMRequest: jest.fn(), trackLLMResponse: jest.fn(), trackValidation: jest.fn(), trackInsertion: jest.fn(), completeGeneration: () => null } }));
const mockPreset = { getRandomPreset: jest.fn<(...args: unknown[]) => Promise<unknown>>() };
jest.mock('../../../../music-engine/services/engine-preset-service', () => ({ enginePresetService: { getCategories: async () => ['Basses', 'Keys', 'Kicks'], getRandomPreset: (...args: unknown[]) => mockPreset.getRandomPreset(...args) } }));
jest.mock('../../../../music-engine/services/simulacrum-preset-service', () => ({
  simulacrumPresetService: { getCategories: async () => ['Basses', 'Keys', 'Kicks'], getRandomPreset: (...args: unknown[]) => mockPreset.getRandomPreset(...args) },
  OFFICIAL_SIMULACRUM_CATEGORIES: ['Basses', 'Keys', 'Kicks'],
}));
const mockPreview = { render: jest.fn<(...args: unknown[]) => Promise<unknown>>() };
jest.mock('../../../services/core-scene-export', () => ({ coreGetOrRenderPreview: (...args: unknown[]) => mockPreview.render(...args) }));
jest.mock('../../../services/scene-service', () => ({ ALLOWED_SCENE_BARS: [2, 4, 8, 16], createSceneWithEngine: () => { throw new Error('legacy scene forbidden'); }, deleteSceneWithEngine: () => { throw new Error('legacy delete forbidden'); } }));
jest.mock('../../../services/track-service', () => ({ createTrackWithEngine: () => { throw new Error('legacy track forbidden'); } }));
jest.mock('../../../services/audio-preview-service', () => ({ getOrRender: () => { throw new Error('legacy preview forbidden'); } }));
const mockPanel = { max: 16, meter: jest.fn<(id: string) => Promise<void>>() };
const mockHost = { calls: [] as Array<{ owner: string; method: string; args: unknown[]; group?: string; sceneId?: string }>, answer: async (_method: string, _args: unknown[]): Promise<unknown> => undefined };
jest.mock('../../../ipc-plugin-host', () => ({ panelMaxTracks: () => mockPanel.max, assertPanelSceneMeter: (id: string) => mockPanel.meter(id), invokePluginHostMethod: async (owner: string, method: string, args: unknown[], sceneId?: string) => { const { currentCoreWrite } = jest.requireActual<typeof import('../../../services/core-write-context')>('../../../services/core-write-context'); mockHost.calls.push({ owner, method, args, group: currentCoreWrite()?.group, sceneId }); return mockHost.answer(method, args); } }));
// Classification uses synthetic instruments; never reads a real installed plugin or scan cache.
jest.mock('../../../services/core-plugin-hosting', () => ({ ...jest.requireActual<typeof import('../../../services/core-plugin-hosting')>('../../../services/core-plugin-hosting'), coreTrackInstrumentKind: async () => ({ kind: 'none' }) }));

const mockContract = jest.fn<(...args: unknown[]) => Promise<Record<string, unknown>>>();
jest.mock('../../../../music-engine/services/contract-prompt-service', () => ({ generateContractFromPrompt: (...args: unknown[]) => mockContract(...args) }));
const mockSave = jest.fn<() => Promise<{ success: boolean; error?: string }>>();
jest.mock('../../../services/core-project-session', () => ({ saveCoreProject: () => mockSave() }));
import { registerProjectBindingHandlers } from '../../../handlers/project-binding';
import { newPageUndoStep } from '../../../../shared/utils/page-undo-step';
import { undo, redo } from '../../../services/undo-service';
import { forgetCoreStepNames } from '../../../services/core-step-labels';
import { composeContractTool } from '../../../workflows/compose-contract-tool';
import { scene_generate_contract as sceneGenerateContractTool } from '../../core-ui-parity-tools';
import { composeSceneTool } from '../../../workflows/compose-scene-tool';
import { make_beat as makeBeatTool } from '../../../workflows/creative/make-beat';
import { ToolRegistry } from '../../../services/tool-registry';
import { IntentLog } from '../../../services/intent-log';
import { FakeCoreS6, installFakeCoreS6, uninstallFakeCoreS6 } from '../../../services/__tests__/fixtures/core-s6-fake-core';
import { IDS } from '../../../services/__tests__/fixtures/core-s3-transcripts';
import { getCurrentCoreProject, setCurrentCoreProject } from '../../../services/core-project-state';
import { activeCoreDocument, peekCoreDocumentStore } from '../../../services/core-document-runtime';
import { JobManager } from '../../../services/job-manager';
import { writeCoreSceneContract, requireCoreSceneContract, coreSceneContractSnapshot } from '../../../services/core-scene-contract-service';
import { coreContractViewFields } from '../../../../music-engine/services/core-scene-contract-view';
import { getSharedEngine } from '../../../../audio-engine/engine-client';
import type { BridgeResult } from '../../../../audio-engine/bridge-interface';
import { until } from '../../../services/__tests__/fixtures/until';
type Json = Record<string, unknown>;
const EPOCH = 'aaaaaaaaaaaaaaaa';
class CompositionCore extends FakeCoreS6 {
  afterWrite?: () => void;
  lostCommand?: string;
  missingResultFor?: string;
  override initialSnapshot(): Json { return { ...super.initialSnapshot(), openEpoch: EPOCH }; }
  override projectClient(): ReturnType<FakeCoreS6['projectClient']> {
    const client = super.projectClient(); const snapshot = client.snapshot!;
    client.snapshot = async () => { const r = await snapshot(); if (r.ok) { (r.data.raw as Json).openEpoch = EPOCH; r.data.head.openEpoch = EPOCH; } return r; };
    return client;
  }
  override async coreIntentSubmit(params: Json): Promise<BridgeResult<unknown>> {
    if (params.command === this.lostCommand) { this.dropAfterSend = true; this.lostCommand = undefined; }
    const r = await super.coreIntentSubmit(params);
    if (r.ok) r.data = { ...(r.data as Json), openEpoch: EPOCH, ...(this.missingResultFor === params.command ? { result: {} } : {}) };
    const after = this.afterWrite; this.afterWrite = undefined; after?.();
    return r;
  }
  protected override publish(name: string, params: Json): void { super.publish(name, { ...params, openEpoch: EPOCH }); }
  sceneData(id: string): Json { return this.scene(id)!; }
  protected override apply(command: string, p: Json): ReturnType<FakeCoreS6['apply']> {
    if (command === 'entity.setData') {
      const s = this.scene(String((p.target as Json).id));
      if (!s) return { ok: false, errorCode: 'NOT_FOUND', error: 'scene gone' };
      const data = s.data as Json; const prior = (data[String(p.key)] as Json | undefined)?.ref ?? null;
      if (prior !== p.ifRef) return { ok: false, errorCode: 'DATA_CONFLICT', error: 'changed ref' };
      if (p.ref === null) delete data[String(p.key)]; else data[String(p.key)] = { ref: p.ref, undo: true, blobs: [] };
      return { scope: [`scene:${String(s.id)}:data`], result: {} };
    }
    if (command === 'track.insert') {
      const t: Json = { ...(p.track as Json), clipId: `clip-${String((p.track as Json).id)}` };
      (this.scene(String(p.sceneId))!.tracks as Json[]).push(t); this.clips.set(String(t.clipId), []);
      return { scope: [`track:${String(t.id)}`], result: { trackId: t.id } };
    }
    return super.apply(command, p);
  }
}
let fake: CompositionCore; let dir: string;
const registry = ToolRegistry.getInstance(); const manager = JobManager.getInstance();
const run = (name: string, params: Json): Promise<OperationResult> => registry.execute(name, params, { provenance: 'agent', actor: { participantId: 'composition-test', kind: 'agent', surface: 'internal', verified: true } });
async function done(name: string, params: Json): Promise<{ envelope: OperationResult; job: NonNullable<ReturnType<JobManager['getJob']>>; result: OperationResult }> {
  const envelope = await run(name, params); expect(envelope.success).toBe(true);
  const job = await manager.waitForCompletion(String(envelope.changes!.jobId));
  return { envelope, job, result: job.result as OperationResult };
}
const track = { name: 'Lead', role: 'lead', prompt: 'bright melody' };
const contract = (bars = 4, meter = '4/4'): Json => ({ success: true, parameters: { bpm: 118, key: { tonic: 'E', mode: 'minor' }, genre: 'Funk' }, chords: Array.from({ length: bars * Number(meter.split('/')[0]) }, () => 'E:min'), effectiveBars: bars, effectiveTimeSignature: meter });
function reopen(): void { const p = getCurrentCoreProject()!; setCurrentCoreProject({ ...p, openedAt: p.openedAt + 1 }); }
beforeEach(() => {
  for (const method of ['log', 'warn', 'error'] as const) jest.spyOn(console, method).mockImplementation(() => undefined);
  registerProjectBindingHandlers(); mockLegacySavePrompt.mockReset().mockResolvedValue(undefined);
  IntentLog.resetForTests(); dir = fs.mkdtempSync(path.join(os.tmpdir(), 's639-composition-')); mockUserData.dir = dir;
  fake = new CompositionCore(); installFakeCoreS6(fake, { openEpoch: EPOCH });
  registry.clear(); [composeContractTool, composeSceneTool, makeBeatTool].forEach(t => registry.register(t));
  mockPanel.max = 16; mockPanel.meter.mockReset().mockResolvedValue(undefined);
  mockContract.mockReset().mockResolvedValue(contract()); mockSave.mockReset().mockResolvedValue({ success: true });
  mockLLM.generateMIDI.mockReset().mockImplementation(async (...args) => { const request = args[0] as Json; return { meta: { role: request.role, key: request.key, mode: request.mode, bars: request.bars, time_signature: request.timeSignature, swing: 0 }, notes: [{ start_qn: 0, dur_qn: 1, pitch: 64, vel: 90 }] }; });
  mockLLM.generate.mockReset().mockResolvedValue('Keys');
  mockPreset.getRandomPreset.mockReset().mockResolvedValue({ name: 'Synthetic', category: 'keys-hi', state: 'synthetic' });
  mockHost.calls = []; mockHost.answer = async (method) => { if (method === 'createTrack') throw new Error('focus mutation forbidden'); return undefined; };
 jest.mocked(getSharedEngine).mockClear();
});
afterEach(() => { expect(getSharedEngine).not.toHaveBeenCalled(); uninstallFakeCoreS6(); registry.clear(); fs.rmSync(dir, { recursive: true, force: true }); jest.restoreAllMocks(); });
describe('core public composition', () => {
  it('composes a contract, persists typed prompt with CAS/retry identity, saves, and hydrates', async () => {
    const { job, result } = await done('compose_contract', { name: 'Verse new', description: 'funky' });
    expect(job.status).toBe('completed'); expect(result).toMatchObject({ success: true, changes: { sceneName: 'Verse new', barLength: 4, key: 'E', mode: 'minor', durable: true, bpmLocked: true, bpm: 120 } });
    const id = String(result.changes!.sceneId); await requireCoreSceneContract(id);
    expect(coreSceneContractSnapshot(activeCoreDocument()!.doc.project.decks.flatMap(d => d.scenes).find(s => s.id === id)!)).toMatchObject({ status: 'ready', prompt: 'funky' });
    const attach = fake.submits().find(p => p.command === 'entity.setData')!;
    expect(attach).toMatchObject({ actor: 'agent:composition-test', batchId: expect.any(String), firstBaseEpoch: EPOCH, params: { target: { kind: 'scene', id }, key: 'app/scene-contract', undo: true, ifRef: null } });
    expect(attach).not.toHaveProperty('baseSeq'); expect(new Set(fake.submits().map(p => p.group)).size).toBe(1); expect(mockSave).toHaveBeenCalledTimes(1);
  });
  it('composes tracks through real public definition and background explicit scene', async () => {
    const focused = activeCoreDocument()!.doc.session.decks['loop-a'].activeSceneId;
    const { job, result } = await done('compose_scene', { sceneName: 'New', description: 'funk', tracks: [track] });
    expect(job.status).toBe('completed'); expect(result.changes).toMatchObject({ midiSucceeded: ['Lead'], midiFailed: [], durable: true });
    expect(activeCoreDocument()!.doc.session.decks['loop-a'].activeSceneId).toBe(focused);
    expect(result.events?.at(-1)?.type).toBe('workflow:completed');
  });
  it('keeps make_beat plan-only synchronous and applies with truthful step counts', async () => {
    const plan = await run('make_beat', { planOnly: true, vibe: 'funk', roles: ['lead'] });
    expect(plan.changes).toMatchObject({ mode: 'plan_only' }); expect(fake.submits()).toHaveLength(0);
    const { job, result } = await done('make_beat', { vibe: 'funk', roles: ['lead'], key: 'A minor' });
    expect(job.status).toBe('completed'); expect(result.changes).toMatchObject({ mode: 'applied', appliedSteps: 3, totalSteps: 3, perStepChanges: { __compose_scene: { midiSucceeded: ['Lead'] } } });
  });
  it('retains mixed MIDI outcomes but fails all-failed jobs with IDs', async () => {
    mockLLM.generateMIDI.mockRejectedValue(new Error('synthetic failure'));
    const { job, result } = await done('compose_scene', { sceneName: 'Retained', description: 'funk', tracks: [track] });
    expect(job.status).toBe('failed'); expect(result.changes).toMatchObject({ resourcesRetained: true, createdTrackIds: [expect.any(String)], durable: false }); expect(mockSave).not.toHaveBeenCalled();
    expect(fake.submits().some(p => p.command === 'scene.remove' || p.command === 'track.remove')).toBe(false);
  });
  it('dependency delay restores original actor/group and failed dependencies do not run', async () => {
    const dep = manager.createJob('dependency'); const reply = await run('compose_contract', { name: 'Queued', description: 'funk', dependsOn: [dep] });
    expect(fake.submits()).toHaveLength(0); manager.complete(dep, {});
    const job = await manager.waitForCompletion(String(reply.changes!.jobId)); expect(job.status).toBe('completed');
    expect(fake.submits().every(p => p.actor === 'agent:composition-test')).toBe(true);
    const failed = manager.createJob('failed'); manager.fail(failed, 'no'); const before = fake.submits().length;
    const next = await done('compose_contract', { name: 'No writes', description: 'funk', dependsOn: [failed] }); expect(next.job.status).toBe('failed'); expect(fake.submits()).toHaveLength(before);
  });
  it('records a received scene ack before reopen, without later contract/data/save effects', async () => {
    fake.afterWrite = reopen;
    const { job, result } = await done('compose_contract', { name: 'Old', description: 'funk' });
    expect(job.status).toBe('failed'); expect(result.changes).toMatchObject({ createdSceneIds: [expect.any(String)], mutationEvidence: [expect.objectContaining({ method: 'scene.insert', outcome: 'accepted' })] });
    expect(mockContract).not.toHaveBeenCalled(); expect(mockSave).not.toHaveBeenCalled();
  });
  it('cancellation during contract is monotonic and retains only already acknowledged resources', async () => {
    let release!: (v: Json) => void; mockContract.mockImplementation(() => new Promise(resolve => { release = resolve; }));
    const reply = await run('compose_contract', { name: 'Cancel', description: 'funk' });
    const id = String(reply.changes?.jobId);
    await until(() => release, () => `${reply.message}; the job: ${JSON.stringify(manager.getJob(id))}`);
    manager.cancel(id); release(contract());
    await new Promise(resolve => setImmediate(resolve));
    const job = manager.getJob(id)!; expect(job.status).toBe('cancelled'); expect((job.result as OperationResult).changes).toMatchObject({ createdSceneIds: [expect.any(String)] });
    expect(fake.submits()).toHaveLength(1); expect(mockSave).not.toHaveBeenCalled();
  });
  it('conditional null clears only the declared prompt, blanks never clear', async () => {
    expect(await writeCoreSceneContract(IDS.verse, 'saved')).toMatchObject({ success: true, durable: false });
    const before = fake.submits().length;
    expect(await writeCoreSceneContract(IDS.verse, '  ')).toMatchObject({ success: false }); expect(fake.submits()).toHaveLength(before);
    expect(await writeCoreSceneContract(IDS.verse, null)).toMatchObject({ success: true, stored: false });
    const scene = activeCoreDocument()!.doc.project.decks.flatMap(d => d.scenes).find(s => s.id === IDS.verse)!;
    const view = coreSceneContractSnapshot(scene); expect(view.status).toBe('absent'); expect({ contractPrompt: 'old', ...coreContractViewFields({ coreContract: view }) }.contractPrompt).toBeNull();
    expect(coreContractViewFields({})).toEqual({});
  });
  it.each([{ name: '  ', description: 'funk' }, { name: 'New', description: ' ' }, { name: 'New', description: 'funk', barLength: 3 }])('rejects deterministic contract input before creation %#', async p => {
    const r = await run('compose_contract', p); expect(r.success).toBe(false); expect(fake.submits()).toHaveLength(0);
  });
});

describe('composition failure and existing nullable IPC boundaries', () => {
  it.each(['scene.insert', 'track.insert', 'intent.batch'])('lost %s reply retains requested identity as unknown, never acknowledged-created by inference', async command => {
    fake.lostCommand = command;
    const { job, result } = await done('compose_scene', { sceneName: 'Lost', description: 'funk', tracks: [track] });
    expect(job.status).toBe('failed'); expect(mockSave).not.toHaveBeenCalled();
    const items = result.changes!.mutationEvidence as Array<Json>;
    const lost = items.find(e => e.method === command && e.outcome === 'unknown')!; expect(lost).toBeDefined();
    if (command === 'scene.insert') { expect(lost.requestedIds).toHaveProperty('sceneId'); expect(result.changes!.createdSceneIds).toEqual([]); }
    if (command === 'track.insert') { expect(lost.requestedIds).toHaveProperty('trackId'); expect(result.changes!.createdTrackIds).toEqual([]); }
    if (command === 'intent.batch') expect(lost).toMatchObject({ batchId: expect.any(String), firstBaseEpoch: EPOCH, firstBaseSeq: expect.any(Number) });
    expect(fake.submits().filter(p => p.command === command)).toHaveLength(1);
  });
  it('preserves mixed MIDI successes and ordinary per-track failures', async () => {
    const generate = mockLLM.generateMIDI.getMockImplementation()!;
    mockLLM.generateMIDI.mockImplementation(async (...args) => { if ((args[0] as Json).role === 'lead') throw new Error('lead failed'); return generate(...args); });
    const { job, result } = await done('compose_scene', { sceneName: 'Mixed', description: 'funk', tracks: [track, { name: 'Bass', role: 'bass', prompt: 'deep' }] });
    expect(job.status).toBe('completed'); expect(result.changes).toMatchObject({ midiSucceeded: ['Bass'], midiFailed: [expect.objectContaining({ track: 'Lead' })], partial: true, durable: true });
  });
  it('writes the notes when a panel wrote something elsewhere in the song just before', async () => {
    // The app has not heard of that write yet, so the engine refuses the notes once and nothing is written by it.
    mockPreset.getRandomPreset.mockImplementation(async () => { fake.seq += 1; return { name: 'Synthetic', category: 'keys-hi', state: 'synthetic' }; });
    const { result } = await done('compose_scene', { sceneName: 'Busy', description: 'funk', tracks: [track] });
    expect(result).toMatchObject({ success: true, changes: { midiSucceeded: ['Lead'], midiFailed: [] } });
  });
  it('honors requested unlocked BPM and effective prompt bars/meter', async () => {
    for (const deck of fake.project.decks as Json[]) deck.scenes = []; installFakeCoreS6(fake, { openEpoch: EPOCH });
    mockContract.mockResolvedValue(contract(8, '3/4'));
    const { job, result } = await done('make_beat', { vibe: 'waltz', bpm: 130, roles: ['lead'] });
    expect(job.status).toBe('completed'); expect(result.changes).toMatchObject({ bpm: 130, requestedBpm: 130, llmSuggestedBpm: 118, bpmLocked: false, barLength: 8, timeSignature: '3/4' });
  });
  it('effective overspan refuses before any track write and retains the generated scene', async () => {
    mockContract.mockResolvedValue(contract(2));
    const { job, result } = await done('compose_scene', { sceneName: 'Short', description: 'two bars', tracks: [{ ...track, bars: 4 }] });
    expect(job.status).toBe('failed'); expect(result.changes).toMatchObject({ failedStage: 'effective_capacity', createdTrackIds: [], createdSceneIds: [expect.any(String)] });
    expect(fake.submits().some(p => p.command === 'track.insert')).toBe(false);
  });
  it('foreign tracks arriving during contract refuse mutation and are retained', async () => {
    mockContract.mockImplementation(async () => {
      const decks = fake.project.decks as Array<{ scenes: Json[] }>; const created = decks[0].scenes.at(-1)!;
      created.tracks = [JSON.parse(JSON.stringify((decks[0].scenes[0].tracks as Json[])[0])) as Json];
      await peekCoreDocumentStore()!.resync(); return contract();
    });
    const { job, result } = await done('compose_scene', { sceneName: 'Foreign', description: 'funk', tracks: [track] });
    expect(job.status).toBe('failed'); expect(result.changes).toMatchObject({ failedStage: 'contract' });
    expect(fake.submits()).toHaveLength(1); expect((fake.sceneData(String(result.changes!.sceneId)).tracks as Json[])).toHaveLength(1);
  });
  it('save failure retains applied prompt/tracks and never claims durability', async () => {
    mockSave.mockResolvedValue({ success: false, error: 'synthetic save failed' });
    const { job, result } = await done('compose_contract', { name: 'Save fails', description: 'funk' });
    expect(job.status).toBe('failed'); expect(result.changes).toMatchObject({ failedStage: 'save', durable: false, promptStored: true, resourcesRetained: true });
  });
  it('old core without retry epoch refuses before creation', async () => {
    installFakeCoreS6(new FakeCoreS6()); const result = await run('compose_contract', { name: 'Unsupported', description: 'funk' });
    expect(result.success).toBe(false); expect(result.message).toContain('retry epoch'); expect(mockContract).not.toHaveBeenCalled();
  });
  it('existing IPC writes and null-clears with CAS, and legacy routing remains unchanged', async () => {
    const handler = mockIpcHandlers.get('project-binding:save-scene-contract-prompt')!;
    expect(await handler({}, IDS.verse, 'IPC prompt')).toMatchObject({ success: true, stored: true, durable: false });
    const set = fake.submits().at(-1)!; expect(set.params).toMatchObject({ key: 'app/scene-contract', undo: true, ifRef: null });
    expect(await handler({}, IDS.verse, null)).toMatchObject({ success: true, stored: false });
    const clear = fake.submits().at(-1)!; expect(clear.params).toMatchObject({ ref: null, ifRef: expect.stringMatching(/^data\//), undo: true });
    setCurrentCoreProject(null); expect(await handler({}, 'legacy-scene', null)).toEqual({ success: false, errorCode: 'no_project_bound', error: 'The contract prompt was not saved: no project is open.' }); expect(mockLegacySavePrompt).not.toHaveBeenCalled(); // S-591C: no legacy store write (D-672); #601 (D-872): a typed refusal, never a silent success
  });
  // The agent's door: a scene an agent described and one described in the page are the same scene
  // afterwards, so the tool stores the description too, in the undo step of its other writes (the call's own group).
  it('scene_generate_contract stores the description on the scene, in the undo step of its batch', async () => {
    const verse = (fake.project.decks as Json[]).flatMap(d => d.scenes as Json[]).find(s => s.id === IDS.verse)!;
    verse.tracks = []; verse.buses = []; installFakeCoreS6(fake, { openEpoch: EPOCH });
    registry.register(sceneGenerateContractTool);
    expect(await run('scene_generate_contract', { sceneId: IDS.verse, prompt: 'funky breaks' })).toMatchObject({ success: true, changes: { sceneId: IDS.verse, key: 'E', mode: 'minor', prompt: 'funky breaks' } });
    const writes = fake.submits();
    expect(writes.map(p => p.command)).toEqual(['intent.batch', 'entity.setData']);
    expect(writes[0]!.group).toMatch(/^plan:/); expect(writes[1]!.group).toBe(writes[0]!.group);
    expect(writes[1]).toMatchObject({ params: { target: { kind: 'scene', id: IDS.verse }, key: 'app/scene-contract', undo: true, ifRef: null } });
    await requireCoreSceneContract(IDS.verse);
    expect(coreSceneContractSnapshot(activeCoreDocument()!.doc.project.decks.flatMap(d => d.scenes).find(s => s.id === IDS.verse)!)).toMatchObject({ status: 'ready', prompt: 'funky breaks' });
  });
  // #683 row 85 (D-1013: one action by the musician, one Undo): the Core joins writes of one `plan:` group into one
  // undo step, so the page's token must reach every write of the real handlers. A write without it is a second step.
  it('a page action\u2019s undo step is the group of every write of the real IPC handlers: chords with genre, genre, prompt, audit', async () => {
    const handler = (name: string) => mockIpcHandlers.get(`project-binding:${name}`)!;
    const step = newPageUndoStep();
    const chordProgression = { key: { tonic: 'D', mode: 'minor' }, chords: [{ root: 'D', quality: 'm', position: 0 }], barsPerChord: 1 };
    expect(await handler('save-scene-chord-progression')({}, { sceneId: IDS.verse, chordProgression, genre: 'techno', undoStep: step })).toMatchObject({ success: true });
    expect(await handler('save-scene-genre')({}, IDS.verse, 'house', step)).toMatchObject({ success: true });
    expect(await handler('save-scene-contract-prompt')({}, IDS.verse, 'dark slow techno', step)).toMatchObject({ success: true, stored: true });
    expect(await handler('save-scene-extraction-audit')({}, IDS.verse, { key: 'D minor', progression: null, bpm: '97', genre: 'techno' }, step)).toMatchObject({ success: true });
    expect(fake.submits().map(p => [p.command, p.group])).toEqual([['intent.batch', step], ['meta.patch', step], ['entity.setData', step], ['meta.patch', step]]);
    // Without a token a save is its own step, as before.
    expect(await handler('save-scene-contract-prompt')({}, IDS.verse, 'another description')).toMatchObject({ success: true });
    expect(await handler('save-scene-genre')({}, IDS.verse, 'waltz')).toMatchObject({ success: true });
    expect(fake.submits().slice(-2).map(p => 'group' in p)).toEqual([false, false]);
    // A token a page may not name (an agent run's group) is refused before anything is written.
    const sent = fake.submits().length;
    expect(await handler('save-scene-contract-prompt')({}, IDS.verse, 'a third', 'plan:run-7')).toMatchObject({ success: false, error: expect.stringContaining('not one a page may name') });
    expect(await handler('save-scene-genre')({}, IDS.verse, 'funk', 'plan:call-int_1')).toMatchObject({ success: false });
    expect(fake.submits()).toHaveLength(sent);
  });
  it('the Undo step that stores a scene\u2019s description is called \u201cDescribe scene\u201d; other steps say what they changed', async () => {
    const handler = (name: string) => mockIpcHandlers.get(`project-binding:${name}`)!;
    const chordProgression = { key: { tonic: 'D', mode: 'minor' }, chords: [{ root: 'D', quality: 'm', position: 0 }], barsPerChord: 1 };
    forgetCoreStepNames(); // every case here opens the same synthetic project again, with the same numbers
    // Two writes of one page action, no description: called by what they changed.
    const plain = newPageUndoStep();
    expect(await handler('save-scene-chord-progression')({}, { sceneId: IDS.verse, chordProgression, genre: 'techno', undoStep: plain })).toMatchObject({ success: true });
    expect(await handler('save-scene-genre')({}, IDS.verse, 'house', plain)).toMatchObject({ success: true });
    // The musician describes the scene: the genre, the description and its audit, one step of three writes.
    const described = newPageUndoStep();
    expect(await handler('save-scene-genre')({}, IDS.verse, 'funk', described)).toMatchObject({ success: true });
    expect(await handler('save-scene-contract-prompt')({}, IDS.verse, 'dark slow techno', described)).toMatchObject({ success: true, stored: true });
    expect(await handler('save-scene-extraction-audit')({}, IDS.verse, { key: 'D minor', progression: null, bpm: '97', genre: 'funk' }, described)).toMatchObject({ success: true });
    // A description stored by a workflow of its own is not the musician describing the scene.
    expect(await writeCoreSceneContract(IDS.verse, 'written by a workflow')).toMatchObject({ success: true });

    const labels: Array<string | undefined> = [];
    for (let i = 0; i < 3; i++) labels.push((await undo()).label);
    expect(labels).toEqual(['1 change', 'Describe scene', 'Change key and chords']);
    expect((await redo()).label).toBe('Change key and chords');
    expect((await redo()).label).toBe('Describe scene');
  });
  it('existing IPC never erases an unknown prior ref or retries a conflict', async () => {
    const handler = mockIpcHandlers.get('project-binding:save-scene-contract-prompt')!;
    activeCoreDocument()!.doc.project.decks.flatMap(d => d.scenes).find(s => s.id === IDS.verse)!.data['app/scene-contract'] = { ref: 'invalid' };
    expect(await handler({}, IDS.verse, null)).toMatchObject({ success: false, errorCode: 'CONTRACT_PROMPT_UNAVAILABLE' }); expect(fake.submits()).toHaveLength(0);
    delete activeCoreDocument()!.doc.project.decks.flatMap(d => d.scenes).find(s => s.id === IDS.verse)!.data['app/scene-contract'];
    fake.failNext = { errorCode: 'DATA_CONFLICT', error: 'foreign ref' };
    expect(await handler({}, IDS.verse, 'new')).toMatchObject({ success: false, errorCode: 'DATA_CONFLICT' }); expect(fake.submits()).toHaveLength(1);
  });
});

it.each([false, true])('requested make_beat BPM survives failed contract extraction, locked=%s', async locked => {
  if (!locked) { for (const deck of fake.project.decks as Json[]) deck.scenes = []; installFakeCoreS6(fake, { openEpoch: EPOCH }); }
  mockContract.mockResolvedValue({ success: false, error: 'LLM unavailable' });
  const { job, result } = await done('make_beat', { vibe: 'funk', bpm: 130, roles: ['lead'] });
  expect(job.status).toBe('completed'); expect(result.changes).toMatchObject({ requestedBpm: 130, suggestedBpm: null, bpmLocked: locked, bpm: locked ? 120 : 130, partial: true, durable: true });
});

it('agent workflow events retain original registry provenance after dependency completion outside its scope', async () => {
  const { DomainEventBus } = await import('../../../services/domain-event-bus');
  const seen: Array<import('../../../../shared/types/domain-events').DomainEvent> = [];
  const off = DomainEventBus.getInstance().subscribeAll(e => seen.push(e));
  try {
    const dependency = manager.createJob('external');
    const reply = await run('compose_contract', { name: 'Original actor', description: 'funk', dependsOn: [dependency] });
    manager.complete(dependency, {}); const job = await manager.waitForCompletion(String(reply.changes!.jobId)); expect(job.status).toBe('completed');
    const events = seen.filter(e => e.type === 'scene:created' || e.type === 'workflow:completed');
    expect(events.map(e => e.type)).toEqual(['scene:created', 'workflow:completed']);
    expect(events.every(e => e.provenance === 'agent' && e.actor?.participantId === 'composition-test' && typeof e.intentId === 'string')).toBe(true);
    expect(new Set(events.map(e => e.intentId)).size).toBe(1);
    expect(fake.submits().every(p => p.group === `plan:call-${events[0].intentId}`)).toBe(true);
  } finally { off(); }
});

it.each(['scene.insert', 'track.insert'])('a missing %s result ID is unknown, not a locally inferred creation acknowledgment', async command => {
  fake.missingResultFor = command;
  const { job, result } = await done('compose_scene', { sceneName: 'Unknown ID', description: 'funk', tracks: [track] });
  expect(job.status).toBe('failed'); expect(mockSave).not.toHaveBeenCalled();
  const evidence = (result.changes!.mutationEvidence as Array<Json>).find(e => e.method === command)!;
  expect(evidence).toMatchObject({ outcome: 'unknown', requestedIds: expect.any(Object) }); expect(evidence.ids).toBeUndefined();
  expect(command === 'scene.insert' ? result.changes!.createdSceneIds : result.changes!.createdTrackIds).toEqual([]);
});
