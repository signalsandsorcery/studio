/**
 * @jest-environment node
 *
 * S-637 (D-499, headless parity): the audio-clip and sample tools on a core project through the registry (the HTTP /
 * MCP / CLI door), each on its panel's own path (core/core-clip-edit-handlers.ts):
 *   - track_audio_cues / track_audio_offset / track_audio_trim: the owning panel's clip-edit host calls;
 *   - fit_sample_to_scene / edit_sample: scratch copies kept for add_sample_track (never a library row, D-488/D-490);
 *   - sample_track_update: ONE batch of intents; audio_track_delete: the audio track's track.remove.
 * The legacy handlers never run; the legacy engine, the music DB and the sample ingestion are never touched.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

jest.mock('../../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called on a core project');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null), listScenesInCurrentProject: jest.fn(() => []) },
}));
jest.mock('../../../services/plugin-scan-cache', () => ({
  pluginScanCache: {
    getInstrumentByPluginId: jest.fn(async () => undefined),
    getInstrumentByName: jest.fn(async () => undefined),
    getByClassId: jest.fn(async () => undefined),
    getInstrumentPluginIdSet: jest.fn(async () => new Set()),
    getFxPluginIdSet: jest.fn(async () => new Set()),
    getFxByPluginId: jest.fn(async () => undefined),
  },
}));
jest.mock('../../../services/core-first-scan', () => ({ coreFirstScanPhase: () => 'settled', coreFirstScanInFlight: () => null }));
/** D-488/D-490: the library ingest must never run on a core project. */
const mockIngest = jest.fn(() => {
  throw new Error('the sample library was written on a core project');
});
jest.mock('../../../services/sample-ingestion-service', () => ({ getSampleIngestionService: () => ({ importSingleFile: mockIngest }) }));
/** The machine's sample library (read only). */
const mockSamples = new Map<string, Record<string, unknown>>();
jest.mock('../../../services/sample-library-service', () => ({
  getSampleLibraryService: () => ({
    getSampleById: (id: string) => mockSamples.get(id) ?? null,
    getSampleByFilePath: () => null,
    getFilteredSamples: (f: { searchQuery?: string }) => [...mockSamples.values()].filter((s) => String(s.filename).includes(f.searchQuery ?? '')),
  }),
}));
/** process_audio's chain: a processed copy in its own work dir. */
const mockProcess: { workDir: string | null } = { workDir: null };
jest.mock('../../audio-bridge-tools', () => ({
  process_audio: {
    handler: async (p: { inputPath: string; operations: unknown[] }) => {
      const fsm = jest.requireActual('fs') as typeof import('fs');
      const osm = jest.requireActual('os') as typeof import('os');
      const pm = jest.requireActual('path') as typeof import('path');
      const work = fsm.mkdtempSync(pm.join(osm.tmpdir(), 's637-process-'));
      mockProcess.workDir = work;
      const out = pm.join(work, 'out.wav');
      fsm.writeFileSync(out, `RIFF-processed-${pm.basename(p.inputPath)}`);
      return { success: true, action: 'process_audio', message: 'ok', changes: { outputPath: out, opsApplied: ['normalize'], workDir: work } };
    },
  },
}));
/** Every invoke; the fit answers a scratch copy (the loops panel's fit runs real DSP, out of scope here). */
const mockInvokes: Array<{ pluginId: string; method: string; args: unknown[] }> = [];
jest.mock('../../../ipc-plugin-host', () => ({
  invokePluginHostMethod: async (pluginId: string, method: string, args: unknown[], sceneId: string | null | undefined): Promise<unknown> => {
    mockInvokes.push({ pluginId, method, args });
    const { dispatchCoreHostMethod } = jest.requireActual('../../../services/core-host-methods') as typeof import('../../../services/core-host-methods');
    const { PROJECT_REF_ID, IDS: ids } = jest.requireActual('../../../services/__tests__/fixtures/core-s3-transcripts') as typeof import('../../../services/__tests__/fixtures/core-s3-transcripts');
    if (method === 'fitSampleToScene') {
      const { keepCoreScratchSample } = jest.requireActual('../../../services/core-sample-tracks') as typeof import('../../../services/core-sample-tracks');
      const { keepInScratch } = jest.requireActual('../../../services/sample-fit-scratch') as typeof import('../../../services/sample-fit-scratch');
      const fsm = jest.requireActual('fs') as typeof import('fs');
      const osm = jest.requireActual('os') as typeof import('os');
      const pm = jest.requireActual('path') as typeof import('path');
      const src = mockSamples.get(String(args[0]));
      const d = fsm.mkdtempSync(pm.join(osm.tmpdir(), 's637-fit-'));
      const s = await keepInScratch({ dir: d, made: new Map() }, String(src?.filePath), { filename: `fit_${String(src?.filename)}`, filePath: String(src?.filePath), md5Hash: 'x' });
      await keepCoreScratchSample(s, String(args[0]), d);
      return { id: s.id, filename: s.filename, filePath: s.filePath };
    }
    const p = dispatchCoreHostMethod({ pluginId, activeSceneId: typeof sceneId === 'string' ? sceneId : ids.verse, projectRef: PROJECT_REF_ID }, method, args);
    if (p !== null) return p;
    throw new Error(`as-is host method ${method} is not served in this test`);
  },
}));

import { ToolRegistry } from '../../../services/tool-registry';
import { IntentLog } from '../../../services/intent-log';
import { activeCoreDocument } from '../../../services/core-document-runtime';
import { findCoreTrack } from '../../../services/core-document';
import { dispatchCoreHostMethod } from '../../../services/core-host-methods';
import { CORE_ROUTED_DOC_FREE, CORE_ROUTED_READS, CORE_ROUTED_TOOLS, classifyToolForCore } from '../../tool-core-classification';
import { CORE_TOOL_HANDLERS } from '../core-tool-handlers';
import { CORE_CLIP_EDIT_TOOL_HANDLERS } from '../core-clip-edit-handlers';
import { LOOPS_PLUGIN_ID } from '../core-sample-handlers';
import { search_samples } from '../../sample-tools';
import { _setProjectSampleAnalyzerForTests, projectSamplesNamed } from '../../../services/core-project-samples';
import * as projectState from '../../../services/core-project-state';
import { _resetCoreHostingForTests, _setCoreHostingEngineForTests } from '../../../services/core-plugin-hosting';
import { _resetCoreFitsForTests, coreScratchSampleInfo } from '../../../services/core-sample-tracks';
import { registerCorePanelDataPort } from '../../../services/core-panel-data-port';
import type { OperationResult, ToolDefinition } from '../../../../shared/types/tool-registry.types';
import type { PluginTrackHandle } from '../../../../shared/types/plugin-sdk.types';
import { installFakeCore, uninstallFakeCore } from '../../../services/__tests__/fixtures/core-s4-fake-core';
import { FakeClipEditCore, FakePanelDataPort } from '../../../services/__tests__/fixtures/core-clip-edit-fake';
import { IDS, PACKAGE_PATH, PROJECT_REF_ID } from '../../../services/__tests__/fixtures/core-s3-transcripts';

const STEMS = '@signalsandsorcery/stems';
const RATE = 44_100;

let fake: FakeClipEditCore;
let dir: string;
let loop: string;
let take: string;
let raw: string;
const registry = ToolRegistry.getInstance();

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

const run = (name: string, params: Record<string, unknown> = {}): Promise<OperationResult> => registry.execute(name, params, { provenance: 'user' });
const doc = () => activeCoreDocument()!.doc;

async function host(pluginId: string, method: string, args: unknown[]): Promise<unknown> {
  const p = dispatchCoreHostMethod({ pluginId, activeSceneId: IDS.verse, projectRef: PROJECT_REF_ID }, method, args);
  if (p === null) throw new Error(`${method} not routed`);
  return p;
}

/** A stems-panel audio track with a 1 s clip and a 10 s raw file. */
async function stemsTrack(withRaw = true): Promise<string> {
  const h = (await host(STEMS, 'createTrack', [{ name: 'Stem 1', loadSynth: false }])) as PluginTrackHandle;
  await host(STEMS, 'writeAudioClip', [h.id, take]);
  if (withRaw) {
    fake.framesOf.set(raw, 10 * RATE);
    await host(STEMS, 'setRawAudioFilePath', [h.id, raw]);
    await host(STEMS, 'setRawCuePoints', [h.id, { schema: 1, sample_rate: RATE, detected_bpm: 120, downbeat_sample: 0, beats: [0, 22050, 44100, 66150], detected_at: '2026-11-14T10:00:00.000Z' }]);
  }
  return h.id;
}

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  IntentLog.resetForTests();
  registerTools();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 's637-tools-'));
  loop = path.join(dir, 'break-loop.wav');
  take = path.join(dir, 'take.wav');
  raw = path.join(dir, 'raw.wav');
  for (const p of [loop, take, raw]) fs.writeFileSync(p, 'RIFF');
  mockSamples.clear();
  mockSamples.set('smp-break', { id: 'smp-break', filename: 'break-loop.wav', filePath: loop, originalPath: null, bpm: 120, category: 'drums', tags: ['break'], keyTonic: null, keyMode: null, durationSeconds: 2, fileSizeBytes: 4, createdAt: '2026-11-13 10:00:00' });
  mockInvokes.length = 0;
  mockIngest.mockClear();
  mockProcess.workDir = null;
  fake = new FakeClipEditCore();
  installFakeCore(fake);
  registerCorePanelDataPort(new FakePanelDataPort());
  _setCoreHostingEngineForTests(async () => fake);
  _resetCoreHostingForTests();
});

afterEach(async () => {
  await _resetCoreFitsForTests();
  uninstallFakeCore();
  registerCorePanelDataPort(null);
  _setCoreHostingEngineForTests(null);
  registry.clear();
  fs.rmSync(dir, { recursive: true, force: true });
  jest.restoreAllMocks();
});

describe('the ledger', () => {
  it('the seven S-637 tools are core-routed with their core handlers; the cue read and the scratch tools run read-only', () => {
    expect(Object.keys(CORE_CLIP_EDIT_TOOL_HANDLERS).sort()).toEqual(['audio_track_delete', 'edit_sample', 'fit_sample_to_scene', 'sample_track_update', 'track_audio_cues', 'track_audio_offset', 'track_audio_trim']);
    for (const name of Object.keys(CORE_CLIP_EDIT_TOOL_HANDLERS)) {
      expect([name, classifyToolForCore(name)]).toEqual([name, { core: 'native', route: 'core' }]);
      expect(CORE_TOOL_HANDLERS[name]).toBe(CORE_CLIP_EDIT_TOOL_HANDLERS[name]);
    }
    expect(CORE_ROUTED_READS.has('track_audio_cues')).toBe(true);
    for (const n of ['fit_sample_to_scene', 'edit_sample']) expect(CORE_ROUTED_DOC_FREE.has(n)).toBe(true);
    // J6 (S-871) routes import_samples_by_criteria (into the project); S-639 B6 routes dsl_sample_add (the loops panel's add)
    expect(classifyToolForCore('import_samples_by_criteria')).toEqual({ core: 'native', route: 'core' });
    expect(classifyToolForCore('dsl_sample_add')).toEqual({ core: 'native', route: 'core' });
  });
});

describe('track_audio_cues / track_audio_offset / track_audio_trim', () => {
  it('trim, read, nudge: the owning panel\'s host calls; the clip a window of the raw blob', async () => {
    const id = await stemsTrack();
    const trim = await run('track_audio_trim', { track: id, startSample: 22050, durationSamples: 44100 });
    expect(trim).toMatchObject({ success: true, changes: { track: 'Stem 1', startSample: 22050, durationSamples: 44100, cuePoints: { beats: [0, 22050] } } });
    expect(mockInvokes.map((c) => [c.pluginId, c.method])).toEqual([[STEMS, 'commitTrimWindow']]);
    const cues = await run('track_audio_cues', { track: id });
    expect(cues).toMatchObject({ success: true, changes: { trackId: id, offsetSamples: 0, trimWindow: { start_sample: 22050, duration_samples: 44100 }, cuePoints: { beats: [0, 22050] }, rawCuePoints: { beats: [0, 22050, 44100, 66150] } } });
    const state = cues.changes as { rawAudioFilePath: string; audioFilePath: string };
    expect(state.rawAudioFilePath.startsWith(path.join(PACKAGE_PATH, 'audio'))).toBe(true);
    expect(state.audioFilePath).toBe(state.rawAudioFilePath); // the clip plays a window of the raw blob
    const nudge = await run('track_audio_offset', { track: id, offsetSamples: -441 });
    expect(nudge).toMatchObject({ success: true, changes: { offsetSamples: -441, appliedSamples: -441, changed: true, clip: { startFrames: 0, offsetFrames: 22050 + 441, lengthFrames: 44100 - 441 } } });
    const again = await run('track_audio_offset', { track: id, offsetSamples: -441 });
    expect(again).toMatchObject({ success: true, changes: { changed: false } });
  });

  it('refuses in the legacy remediation words, before anything is sent', async () => {
    const id = await stemsTrack(false);
    const sent = fake.submits().length;
    const bad = await run('track_audio_offset', { track: id, offsetSamples: 1.5 });
    expect(bad).toMatchObject({ success: false, remediation: expect.objectContaining({ category: 'unsupported_value' }) });
    const noRaw = await run('track_audio_trim', { track: id, startSample: 0, durationSamples: 100 });
    expect(noRaw).toMatchObject({ success: false, message: 'Trim failed on "Stem 1"', remediation: expect.objectContaining({ category: 'unsupported_value' }) });
    const whole = await run('track_audio_offset', { track: id, offsetSamples: -RATE });
    expect(whole).toMatchObject({ success: false, message: 'Offset not applied to "Stem 1"' });
    expect(fake.submits().length).toBe(sent);
  });
});

describe('fit_sample_to_scene / edit_sample (scratch, never the library)', () => {
  it('the fit is a scratch copy kept for add_sample_track, which places it without a second fit', async () => {
    const r = await run('fit_sample_to_scene', { sampleId: 'smp-break', sceneId: IDS.verse });
    expect(r).toMatchObject({ success: true, changes: { originalSampleId: 'smp-break', sceneId: IDS.verse, inLibrary: false, operation: 'fit' } });
    const fitted = (r.changes as { fittedSampleId: string }).fittedSampleId;
    expect(fitted.startsWith('core-fit:')).toBe(true);
    expect(coreScratchSampleInfo(fitted)).toEqual(expect.objectContaining({ sourceId: 'smp-break' }));
    const add = await run('add_sample_track', { sampleId: fitted });
    expect(add).toMatchObject({ success: true, changes: { sampleId: fitted, originalSampleId: 'smp-break' } });
    expect(mockInvokes.map((c) => c.method)).toEqual(['fitSampleToScene', 'createSampleTrack']);
    const t = findCoreTrack(doc().project, (add.changes as { trackId: string }).trackId)!.track;
    expect(t.meta['app.sample']).toEqual({ sampleId: 'smp-break', filename: 'fit_break-loop.wav' });
    expect(coreScratchSampleInfo(fitted)).toBeNull(); // used: the scratch copy is gone
    expect(mockIngest).not.toHaveBeenCalled();
  });

  it('edit_sample keeps the processed copy as a scratch sample (no ingest, no library row); its work dir goes', async () => {
    const r = await run('edit_sample', { sampleId: 'smp-break', operations: [{ tool: 'normalize' }] });
    expect(r).toMatchObject({ success: true, changes: { originalSampleId: 'smp-break', newSampleName: 'break-loop-edit.wav', opsApplied: ['normalize'], bpm: 120, inLibrary: false } });
    expect(mockIngest).not.toHaveBeenCalled();
    expect(mockProcess.workDir && fs.existsSync(mockProcess.workDir)).toBe(false);
    const id = (r.changes as { newSampleId: string }).newSampleId;
    expect(id.startsWith('core-fit:')).toBe(true);
    const add = await run('add_sample_track', { sampleId: id });
    expect(add).toMatchObject({ success: true, changes: { operation: 'edit', originalSampleId: 'smp-break' } });
    const t = findCoreTrack(doc().project, (add.changes as { trackId: string }).trackId)!.track;
    expect(t.meta['app.sample']).toEqual({ sampleId: 'smp-break', filename: 'break-loop-edit.wav' });
    expect(fake.adds.length).toBe(1);
    expect(await run('edit_sample', { sampleId: 'smp-break', operations: [] })).toMatchObject({ success: false, error: 'missing_operations' });
    expect(await run('add_sample_track', { sampleId: 'core-fit:gone' })).toMatchObject({ success: false, error: 'sample_not_found' });
  });
});

describe('a file imported into the project is found by its name', () => {
  let id: string;
  beforeEach(async () => {
    _setProjectSampleAnalyzerForTests(async () => null);
    fs.writeFileSync(path.join(dir, 'Old Door 90bpm.wav'), 'RIFF');
    id = ((await run('import_samples', { paths: [path.join(dir, 'Old Door 90bpm.wav')] })).changes as { sampleIds: string[] }).sampleIds[0]!;
  });
  afterEach(() => _setProjectSampleAnalyzerForTests(null));
  const found = async (params: Record<string, unknown>) => ((await search_samples.handler(params)).changes as { samples: { id: string }[] }).samples.map((s) => s.id);

  it('search_samples lists it with the library\'s own, by words and tempo; a key or a category it does not have', async () => {
    expect(await found({ query: 'door' })).toEqual([id]);
    expect(await found({})).toEqual([id, 'smp-break']);
    expect(await found({ query: 'door', bpm: 91 })).toEqual([id]);
    expect(await found({ query: 'door', bpm: 120 })).toEqual([]);
    expect(await found({ query: 'door', category: 'drums' })).toEqual([]);
    expect(await found({ query: 'break' })).toEqual(['smp-break']);
  });

  it('add_sample_track, fit_sample_to_scene and edit_sample take the name; one that is only in the library is still found there', async () => {
    expect(await run('add_sample_track', { sampleName: 'old door' })).toMatchObject({ success: true, changes: { originalSampleId: id } });
    await run('fit_sample_to_scene', { sampleName: 'door', sceneId: IDS.verse });
    expect(mockInvokes.at(-1)).toMatchObject({ method: 'fitSampleToScene', args: [id] });
    const [file] = await projectSamplesNamed('door');
    const blob = path.join(dir, file!.source);
    fs.mkdirSync(path.dirname(blob), { recursive: true });
    fs.writeFileSync(blob, 'RIFF');
    const open = projectState.getCurrentCoreProject()!;
    jest.spyOn(projectState, 'getCurrentCoreProject').mockReturnValue({ ...open, path: dir });
    expect(await run('edit_sample', { sampleName: 'door', operations: [{ tool: 'normalize' }] })).toMatchObject({ success: true, changes: { originalSampleId: id, bpm: 90 } });
    expect(await run('fit_sample_to_scene', { sampleName: 'break', sceneId: IDS.verse })).toMatchObject({ success: true, changes: { originalSampleId: 'smp-break' } });
  });
});

describe('sample_track_update / audio_track_delete', () => {
  async function sampleTrack(): Promise<string> {
    const h = (await host(LOOPS_PLUGIN_ID, 'createSampleTrack', ['smp-break'])) as PluginTrackHandle;
    return h.id;
  }

  it('sample_track_update is ONE batch (rename, colour, mute, solo); nothing to change sends nothing', async () => {
    const id = await sampleTrack();
    const n = fake.submits().length;
    const r = await run('sample_track_update', { trackId: id, displayName: 'Kick loop', color: '#ff8800', muted: true, soloed: true });
    expect(r).toMatchObject({ success: true, changes: { changed: true, track: { id, displayName: 'Kick loop', color: '#ff8800', muted: true, soloed: true } } });
    const sent = fake.submits().slice(n);
    expect(sent.map((s) => s.command)).toEqual(['intent.batch']);
    expect(((sent[0]!.params as Record<string, unknown>).intents as Array<{ command: string }>).map((m) => m.command)).toEqual(['track.rename', 'meta.patch', 'mix.setMute', 'mix.setSolo']);
    const m = fake.submits().length;
    expect(await run('sample_track_update', { trackId: id, displayName: 'Kick loop', muted: true })).toMatchObject({ success: true, changes: { changed: false } });
    expect(fake.submits().length).toBe(m);
    expect(await run('sample_track_update', { trackId: id })).toMatchObject({ success: false, error: 'validation_failed' });
    expect(await run('sample_track_update', { trackId: id, muted: 'yes' })).toMatchObject({ success: false, error: 'validation_failed' });
    const audio = await stemsTrack(false);
    expect(await run('sample_track_update', { trackId: audio, muted: true })).toMatchObject({ success: false, error: 'track_not_found' });
    expect(fake.submits().length).toBeGreaterThan(m);
  });

  it('audio_track_delete removes an audio track (one track.remove); a sample or MIDI track is refused', async () => {
    const audio = await stemsTrack(false);
    const smp = await sampleTrack();
    const midi = (await host(STEMS, 'createTrack', [{ name: 'Midi', loadSynth: false }])) as PluginTrackHandle;
    const n = fake.submits().length;
    expect(await run('audio_track_delete', { trackId: smp })).toMatchObject({ success: false, error: 'not_an_audio_track' });
    expect(await run('audio_track_delete', { trackId: midi.id })).toMatchObject({ success: false, error: 'not_an_audio_track' });
    expect(fake.submits().length).toBe(n);
    const r = await run('audio_track_delete', { trackId: audio });
    expect(r).toMatchObject({ success: true, changes: { trackId: audio } });
    expect(fake.submits().slice(n).map((s) => s.command)).toEqual(['track.remove']);
    expect(findCoreTrack(doc().project, audio)).toBeNull();
  });
});
