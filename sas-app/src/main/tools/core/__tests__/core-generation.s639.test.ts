/** @jest-environment node */
/** S-639 B5 public tool definitions on a synthetic core: no UI, DB, engine socket, plugins, or live LLM. */
import { AiServiceError } from '../../../services/ai-refusal';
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
const mockHost = { calls: [] as Array<{ owner: string; method: string; args: unknown[]; group?: string; sceneId?: string }>, answer: async (_method: string, _args: unknown[]): Promise<unknown> => undefined };
jest.mock('../../../ipc-plugin-host', () => ({ invokePluginHostMethod: async (owner: string, method: string, args: unknown[], sceneId?: string) => { const { currentCoreWrite } = jest.requireActual<typeof import('../../../services/core-write-context')>('../../../services/core-write-context'); mockHost.calls.push({ owner, method, args, group: currentCoreWrite()?.group, sceneId }); return mockHost.answer(method, args); } }));
const mockKinds = new Map<string, { kind: 'other'; name: string }>();
// Classification uses synthetic instruments; never reads a real installed plugin or scan cache.
jest.mock('../../../services/core-plugin-hosting', () => ({ ...jest.requireActual<typeof import('../../../services/core-plugin-hosting')>('../../../services/core-plugin-hosting'), coreTrackInstrumentKind: async (id: string) => mockKinds.get(id) ?? { kind: 'none' } }));
import { MidiProcessor } from '../../../../services/midi/post-processing/midi-processor';
import * as patterns from '../../../../music-engine/fills/fill-patterns';
import * as stutter from '../../../../music-engine/fills/midi-stutter';
import * as prerequisites from '../../lib/prerequisites';
import { ToolRegistry } from '../../../services/tool-registry';
import { JobManager } from '../../../services/job-manager';
import { IntentLog } from '../../../services/intent-log';
import { FakeCore, installFakeCore, uninstallFakeCore } from '../../../services/__tests__/fixtures/core-s4-fake-core';
import { IDS } from '../../../services/__tests__/fixtures/core-s3-transcripts';
import { dsl_generate_midi, dsl_generate_drums } from '../../generation-midi-tools';
import { dsl_generate_fill, dsl_midi_reverse, dsl_midi_stutter } from '../../fill-tools';
import { generate_scene_midi_bulk } from '../../generation-bulk-tools';
import { addInstrumentTool } from '../../../workflows/add-instrument-tool';
import { _resetCoreGenerationsForTests } from '../core-generation-handlers';
import { currentCoreWrite } from '../../../services/core-write-context';
import { getCurrentCoreProject, setCurrentCoreProject } from '../../../services/core-project-state';
import { getSharedEngine } from '../../../../audio-engine/engine-client';

type Json = Record<string, unknown>;
const SYNTH = '@signalsandsorcery/synth-generator';
class OwnedFake extends FakeCore {
  counter = 0;
  own(id: string, owner = SYNTH): void { const t = this.track(id)!; t.track.meta = { 'app.owner': owner }; }
  give(id: string, slot: Json): void { this.track(id)!.track.chain = [slot]; }
  clipOf(id: string): string { return String(this.track(id)!.track.clipId); }
  setMeter(num: number, den: number): void { this.scene(IDS.verse)!.meter = { num, den }; }
  protected override apply(command: string, params: Json): ReturnType<FakeCore['apply']> {
    if (command !== 'track.insert') return super.apply(command, params);
    const track = params.track as Json;
    (this.scene(String(params.sceneId))!.tracks as Json[]).push(track);
    this.clips.set(String(track.clipId), []);
    return { scope: [`track:${String(track.id)}`], result: { trackId: track.id } };
  }
  async create(name: string, role: string): Promise<unknown> {
    const id = `eeeeeeee-eeee-4eee-8eee-${String(++this.counter).padStart(12, '0')}`;
    const track = { ...this.track(IDS.lead2)!.track, id, name, role, clipId: `clip-${id}`, chain: [], meta: { 'app.owner': SYNTH } };
    const ctx = currentCoreWrite();
    await this.coreIntentSubmit({ command: 'track.insert', params: { sceneId: IDS.verse, track }, actor: 'agent', group: ctx?.group });
    return { id, name };
  }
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
beforeEach(() => {
  for (const method of ['log', 'warn', 'error'] as const) jest.spyOn(console, method).mockImplementation(() => undefined);
  IntentLog.resetForTests(); _resetCoreGenerationsForTests();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 's639-b5-')); mockUserData.dir = dir;
  fake = new OwnedFake(); for (const id of [IDS.lead, IDS.lead2, IDS.bass, IDS.drums, IDS.chorusPad]) fake.own(id);
  installFakeCore(fake);
  registry.clear(); for (const def of [dsl_generate_midi, dsl_generate_drums, dsl_generate_fill, dsl_midi_reverse, dsl_midi_stutter, generate_scene_midi_bulk, addInstrumentTool]) registry.register(def);
  mockLLM.generateMIDI.mockReset().mockImplementation(async (...args) => spec((args[0] as Json).role === 'drums' ? 'drums' : 'lead'));
  mockLLM.generate.mockReset().mockResolvedValue('Keys');
  mockPreset.getRandomPreset.mockReset().mockResolvedValue({ name: 'Synthetic', category: 'keys-hi', state: 'synthetic-base64' });
  mockKinds.clear(); mockHost.calls = []; mockHost.answer = async (method, args) => {
    if (method === 'getGenerationContext') return context;
    if (method === 'createTrack') { const p = args[0] as Json; return fake.create(String(p.name), String(p.role)); }
    return undefined;
  };
 jest.mocked(getSharedEngine).mockClear();
});
afterEach(() => { expect(getSharedEngine).not.toHaveBeenCalled(); uninstallFakeCore(); registry.clear(); fs.rmSync(dir, { recursive: true, force: true }); jest.restoreAllMocks(); });

describe('B5 actual public definitions, core routing', () => {
  it('generates through the LLM validator and shared processing, applies preset before one atomic note replacement', async () => {
    const host = mockHost.answer; mockHost.answer = async (method, args) => { if (method === 'setRawPluginState') expect(fake.submits()).toHaveLength(0); return host(method, args); };
    const done = await terminal(await run('dsl_generate_midi', { track: IDS.lead, description: 'bright keys', bars: 4, referenceTracks: ['Bass'] }));
    expect(done).toMatchObject({ status: 'completed', result: { success: true, changes: { notes_generated: 2, preset_loaded: true, preset_name: 'Synthetic' } } });
    expect(mockLLM.generateMIDI).toHaveBeenCalledWith(expect.objectContaining({ concurrentTracks: expect.arrayContaining([expect.objectContaining({ trackId: IDS.bass, pinned: true })]) }));
    expect(mockHost.calls.map(c => c.method)).toEqual(['loadSynthPlugin', 'setRawPluginState', 'setSceneData', 'setSceneData']);
    expect(fake.submits().map(c => c.command)).toEqual(['clip.editNotes']);
    expect(fake.clips.get(IDS.clipLead)).toHaveLength(2);
    expect(new Set([...mockHost.calls.map(c => c.group), ...fake.submits().map(c => c.group)]).size).toBe(1);
  });
  it('a track with a sound of its own keeps it and gets the notes; one drum sample plays them all at its own pitch', async () => {
    mockKinds.set(IDS.lead, { kind: 'other', name: 'Felt Piano' });
    mockKinds.set(IDS.drums, { kind: 'other', name: 'Kick 3' });
    fake.own(IDS.drums, '@signalsandsorcery/drum-generator');
    fake.give(IDS.drums, { id: 'kit', type: 'sampler', enabled: true, zones: [] });
    const lead = await terminal(await run('dsl_generate_midi', { track: IDS.lead, description: 'bright keys', bars: 4 }));
    expect(lead).toMatchObject({ status: 'completed', result: { success: true, changes: { notes_generated: 2, preset_loaded: false } } });
    expect(fake.clips.get(IDS.clipLead)).toHaveLength(2);
    const played = (await terminal(await run('dsl_generate_drums', { track: IDS.drums, style: 'house', bars: 4 })))!;
    expect(played).toMatchObject({ status: 'completed', result: { success: true } });
    expect((fake.clips.get(fake.clipOf(IDS.drums)) as { pitch: number }[]).map(({ pitch }) => pitch)).toEqual([60, 60]);
    expect(mockHost.calls.map(({ method }) => method)).toEqual([]);
    expect(mockLLM.generate).not.toHaveBeenCalled();
  });
  it('drum generation uses scene meter and a GM-safe register; invalid meter makes no LLM call', async () => {
    fake.setMeter(3, 4); installFakeCore(fake);
    const done = await terminal(await run('dsl_generate_drums', { track: IDS.drums, style: 'dance beat', bars: 4 }));
    expect(done?.status).toBe('completed');
    expect(mockLLM.generateMIDI).toHaveBeenCalledWith(expect.objectContaining({ role: 'drums', timeSignature: '3/4' }));
    expect(fake.clips.get(IDS.clipDrums)!.every(n => n.pitch >= 35 && n.pitch <= 81)).toBe(true);
    mockLLM.generateMIDI.mockClear();
    expect(await run('dsl_generate_midi', { track: IDS.lead, timeSignature: 'nope' })).toMatchObject({ success: false, error: 'unsupported_value', remediation: { category: 'unsupported_value' } });
    expect(mockLLM.generateMIDI).not.toHaveBeenCalled();
  });
  it('a refusal of the AI service is asked for once and keeps its code', async () => {
    mockLLM.generateMIDI.mockRejectedValue(new AiServiceError('DAILY_LIMIT', 'Enough for now.'));
    mockLLM.generateMIDI.mockClear();
    expect(await terminal(await run('dsl_generate_midi', { track: IDS.bass }))).toMatchObject({ status: 'failed', error: 'Enough for now.', result: { errorDetails: { refused: 'DAILY_LIMIT' } } });
    expect(mockLLM.generateMIDI).toHaveBeenCalledTimes(1);
  });
  it('preserves existing MIDI when generation or preset selection fails', async () => {
    const old = [...fake.clips.get(IDS.clipBass)!];
    mockLLM.generateMIDI.mockRejectedValue(new Error('synthetic LLM failure'));
    expect(await terminal(await run('dsl_generate_midi', { track: IDS.bass }))).toMatchObject({ status: 'failed' });
    expect(fake.clips.get(IDS.clipBass)).toEqual(old); expect(fake.submits()).toHaveLength(0);
    _resetCoreGenerationsForTests(); mockLLM.generateMIDI.mockResolvedValue(spec()); mockPreset.getRandomPreset.mockResolvedValue(null);
    expect(await terminal(await run('dsl_generate_midi', { track: IDS.bass }))).toMatchObject({ status: 'failed' });
    expect(fake.clips.get(IDS.clipBass)).toEqual(old); expect(fake.submits()).toHaveLength(0);
  });
  it('add_instrument creates notes and rolls back only its new track on generation failure', async () => {
    const done = await terminal(await run('add_instrument', { name: 'New Keys', role: 'keys', prompt: 'gentle keys' }));
    expect(done).toMatchObject({ status: 'completed', result: { changes: { trackName: 'New Keys', role: 'keys', notesGenerated: 2 } } });
    expect(fake.submits().map(c => c.command)).toEqual(['track.insert', 'clip.editNotes']);
    expect(mockHost.calls).toContainEqual(expect.objectContaining({ method: 'setSceneData', args: [IDS.verse, expect.stringContaining(':prompt'), 'gentle keys'], group: fake.submits()[0].group }));
    mockLLM.generateMIDI.mockRejectedValue(new Error('synthetic failure'));
    expect(await terminal(await run('add_instrument', { name: 'Fail Keys', role: 'keys', prompt: 'keys' }))).toMatchObject({ status: 'failed' });
    expect(fake.submits().slice(-2).map(c => c.command)).toEqual(['track.insert', 'track.remove']);
  });
  it('builds deterministic fills without LLM and leaves no track when the preset is unavailable', async () => {
    const first = await run('dsl_generate_fill', { seed: 'b5', family: 'snare-roll', bars: 4 });
    expect(first).toMatchObject({ success: true, changes: { bars: 4, noteCount: expect.any(Number) } });
    expect(mockLLM.generateMIDI).not.toHaveBeenCalled();
    const before = fake.submits().length; mockPreset.getRandomPreset.mockResolvedValue(null);
    expect(await run('dsl_generate_fill', { seed: 'b5', bars: 4 })).toMatchObject({ success: false });
    expect(fake.submits()).toHaveLength(before);
  });
  it('preset application failure preserves existing notes and rolls back a new fill', async () => {
    const before = [...fake.clips.get(IDS.clipBass)!];
    const host = mockHost.answer;
    mockHost.answer = async (method, args) => { if (method === 'setRawPluginState') throw new Error('preset rejected'); return host(method, args); };
    expect(await terminal(await run('dsl_generate_midi', { track: IDS.bass }))).toMatchObject({ status: 'failed', error: expect.stringContaining('preset rejected') });
    expect(fake.clips.get(IDS.clipBass)).toEqual(before);
    expect(await run('dsl_generate_fill', { seed: 'b5', bars: 4 })).toMatchObject({ success: false, error: expect.stringContaining('preset rejected') });
    expect(fake.submits().map(c => c.command)).toEqual(['track.insert', 'track.remove']);
  });
  it('reference ambiguity and empty MIDI fail without LLM or writes and preserve remediation', async () => {
    expect(await terminal(await run('dsl_generate_midi', { track: IDS.bass, referenceTracks: ['Synth Lead'] }))).toMatchObject({ status: 'failed', remediation: expect.any(Object) });
    _resetCoreGenerationsForTests();
    expect(await terminal(await run('dsl_generate_midi', { track: IDS.bass, referenceTracks: [IDS.lead2] }))).toMatchObject({ status: 'failed', error: 'reference_track_empty', remediation: { category: 'unsupported_value' } });
    expect(mockLLM.generateMIDI).not.toHaveBeenCalled(); expect(fake.submits()).toHaveLength(0);
  });
  it('waits for all dependencies even when they finish out of order', async () => {
    const first = jobs.createJob('first'), second = jobs.createJob('second');
    const reply = await run('dsl_generate_drums', { track: IDS.drums, dependsOn: [first, second] });
    jobs.complete(second, {}); await Promise.resolve();
    expect(mockLLM.generateMIDI).not.toHaveBeenCalled();
    jobs.complete(first, {});
    expect(await terminal(reply)).toMatchObject({ status: 'completed' });
  });
  it('stops after preset selection if the project reopened while it was waiting', async () => {
    mockPreset.getRandomPreset.mockImplementation(async () => { setCurrentCoreProject({ ...getCurrentCoreProject()!, openedAt: 40 }); return { name: 'Synthetic', category: 'keys-hi', state: 'synthetic' }; });
    expect(await terminal(await run('dsl_generate_midi', { track: IDS.lead }))).toMatchObject({ status: 'failed', error: expect.stringContaining('project changed') });
    expect(mockHost.calls).toHaveLength(0); expect(fake.submits()).toHaveLength(0);
  });
  it('bulk fills empty tracks sequentially through public generation jobs', async () => {
    const done = await terminal(await run('generate_scene_midi_bulk', { sceneId: IDS.verse, prompt: 'cohesive', onlyEmpty: true }));
    expect(done).toMatchObject({ status: 'completed', result: { changes: { generated: expect.any(Array) } } });
    expect(mockLLM.generateMIDI).toHaveBeenCalledTimes(3);
    expect(fake.clips.get(IDS.clipBass)).toHaveLength(2);
    expect(fake.submits().map(c => c.command)).toEqual(['clip.editNotes', 'clip.editNotes', 'clip.editNotes']);
  });
  it('keeps delayed bulk children in the original actor and undo group', async () => {
    const dep = jobs.createJob('synthetic-dependency');
    const reply = await registry.execute('generate_scene_midi_bulk', { sceneId: IDS.verse, dependsOn: [dep] }, { provenance: 'agent', coreGroup: 'plan:b5-delayed' });
    jobs.complete(dep, {});
    expect(await terminal(reply)).toMatchObject({ status: 'completed' });
    expect(fake.submits()).toHaveLength(3);
    expect(fake.submits().every(c => c.group === 'plan:b5-delayed' && c.actor === fake.submits()[0].actor)).toBe(true);
  });
  it('background-scene context never asks the host prelude to switch active scenes', async () => {
    expect(await terminal(await run('dsl_generate_midi', { track: IDS.chorusPad, bars: 4 }))).toMatchObject({ status: 'completed' });
    expect(mockLLM.generateMIDI).toHaveBeenCalledWith(expect.objectContaining({ timeSignature: '3/4' }));
    expect(mockHost.calls.length).toBeGreaterThan(0);
    expect(mockHost.calls.every(c => c.sceneId === undefined)).toBe(true);
  });
  it('bulk records a child timeout and continues with the remaining tracks', async () => {
    const original = jobs.waitForCompletion.bind(jobs);
    let child = 0;
    jest.spyOn(jobs, 'waitForCompletion').mockImplementation(async (id, timeout) => {
      const done = await original(id, timeout);
      if (timeout === 300000 && ++child === 2) throw new Error('synthetic timeout');
      return done;
    });
    const done = await terminal(await run('generate_scene_midi_bulk', { sceneId: IDS.verse }));
    expect(done).toMatchObject({ status: 'completed', result: { changes: { generated: [expect.objectContaining({ success: true }), expect.objectContaining({ success: false, error: 'synthetic timeout' }), expect.objectContaining({ success: true })] } } });
  });
  it.each([['dsl_generate_midi', IDS.bass], ['dsl_generate_drums', IDS.drums], ['dsl_midi_stutter', IDS.bass], ['dsl_midi_reverse', IDS.bass], ['dsl_generate_fill', null]])('%s without a note left says that nothing was written, and leaves everything as it was', async (name, track) => {
    jest.spyOn(MidiProcessor, 'sortNotes').mockImplementation((made) => ({ ...made, notes: [] }));
    jest.spyOn(stutter, 'stutterNotes').mockReturnValue([]);
    jest.spyOn(stutter, 'reverseNotes').mockReturnValue([]);
    const build = patterns.buildFillMidi;
    jest.spyOn(patterns, 'buildFillMidi').mockImplementation((wanted) => ({ ...build(wanted), notes: [] }));
    const before = JSON.stringify([...fake.clips]);
    const reply = await run(name, track ? { track, windowBeats: 1 } : { seed: 'b5', bars: 4 });
    const done = reply.changes?.jobId ? await terminal(reply) : { ...reply, status: reply.success ? 'completed' : 'failed' };
    expect(done).toMatchObject({ status: 'failed', error: 'no_notes', remediation: { reason: expect.stringMatching(/as it was|No track was added/) } });
    expect(JSON.stringify([...fake.clips])).toBe(before);
    expect([fake.submits(), mockHost.calls.filter(({ method }) => method !== 'getGenerationContext')]).toEqual([[], []]);
  });
  it('rejects invalid fill options with the public typed remediation', async () => {
    for (const params of [{ family: 'invalid' }, { density: 'invalid' }, { bars: 3 }]) {
      expect(await run('dsl_generate_fill', params)).toMatchObject({ success: false, remediation: { category: 'unsupported_value' } });
    }
    expect(fake.submits()).toHaveLength(0);
  });
  it('retains the originating undo group while waiting on a dependency', async () => {
    const dep = jobs.createJob('synthetic-dependency');
    const reply = await run('dsl_generate_midi', { track: IDS.lead, dependsOn: [dep] });
    expect(reply.changes?.status).toBe('queued'); expect(mockLLM.generateMIDI).not.toHaveBeenCalled();
    jobs.complete(dep, { changes: {} });
    expect(await terminal(reply)).toMatchObject({ status: 'completed' });
    expect(String(fake.submits()[0].group)).toMatch(/^plan:/);
    expect(mockHost.calls.every(c => c.group === fake.submits()[0].group)).toBe(true);
  });
  it('captures the original session before asynchronous track/scene selector resolution', async () => {
    const findTrack = prerequisites.findTrackBySelector;
    jest.spyOn(prerequisites, 'findTrackBySelector').mockImplementationOnce(async (...args) => {
      setCurrentCoreProject({ ...getCurrentCoreProject()!, openedAt: 50 });
      return findTrack(...args);
    });
    expect(await run('dsl_generate_midi', { track: IDS.lead })).toMatchObject({ success: false, error: expect.stringContaining('project changed') });
    const findScene = prerequisites.findSceneBySelector;
    jest.spyOn(prerequisites, 'findSceneBySelector').mockImplementationOnce(async (...args) => {
      setCurrentCoreProject({ ...getCurrentCoreProject()!, openedAt: 60 });
      return findScene(...args);
    });
    expect(await run('generate_scene_midi_bulk', { sceneId: IDS.verse })).toMatchObject({ success: false, error: expect.stringContaining('project changed') });
    expect(mockLLM.generateMIDI).not.toHaveBeenCalled(); expect(fake.submits()).toHaveLength(0);
  });
  it('rejects delayed generation after reopening the project, without writes', async () => {
    const dep = jobs.createJob('synthetic-dependency');
    const reply = await run('dsl_generate_midi', { track: IDS.lead, dependsOn: [dep] });
    setCurrentCoreProject({ ...getCurrentCoreProject()!, openedAt: 10 }); jobs.complete(dep, {});
    expect(await terminal(reply)).toMatchObject({ status: 'failed', error: expect.stringContaining('project changed') });
    expect(mockLLM.generateMIDI).not.toHaveBeenCalled(); expect(fake.submits()).toHaveLength(0);
  });
  it('does not write or roll back into a reopened project after the LLM returns', async () => {
    mockLLM.generateMIDI.mockImplementation(async () => { setCurrentCoreProject({ ...getCurrentCoreProject()!, openedAt: 20 }); return spec(); });
    expect(await terminal(await run('add_instrument', { name: 'Cancelled', role: 'keys', prompt: 'keys' }))).toMatchObject({ status: 'failed', error: expect.stringContaining('project changed') });
    expect(fake.submits().map(c => c.command)).toEqual(['track.insert']);
  });
  it('exercises recovered stutter and reverse through their actual definitions', async () => {
    fake.clips.set(IDS.clipLead, [{ start: 0, dur: 48000, pitch: 60, vel: 80 }]);
    expect(await run('dsl_midi_stutter', { track: IDS.lead, windowBeats: 1, repeats: 2 })).toMatchObject({ success: true });
    expect(await run('dsl_midi_reverse', { track: IDS.lead, windowBeats: 4 })).toMatchObject({ success: true });
    expect(fake.submits().map(c => c.command)).toEqual(['clip.editNotes', 'clip.editNotes']);
  });
});
