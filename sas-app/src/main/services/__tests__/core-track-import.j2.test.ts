/**
 * @jest-environment node
 *
 * J2 of the P5-P8 survey (S-871, app Rust-only cutover). Steve, verbatim (D-684): port everything left to the core.
 *
 * The generator panels' Import button and the Transition Designer's pickers on a project of the engine core, through
 * the S5 dispatch (`dispatchCoreHostMethod`) and the registry (the HTTP / MCP / CLI door, D-499 headless):
 *   - listImportableTracks / listSceneFamilyTracks / readImportableTrackMidi read the document: v1's family rule, its
 *     gate (key, length, tiling), "Already imported" by `app.importedFrom`, the same-scene re-sound source;
 *   - importTrack runs import_track_from_scene, whose core body is ONE undo step: the core's track.copyToScene, then
 *     one batch (moved to the end of the scene, named, provenance, audio clips again on the same blobs, the tiling);
 *     a failed placement takes the copy out again;
 *   - composeScene: the bulk add's plan, then dsl_track_create + dsl_generate_midi per track in the active scene.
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
jest.mock('../plugin-scan-cache', () => {
  const surge = { pluginId: 'Surge XT', name: 'Surge XT', manufacturer: 'Surge Synth Team', type: 'vst3', category: 'Instrument' };
  return {
    pluginScanCache: {
      getInstrumentByPluginId: jest.fn(async (id: unknown) => (id === 'Surge XT' ? surge : undefined)),
      getInstrumentByName: jest.fn(async () => undefined),
      getByClassId: jest.fn(async () => undefined),
      getInstrumentPluginIdSet: jest.fn(async () => new Set(['Surge XT'])),
      getFxPluginIdSet: jest.fn(async () => new Set()),
      getFxByPluginId: jest.fn(async () => undefined),
    },
  };
});
jest.mock('../core-first-scan', () => ({ coreFirstScanPhase: () => 'settled', coreFirstScanInFlight: () => null }));
const mockPlan = jest.fn<(req: { contractPrompt: string; genre: string | null; bpm: number }) => Promise<Array<{ role: string; description: string; priority: number }>>>();
jest.mock('../bulk-add-service', () => ({ planBulkAddTracks: (req: { contractPrompt: string; genre: string | null; bpm: number }) => mockPlan(req) }));
/** dsl_generate_midi's core handler, replaced by a job that writes one note (no LLM). */
const mockGenerated: Array<Record<string, unknown>> = [];
jest.mock('../../tools/core/core-generation-handlers', () => {
  const actual = jest.requireActual('../../tools/core/core-generation-handlers') as Record<string, unknown> & { CORE_GENERATION_TOOL_HANDLERS: Record<string, unknown> };
  const { startAsyncJob } = jest.requireActual('../async-job-helper') as typeof import('../async-job-helper');
  return {
    ...actual,
    CORE_GENERATION_TOOL_HANDLERS: {
      ...actual.CORE_GENERATION_TOOL_HANDLERS,
      dsl_generate_midi: async (params: Record<string, unknown>) => {
        mockGenerated.push(params);
        return startAsyncJob({ toolName: 'dsl_generate_midi', metadata: {}, etaSeconds: { min: 1, max: 2 }, blockingDownstream: [], resultLabel: 'dsl_generate_midi' }, async () => ({ ok: true, data: { trackId: params.trackGuid } }));
      },
    },
  };
});
/** The plugin host's invoke chain, reduced to its core dispatch. */
const mockInvokes: Array<{ pluginId: string; method: string }> = [];
jest.mock('../../ipc-plugin-host', () => ({
  invokePluginHostMethod: async (pluginId: string, method: string, args: unknown[], sceneId: string | null | undefined): Promise<unknown> => {
    mockInvokes.push({ pluginId, method });
    const { dispatchCoreHostMethod } = jest.requireActual('../core-host-methods') as typeof import('../core-host-methods');
    const { PROJECT_REF_ID: ref, IDS: ids } = jest.requireActual('./fixtures/core-s3-transcripts') as typeof import('./fixtures/core-s3-transcripts');
    const p = dispatchCoreHostMethod({ pluginId, activeSceneId: typeof sceneId === 'string' ? sceneId : ids.verse, projectRef: ref }, method, args);
    if (p !== null) return p;
    throw new Error(`as-is host method ${method} is not served in this test`);
  },
  panelMaxTracks: () => undefined,
  assertPanelSceneMeter: async () => undefined,
}));

import { ToolRegistry } from '../tool-registry';
import { IntentLog } from '../intent-log';
import { coreTrackImportKind } from '../core-track-import';
import { dispatchCoreHostMethod, type CoreHostCall } from '../core-host-methods';
import { _resetCoreHostingForTests, _setCoreHostingEngineForTests } from '../core-plugin-hosting';
import { activeCoreDocument } from '../core-document-runtime';
import { TICKS_PER_QUARTER, findCoreScene, findCoreTrack, type CoreTrack } from '../core-document';
import { registerCorePanelDataPort, type CorePanelDataPort } from '../core-panel-data-port';
import { classifyHostMethodForCore } from '../plugin-host-core-classification';
import { CORE_ROUTED_TOOLS, classifyToolForCore } from '../../tools/tool-core-classification';
import { installFakeCore, uninstallFakeCore } from './fixtures/core-s4-fake-core';
import { FakeSampleCore } from './fixtures/core-sample-fake';
import { IDS, PROJECT_REF_ID } from './fixtures/core-s3-transcripts';
import { PluginError, type ImportCandidateScene, type PluginTrackHandle, type ReadMidiResult, type SceneFamilyTrack } from '../../../shared/types/plugin-sdk.types';
import type { OperationResult, ToolDefinition } from '../../../shared/types/tool-registry.types';

type Json = Record<string, unknown>;
const SYNTH = 'sas-synth'; // the fixture's owner of Synth Lead + Synth Lead 2 (core-s5-fake-host.ts)
const DRUM = '@signalsandsorcery/drum-generator';
const LOOPS = '@signalsandsorcery/loops';
const LOOP_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaab1';
const LEAD_NOTES = [
  { start: 0, dur: TICKS_PER_QUARTER / 2, pitch: 64, vel: 100 },
  { start: 2 * TICKS_PER_QUARTER, dur: TICKS_PER_QUARTER / 2, pitch: 67, vel: 90 },
];

let fake: FakeSampleCore;
const registry = ToolRegistry.getInstance();
const data = new Map<string, unknown>();
const port: CorePanelDataPort = {
  get: async (c, s, k) => data.get(`${c.pluginId}|${s.kind === 'scene' ? s.sceneId : 'project'}|${k}`) ?? null,
  getAll: async () => ({}),
  set: async (c, s, k, v) => {
    data.set(`${c.pluginId}|${s.kind === 'scene' ? s.sceneId : 'project'}|${k}`, v);
  },
  delete: async () => undefined,
};

function sceneJson(id: string): Json {
  for (const d of fake.project.decks as Array<{ scenes: Json[] }>) for (const s of d.scenes) if (s.id === id) return s;
  throw new Error(`no scene ${id}`);
}

/** The fixture with the chorus in A minor (C major's relative), 8 bars of 4/4, and a loop track in the verse. */
function newFake(): FakeSampleCore {
  const f = new FakeSampleCore();
  fake = f;
  const chorus = sceneJson(IDS.chorus);
  chorus.key = { tonic: 'A', mode: 'minor' };
  chorus.meter = { num: 4, den: 4 };
  const verse = sceneJson(IDS.verse);
  (verse.tracks as Json[]).push({
    id: LOOP_ID,
    name: 'Break',
    role: null,
    kind: 'audio',
    busId: null,
    levelDb: 0,
    pan: 0,
    muted: false,
    soloed: false,
    clipId: 'cccccccc-cccc-4ccc-8ccc-cccccccccc99',
    chain: [],
    audioClips: [{ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1', source: 'audio/break.wav', rate: 44100, startFrames: 0, offsetFrames: 0, lengthFrames: 352800, gainDb: -3 }],
    meta: { 'app.owner': LOOPS, 'app.sample': { sampleId: 'lib-1', filename: 'break.wav' } },
    data: {},
  });
  f.clips.set(IDS.clipLead, LEAD_NOTES.map((n) => ({ ...n })));
  return f;
}

function call(pluginId: string, activeSceneId: string | null = IDS.chorus): CoreHostCall {
  return { pluginId, activeSceneId, projectRef: PROJECT_REF_ID };
}

async function host<T>(pluginId: string, method: string, args: unknown[], activeSceneId: string | null = IDS.chorus): Promise<T> {
  const p = dispatchCoreHostMethod(call(pluginId, activeSceneId), method, args);
  if (p === null) throw new Error(`${method} is not routed`);
  return (await p) as T;
}

const scene = (id: string) => findCoreScene(activeCoreDocument()!.doc.project, id)!.scene;
const track = (id: string): CoreTrack => findCoreTrack(activeCoreDocument()!.doc.project, id)!.track;
const run = (name: string, params: Json = {}): Promise<OperationResult> => registry.execute(name, params, { provenance: 'user' });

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
    registry.register(def);
  }
}

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  IntentLog.resetForTests();
  registerTools();
  data.clear();
  mockInvokes.length = 0;
  mockGenerated.length = 0;
  mockPlan.mockReset();
  installFakeCore(newFake());
  _setCoreHostingEngineForTests(async () => fake);
  _resetCoreHostingForTests();
  registerCorePanelDataPort(port);
});

afterEach(() => {
  uninstallFakeCore();
  _setCoreHostingEngineForTests(null);
  registerCorePanelDataPort(null);
  registry.clear();
  jest.restoreAllMocks();
});

describe('J2: the ledgers', () => {
  it('the five host methods are routed; import_track_from_scene is core-routed', () => {
    for (const m of ['listImportableTracks', 'listSceneFamilyTracks', 'readImportableTrackMidi', 'importTrack', 'composeScene']) {
      expect([m, classifyHostMethodForCore(m)]).toEqual([m, { core: 'route' }]);
    }
    expect(classifyToolForCore('import_track_from_scene')).toEqual({ core: 'native', route: 'core' });
  });
});

describe('J2: the panels\' readers, from the document', () => {
  it('listImportableTracks: the other scenes\' tracks of the panel\'s family, with v1\'s gate and the tiling', async () => {
    const list = await host<ImportCandidateScene[]>(SYNTH, 'listImportableTracks', []);
    expect(list.map((s) => s.sceneId)).toEqual([IDS.verse]); // the transition holds no track; the chorus is active
    expect(list[0]).toMatchObject({ sceneName: 'Verse' });
    expect(list[0].tracks.map((t) => [t.name, t.importable])).toEqual([
      ['Synth Lead', true],
      ['Synth Lead 2', true],
    ]);
    expect(list[0].tracks[0]).toEqual({ trackId: IDS.lead, dbId: IDS.lead, name: 'Synth Lead', role: 'synth', importable: true });
  });

  it('a key the scene cannot take, and a part longer than the scene, are listed disabled with v1\'s words', async () => {
    sceneJson(IDS.chorus).key = { tonic: 'F#', mode: 'major' };
    installFakeCore(fake);
    const list = await host<ImportCandidateScene[]>(SYNTH, 'listImportableTracks', []);
    expect(list[0].tracks[0]).toMatchObject({ importable: false, disabledReason: expect.stringMatching(/isn't compatible with F# major/) });
    sceneJson(IDS.chorus).key = { tonic: 'A', mode: 'minor' };
    installFakeCore(fake);
    // the chorus pad (8 bars, no owner, harmonic: the synth panel's family by role) into the 4-bar verse
    const intoVerse = await host<ImportCandidateScene[]>('@signalsandsorcery/synth-generator', 'listImportableTracks', [], IDS.verse);
    const pad = intoVerse.find((s) => s.sceneId === IDS.chorus)?.tracks[0];
    expect(pad).toMatchObject({ name: 'Pad', importable: false, disabledReason: 'Source is 8 bars but this scene is only 4' });
  });

  it('the loops panel sees sample tracks; same length and tempo import, else not', async () => {
    const intoChorus = await host<ImportCandidateScene[]>(LOOPS, 'listImportableTracks', []);
    expect(intoChorus[0].tracks[0]).toMatchObject({ trackId: LOOP_ID, importable: false, disabledReason: expect.stringMatching(/Audio is 4 bars but this scene is 8/) });
    sceneJson(IDS.chorus).lengthBars = 4;
    installFakeCore(fake);
    const same = await host<ImportCandidateScene[]>(LOOPS, 'listImportableTracks', []);
    expect(same[0].tracks[0]).toMatchObject({ trackId: LOOP_ID, importable: true });
    expect(same[0].tracks[0].role).toBeUndefined();
  });

  it('includeSameScene: the active scene\'s MIDI tracks of other panels; the drum panel cannot take a melodic part', async () => {
    const list = await host<ImportCandidateScene[]>(DRUM, 'listImportableTracks', [{ includeSameScene: true }], IDS.verse);
    const same = list[0];
    expect(same).toMatchObject({ sceneId: IDS.verse, sameScene: true, sceneName: 'This scene — other panels' });
    const byName = Object.fromEntries(same.tracks.map((t) => [t.name, t.importable]));
    expect(byName).toEqual({ Bass: false, Drums: true, 'Synth Lead': false, 'Synth Lead 2': false });
    expect(same.tracks.find((t) => t.name === 'Bass')?.disabledReason).toMatch(/needs a percussive role/);
  });

  it('listSceneFamilyTracks: one scene, ungated, with each track\'s prompt (its owner\'s scene data)', async () => {
    data.set(`${SYNTH}|${IDS.verse}|track:${IDS.lead}:prompt`, 'glassy lead');
    const rows = await host<SceneFamilyTrack[]>(SYNTH, 'listSceneFamilyTracks', [IDS.verse]);
    expect(rows).toEqual([
      { dbId: IDS.lead, name: 'Synth Lead', role: 'synth', prompt: 'glassy lead' },
      { dbId: IDS.lead2, name: 'Synth Lead 2', role: 'synth' },
    ]);
    await expect(host(SYNTH, 'listSceneFamilyTracks', ['nope'])).resolves.toEqual([]);
  });

  it('readImportableTrackMidi: any panel\'s MIDI track in beats; an unknown or audio track has none', async () => {
    const r = await host<ReadMidiResult>('@signalsandsorcery/synthv-generator', 'readImportableTrackMidi', [IDS.lead]);
    expect(r.clips).toHaveLength(1);
    expect(r.clips[0].endTime).toBeCloseTo(8, 5); // 4 bars of 4/4 at 120 BPM
    expect(r.clips[0].notes.map((n) => [n.pitch, n.startBeat, n.durationBeats])).toEqual([
      [64, 0, 0.5],
      [67, 2, 0.5],
    ]);
    await expect(host(SYNTH, 'readImportableTrackMidi', ['nope'])).resolves.toEqual({ clips: [] });
    await expect(host(SYNTH, 'readImportableTrackMidi', [LOOP_ID])).resolves.toEqual({ clips: [] });
  });
});

describe('J2: importTrack and import_track_from_scene (one undo step)', () => {
  it('the Import button: the core\'s copy, at the end of the active scene, named, owned by the importer, tiled ×2, ONE group', async () => {
    const n = fake.submits().length;
    const h = await host<PluginTrackHandle>('@signalsandsorcery/synth-generator', 'importTrack', [{ sourceSceneId: IDS.verse, sourceTrackId: IDS.lead }]);
    expect(h).toMatchObject({ name: 'Synth Lead', role: 'synth' });
    expect(h.dbId).toBe(h.id);
    const chorus = scene(IDS.chorus);
    expect(chorus.tracks.map((t) => t.id)).toEqual([IDS.chorusPad, h.id]);
    const t = track(h.id);
    expect(t.meta['app.importedFrom']).toBe(IDS.lead);
    expect(t.meta['app.owner']).toBe('@signalsandsorcery/synth-generator');
    expect(t.chain.length).toBe(track(IDS.lead).chain.length);
    // 4 bars → 8 bars: the part twice (the second copy 16 beats later)
    expect(fake.clips.get(t.clipId)).toEqual([...LEAD_NOTES, ...LEAD_NOTES.map((x) => ({ ...x, start: x.start + 4 * 4 * TICKS_PER_QUARTER }))]);
    const groups = fake.submits().slice(n).map((s) => s.group);
    expect(groups.length).toBeGreaterThanOrEqual(2);
    expect(new Set(groups).size).toBe(1);
    expect(fake.hostingOf('track.copyToScene')[0]).toEqual(expect.objectContaining({ sourceTrackId: IDS.lead, destSceneId: IDS.chorus }));
    // the source is listed "Already imported" now
    const list = await host<ImportCandidateScene[]>('@signalsandsorcery/synth-generator', 'listImportableTracks', [{ family: 'midi' }]);
    expect(list).toEqual([]); // the panel owns no verse track (the fixture's are sas-synth's)
    const mine = await host<ImportCandidateScene[]>(SYNTH, 'listImportableTracks', []);
    expect(mine[0].tracks[0]).toMatchObject({ trackId: IDS.lead, importable: false, disabledReason: 'Already imported' });
    // one undo takes the whole import out
    await fake.coreIntentStep(true, { actor: 'user' });
    await activeCoreDocument()?.store.resync();
    expect(scene(IDS.chorus).tracks.map((x) => x.id)).toEqual([IDS.chorusPad]);
  });

  it('a second import of the same part is named "(imported)"; a refused gate copies nothing', async () => {
    await run('import_track_from_scene', { sourceSceneId: IDS.verse, trackId: IDS.lead, destSceneId: IDS.chorus });
    const second = await run('import_track_from_scene', { sourceSceneId: IDS.verse, trackId: IDS.lead, destSceneId: IDS.chorus });
    expect(second.success).toBe(true);
    expect(second.changes).toMatchObject({ displayName: 'Synth Lead (imported)', tiled: true, tileFactor: 2, contentType: 'midi', sourceTrackId: IDS.lead, owner: SYNTH });
    const before = fake.hostingOf('track.copyToScene').length;
    const refused = await run('import_track_from_scene', { sourceSceneId: IDS.chorus, trackId: IDS.chorusPad, destSceneId: IDS.verse });
    expect(refused).toMatchObject({ success: false, message: 'Source is 8 bars but this scene is only 4' });
    expect(fake.hostingOf('track.copyToScene').length).toBe(before);
  });

  it('the agent\'s door: scenes and the track by name, the active scene by default; the same scene is refused', async () => {
    const r = await run('import_track_from_scene', { sourceSceneId: 'Chorus', trackId: 'Pad' });
    // the pad (8 bars) into the active verse (4): refused with v1's words
    expect(r).toMatchObject({ success: false, message: 'Source is 8 bars but this scene is only 4' });
    const ok = await run('import_track_from_scene', { sourceSceneId: 'Verse', trackId: 'Synth Lead 2', destSceneId: 'Chorus' });
    expect(ok).toMatchObject({ success: true, action: 'import_track_from_scene' });
    expect(ok.changes).toMatchObject({ sceneId: IDS.chorus, displayName: 'Synth Lead 2', sourceTrackId: IDS.lead2 });
    expect(ok.events?.[0]).toMatchObject({ type: 'track:created' });
    const same = await run('import_track_from_scene', { sourceSceneId: 'Verse', trackId: 'Synth Lead', destSceneId: 'Verse' });
    expect(same).toMatchObject({ success: false, message: 'Source and destination are the same scene.' });
    const missing = await run('import_track_from_scene', { sourceSceneId: 'Verse', trackId: 'Nothing like it' });
    expect(missing.success).toBe(false);
  });

  it('the copy joins its owner\'s panel bus in the destination when the owner already uses exactly one there; never another\'s', async () => {
    const BUS = 'dddddddd-dddd-4ddd-8ddd-dddddddddd01';
    const OTHER_BUS = 'dddddddd-dddd-4ddd-8ddd-dddddddddd02';
    const chorus = sceneJson(IDS.chorus);
    chorus.buses = [
      { id: BUS, generatorType: 'synth', levelDb: 0, muted: false, soloed: false, chain: [] },
      { id: OTHER_BUS, generatorType: 'synth', levelDb: 0, muted: false, soloed: false, chain: [] },
    ];
    const pad = (chorus.tracks as Json[])[0];
    pad.busId = BUS;
    pad.meta = { 'app.owner': SYNTH };
    installFakeCore(fake);

    // The agent's door: the copy is the source owner's (sas-synth), which uses BUS in the chorus: it joins BUS.
    const joined = await run('import_track_from_scene', { sourceSceneId: IDS.verse, trackId: IDS.lead, destSceneId: IDS.chorus });
    expect(joined.success).toBe(true);
    const copy = scene(IDS.chorus).tracks[scene(IDS.chorus).tracks.length - 1];
    expect(copy.meta['app.importedFrom']).toBe(IDS.lead);
    expect(copy.busId).toBe(BUS);
    expect(fake.submits().some((sub) => JSON.stringify(sub).includes('"track.move"') && JSON.stringify(sub).includes(BUS))).toBe(true);

    // The Import button of another panel: the copy is the importer's, which uses no bus in the chorus: no bus.
    const h = await host<PluginTrackHandle>('@signalsandsorcery/synth-generator', 'importTrack', [{ sourceSceneId: IDS.verse, sourceTrackId: IDS.lead2 }]);
    expect(track(h.id).busId).toBeNull();
    expect(scene(IDS.chorus).buses.map((b) => b.id)).toEqual([BUS, OTHER_BUS]); // an import never engages a bus
  });

  it('an owner on two buses in the destination is ambiguous: the copy joins neither', async () => {
    const BUS = 'dddddddd-dddd-4ddd-8ddd-dddddddddd01';
    const OTHER_BUS = 'dddddddd-dddd-4ddd-8ddd-dddddddddd02';
    const chorus = sceneJson(IDS.chorus);
    chorus.buses = [
      { id: BUS, generatorType: 'synth', levelDb: 0, muted: false, soloed: false, chain: [] },
      { id: OTHER_BUS, generatorType: 'synth', levelDb: 0, muted: false, soloed: false, chain: [] },
    ];
    const pad = (chorus.tracks as Json[])[0];
    pad.busId = BUS;
    pad.meta = { 'app.owner': SYNTH };
    (chorus.tracks as Json[]).push({ ...pad, id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeee01', name: 'Pad 2', clipId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeee02', busId: OTHER_BUS });
    installFakeCore(fake);

    const r = await run('import_track_from_scene', { sourceSceneId: IDS.verse, trackId: IDS.lead, destSceneId: IDS.chorus });
    expect(r.success).toBe(true);
    const copy = scene(IDS.chorus).tracks[scene(IDS.chorus).tracks.length - 1];
    expect(copy.meta['app.importedFrom']).toBe(IDS.lead);
    expect(copy.busId).toBeNull();
  });

  it('a sample track: its audio clip again on the same package blob (fresh clip id), the loops panel\'s', async () => {
    sceneJson(IDS.chorus).lengthBars = 4;
    installFakeCore(fake);
    const h = await host<PluginTrackHandle>(LOOPS, 'importTrack', [{ sourceSceneId: IDS.verse, sourceTrackId: LOOP_ID }]);
    const t = track(h.id);
    expect(t.audioClips).toHaveLength(1);
    expect(t.audioClips[0]).toMatchObject({ source: 'audio/break.wav', rate: 44100, lengthFrames: 352800, gainDb: -3 });
    expect(t.audioClips[0].id).not.toBe('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1');
    expect(t.meta['app.sample']).toEqual({ sampleId: 'lib-1', filename: 'break.wav' });
    expect(t.meta['app.importedFrom']).toBe(LOOP_ID);
  });

  it.each([
    ['notes', [], 'midi'],
    ['a recording', [{ id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1', source: 'audio/take.wav', rate: 48000, startFrames: 0, offsetFrames: 0, lengthFrames: 48000, gainDb: 0, meta: {} }], 'audio'],
  ])('a frozen track with %s counts by its own part, and its stem never goes on the copy', async (_what, kept, kind) => {
    const row = (sceneJson(IDS.verse).tracks as Json[]).find((t) => t.id === IDS.lead)!;
    sceneJson(IDS.chorus).lengthBars = 4;
    row.audioClips = [{ id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2', source: 'audio/stem.wav', rate: 48000, startFrames: 0, offsetFrames: 0, lengthFrames: 384000, gainDb: 0, meta: {} }];
    row.meta = { ...(row.meta as Json), 'app.freeze': { freezeHash: 'f', wavSha: 'stem', clipGainDb: 0, frozenAt: 'now', snapshot: { disabled: [] } }, 'app.freezeClips': kept };
    installFakeCore(fake);
    expect(coreTrackImportKind(track(IDS.lead))).toBe(kind);
    const r = await run('import_track_from_scene', { sourceSceneId: IDS.verse, trackId: IDS.lead, destSceneId: IDS.chorus });
    expect(r.success).toBe(true);
    expect(JSON.stringify(fake.submits())).not.toContain('audio/stem.wav');
  });

  it('a failed placement takes the copy out again (same group); the import fails and nothing is left', async () => {
    const before = scene(IDS.chorus).tracks.map((t) => t.id);
    fake.failAfterCopy = { errorCode: 'ENGINE_BUSY', error: 'busy' };
    let err: unknown;
    try {
      await host(SYNTH, 'importTrack', [{ sourceSceneId: IDS.verse, sourceTrackId: IDS.lead }]);
    } catch (e: unknown) {
      err = e;
    }
    expect(err).toBeInstanceOf(PluginError);
    expect((err as PluginError).message).toMatch(/the copy was taken out again/);
    expect(scene(IDS.chorus).tracks.map((t) => t.id)).toEqual(before);
  });

  it('no active scene, or a missing source, is refused before anything is sent', async () => {
    const n = fake.submits().length;
    await expect(host(SYNTH, 'importTrack', [{ sourceSceneId: IDS.verse, sourceTrackId: IDS.lead }], null)).rejects.toMatchObject({ code: 'NO_ACTIVE_SCENE' });
    await expect(host(SYNTH, 'importTrack', [{ sourceSceneId: IDS.verse }])).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(fake.submits().length).toBe(n);
  });
});

describe('J2: composeScene and the copy-track IPC', () => {
  it('composeScene: the plan, then a track per planned role in the ACTIVE scene, its prompt stored, its MIDI generated', async () => {
    mockPlan.mockResolvedValueOnce([
      { role: 'bass', description: 'bass: rolling eighths', priority: 1 },
      { role: 'pads', description: 'pads: slow swell', priority: 2 },
    ]);
    const r = await host<{ success: boolean; tracksCreated: number; error?: string }>(SYNTH, 'composeScene', [{ contractPrompt: 'dark disco', genre: 'disco' }]);
    expect(r).toEqual({ success: true, tracksCreated: 2 });
    expect(mockPlan).toHaveBeenCalledWith(expect.objectContaining({ contractPrompt: 'dark disco', genre: 'disco', bpm: 120 }));
    const made = scene(IDS.chorus).tracks.filter((t) => t.id !== IDS.chorusPad);
    expect(made.map((t) => [t.role, t.meta['app.owner']])).toEqual([
      ['bass', '@signalsandsorcery/bass-generator'],
      ['pads', '@signalsandsorcery/pad-generator'],
    ]);
    expect(mockGenerated.map((g) => [g.trackGuid, g.description, g.bars])).toEqual([
      [made[0].id, 'bass: rolling eighths', 8],
      [made[1].id, 'pads: slow swell', 8],
    ]);
    expect(data.get(`@signalsandsorcery/bass-generator|${IDS.chorus}|track:${made[0].id}:prompt`)).toBe('bass: rolling eighths');
  });

  it('composeScene: a plan that fails answers the legacy result shape, nothing made; a blank prompt is refused', async () => {
    mockPlan.mockRejectedValueOnce(new Error('LLM response missing "tracks" array'));
    const r = await host<{ success: boolean; tracksCreated: number; error?: string }>(SYNTH, 'composeScene', [{ contractPrompt: 'x' }]);
    expect(r).toEqual({ success: false, tracksCreated: 0, error: expect.stringMatching(/Failed to plan the arrangement/) });
    await expect(host(SYNTH, 'composeScene', [{ contractPrompt: '  ' }])).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(scene(IDS.chorus).tracks.map((t) => t.id)).toEqual([IDS.chorusPad]);
  });
});

describe('same-scene panel copies of embedded audio', () => {
  it('duplicateTrack says so in plain words when a plug-in is slow to hand over its settings, and leaves no copy', async () => {
    fake.failNextFacade = { method: 'track.copyToScene', errorCode: 'ENGINE_BUSY', error: "An effect's latest edit is not captured yet", details: { retryable: true, sourceSlotIds: ['slot-1'] } };
    const before = JSON.stringify(fake.project);
    await expect(host(LOOPS, 'duplicateTrack', [LOOP_ID], IDS.verse)).rejects.toThrow(
      'Failed to duplicate track: A plug-in is still handing over its latest settings, so nothing was copied. Try again in a moment.');
    expect(JSON.stringify(fake.project)).toBe(before);
  });

  it('keeps both source windows and metadata with fresh IDs and one undo step', async () => {
    const row = (sceneJson(IDS.verse).tracks as Json[]).find(t => t.id === LOOP_ID)!;
    const clips = row.audioClips as Json[];
    clips.push({ ...clips[0], id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2', startFrames: 360000,
      offsetFrames: 123, lengthFrames: 900, gainDb: -7, meta: { 'app.description': 'tail' },
      provenance: { sid: 'a'.repeat(32), chunkIndex: 1 } });
    installFakeCore(fake);
    const before = structuredClone(track(LOOP_ID).audioClips);
    const result = await host<PluginTrackHandle>(LOOPS, 'duplicateTrack', [LOOP_ID], IDS.verse);
    const copied = track(result.id).audioClips;
    expect(copied).toHaveLength(2);
    expect(new Set([...before, ...copied].map(c => c.id)).size).toBe(4);
    for (const [i, c] of copied.entries()) {
      expect(c.provenance).toBeUndefined();
      expect({ ...c, id: before[i].id, provenance: undefined }).toEqual({ ...before[i], provenance: undefined });
    }
    expect(track(LOOP_ID).audioClips).toEqual(before);
    await fake.coreIntentStep(true, { actor: 'user' });
    await activeCoreDocument()?.store.resync();
    expect(scene(IDS.verse).tracks.some(t => t.id === result.id)).toBe(false);
    expect(track(LOOP_ID).audioClips).toEqual(before);
    await fake.coreIntentStep(false, { actor: 'user' });
    await activeCoreDocument()?.store.resync();
    expect(track(result.id).audioClips).toEqual(copied);
  });

  it('removes the provisional track when audio placement fails', async () => {
    const ids = scene(IDS.verse).tracks.map(t => t.id);
    fake.failAfterCopy = { errorCode: 'ENGINE_BUSY', error: 'busy' };
    await expect(host(LOOPS, 'duplicateTrack', [LOOP_ID], IDS.verse)).rejects.toThrow(/Failed to place/);
    expect(scene(IDS.verse).tracks.map(t => t.id)).toEqual(ids);
    expect(track(LOOP_ID).audioClips).toHaveLength(1);
  });

  it.each([true, false])('leaves frozen stem handling to Core (unrestorable %s)', async unrestorable => {
    const row = (sceneJson(IDS.verse).tracks as Json[]).find(t => t.id === LOOP_ID)!;
    (row.meta as Json)['app.freeze'] = {
      freezeHash: 'f', wavSha: 's', clipGainDb: 0, frozenAt: 'now', snapshot: { disabled: [] }, unrestorable,
    };
    installFakeCore(fake);
    await host(LOOPS, 'duplicateTrack', [LOOP_ID], IDS.verse);
    expect(JSON.stringify(fake.submits())).not.toContain('audioClip.insert');
    expect(track(LOOP_ID).audioClips).toHaveLength(1);
  });
});
