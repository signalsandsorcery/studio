/** @jest-environment node */
/**
 * S-639 B6 (D-499 headless parity): revise_track, revise_scene, dsl_track_set_role and dsl_sample_add driven through
 * the registry (the HTTP / MCP / CLI door) on a synthetic core, with no UI, music DB, engine socket, installed plugin
 * or live LLM. The legacy definitions are registered; the core handlers run in their place.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { OperationResult } from '../../../../shared/types/tool-registry.types';

jest.mock('../../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => { throw new Error('legacy engine forbidden'); }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../../../music-engine/services/project-binding-service', () => ({ projectBindingService: { getCurrentProject: () => null, listScenesInCurrentProject: () => [] } }));
const mockUserData = { dir: '/nonexistent' };
jest.mock('../../../../shared/paths', () => ({ ...jest.requireActual<typeof import('../../../../shared/paths')>('../../../../shared/paths'), getConsistentUserDataPath: () => mockUserData.dir }));
jest.mock('electron-store', () => class { get(): undefined { return undefined; } set(): void {} });
jest.mock('electron', () => ({ ipcMain: { handle: jest.fn(), on: jest.fn() }, BrowserWindow: { getAllWindows: () => [] }, app: { getPath: () => mockUserData.dir, getVersion: () => 'test', getName: () => 'sas-test', isPackaged: false, getAppPath: () => '/nonexistent' } }));
const mockLLM = { isAvailable: () => true, generateMIDI: jest.fn<(...args: unknown[]) => Promise<unknown>>(), generate: jest.fn<(...args: unknown[]) => Promise<unknown>>() };
jest.mock('../../../services/llm-service', () => ({ getLLMService: () => mockLLM }));
jest.mock('../../../tracking/midi-generation-tracker', () => ({ midiGenerationTracker: { startGeneration: jest.fn(), setLLMAvailable: jest.fn(), trackGenerationContext: jest.fn(), trackLLMRequest: jest.fn(), trackLLMResponse: jest.fn(), trackValidation: jest.fn(), trackInsertion: jest.fn(), completeGeneration: () => null } }));
const mockPreset = { getRandomPreset: jest.fn<(...args: unknown[]) => Promise<unknown>>() };
jest.mock('../../../../music-engine/services/engine-preset-service', () => ({ enginePresetService: { getCategories: async () => ['Basses', 'Keys', 'Kicks'], getRandomPreset: (...args: unknown[]) => mockPreset.getRandomPreset(...args) } }));
jest.mock('../../../../music-engine/services/simulacrum-preset-service', () => ({
  simulacrumPresetService: { getCategories: async () => ['Basses', 'Keys', 'Kicks'], getRandomPreset: (...args: unknown[]) => mockPreset.getRandomPreset(...args) },
  OFFICIAL_SIMULACRUM_CATEGORIES: ['Basses', 'Keys', 'Kicks'],
}));
/** The machine's sample library (read only). */
const mockSamples = new Map<string, Record<string, unknown>>();
jest.mock('../../../services/sample-library-service', () => ({
  getSampleLibraryService: () => ({
    getSampleById: (id: string) => mockSamples.get(id) ?? null,
    getAllSamples: () => [...mockSamples.values()],
    getFilteredSamples: () => [...mockSamples.values()],
    createSampleTrack: () => { throw new Error('the v1 sample_tracks row was written on a core project'); },
  }),
}));
const mockHost = { calls: [] as Array<{ owner: string; method: string; args: unknown[]; group?: string; sceneId?: string }>, answer: async (_method: string, _args: unknown[]): Promise<unknown> => undefined };
jest.mock('../../../ipc-plugin-host', () => ({ invokePluginHostMethod: async (owner: string, method: string, args: unknown[], sceneId?: string) => { const { currentCoreWrite } = jest.requireActual<typeof import('../../../services/core-write-context')>('../../../services/core-write-context'); mockHost.calls.push({ owner, method, args, group: currentCoreWrite()?.group, sceneId }); return mockHost.answer(method, args); } }));
jest.mock('../../../services/core-plugin-hosting', () => ({ ...jest.requireActual<typeof import('../../../services/core-plugin-hosting')>('../../../services/core-plugin-hosting'), coreTrackInstrumentKind: async () => ({ kind: 'none' }) }));
import * as prerequisites from '../../lib/prerequisites';
import { ToolRegistry } from '../../../services/tool-registry';
import { JobManager } from '../../../services/job-manager';
import { IntentLog } from '../../../services/intent-log';
import { FakeCore, installFakeCore, uninstallFakeCore } from '../../../services/__tests__/fixtures/core-s4-fake-core';
import { IDS } from '../../../services/__tests__/fixtures/core-s3-transcripts';
import { dsl_generate_midi } from '../../generation-midi-tools';
import { revise_track } from '../../../workflows/creative/revise-track';
import { revise_scene } from '../../../workflows/creative/revise-scene';
import { dsl_track_set_role } from '../../track-operations';
import { dsl_sample_add } from '../../sample-tools';
import { _resetCoreGenerationsForTests } from '../core-generation-handlers';
import { CORE_REVISE_UNDO } from '../core-revise-handlers';
import { getCurrentCoreProject, setCurrentCoreProject } from '../../../services/core-project-state';
import { classifyToolForCore } from '../../tool-core-classification';
import { getSharedEngine } from '../../../../audio-engine/engine-client';

type Json = Record<string, unknown>;
const SYNTH = '@signalsandsorcery/synth-generator';
const BASS = '@signalsandsorcery/bass-generator';
const LOOPS = '@signalsandsorcery/loops';
class OwnedFake extends FakeCore {
  own(id: string, owner = SYNTH): void { const t = this.track(id)!; t.track.meta = { 'app.owner': owner }; }
  setMeta(id: string, meta: Json): void { this.track(id)!.track.meta = meta; }
}
const registry = ToolRegistry.getInstance();
const jobs = JobManager.getInstance();
let fake: OwnedFake;
let dir: string;
const run = (name: string, params: Json = {}): Promise<OperationResult> => registry.execute(name, params, { provenance: 'agent' });
async function terminal(result: OperationResult): Promise<ReturnType<JobManager['getJob']>> {
  expect(result).toMatchObject({ success: true, changes: { jobId: expect.any(String) } });
  return jobs.waitForCompletion(String(result.changes!.jobId), 5000);
}
const context = { chordProgression: { key: { tonic: 'C', mode: 'major' }, chordsWithTiming: [], genre: null }, concurrentTracks: [] };
const spec = (role = 'lead') => ({ meta: { role, key: 'C', mode: 'major', bars: 4, time_signature: '4/4', swing: 0 }, notes: [{ start_qn: 0, dur_qn: 1, pitch: role === 'drums' ? 36 : 60, vel: 90 }, { start_qn: 2, dur_qn: 0.5, pitch: role === 'drums' ? 42 : 64, vel: 80 }] });
const styles = (): string[] => mockLLM.generateMIDI.mock.calls.map((c) => String((c[0] as Json).style));

beforeEach(() => {
  for (const method of ['log', 'warn', 'error'] as const) jest.spyOn(console, method).mockImplementation(() => undefined);
  IntentLog.resetForTests(); _resetCoreGenerationsForTests();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 's639-b6-')); mockUserData.dir = dir;
  fake = new OwnedFake(); for (const id of [IDS.lead, IDS.lead2, IDS.drums, IDS.chorusPad]) fake.own(id); fake.own(IDS.bass, BASS);
  installFakeCore(fake);
  registry.clear(); for (const def of [dsl_generate_midi, revise_track, revise_scene, dsl_track_set_role, dsl_sample_add]) registry.register(def);
  mockLLM.generateMIDI.mockReset().mockImplementation(async (...args) => spec((args[0] as Json).role === 'drums' ? 'drums' : 'lead'));
  mockLLM.generate.mockReset().mockResolvedValue('Keys');
  mockPreset.getRandomPreset.mockReset().mockResolvedValue({ name: 'Synthetic', category: 'keys-hi', state: 'synthetic-base64' });
  mockSamples.clear();
  mockHost.calls = []; mockHost.answer = async (method) => (method === 'getGenerationContext' ? context : undefined);
 jest.mocked(getSharedEngine).mockClear();
});
afterEach(() => { expect(getSharedEngine).not.toHaveBeenCalled(); uninstallFakeCore(); registry.clear(); fs.rmSync(dir, { recursive: true, force: true }); jest.restoreAllMocks(); });

describe('S-639 B6 classification', () => {
  it('routes the four tools on core (J4 routes sas_apply_plan, J6 import_samples_by_criteria into the project)', () => {
    for (const name of ['revise_track', 'revise_scene', 'dsl_track_set_role', 'dsl_sample_add']) expect(classifyToolForCore(name)).toEqual({ core: 'native', route: 'core' });
    expect(classifyToolForCore('sas_apply_plan')).toEqual({ core: 'native', route: 'core' });
    expect(classifyToolForCore('import_samples_by_criteria')).toEqual({ core: 'native', route: 'core' });
  });
});

describe('revise_track on core', () => {
  it('planOnly emits the legacy one-step plan with no checkpoint to restore, and writes nothing', async () => {
    const r = await run('revise_track', { trackId: IDS.lead, direction: 'darker', lock: ['rhythm'], planOnly: true });
    expect(r).toMatchObject({ success: true, changes: { mode: 'plan_only', plan: { type: 'track_revise', rollback: { strategy: 'no_rollback' }, steps: [{ type: 'dsl_generate_midi', inputs: { trackGuid: IDS.lead } }] } } });
    expect(mockLLM.generateMIDI).not.toHaveBeenCalled(); expect(fake.submits()).toHaveLength(0); expect(mockHost.calls).toHaveLength(0);
  });
  it('regenerates the track in one job and one undo step, with the composed direction', async () => {
    const done = await terminal(await run('revise_track', { trackId: IDS.lead, direction: 'darker and sparser', lock: ['key'], checkpointName: 'mine' }));
    expect(done).toMatchObject({ status: 'completed', result: { success: true, changes: { mode: 'applied', appliedSteps: 1, totalSteps: 1, trackId: IDS.lead, undo: CORE_REVISE_UNDO, checkpointIgnored: expect.any(String) } } });
    expect(styles()).toHaveLength(1); expect(styles()[0]).toContain('darker and sparser');
    expect(fake.submits().map((c) => c.command)).toEqual(['clip.editNotes']);
    expect(fake.clips.get(IDS.clipLead)).toHaveLength(2);
    expect(new Set([...mockHost.calls.map((c) => c.group), ...fake.submits().map((c) => c.group)]).size).toBe(1);
  });
  it('refuses a missing input and an unknown track before any job, LLM call or write', async () => {
    expect(await run('revise_track', { trackId: IDS.lead, direction: '  ' })).toMatchObject({ success: false, error: 'missing_input' });
    // the legacy code: the plan validator's track_not_found issue under plan_invalid
    expect(await run('revise_track', { trackId: 'no-such-track', direction: 'darker' })).toMatchObject({ success: false, error: 'plan_invalid', changes: { validationErrors: [expect.objectContaining({ code: 'track_not_found' })] } });
    expect(mockLLM.generateMIDI).not.toHaveBeenCalled(); expect(fake.submits()).toHaveLength(0);
  });
  it('refuses a track no panel owns in words', async () => {
    fake.setMeta(IDS.lead2, {}); installFakeCore(fake);
    expect(await run('revise_track', { trackId: IDS.lead2, direction: 'darker' })).toMatchObject({ success: false, error: 'track_not_owned' });
    expect(fake.submits()).toHaveLength(0);
  });
  it('keeps the old MIDI when generation fails, and stops if the project reopened', async () => {
    const old = [...(fake.clips.get(IDS.clipLead) ?? [])];
    mockLLM.generateMIDI.mockRejectedValue(new Error('synthetic LLM failure'));
    expect(await terminal(await run('revise_track', { trackId: IDS.lead, direction: 'darker' }))).toMatchObject({ status: 'failed' });
    expect(fake.clips.get(IDS.clipLead) ?? []).toEqual(old); expect(fake.submits()).toHaveLength(0);
    mockLLM.generateMIDI.mockImplementationOnce(async () => { setCurrentCoreProject({ ...getCurrentCoreProject()!, openedAt: 70 }); return spec(); });
    expect(await terminal(await run('revise_track', { trackId: IDS.lead, direction: 'darker' }))).toMatchObject({ status: 'failed' });
    expect(fake.submits()).toHaveLength(0);
  });
});

describe('revise_scene on core', () => {
  it('regenerates every panel MIDI track of the active scene as one undo step and skips the others in words', async () => {
    fake.setMeta(IDS.lead2, {}); installFakeCore(fake);
    const done = await terminal(await run('revise_scene', { direction: 'more energy' }));
    expect(done).toMatchObject({ status: 'completed', result: { success: true, changes: { mode: 'applied', appliedSteps: 3, totalSteps: 3, sceneId: IDS.verse, undo: CORE_REVISE_UNDO, skippedTracks: [{ trackId: IDS.lead2, reason: 'no panel owns it' }] } } });
    expect(fake.submits().map((c) => c.command)).toEqual(['clip.editNotes', 'clip.editNotes', 'clip.editNotes']);
    expect(styles().every((s) => s.includes('more energy'))).toBe(true);
    expect(new Set([...mockHost.calls.map((c) => c.group), ...fake.submits().map((c) => c.group)]).size).toBe(1);
  });
  it('filters by scope from the document roles (rhythm = the drums only) and emits a plan only on request', async () => {
    const plan = await run('revise_scene', { direction: 'tighter', scope: 'rhythm', planOnly: true });
    expect(plan).toMatchObject({ success: true, changes: { mode: 'plan_only', revisedRoles: ['drums'], plan: { type: 'scene_revise', rollback: { strategy: 'no_rollback' }, steps: [{ inputs: { trackGuid: IDS.drums, role: 'drums' } }] } } });
    expect(fake.submits()).toHaveLength(0);
    const done = await terminal(await run('revise_scene', { sceneId: 'Verse', direction: 'tighter', scope: 'rhythm' }));
    expect(done).toMatchObject({ status: 'completed', result: { changes: { revisedRoles: ['drums'], appliedSteps: 1 } } });
    expect(fake.clips.get(IDS.clipDrums)!.every((n) => n.pitch >= 35 && n.pitch <= 81)).toBe(true);
  });
  it('stops at the first failed step, keeps the applied ones and names them', async () => {
    mockLLM.generateMIDI.mockImplementationOnce(async () => spec()).mockRejectedValue(new Error('synthetic failure'));
    const done = await terminal(await run('revise_scene', { direction: 'darker' }));
    expect(done).toMatchObject({ status: 'failed', result: { changes: { appliedSteps: 1, failedStepId: expect.stringContaining('.1.dsl_generate_midi'), resourcesRetained: true } } });
    expect(fake.submits().map((c) => c.command)).toEqual(['clip.editNotes']);
  });
  it('L4: says when the failed step may already have changed its preset (presets load before the notes)', async () => {
    mockHost.answer = async (method) => { if (method === 'setRawPluginState') throw new Error('preset rejected'); return method === 'getGenerationContext' ? context : undefined; };
    const failed = await terminal(await run('revise_scene', { direction: 'darker', scope: 'rhythm' }));
    expect(failed).toMatchObject({ status: 'failed', result: { changes: { appliedSteps: 0, presetChangedOnFailedStep: true, resourcesRetained: true } } });
    expect(fake.submits()).toHaveLength(0);
    mockHost.answer = async (method) => (method === 'getGenerationContext' ? context : undefined);
    mockLLM.generateMIDI.mockRejectedValue(new Error('synthetic LLM failure'));
    const early = await terminal(await run('revise_scene', { direction: 'darker', scope: 'rhythm' }));
    expect(early).toMatchObject({ status: 'failed', result: { changes: { presetChangedOnFailedStep: false } } });
  });
  it('answers no_tracks_in_scope for an empty selection without a job', async () => {
    expect(await run('revise_scene', { sceneId: IDS.transition, direction: 'darker' })).toMatchObject({ success: false, error: 'no_tracks_in_scope' });
    expect(mockLLM.generateMIDI).not.toHaveBeenCalled();
  });
});

describe('dsl_track_set_role on core', () => {
  it("sets the role through the owning panel's setTrackRole and reads the family back from the document", async () => {
    // the panel's write itself is core-plugin-hosting.ts's (tested there); here the document already carries a family
    fake.setMeta(IDS.lead, { 'app.owner': SYNTH, 'app.layerFamily': 'harmonic' }); installFakeCore(fake);
    const r = await run('dsl_track_set_role', { track: IDS.lead, role: 'keys' });
    expect(r).toMatchObject({ success: true, changes: { track: 'Synth Lead', trackId: IDS.lead, role: 'keys', previousRole: 'synth', layerFamily: 'harmonic' }, events: [expect.objectContaining({ type: 'track:role-changed' })] });
    expect(mockHost.calls).toEqual([expect.objectContaining({ owner: SYNTH, method: 'setTrackRole', args: [IDS.lead, 'keys'], sceneId: undefined })]);
  });
  it('refuses a non-canonical role, a sample track and an unowned track without a host call', async () => {
    expect(await run('dsl_track_set_role', { track: IDS.lead, role: 'kazoo' })).toMatchObject({ success: false, error: 'unsupported role: kazoo' });
    fake.setMeta(IDS.lead2, { 'app.owner': LOOPS, 'app.sample': { sampleId: 's1', filename: 'loop.wav' } }); installFakeCore(fake);
    expect(await run('dsl_track_set_role', { track: IDS.lead2, role: 'keys' })).toMatchObject({ success: false, error: 'not a generator track' });
    fake.setMeta(IDS.lead2, {}); installFakeCore(fake);
    expect(await run('dsl_track_set_role', { track: IDS.lead2, role: 'keys' })).toMatchObject({ success: false, error: 'track_not_owned' });
    expect(mockHost.calls).toHaveLength(0); expect(fake.submits()).toHaveLength(0);
  });
});

describe('dsl_sample_add on core', () => {
  it("resolves the description, then adds through the loops panel's own add (no sample_tracks row)", async () => {
    mockSamples.set('lib-1', { id: 'lib-1', filename: 'disco_kick.wav', filePath: '/lib/disco_kick.wav' });
    jest.spyOn(prerequisites, 'findSampleBySelector').mockResolvedValue({ ok: true, sampleId: 'lib-1', sampleFilename: 'disco_kick.wav' } as never);
    mockHost.answer = async (method, args) => {
      if (method === 'fitSampleToScene') return { id: 'lib-1-fit', filename: 'fit_disco_kick.wav' };
      if (method === 'createSampleTrack') return { id: 'new-sample-track', name: `track ${String(args[0])}` };
      return undefined;
    };
    const r = await run('dsl_sample_add', { selector: 'disco kick', targetBpm: 120 });
    expect(r).toMatchObject({ success: true, action: 'dsl_sample_add', changes: { trackId: 'new-sample-track', sampleId: 'lib-1', sampleName: 'disco_kick.wav', placedSampleId: 'lib-1-fit', operation: 'fit' } });
    expect(mockHost.calls.map((c) => [c.owner, c.method, c.sceneId])).toEqual([[LOOPS, 'fitSampleToScene', IDS.verse], [LOOPS, 'createSampleTrack', IDS.verse]]);
    expect(prerequisites.findSampleBySelector).toHaveBeenCalledWith('disco kick', 'dsl_sample_add', { targetBpm: 120, targetKey: undefined }, []);
  });
  it('refuses an empty selector and passes the resolver clarification through', async () => {
    expect(await run('dsl_sample_add', { selector: ' ' })).toMatchObject({ success: false, error: 'Invalid input' });
    const clarification: OperationResult = { success: false, action: 'dsl_sample_add', message: 'Which one?', error: 'clarification_needed' };
    jest.spyOn(prerequisites, 'findSampleBySelector').mockResolvedValue({ ok: false, errorResult: clarification } as never);
    expect(await run('dsl_sample_add', { selector: 'kick' })).toMatchObject({ success: false, error: 'clarification_needed' });
    expect(mockHost.calls).toHaveLength(0);
  });
});

describe('the legacy path is untouched', () => {
  it('with no core project open the legacy handlers run (their own project gate answers here)', async () => {
    uninstallFakeCore();
    const r = await run('revise_track', { trackId: IDS.lead, direction: 'darker' });
    expect(r.success).toBe(false);
    expect(r.changes?.undo).toBeUndefined();
    expect(mockHost.calls).toHaveLength(0);
    installFakeCore(fake);
  });
});
