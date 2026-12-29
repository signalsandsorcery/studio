/** @jest-environment node */
/** S-639 generate_track public definition on a synthetic core: no UI, DB, engine socket, plugins, or live LLM. */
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
const mockPreview = { render: jest.fn<(...args: unknown[]) => Promise<unknown>>() };
jest.mock('../../../services/core-scene-export', () => ({ coreGetOrRenderPreview: (...args: unknown[]) => mockPreview.render(...args) }));
jest.mock('../../../services/scene-service', () => ({ createSceneWithEngine: () => { throw new Error('legacy scene forbidden'); }, deleteSceneWithEngine: () => { throw new Error('legacy delete forbidden'); } }));
jest.mock('../../../services/track-service', () => ({ createTrackWithEngine: () => { throw new Error('legacy track forbidden'); } }));
jest.mock('../../../services/audio-preview-service', () => ({ getOrRender: () => { throw new Error('legacy preview forbidden'); } }));
const mockPanel = { max: 16, meter: jest.fn<(id: string) => Promise<void>>() };
const mockHost = { calls: [] as Array<{ owner: string; method: string; args: unknown[]; group?: string; sceneId?: string }>, answer: async (_method: string, _args: unknown[]): Promise<unknown> => undefined };
jest.mock('../../../ipc-plugin-host', () => ({ panelMaxTracks: () => mockPanel.max, assertPanelSceneMeter: (id: string) => mockPanel.meter(id), invokePluginHostMethod: async (owner: string, method: string, args: unknown[], sceneId?: string) => { const { currentCoreWrite } = jest.requireActual<typeof import('../../../services/core-write-context')>('../../../services/core-write-context'); mockHost.calls.push({ owner, method, args, group: currentCoreWrite()?.group, sceneId }); return mockHost.answer(method, args); } }));
// Classification uses synthetic instruments; never reads a real installed plugin or scan cache.
jest.mock('../../../services/core-plugin-hosting', () => ({ ...jest.requireActual<typeof import('../../../services/core-plugin-hosting')>('../../../services/core-plugin-hosting'), coreTrackInstrumentKind: async () => ({ kind: 'none' }) }));
import { generateTrackTool } from '../../../workflows/generate-track-tool';
import { activeCoreDocument } from '../../../services/core-document-runtime';
import { runInCoreOperationGuard } from '../../../services/core-operation-guard';
import { ToolRegistry } from '../../../services/tool-registry';
import { IntentLog } from '../../../services/intent-log';
import { FakeCore, installFakeCore, uninstallFakeCore } from '../../../services/__tests__/fixtures/core-s4-fake-core';
import { IDS } from '../../../services/__tests__/fixtures/core-s3-transcripts';
import { getCurrentCoreProject, setCurrentCoreProject } from '../../../services/core-project-state';
import { getSharedEngine } from '../../../../audio-engine/engine-client';

type Json = Record<string, unknown>;
const SYNTH = '@signalsandsorcery/synth-generator';
class OwnedFake extends FakeCore {
  focusId: string | null = IDS.verse;
  override projectClient(): ReturnType<FakeCore['projectClient']> {
    const client = super.projectClient();
    const snapshot = client.snapshot;
    client.snapshot = async () => {
      const result = await snapshot!();
      if (result.ok) {
        const raw = result.data.raw as Json;
        const session = raw.session as { decks: Record<string, { activeSceneId: string | null }> };
        session.decks['loop-a'].activeSceneId = this.focusId;
      }
      return result;
    };
    return client;
  }
  foreignEdit(id: string): void {
    const t = this.track(id)!.track;
    t.meta = { ...(t.meta as Json), foreign: 'keep' }; t.chain = [{ id: 'foreign-fx' }];
    this.clips.set(String(t.clipId), [{ start: 0, dur: 48000, pitch: 70, vel: 100 }]);
  }
  trackData(id: string): Json { return this.track(id)!.track; }
  own(id: string): void { const t = this.track(id)!; t.track.meta = { 'app.owner': SYNTH }; }
  setMeter(num: number, den: number): void { this.scene(IDS.verse)!.meter = { num, den }; }
  protected override apply(command: string, params: Json): ReturnType<FakeCore['apply']> {
    if (command !== 'track.insert') return super.apply(command, params);
    const track: Json = { ...(params.track as Json), clipId: `clip-${String((params.track as Json).id)}` };
    (this.scene(String(params.sceneId))!.tracks as Json[]).push(track);
    this.clips.set(String(track.clipId), []);
    return { scope: [`track:${String(track.id)}`], result: { trackId: track.id } };
  }

}
const registry = ToolRegistry.getInstance();
let fake: OwnedFake;
let dir: string;
const run = (name: string, params: Json = {}): Promise<OperationResult> => registry.execute(name, params, { provenance: 'agent', actor: { participantId: 'workflow-test', kind: 'agent', surface: 'internal', verified: true } });

const context = { chordProgression: { key: { tonic: 'C', mode: 'major' }, chordsWithTiming: [], genre: null }, concurrentTracks: [] };
const spec = (role = 'lead') => ({ meta: { role, key: 'C', mode: 'major', bars: 4, time_signature: '4/4', swing: 0 }, notes: [{ start_qn: 0, dur_qn: 1, pitch: role === 'drums' ? 36 : 60, vel: 90 }, { start_qn: 2, dur_qn: 0.5, pitch: role === 'drums' ? 42 : 64, vel: 80 }] });
beforeEach(() => {
  for (const method of ['log', 'warn', 'error'] as const) jest.spyOn(console, method).mockImplementation(() => undefined);
  IntentLog.resetForTests();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 's639-generate-track-')); mockUserData.dir = dir;
  fake = new OwnedFake(); for (const id of [IDS.lead, IDS.lead2, IDS.bass, IDS.drums, IDS.chorusPad]) fake.own(id);
  installFakeCore(fake);
  registry.clear(); registry.register(generateTrackTool);
  mockPreview.render.mockReset().mockResolvedValue({ url: 'file:///synthetic.wav', summary: 'synthetic preview' });
  mockPanel.max = 16; mockPanel.meter.mockReset().mockResolvedValue(undefined);
  mockLLM.generateMIDI.mockReset().mockImplementation(async (...args) => spec((args[0] as Json).role === 'drums' ? 'drums' : 'lead'));
  mockLLM.generate.mockReset().mockResolvedValue('Keys');
  mockPreset.getRandomPreset.mockReset().mockResolvedValue({ name: 'Synthetic', category: 'keys-hi', state: 'synthetic-base64' });
  mockHost.calls = []; mockHost.answer = async (method, _args) => {
    if (method === 'getGenerationContext') return context;
    if (method === 'createTrack') throw new Error('panel focus-changing create forbidden');
    return undefined;
  };
 jest.mocked(getSharedEngine).mockClear();
});
afterEach(() => { expect(getSharedEngine).not.toHaveBeenCalled(); uninstallFakeCore(); registry.clear(); fs.rmSync(dir, { recursive: true, force: true }); jest.restoreAllMocks(); });

const input = { role: 'lead', prompt: 'bright melody' };
const generate = (params: Json = {}): Promise<OperationResult> => run('generate_track', { ...input, ...params });
function focus(id: string | null): void { fake.focusId = id; activeCoreDocument()!.doc.session.decks['loop-a'].activeSceneId = id; }
function reopen(): void { const p = getCurrentCoreProject()!; setCurrentCoreProject({ ...p, openedAt: p.openedAt + 1 }); }

describe('generate_track completed public workflow on core', () => {
  it('keeps schema and completed result/events, stores prompt and retains one actor/group', async () => {
    expect(generateTrackTool.inputSchema.properties).not.toHaveProperty('sceneId');
    const r = await generate();
    expect(r).toMatchObject({ success: true, action: 'generate_track', changes: { sceneId: IDS.verse, sceneCreated: false, trackName: 'Lead', role: 'lead', notesGenerated: 2, quality: expect.any(Object), audio: { summary: 'synthetic preview' } } });
    expect(r.changes).not.toHaveProperty('jobId');
    expect(r.events?.map(e => e.type)).toEqual(['track:created', 'workflow:completed']);
    expect(mockHost.calls[0]).toMatchObject({ method: 'setSceneData', args: [IDS.verse, `track:${r.changes!.trackId}:prompt`, input.prompt] });
    expect(mockHost.calls.every(c => c.sceneId === undefined)).toBe(true);
    expect(new Set([...fake.submits().map(c => c.group), ...mockHost.calls.map(c => c.group)]).size).toBe(1);
    expect(new Set(fake.submits().map(c => c.actor)).size).toBe(1);
    expect(fake.submits().every(c => c.actor === 'agent:workflow-test')).toBe(true);
  });
  it.each([true, false])('creates a new scene when focus is absent, existing scenes=%s', async (existing) => {
    if (!existing) { (fake.project.decks as Json[])[0].scenes = []; installFakeCore(fake); }
    focus(null);
    const r = await generate({ sceneName: 'New scene', name: 'Custom' });
    expect(r).toMatchObject({ success: true, changes: { sceneCreated: true, trackName: 'Custom' } });
    expect(r.changes!.sceneId).not.toBe(IDS.verse);
    expect(activeCoreDocument()!.doc.session.decks['loop-a'].activeSceneId).toBeNull();
    expect(mockPreview.render).toHaveBeenCalledWith({ sceneId: r.changes!.sceneId });
  });
  it('pins focus before the first asynchronous meter/creation boundary', async () => {
    mockPanel.meter.mockImplementation(async () => { focus(IDS.chorus); });
    const r = await generate({ sceneName: 'Ignored', bpm: 100, key: 'A', mode: 'minor' });
    expect(r).toMatchObject({ success: true, changes: { sceneId: IDS.verse, sceneCreated: false } });
    expect(fake.project.tempo).toBe(100);
    expect(mockPreview.render).toHaveBeenCalledWith({ sceneId: IDS.verse });
    expect(activeCoreDocument()!.doc.session.decks['loop-a'].activeSceneId).toBe(IDS.chorus);
    expect(fake.submits().some(c => c.command === 'scene.setKey')).toBe(false); // existing contract lock, nonfatal
  });
  it.each([0, 33, 1.5])('rejects invalid bars %s before creating resources', async bars => {
    const r = await generate({ bars }); expect(r.success).toBe(false); expect(fake.submits()).toEqual([]); expect(mockLLM.generateMIDI).not.toHaveBeenCalled();
  });
  it.each(['meter', 'limit'])('preserves panel %s admission', async kind => {
    if (kind === 'meter') mockPanel.meter.mockRejectedValue(new Error('unsupported meter')); else mockPanel.max = 0;
    const r = await generate(); expect(r.success).toBe(false); expect(r.error).not.toBe('generate_track_partial_failure'); expect(r.changes).toBeUndefined(); expect(fake.submits()).toEqual([]); expect(mockLLM.generateMIDI).not.toHaveBeenCalled();
  });
  it.each(['', '   '])('refuses blank new-scene name %j before any mutation', async sceneName => {
    focus(null); const r = await generate({ sceneName });
    expect(r).toMatchObject({ success: false, error: 'validation_failed' }); expect(r.changes).toBeUndefined(); expect(fake.submits()).toEqual([]); expect(mockHost.calls).toEqual([]);
  });
  it('sizes a newly created scene to requested bars', async () => {
    focus(null); const r = await generate({ bars: 8 });
    expect(r.success).toBe(true);
    const scene = (fake.submits().find(c => c.command === 'scene.insert')!.params as Json).scene as Json;
    expect(scene.lengthBars).toBe(8);
  });
  it('refuses an existing-scene overspan before any side effect', async () => {
    const r = await generate({ bars: 32, bpm: 111 });
    expect(r.success).toBe(false); expect(r.error).not.toBe('generate_track_partial_failure'); expect(fake.submits()).toEqual([]); expect(mockHost.calls).toEqual([]);
  });
  it('rechecks capacity after the asynchronous meter gate without attempting creation', async () => {
    mockPanel.meter.mockImplementation(async () => { activeCoreDocument()!.doc.project.decks[0].scenes[0].lengthBars = 2; });
    const r = await generate({ bars: 4 }); expect(r.success).toBe(false); expect(r.error).not.toBe('generate_track_partial_failure'); expect(fake.submits()).toEqual([]);
  });
  it('reports only the acknowledged new scene when a later unsent meter gate refuses', async () => {
    focus(null); mockPanel.meter.mockRejectedValue(new Error('unsupported meter'));
    const r = await generate(); expect(r).toMatchObject({ success: false, error: 'generate_track_partial_failure', changes: { sceneCreated: true, uncertainOutcomes: [] } });
    expect(r.changes).not.toHaveProperty('trackId'); expect(fake.submits()).toHaveLength(1);
  });
  it('treats preview failure as nonfatal' , async () => {
    mockPreview.render.mockRejectedValue(new Error('preview unavailable'));
    const r = await generate(); expect(r.success).toBe(true); expect(r.changes).not.toHaveProperty('audio');
  });
  it('retains newly created scene/track and foreign edits on generation failure', async () => {
    focus(null);
    mockLLM.generateMIDI.mockImplementation(async () => {
      const inserted = fake.submits().find(c => c.command === 'track.insert')!.params as Json;
      const track = inserted.track as Json;
      fake.foreignEdit(String(track.id));
      throw new Error('synthetic generation failure');
    });
    const r = await generate({ bpm: 111 });
    expect(r).toMatchObject({ success: false, error: 'generate_track_partial_failure', changes: { sceneCreated: true, trackId: expect.any(String), contextChanges: { bpm: 111 }, resourcesRetained: true } });
    expect(fake.submits().some(c => /remove/.test(String(c.command)))).toBe(false);
    expect(fake.project.tempo).toBe(111);
    expect(fake.trackData(String(r.changes!.trackId))).toMatchObject({ meta: { foreign: 'keep' }, chain: [{ id: 'foreign-fx' }] });
    expect(fake.clips.get(String(fake.trackData(String(r.changes!.trackId)).clipId))).toEqual([{ start: 0, dur: 48000, pitch: 70, vel: 100 }]);
  });
  it.each(['meter', 'prompt', 'llm', 'preset', 'preview'])('same-package reopen during %s stops subsequent writes and cleanup', async stage => {
    if (stage === 'meter') mockPanel.meter.mockImplementation(async () => reopen());
    if (stage === 'prompt') mockHost.answer = async () => { reopen(); };
    if (stage === 'llm') mockLLM.generateMIDI.mockImplementation(async () => { reopen(); return spec(); });
    if (stage === 'preset') mockPreset.getRandomPreset.mockImplementation(async () => { reopen(); return { name: 'Synthetic', category: 'keys-hi', state: 'synthetic' }; });
    if (stage === 'preview') mockPreview.render.mockImplementation(async () => { reopen(); return { url: 'file:///old.wav' }; });
    const r = await generate(); expect(r.success).toBe(false);
    expect(fake.submits().some(c => /remove/.test(String(c.command)))).toBe(false);
    if (stage === 'meter') expect(fake.submits()).toEqual([]);
    if (stage !== 'preview') expect(fake.submits().some(c => c.command === 'clip.editNotes')).toBe(false);
  });
  it('keeps an unknown tempo outcome visible when MIDI succeeds', async () => {
    const original = fake.coreIntentSubmit.bind(fake);
    fake.coreIntentSubmit = async params => {
      if (params.command === 'project.setTempo') return { ok: false, errorCode: 'UNCERTAIN', error: 'tempo reply lost' };
      return original(params);
    };
    const r = await generate({ bpm: 111 });
    expect(r).toMatchObject({ success: true, changes: { notesGenerated: 2, contextChanges: {}, contextRefusals: [expect.any(String)], uncertainOutcomes: ['musical_context'], warnings: [expect.any(String)] } });
    expect(r.events?.map(e => e.type)).toEqual(['track:created', 'workflow:completed']);
  });
  it('reports an uncertain scene creation without inventing resource IDs', async () => {
    focus(null); fake.failNext = { errorCode: 'UNCERTAIN', error: 'reply lost' };
    const r = await generate();
    expect(r).toMatchObject({ success: false, error: 'generate_track_partial_failure', changes: { sceneCreated: false, uncertainOutcomes: ['scene_create'] } });
    expect(r.changes).not.toHaveProperty('sceneId'); expect(r.changes).not.toHaveProperty('trackId');
    expect(fake.submits()).toHaveLength(1);
  });
  it('reports a definite scene refusal without claiming created resources', async () => {
    focus(null); fake.failNext = { errorCode: 'READ_ONLY', error: 'readonly' };
    const r = await generate(); expect(r.success).toBe(false); expect(r.error).not.toBe('generate_track_partial_failure');
    expect(r.changes).toBeUndefined();
  });
  it('retains an acknowledged scene when track creation conflicts', async () => {
    focus(null); mockPanel.meter.mockImplementation(async () => { fake.failNext = { errorCode: 'SEQ_CONFLICT', error: 'foreign changed scene' }; });
    const r = await generate(); expect(r).toMatchObject({ success: false, changes: { sceneCreated: true, sceneId: expect.any(String) } });
    expect(r.changes).not.toHaveProperty('trackId'); expect(fake.submits().some(c => /remove/.test(String(c.command)))).toBe(false);
  });
  it.each(['scene.insert', 'track.insert', 'project.setTempo'])('reopen while %s is in flight never starts a later stage or cleanup', async command => {
    if (command === 'scene.insert') focus(null);
    const original = fake.coreIntentSubmit.bind(fake);
    fake.coreIntentSubmit = async params => {
      const r = await original(params);
      const matches = params.command === command || (params.command === 'batch' && JSON.stringify(params).includes(command));
      if (matches) reopen();
      return r;
    };
    const r = await generate({ bpm: 110 }); expect(r.success).toBe(false);
    expect(fake.submits().some(c => /remove/.test(String(c.command)))).toBe(false);
    expect(mockLLM.generateMIDI).not.toHaveBeenCalled();
  });
  it('composes inherited caller constraint instead of replacing it', async () => {
    const r = await runInCoreOperationGuard(() => { throw new Error('caller cancelled'); }, () => generate());
    expect(r.success).toBe(false); expect(fake.submits()).toEqual([]);
  });
});
