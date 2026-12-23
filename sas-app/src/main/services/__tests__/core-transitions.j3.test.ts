/**
 * @jest-environment node
 *
 * J3 of the P5-P8 survey (S-871, app Rust-only cutover). Steve, verbatim (D-684): port everything left to the core.
 *
 * Transitions on a project of the engine core, through the registry (the HTTP / MCP / CLI door, D-499 headless):
 *   - create_transition_scene: one scene in the TARGET's key and meter, `scene.setKind` transition, v1's colour, the
 *     relaxed contract's chords; the contract LLM down is `partial`, never a failure;
 *   - transition_add_crossfade / transition_add_fade: an async job writing the bridge onto one layer per side (the
 *     core's track.copyToScene, placed, named, the default level, the bridge notes), its curve
 *     (track.setVolumeAutomation) and the panels' records, ONE undo group; a failure leaves no layer;
 *   - "used once", transition_remove taking a pair out in one batch;
 *   - J8: loop sources (a loop crossfade, a plain loop fade, an audio-effect fade): the loop placed as a loops-panel sample
 *     track (the effect rendered in a scratch scope, no library row), its curve and the panel's record;
 *   - the +Transition IPC is core-aware.
 * The legacy engine and the music DB are never touched (D-452, D-488).
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called on a core project');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null), listScenesInCurrentProject: jest.fn(() => []) },
}));
jest.mock('../core-first-scan', () => ({ coreFirstScanPhase: () => 'settled', coreFirstScanInFlight: () => null }));
const mockContract = jest.fn<(from: string, to: string, bars: number, opts: Record<string, unknown>) => Promise<Record<string, unknown>>>();
jest.mock('../../../music-engine/services/contract-prompt-service', () => ({
  ...(jest.requireActual('../../../music-engine/services/contract-prompt-service') as Record<string, unknown>),
  generateTransitionContract: (from: string, to: string, bars: number, opts: Record<string, unknown>) => mockContract(from, to, bars, opts),
}));
const mockPrompts: Array<[string, string | null]> = [];
jest.mock('../core-scene-contract-service', () => ({
  ...(jest.requireActual('../core-scene-contract-service') as Record<string, unknown>),
  writeCoreSceneContract: async (sceneId: string, prompt: string | null) => {
    mockPrompts.push([sceneId, prompt]);
    return { success: true, durable: false };
  },
}));
const mockEffects: Array<{ input: string; spec: Record<string, unknown>; out: string }> = [];
jest.mock('../sample-effect-render', () => ({
  ...(jest.requireActual('../sample-effect-render') as Record<string, unknown>),
  renderSampleEffectFile: async (input: string, spec: Record<string, unknown>, out: string) => {
    mockEffects.push({ input, spec, out });
    (jest.requireActual('fs') as typeof import('fs')).writeFileSync(out, 'RIFF-effect');
    return { durationSeconds: 8 };
  },
}));
jest.mock('../sample-ingestion-service', () => ({ computeMD5: async () => 'md5-effect' }));
const mockFits: string[] = [];
jest.mock('../sample-bars-fit-service', () => ({
  fitSampleToBars: async (source: { id: string }) => {
    mockFits.push(source.id);
    return { success: true, sample: source, operation: 'passthrough' };
  },
}));
const mockBridge = jest.fn<(input: Record<string, unknown>) => Promise<Array<{ pitch: number; startBeat: number; durationBeats: number; velocity: number }>>>();
jest.mock('../transition-designer-service', () => ({
  ...(jest.requireActual('../transition-designer-service') as Record<string, unknown>),
  generateBridgeMidi: (input: Record<string, unknown>) => mockBridge(input),
}));

import { ToolRegistry } from '../tool-registry';
import { IntentLog } from '../intent-log';
import { JobManager } from '../job-manager';
import { _resetCoreHostingForTests, _setCoreHostingEngineForTests } from '../core-plugin-hosting';
import { activeCoreDocument } from '../core-document-runtime';
import { TICKS_PER_QUARTER, coreScenes, findCoreScene, findCoreTrack, type CoreScene } from '../core-document';
import { registerCorePanelDataPort, type CorePanelDataPort } from '../core-panel-data-port';
import { CORE_AWARE_IPC_CHANNELS } from '../project-write-gate';
import { coreCreateTransitionScene } from '../core-transitions';
import { CORE_ROUTED_TOOLS, classifyToolForCore } from '../../tools/tool-core-classification';
import { sas_inspect_scene } from '../../tools/inspect-tools';
import { _setCoreSampleLibraryForTests, _resetCoreFitsForTests } from '../core-sample-tracks';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { DbSample } from '../../../shared/types/sample-library.types';
import { installFakeCore, uninstallFakeCore } from './fixtures/core-s4-fake-core';
import { FakeAnimateCore } from './fixtures/core-animate-fake';
import { IDS } from './fixtures/core-s3-transcripts';
import { sliderToDb } from '../../../shared/utils/volume-conversion';
import type { BridgeResult } from '../../../audio-engine/bridge-interface';
import type { OperationResult, ToolDefinition } from '../../../shared/types/tool-registry.types';

type Json = Record<string, unknown>;
const SYNTH = '@signalsandsorcery/synth-generator';
const LOOPS = '@signalsandsorcery/loops';
const BRIDGE = [
  { pitch: 60, startBeat: 0, durationBeats: 1, velocity: 100 },
  { pitch: 62, startBeat: 2, durationBeats: 1, velocity: 90 },
];

/** The animate fake (track.setVolumeAutomation) with the scene's kind, key and chords (the S6 fake's). */
class FakeTransitionCore extends FakeAnimateCore {
  protected apply(command: string, p: Json): { scope: string[]; result: Json } | BridgeResult<unknown> {
    if (command === 'scene.setKind' || command === 'scene.setKey' || command === 'scene.setChords') {
      const s = this.scene(String(p.sceneId));
      if (!s) return { ok: false, errorCode: 'NOT_FOUND', error: 'no scene' };
      const field = command === 'scene.setChords' ? 'chords' : command === 'scene.setKey' ? 'key' : 'kind';
      s[field] = JSON.parse(JSON.stringify(p[field])) as unknown;
      return { scope: [`scene:${String(p.sceneId)}:${field}`], result: {} };
    }
    if (command === 'audioClip.insert') {
      const t = this.track(String(p.trackId))?.track;
      if (!t) return { ok: false, errorCode: 'NOT_FOUND', error: 'no track' };
      if (!Array.isArray(t.audioClips)) t.audioClips = [];
      (t.audioClips as Json[]).push({ ...(p.clip as Json) });
      return { scope: [`track:${String(t.id)}:audioClips`], result: { clipId: String((p.clip as Json).id) } };
    }
    return super.apply(command, p);
  }

  /** J8: the core's import (S-577's sample fake, reduced): the file becomes `audio/<n>.wav`, one audioClip.insert. */
  readonly imports: string[] = [];
  async coreHostingCall(method: string, params: Json): Promise<BridgeResult<unknown>> {
    if (method !== 'audio.addClip') return super.coreHostingCall(method, params);
    this.imports.push(String(params.filePath));
    const clipId = `cccccccc-cccc-4ccc-8ccc-${String(this.imports.length).padStart(12, '0')}`;
    const clip = { id: clipId, source: `audio/${String(this.imports.length).padStart(64, '0')}.wav`, rate: 44100, startFrames: 0, offsetFrames: 0, lengthFrames: 44100, gainDb: 0 };
    const r = await this.coreIntentSubmit({ command: 'audioClip.insert', params: { trackId: params.trackId, index: 0, clip }, actor: params.actor, ...(typeof params.group === 'string' ? { group: params.group } : {}), _via: method });
    return r.ok ? { ok: true, data: { success: true, clipId } } : r;
  }
}

/** J8: the machine's sample library, read only (the loops' sources). */
let libDir = '';
function libSample(id: string, filename: string): DbSample {
  const filePath = path.join(libDir, filename);
  if (!fs.existsSync(filePath)) fs.writeFileSync(filePath, 'RIFF-loop');
  return { id, filename, storageFilename: null, filePath, originalPath: null, fileSizeBytes: 9, durationSeconds: 8, durationBars: 4, bpm: 120, keyTonic: null, keyMode: null, chords: null, barsPerChord: null, timeSignature: { numerator: 4, denominator: 4 }, category: 'drums', tags: null, md5Hash: id, createdAt: '', updatedAt: '' };
}

let fake: FakeTransitionCore;
const registry = ToolRegistry.getInstance();
const data = new Map<string, unknown>();
const k = (pluginId: string, sceneId: string, key: string): string => `${pluginId}|${sceneId}|${key}`;
const port: CorePanelDataPort = {
  get: async (c, s, key) => data.get(k(c.pluginId, s.kind === 'scene' ? s.sceneId : 'project', key)) ?? null,
  getAll: async (c, s) => {
    const prefix = k(c.pluginId, s.kind === 'scene' ? s.sceneId : 'project', '');
    return Object.fromEntries([...data.entries()].filter(([x]) => x.startsWith(prefix)).map(([x, v]) => [x.slice(prefix.length), v]));
  },
  set: async (c, s, key, v) => {
    data.set(k(c.pluginId, s.kind === 'scene' ? s.sceneId : 'project', key), v);
  },
  delete: async (c, s, key) => {
    data.delete(k(c.pluginId, s.kind === 'scene' ? s.sceneId : 'project', key));
  },
};

function sceneJson(id: string): Json {
  for (const d of fake.project.decks as Array<{ scenes: Json[] }>) for (const s of d.scenes) if (s.id === id) return s;
  throw new Error(`no scene ${id}`);
}

function trackJson(id: string): Json {
  for (const d of fake.project.decks as Array<{ scenes: Json[] }>) for (const s of d.scenes) for (const t of s.tracks as Json[]) if (t.id === id) return t;
  throw new Error(`no track ${id}`);
}

function newFake(): FakeTransitionCore {
  fake = new FakeTransitionCore();
  // the designer's families are the real panels: the lead (verse) and the pad (chorus) are the synth panel's
  trackJson(IDS.lead).meta = { 'app.owner': SYNTH };
  trackJson(IDS.chorusPad).meta = { 'app.owner': SYNTH };
  (sceneJson(IDS.verse).tracks as Json[]).push({
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaab1', name: 'Break', role: null, kind: 'audio', busId: null, levelDb: 0, pan: 0, muted: false, soloed: false,
    clipId: 'cccccccc-cccc-4ccc-8ccc-cccccccccc99', chain: [],
    audioClips: [{ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1', source: 'audio/break.wav', rate: 44100, startFrames: 0, offsetFrames: 0, lengthFrames: 352800, gainDb: 0 }],
    meta: { 'app.owner': LOOPS, 'app.sample': { sampleId: 'lib-1', filename: 'break.wav' } }, data: {},
  });
  (sceneJson(IDS.chorus).tracks as Json[]).push({
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaab2', name: 'Swell', role: null, kind: 'audio', busId: null, levelDb: 0, pan: 0, muted: false, soloed: false,
    clipId: 'cccccccc-cccc-4ccc-8ccc-cccccccccc98', chain: [],
    audioClips: [{ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2', source: 'audio/swell.wav', rate: 44100, startFrames: 0, offsetFrames: 0, lengthFrames: 352800, gainDb: 0 }],
    meta: { 'app.owner': LOOPS, 'app.sample': { sampleId: 'lib-2', filename: 'swell.wav' } }, data: {},
  });
  fake.clips.set(IDS.clipLead, [{ start: 0, dur: TICKS_PER_QUARTER, pitch: 64, vel: 100 }]);
  return fake;
}

const run = (name: string, params: Json = {}): Promise<OperationResult> => registry.execute(name, params, { provenance: 'user' });
const scene = (id: string): CoreScene => findCoreScene(activeCoreDocument()!.doc.project, id)!.scene;

async function finished(r: OperationResult): Promise<{ status: string; result?: unknown; error?: string }> {
  expect(r.success).toBe(true);
  const jobId = String(r.changes?.jobId ?? '');
  expect(jobId).not.toBe('');
  const st = await JobManager.getInstance().waitForCompletion(jobId, 10_000);
  return { status: st.status, result: st.result, error: st.error };
}

function registerTools(): void {
  registry.clear();
  for (const name of CORE_ROUTED_TOOLS) {
    const def: ToolDefinition = {
      name,
      description: name,
      inputSchema: { type: 'object', properties: {}, required: [] },
      handler: async (): Promise<OperationResult> => {
        throw new Error(`the legacy handler of ${name} ran on a core project`);
      },
    };
    registry.register(name === sas_inspect_scene.name ? { ...sas_inspect_scene, handler: def.handler } : def);
  }
}

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  IntentLog.resetForTests();
  registerTools();
  data.clear();
  mockPrompts.length = 0;
  mockContract.mockReset();
  mockBridge.mockReset();
  installFakeCore(newFake());
  libDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-j8-lib-'));
  mockEffects.length = 0;
  mockFits.length = 0;
  _setCoreSampleLibraryForTests({ getSampleById: (id) => (id === 'lib-1' ? libSample(id, 'break.wav') : id === 'lib-2' ? libSample(id, 'swell.wav') : null), getSampleByFilePath: () => null });
  _setCoreHostingEngineForTests(async () => fake);
  _resetCoreHostingForTests();
  registerCorePanelDataPort(port);
});

afterEach(async () => {
  await _resetCoreFitsForTests();
  _setCoreSampleLibraryForTests(null);
  fs.rmSync(libDir, { recursive: true, force: true });
  uninstallFakeCore();
  _setCoreHostingEngineForTests(null);
  registerCorePanelDataPort(null);
  registry.clear();
  jest.restoreAllMocks();
});

describe('J3: the ledgers', () => {
  it('the four transition tools are core-routed; the +Transition IPC is core-aware', () => {
    for (const n of ['create_transition_scene', 'transition_add_crossfade', 'transition_add_fade', 'transition_remove']) {
      expect([n, classifyToolForCore(n)]).toEqual([n, { core: 'native', route: 'core' }]);
    }
    expect(CORE_AWARE_IPC_CHANNELS.has('project-binding:create-transition-scene')).toBe(true);
  });
});

describe('J3: create_transition_scene', () => {
  it.each(['accepted', 'rejected', 'partial'])('S-1115: stop after reopening during contract generation (%s)', async mode => {
    const state = await import('../core-project-state');
    let marked = -1;
    mockContract.mockImplementationOnce(async () => {
      marked = fake.submits().length;
      state.setCurrentCoreProject({ ...state.getCurrentCoreProject()! });
      if (mode === 'rejected') throw new Error('generation unavailable');
      return { success: mode === 'accepted', chords: ['D:maj', 'A:maj', 'G:maj', 'D:maj', 'D:maj', 'D:maj'],
        parameters: { key: { tonic: 'D', mode: 'major' } } };
    });
    const r = await run('create_transition_scene', { fromScene: 'Verse', toScene: 'Chorus', barLength: 2 });
    expect(marked).toBeGreaterThan(0);
    expect(mockPrompts).toHaveLength(0);
    expect(fake.submits()).toHaveLength(marked);
    expect(r.success).toBe(false);
  });

  it('a scene in the TARGET key and meter, kind transition, v1\'s colour, the relaxed contract\'s chords, made in one group', async () => {
    mockContract.mockResolvedValueOnce({ success: true, chords: ['D:maj', 'A:maj', 'G:maj', 'D:maj', 'D:maj', 'D:maj'], parameters: { key: { tonic: 'D', mode: 'major' } } });
    const n = fake.submits().length;
    const r = await run('create_transition_scene', { fromScene: 'Verse', toScene: 'Chorus', barLength: 2 });
    expect(r).toMatchObject({ success: true, action: 'create_transition_scene' });
    expect(r.changes).toMatchObject({ name: 'Verse → Chorus', sceneType: 'transition', transitionFromSceneId: IDS.verse, transitionToSceneId: IDS.chorus, barLength: 2, timeSignature: '3/4', key: 'D major', partial: false });
    // the target's key and meter (the chorus is D major, 3/4 in the fake), the source's key for the modulation
    expect(mockContract).toHaveBeenCalledWith('C major', 'D major', 2, expect.objectContaining({ bpm: 120, timeSignature: '3/4' }));
    const id = String(r.changes?.sceneId);
    const s = scene(id);
    expect(s.kind).toEqual({ type: 'transition', from: IDS.verse, to: IDS.chorus });
    expect(s.meter).toEqual({ num: 3, den: 4 });
    expect(s.lengthBars).toBe(2);
    expect(s.meta['app.color']).toBe('#9333EA');
    expect(s.key).toEqual({ tonic: 'D', mode: 'major' });
    expect(s.chords.segments.length).toBeGreaterThan(0);
    expect(mockPrompts).toEqual([[id, 'Transition from Verse (C major) to Chorus (D major)']]);
    expect(new Set(fake.submits().slice(n).map((x) => x.group)).size).toBe(1);
  });

  it('the contract LLM down is partial (the scene is still made and marked); a bad barLength is refused before any write', async () => {
    mockContract.mockRejectedValueOnce(new Error('LLM unavailable'));
    const r = await run('create_transition_scene', { fromScene: 'Chorus', toScene: 'Chorus' });
    expect(r.success).toBe(true);
    expect(r.changes).toMatchObject({ partial: true, barLength: 4, transitionFromSceneId: IDS.chorus, transitionToSceneId: IDS.chorus });
    expect(scene(String(r.changes?.sceneId)).kind).toEqual({ type: 'transition', from: IDS.chorus, to: IDS.chorus });
    const n = fake.submits().length;
    expect(await run('create_transition_scene', { fromScene: 'Verse', toScene: 'Chorus', barLength: 3 })).toMatchObject({ success: false, message: 'Invalid barLength' });
    await expect(coreCreateTransitionScene(IDS.verse, IDS.chorus, 5)).resolves.toMatchObject({ success: false });
    expect(fake.submits().length).toBe(n);
  });
});

describe('sas_inspect_scene on Core transitions', () => {
  it('reads a crossfade, a fade and used source pools without writes', async () => {
    mockBridge.mockResolvedValueOnce(BRIDGE);
    expect((await finished(await run('transition_add_crossfade', {
      originTrack: 'Synth Lead', targetTrack: 'Pad', sliderPos: 0.4,
    }))).status).toBe('completed');
    expect((await finished(await run('transition_add_fade', {
      track: 'Swell', direction: 'in',
    }))).status).toBe('completed');
    expect((await fake.coreIntentSubmit({
      command: 'scene.setKey',
      params: { sceneId: IDS.transition, key: { tonic: 'F', mode: 'minor' } },
      actor: 'user',
    })).ok).toBe(true);
    const [origin, target, fade] = scene(IDS.transition).tracks;
    const intentCount = fake.submits().length;
    const setPanelData = jest.spyOn(port, 'set');
    const deletePanelData = jest.spyOn(port, 'delete');

    const result = await run('sas_inspect_scene', { sceneId: IDS.transition });

    expect(result.success).toBe(true);
    expect(result.changes?.transition).toMatchObject({
      from: IDS.verse,
      to: IDS.chorus,
      key: 'F minor',
      bars: 2,
      designerStatus: 'ready',
      crossfades: [{
        groupId: origin!.id, family: 'synth', sliderPos: 0.4,
        origin: { layerDbId: origin!.id, sourceDbId: IDS.lead },
        target: { layerDbId: target!.id, sourceDbId: IDS.chorusPad },
      }],
      fades: [{
        layerDbId: fade!.id, family: 'loops', direction: 'in', gesture: 'volume',
        sourceDbId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaab2', sliderPos: 0.5,
      }],
      pools: {
        synth: {
          from: [expect.objectContaining({ dbId: IDS.lead, used: true })],
          to: [expect.objectContaining({ dbId: IDS.chorusPad, used: true })],
        },
        loops: {
          from: [expect.objectContaining({ dbId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaab1', used: false })],
          to: [expect.objectContaining({ dbId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaab2', used: true })],
        },
      },
    });
    expect(fake.submits()).toHaveLength(intentCount);
    expect(setPanelData).not.toHaveBeenCalled();
    expect(deletePanelData).not.toHaveBeenCalled();
  });

  it('falls back to the target key, keeps existing bars and leaves ordinary scenes unchanged', async () => {
    const target = scene(IDS.chorus).key!;
    const regular = await run('sas_inspect_scene', { sceneId: IDS.verse });
    expect(regular.success).toBe(true);
    expect(regular.changes).not.toHaveProperty('transition');

    const result = await run('sas_inspect_scene', { sceneId: IDS.transition });

    expect(result.changes?.transition).toMatchObject({
      from: IDS.verse, to: IDS.chorus,
      key: `${target.tonic} ${target.mode}`, bars: 2,
      designerStatus: 'ready', crossfades: [], fades: [],
      pools: { drum: { from: [], to: [] } },
    });
    expect(fake.submits()).toEqual([]);
  });

  it('keeps missing, unreadable or malformed panel data distinct from empty verified pools', async () => {
    registerCorePanelDataPort(null);
    const missing = await run('sas_inspect_scene', { sceneId: IDS.transition });
    registerCorePanelDataPort(port);
    const readPanel = jest.spyOn(port, 'getAll').mockRejectedValueOnce(new Error('fixture: panel read failed'));
    const unreadable = await run('sas_inspect_scene', { sceneId: IDS.transition });
    readPanel.mockResolvedValueOnce({ 'track:missing-partner:crossfade': { groupId: 'incomplete' } });
    const malformed = await run('sas_inspect_scene', { sceneId: IDS.transition });

    for (const result of [missing, unreadable, malformed]) {
      expect(result.success).toBe(true);
      expect(result.changes?.transition).toMatchObject({
        from: IDS.verse, to: IDS.chorus, bars: 2, designerStatus: 'unavailable',
      });
      expect(result.changes?.transition).not.toHaveProperty('pools');
    }
    expect(fake.submits()).toEqual([]);
  });
});

describe('J3: the Transition Designer on core', () => {
  it('a crossfade: the bridge on two layers (placed, named, default level, curves), the panels\' records, ONE undo group', async () => {
    mockBridge.mockResolvedValueOnce(BRIDGE);
    const n = fake.submits().length;
    const job = await run('transition_add_crossfade', { originTrack: 'Synth Lead', targetTrack: 'Pad', sliderPos: 0.4 });
    const done = await finished(job);
    expect(done.status).toBe('completed');
    const bridgeIn = mockBridge.mock.calls[0]![0] as Json;
    expect(bridgeIn).toMatchObject({ family: 'synth', role: 'pads', bars: 2, originName: 'Synth Lead', targetName: 'Pad', originKey: 'C major', targetKey: 'D major' });
    expect((bridgeIn.originNotes as unknown[]).length).toBe(1);
    expect(String(bridgeIn.contextBlock)).toMatch(/^Musical Context:/);
    const t = scene(IDS.transition);
    expect(t.tracks.map((x) => x.name)).toEqual(['Synth Lead (xf out)', 'Pad (xf in)']);
    for (const layer of t.tracks) {
      expect(layer.levelDb).toBeCloseTo(sliderToDb(0.75), 5);
      expect(layer.busId).toBeNull();
      expect(fake.clips.get(layer.clipId)).toEqual(BRIDGE.map((b) => ({ start: b.startBeat * TICKS_PER_QUARTER, dur: b.durationBeats * TICKS_PER_QUARTER, pitch: b.pitch, vel: b.velocity })));
      expect((layer.volumeAutomation ?? []).length).toBeGreaterThan(2);
    }
    const [out, inn] = t.tracks;
    expect(out!.meta['app.importedFrom']).toBe(IDS.lead);
    expect(data.get(k(SYNTH, IDS.transition, `track:${out!.id}:crossfade`))).toMatchObject({ groupId: out!.id, slot: 'origin', partnerDbId: inn!.id, sourceTrackDbId: IDS.lead, sourceSceneId: IDS.verse, sliderPos: 0.4 });
    expect(data.get(k(SYNTH, IDS.transition, `track:${inn!.id}:crossfade`))).toMatchObject({ groupId: out!.id, slot: 'target', sourceTrackDbId: IDS.chorusPad, sourceSceneId: IDS.chorus });
    expect(new Set(fake.submits().slice(n).map((x) => x.group)).size).toBe(1);

    // used once
    const again = await run('transition_add_crossfade', { originTrack: 'Synth Lead', targetTrack: 'Pad' });
    expect(again).toMatchObject({ success: false, message: expect.stringMatching(/already used by a crossfade or fade/) });

    // removing it (by group id) takes both layers out in one batch and frees the sources
    const removed = await run('transition_remove', { target: out!.id });
    expect(removed).toMatchObject({ success: true, changes: { removed: 'crossfade', groupId: out!.id, removedTrackDbIds: [out!.id, inn!.id], freedSourceDbIds: [IDS.lead, IDS.chorusPad] } });
    expect(scene(IDS.transition).tracks).toEqual([]);
  });

  it('moving a crossfade or a fade gives it the curves it would have been made with there, in one step, and leaves the notes', async () => {
    mockBridge.mockResolvedValue(BRIDGE);
    const layers = () => scene(IDS.transition).tracks;
    const curves = () => layers().map((x) => x.volumeAutomation);
    /** The records are the track's own data in the engine, and go with it. */
    const remove = async (target: string) => { expect((await run('transition_remove', { target })).success).toBe(true); data.clear(); };
    const at = async (sliderPos: number) => { await finished(await run('transition_add_crossfade', { originTrack: 'Synth Lead', targetTrack: 'Pad', sliderPos })); return curves(); };
    const late = await at(0.8);
    await remove(layers()[0]!.id);
    const early = await at(0.2);
    expect(early).not.toEqual(late);
    const [out, inn] = layers();
    const n = fake.submits().length;
    expect(await run('transition_move', { target: 'Pad (xf in)', sliderPos: 0.8 })).toMatchObject({ success: true, changes: { moved: 'crossfade', sliderPos: 0.8, previousSliderPos: 0.2 } });
    expect(curves()).toEqual(late);
    expect(new Set(fake.submits().slice(n).map((x) => x.group)).size).toBe(1);
    for (const [id, slot] of [[out!.id, 'origin'], [inn!.id, 'target']]) expect(data.get(k(SYNTH, IDS.transition, `track:${id}:crossfade`))).toMatchObject({ slot, groupId: out!.id, sliderPos: 0.8 });
    expect(fake.clips.get(inn!.clipId)).toHaveLength(BRIDGE.length);
    expect((await run('transition_move', { target: 'Pad (xf in)', sliderPos: 2 })).success).toBe(false);
    expect((await run('transition_move', { target: 'Pad (xf in)' })).success).toBe(false);
    expect(curves()).toEqual(late);
    await remove(out!.id);

    await finished(await run('transition_add_fade', { track: 'Synth Lead', gesture: 'volume', sliderPos: 0.3 }));
    const before = curves();
    await run('transition_move', { target: layers()[0]!.id, sliderPos: 0.9 });
    expect(curves()).not.toEqual(before);
    expect(data.get(k(SYNTH, IDS.transition, `track:${layers()[0]!.id}:fade`))).toMatchObject({ direction: 'out', gesture: 'volume', sliderPos: 0.9 });
    await remove(layers()[0]!.id);
    await finished(await run('transition_add_fade', { track: 'Synth Lead', gesture: 'build' }));
    expect(await run('transition_move', { target: layers()[0]!.id, sliderPos: 0.9 })).toMatchObject({ success: false, message: expect.stringContaining('made by its notes') });
  });

  it('a crossfade of which one side cannot be moved stays where it was, on both sides', async () => {
    mockBridge.mockResolvedValueOnce(BRIDGE);
    await finished(await run('transition_add_crossfade', { originTrack: 'Synth Lead', targetTrack: 'Pad', sliderPos: 0.2 }));
    const [out, inn] = scene(IDS.transition).tracks;
    const curves = () => scene(IDS.transition).tracks.map((x) => x.volumeAutomation);
    const before = curves();
    const call = fake.coreHostingCall.bind(fake);
    let refusals = 0;
    jest.spyOn(fake, 'coreHostingCall').mockImplementation(async (method, params) =>
      method === 'track.setVolumeAutomation' && params.trackId === inn!.id && refusals++ === 0 ? { ok: false, error: 'refused here' } : call(method, params));
    expect(await run('transition_move', { target: out!.id, sliderPos: 0.8 })).toMatchObject({ success: false, message: 'The crossfade was not moved.' });
    expect(refusals).toBeGreaterThan(0);
    expect(curves()).toEqual(before);
    expect(data.get(k(SYNTH, IDS.transition, `track:${out!.id}:crossfade`))).toMatchObject({ sliderPos: 0.2 });
  });

  it('a fade: the direction from the side the track is on, its gesture and record', async () => {
    mockBridge.mockResolvedValueOnce(BRIDGE);
    const done = await finished(await run('transition_add_fade', { track: 'Synth Lead' }));
    expect(done.status).toBe('completed');
    expect(mockBridge.mock.calls[0]![0]).toMatchObject({ originName: 'Synth Lead', targetName: 'silence', targetNotes: [] });
    const [layer] = scene(IDS.transition).tracks;
    expect(layer!.name).toBe('Synth Lead (fade out)');
    expect(data.get(k(SYNTH, IDS.transition, `track:${layer!.id}:fade`))).toMatchObject({ direction: 'out', sourceTrackDbId: IDS.lead, sourceSceneId: IDS.verse, sliderPos: 0.5 });
    const effect = await run('transition_add_fade', { track: 'Pad', effect: 'stutter' });
    expect(effect).toMatchObject({ success: false, message: expect.stringMatching(/only available for loop/) });
  });

  it('J8: a loop fade with an audio effect renders it in a scratch scope and places it as a loops-panel sample track', async () => {
    const done = await finished(await run('transition_add_fade', { track: 'Break', direction: 'out', effect: 'stutter' }));
    expect(done.status).toBe('completed');
    expect(mockBridge).not.toHaveBeenCalled();
    expect(mockEffects).toHaveLength(1);
    expect(mockEffects[0]!.input).toBe(path.join(libDir, 'break.wav'));
    expect(mockEffects[0]!.spec).toMatchObject({ effect: 'stutter', bars: scene(IDS.transition).lengthBars });
    expect(mockEffects[0]!.out.startsWith(path.join(os.tmpdir(), 'sas-core-fx-'))).toBe(true);
    const [layer] = scene(IDS.transition).tracks;
    expect(layer!.meta).toMatchObject({ 'app.owner': LOOPS, 'app.sample': { sampleId: 'lib-1', filename: 'break_stutter.wav' } });
    expect(layer!.audioClips).toHaveLength(1);
    expect(fake.imports).toHaveLength(1);
    // the scratch copy went into the package and was dropped
    expect(fs.existsSync(fake.imports[0]!)).toBe(false);
    expect(fake.animateOf('track.setVolumeAutomation').some((c) => c.trackId === layer!.id)).toBe(true);
    expect(data.get(k(LOOPS, IDS.transition, `track:${layer!.id}:fade`))).toMatchObject({ direction: 'out', gesture: 'volume', effect: 'stutter', sourceTrackDbId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaab1', soundLabel: 'break.wav' });
  });

  it('J8: a plain loop fade is fitted to the transition', async () => {
    const fade = await finished(await run('transition_add_fade', { track: 'Swell', direction: 'in' }));
    expect(fade.status).toBe('completed');
    expect(mockFits).toEqual(['lib-2']);
    expect(mockEffects).toHaveLength(0);
    const rec = [...data.entries()].find(([x]) => x.startsWith(k(LOOPS, IDS.transition, 'track:')) && x.endsWith(':fade'));
    expect(rec?.[1]).toMatchObject({ direction: 'in', gesture: 'volume' });
    expect(rec?.[1]).not.toHaveProperty('effect');
  });

  it('J8: a loop crossfade places both loops (fitted), no bridge, one group', async () => {
    const n = fake.submits().length;
    const asked = await run('transition_add_crossfade', { originTrack: 'Break', targetTrack: 'Swell' });
    const xf = await finished(asked);
    expect(xf.status).toBe('completed');
    expect(mockBridge).not.toHaveBeenCalled();
    expect(mockFits).toEqual(['lib-1', 'lib-2']);
    const layers = scene(IDS.transition).tracks;
    expect(layers.map((t) => (t.meta['app.sample'] as { sampleId: string }).sampleId)).toEqual(['lib-1', 'lib-2']);
    expect(data.get(k(LOOPS, IDS.transition, `track:${layers[0]!.id}:crossfade`))).toMatchObject({ slot: 'origin', partnerDbId: layers[1]!.id });
    expect(new Set(fake.submits().slice(n).map((x) => x.group)).size).toBe(1);
  });

  it('a failure leaves no layer: the bridge refused, or a placement refused after the copy', async () => {
    mockBridge.mockRejectedValueOnce(new Error('The bridge generator returned no notes.'));
    const a = await finished(await run('transition_add_crossfade', { originTrack: 'Synth Lead', targetTrack: 'Pad' }));
    expect(a.status).toBe('failed');
    expect(a.error).toMatch(/rolled back/);
    expect(scene(IDS.transition).tracks).toEqual([]);
    mockBridge.mockResolvedValueOnce(BRIDGE);
    fake.failAfterCopy = { errorCode: 'ENGINE_BUSY', error: 'busy' };
    const b = await finished(await run('transition_add_fade', { track: 'Pad', direction: 'in' }));
    expect(b.status).toBe('failed');
    expect(scene(IDS.transition).tracks).toEqual([]);
  });

  it('the transition is resolved: a regular scene named is refused; two transitions without one named ask which', async () => {
    const regular = await run('transition_add_fade', { track: 'Synth Lead', transitionScene: 'Verse' });
    expect(regular).toMatchObject({ success: false, message: "Scene 'Verse' is a regular scene, not a transition." });
    mockContract.mockResolvedValueOnce({ success: false, chords: [], parameters: null });
    await run('create_transition_scene', { fromScene: 'Chorus', toScene: 'Verse' });
    expect(coreScenes(activeCoreDocument()!.doc.project).filter((p) => p.scene.kind.type === 'transition')).toHaveLength(2);
    // loop-a's active scene is the verse here (scene.activate is the session's, not this fake's): two transitions, none
    // named, none active: a clarification with both, never a guess
    const ask = await run('transition_remove', { target: 'x' });
    expect(ask).toMatchObject({ success: false, message: '2 transition scenes exist — which one?' });
    expect(ask.clarification?.options).toHaveLength(2);
    const nothing = await run('transition_remove', { target: 'x', transitionScene: IDS.transition });
    expect(nothing).toMatchObject({ success: false, message: expect.stringMatching(/has no crossfades or fades to remove/) });
    expect(findCoreTrack(activeCoreDocument()!.doc.project, IDS.lead)).not.toBeNull();
  });
});
