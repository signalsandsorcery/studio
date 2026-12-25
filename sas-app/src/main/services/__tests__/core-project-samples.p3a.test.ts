/**
 * @jest-environment node
 *
 * S-871 P3a (D-488: "imported/fitted files go straight into the new-engine project"; D-499 headless): sample import on a
 * project of the engine core, through the core's `audio.import` (sas-engine-core ADR 0006 amendment 2026-11-13, A1),
 * over the fake core's import wire (fixtures/core-clip-edit-fake.ts) and an in-memory S6 port:
 *   - the host's importSamples (the loops panel's "Add from disk") imports each file into the package and keeps every
 *     blob with ONE project data value `sas-app/projectSamples` (the import is a 24 h lease); a re-import is the same
 *     id, `duplicate: true`; per-file refusals are `errors[]`, and a file the app can refuse is never sent;
 *   - getSampleById answers a project import (origin `import`, its blob's path in the package); createSampleTrack places
 *     it with ONE audioClip.insert naming the blob (no re-import, no audio.addClip), in the create's undo group;
 *   - the fit (S-871 P3a fit): the import keeps the v1 row's tempo hints (folder label, path label else the audio
 *     tool's reading); fitSampleToScene runs the legacy bar fit on the blob in a no-library scratch scope (a fitted
 *     `core-fit:` copy that createSampleTrack hands to audio.addClip, recording the import as the source with the fit),
 *     or hands the import back unfitted with the fit's own words when its tempo is not confirmed;
 *   - the tools: import_samples (files and folders) and add_sample_track sampleId=core-sample:..., the same path;
 *   - the legacy engine and the music DB are never touched (their mocks throw), the library is never asked.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null), listScenesInCurrentProject: jest.fn(() => []) },
}));
jest.mock('../sample-ingestion-service', () => ({
  getSampleIngestionService: () => {
    throw new Error('the library ingestion ran on a core project');
  },
  // the fit hashes what it makes (a read of its own scratch file); the library's folders are never asked
  computeMD5: async (p: string) => require('crypto').createHash('md5').update(require('fs').readFileSync(p)).digest('hex'),
  getSamplesDirectory: () => {
    throw new Error('the library folder was asked');
  },
  getSamplesCategoryDirectory: () => {
    throw new Error('the library folder was asked');
  },
}));
jest.mock('../plugin-scan-cache', () => ({
  pluginScanCache: {
    getInstrumentByPluginId: jest.fn(async () => undefined),
    getInstrumentByName: jest.fn(async () => undefined),
    getByClassId: jest.fn(async () => undefined),
    getInstrumentPluginIdSet: jest.fn(async () => new Set()),
    getFxPluginIdSet: jest.fn(async () => new Set()),
    getFxByPluginId: jest.fn(async () => undefined),
  },
}));
/** A FLAC is a WAV beside it, or damaged. */
jest.mock('../sound-file-for-engine', () => {
  const actual = jest.requireActual('../sound-file-for-engine') as typeof import('../sound-file-for-engine');
  const soundFileForEngine = async (file: string): Promise<string> => {
    if (!actual.isFlac(file)) return file;
    if (require('fs').readFileSync(file, 'utf8') === 'broken') throw new Error(`"${require('path').basename(file)}" is damaged at 1.5 seconds.`);
    require('fs').writeFileSync(`${file}.wav`, 'RIFF of the FLAC');
    return `${file}.wav`;
  };
  return { ...actual, soundFileForEngine };
});
jest.mock('../core-first-scan', () => ({ coreFirstScanPhase: () => 'settled', coreFirstScanInFlight: () => null }));
jest.mock('../../toast-helper', () => ({ showToast: jest.fn() }));
/** The tools reach the panels through the host door: dispatched to the core handlers here. */
jest.mock('../../ipc-plugin-host', () => ({
  invokePluginHostMethod: async (pluginId: string, method: string, args: unknown[], sceneId: string | null | undefined): Promise<unknown> => {
    const { dispatchCoreHostMethod } = jest.requireActual('../core-host-methods') as typeof import('../core-host-methods');
    const { PROJECT_REF_ID, IDS: ids } = jest.requireActual('./fixtures/core-s3-transcripts') as typeof import('./fixtures/core-s3-transcripts');
    const p = dispatchCoreHostMethod({ pluginId, activeSceneId: typeof sceneId === 'string' ? sceneId : ids.verse, projectRef: PROJECT_REF_ID }, method, args);
    if (p !== null) return p;
    throw new Error(`as-is host method ${method} is not served in this test`);
  },
}));

import { CORE_HOST_HANDLERS, dispatchCoreHostMethod, type CoreHostCall } from '../core-host-methods';
import { _resetCoreHostingForTests, _setCoreHostingEngineForTests } from '../core-plugin-hosting';
import { CORE_SAMPLE_HANDLERS, _setCoreSampleLibraryForTests, type CoreSampleLibrary } from '../core-sample-tracks';
import { PROJECT_SAMPLES_MAX, _resetCoreProjectSamplesForTests, _setProjectSampleAnalyzerForTests, parseProjectSamples, projectSampleIdOf, projectSamplesListed } from '../core-project-samples';
import { _coreFitsForTests, _resetCoreFitsForTests } from '../core-sample-tracks';
import * as coreProjectState from '../core-project-state';
import { makeWavBuffer } from './wav-fixture';
import { classifyHostMethodForCore } from '../plugin-host-core-classification';
import { registerCorePanelDataPort } from '../core-panel-data-port';
import { ledgerEntryFor } from '../core-data-undo-ledger';
import { FakeClipEditCore, FakePanelDataPort } from './fixtures/core-clip-edit-fake';
import { FAKE_CLIP_RATE } from './fixtures/core-sample-fake';
import { installFakeCore, uninstallFakeCore } from './fixtures/core-s4-fake-core';
import { IDS, PACKAGE_PATH, PROJECT_REF_ID } from './fixtures/core-s3-transcripts';
import { activeCoreDocument } from '../core-document-runtime';
import { findCoreTrack, type CoreTrack } from '../core-document';
import { IntentLog } from '../intent-log';
import { ToolRegistry } from '../tool-registry';
import { CORE_ROUTED_TOOLS } from '../../tools/tool-core-classification';
import { PluginError, type PluginSampleImportResult, type PluginSampleInfo, type PluginTrackHandle } from '../../../shared/types/plugin-sdk.types';
import type { OperationResult, ToolDefinition } from '../../../shared/types/tool-registry.types';

const LOOPS = '@signalsandsorcery/loops';

let fake: FakeClipEditCore;
let port: FakePanelDataPort;
let dir: string;
let kick: string;
let snare: string;
const libraryAsked: string[] = [];
/** The audio tool's tempo readings by file (the analysis seam); every file asked, in order. */
const readings = new Map<string, number | null>();
const analysed: string[] = [];

const lib: CoreSampleLibrary = {
  getSampleById: (id: string) => {
    libraryAsked.push(id);
    return null;
  },
  getSampleByFilePath: () => null,
};

function call(pluginId: string, patch: Partial<CoreHostCall> = {}): CoreHostCall {
  return { pluginId, activeSceneId: IDS.verse, projectRef: PROJECT_REF_ID, ...patch };
}

async function run(pluginId: string, method: string, args: unknown[], patch: Partial<CoreHostCall> = {}): Promise<unknown> {
  const p = dispatchCoreHostMethod(call(pluginId, patch), method, args);
  if (p === null) throw new Error(`${method} is not routed`);
  return p;
}

async function refusal(pluginId: string, method: string, args: unknown[]): Promise<PluginError> {
  try {
    await run(pluginId, method, args);
  } catch (e: unknown) {
    if (e instanceof PluginError) return e;
    throw e;
  }
  throw new Error(`${method} did not refuse`);
}

function tool(name: string, params: Record<string, unknown>): Promise<OperationResult> {
  return ToolRegistry.getInstance().execute(name, params, { provenance: 'user' });
}

function trackOf(id: string): CoreTrack | null {
  const doc = activeCoreDocument()?.doc;
  return doc ? findCoreTrack(doc.project, id)?.track ?? null : null;
}

/** The project's index as the S6 port holds it (the host's namespace, project scope). */
function index(): unknown {
  return port.values.get('sas-app|project|projectSamples') ?? null;
}

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  IntentLog.resetForTests();
  const registry = ToolRegistry.getInstance();
  registry.clear();
  for (const name of CORE_ROUTED_TOOLS) {
    const def: ToolDefinition = { name, description: name, inputSchema: { type: 'object', properties: {}, required: [] }, handler: async (): Promise<OperationResult> => { throw new Error(`the legacy handler of ${name} ran on a core project`); } };
    registry.register(def);
  }
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p3a-'));
  kick = path.join(dir, 'kick.wav');
  snare = path.join(dir, 'snare.aiff');
  fs.writeFileSync(kick, 'RIFF');
  fs.writeFileSync(snare, 'FORM');
  libraryAsked.length = 0;
  fake = new FakeClipEditCore();
  installFakeCore(fake);
  port = new FakePanelDataPort();
  registerCorePanelDataPort(port);
  _setCoreHostingEngineForTests(async () => fake);
  _setCoreSampleLibraryForTests(lib);
  _resetCoreHostingForTests();
  _resetCoreProjectSamplesForTests();
  readings.clear();
  analysed.length = 0;
  _setProjectSampleAnalyzerForTests(async (f: string) => {
    analysed.push(f);
    return readings.get(f) ?? null;
  });
});

afterEach(async () => {
  uninstallFakeCore();
  registerCorePanelDataPort(null);
  _setCoreHostingEngineForTests(null);
  _setCoreSampleLibraryForTests(null);
  _setProjectSampleAnalyzerForTests(null);
  await _resetCoreFitsForTests();
  ToolRegistry.getInstance().clear();
  fs.rmSync(dir, { recursive: true, force: true });
  jest.restoreAllMocks();
});

describe('the ledger', () => {
  it('importSamples and getSampleById are routed to the core sample handlers; the library writers stay refused', () => {
    for (const m of ['importSamples', 'getSampleById']) {
      expect([m, classifyHostMethodForCore(m)]).toEqual([m, { core: 'route' }]);
      expect(CORE_HOST_HANDLERS[m]).toBe(CORE_SAMPLE_HANDLERS[m]);
    }
    expect(classifyHostMethodForCore('openSampleImportWizard')).toEqual({ core: 'as-is', why: 'ui' });
    // #608: a stock folder pack's install (files only) runs on core
    expect(classifyHostMethodForCore('startSamplePackDownload')).toEqual({ core: 'as-is', why: 'machine' });
    // the index is bookkeeping: an undo never drops an import (the blobs it keeps)
    expect(ledgerEntryFor('projectSamples')).toEqual(expect.objectContaining({ undo: false }));
  });

  it('a project sample id is the blob hash; other sources have none', () => {
    const sha = 'a'.repeat(64);
    expect(projectSampleIdOf(`audio/${sha}.wav`)).toBe(`core-sample:${sha}`);
    expect(projectSampleIdOf('audio/short.wav')).toBeNull();
    expect(projectSampleIdOf(`data/${sha}.json`)).toBeNull();
  });
});

describe('importSamples (the loops panel\'s Add from disk)', () => {
  it('imports each file into the package through audio.import and keeps every blob in ONE project data value', async () => {
    const r = (await run(LOOPS, 'importSamples', [[kick, snare]])) as PluginSampleImportResult;
    expect(r).toEqual({
      imported: 2,
      skipped: 0,
      errors: [],
      samples: [
        { id: expect.stringMatching(/^core-sample:[0-9a-f]{64}$/), sourcePath: kick, duplicate: false },
        { id: expect.stringMatching(/^core-sample:[0-9a-f]{64}$/), sourcePath: snare, duplicate: false },
      ],
    });
    expect(fake.imports).toEqual([expect.objectContaining({ filePath: kick, actor: `plugin:${LOOPS}` }), expect.objectContaining({ filePath: snare, actor: `plugin:${LOOPS}` })]);
    // ONE index write, in the host's namespace, naming both blobs (their literal refs pin them past the 24 h lease)
    expect(port.writes.map((w) => [w.caller.pluginId, w.key])).toEqual([['sas-app', 'projectSamples']]);
    const kept = parseProjectSamples(index());
    expect(kept.map((s) => [s.id, s.filename, s.rate, s.frames, s.channels])).toEqual([
      [r.samples![0]!.id, 'kick.wav', FAKE_CLIP_RATE, 4 * FAKE_CLIP_RATE, 2],
      [r.samples![1]!.id, 'snare.aiff', FAKE_CLIP_RATE, 4 * FAKE_CLIP_RATE, 2],
    ]);
    for (const s of kept) expect(projectSampleIdOf(s.source)).toBe(s.id);
    // an import is no intent: the document is unchanged
    expect(fake.appSubmits()).toEqual([]);
  });

  it('a re-import is the same id, duplicate, and the index is not written again', async () => {
    const first = (await run(LOOPS, 'importSamples', [[kick]])) as PluginSampleImportResult;
    const again = (await run(LOOPS, 'importSamples', [[kick]])) as PluginSampleImportResult;
    expect(again.samples).toEqual([{ id: first.samples![0]!.id, sourcePath: kick, duplicate: true }]);
    expect(port.writes.length).toBe(1);
    expect(parseProjectSamples(index()).length).toBe(1);
  });

  it('per-file refusals are errors: a missing file and an unsupported format are never sent; the core\'s own words are kept', async () => {
    const txt = path.join(dir, 'notes.txt');
    fs.writeFileSync(txt, 'hi');
    const gone = path.join(dir, 'gone.wav');
    const db = path.join(dir, 'library.wav');
    fs.writeFileSync(db, 'SQLite format 3');
    fake.databaseFiles.add(db);
    const r = (await run(LOOPS, 'importSamples', [[gone, txt, db, kick]])) as PluginSampleImportResult;
    expect(r.imported).toBe(1);
    expect(r.samples?.map((s) => s.sourcePath)).toEqual([kick]);
    expect(r.errors).toEqual([
      `${gone}: Audio file not found`,
      expect.stringMatching(new RegExp(`^${txt.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: This kind of file cannot be read\\. WAV, AIFF and FLAC files can be used\\.$`)),
      expect.stringMatching(/library\.wav: the new engine could not import library\.wav: .*database, not audio/),
    ]);
    expect(fake.imports.map((i) => i.filePath)).toEqual([db, kick]);
  });

  it('a FLAC is measured and imported as the WAV the app makes of it, under its own name; a damaged one is an error of its own', async () => {
    const hat = path.join(dir, 'hat.flac');
    fs.writeFileSync(hat, 'fLaC');
    const bad = path.join(dir, 'bad.flac');
    fs.writeFileSync(bad, 'broken');
    readings.set(`${hat}.wav`, 97.2);
    const r = (await run(LOOPS, 'importSamples', [[bad, hat]])) as PluginSampleImportResult;
    expect(r.errors).toEqual([`${bad}: "bad.flac" is damaged at 1.5 seconds.`]);
    expect(r.samples?.map((s) => s.sourcePath)).toEqual([hat]);
    expect(fake.imports.map((i) => i.filePath)).toEqual([`${hat}.wav`]);
    expect(analysed).toEqual([`${hat}.wav`]);
    expect(parseProjectSamples(index())).toEqual([expect.objectContaining({ filename: 'hat.flac', bpm: 97 })]);
  });

  it('nothing importable: nothing sent, nothing written', async () => {
    const r = (await run(LOOPS, 'importSamples', [[path.join(dir, 'nope.wav')]])) as PluginSampleImportResult;
    expect(r).toEqual({ imported: 0, skipped: 0, errors: [`${path.join(dir, 'nope.wav')}: Audio file not found`], samples: [] });
    expect(fake.imports).toEqual([]);
    expect(port.writes).toEqual([]);
  });

  it('a full index refuses the call (nothing more kept), and a bad argument is a validation error', async () => {
    const sha = (n: number): string => n.toString(16).padStart(64, '0');
    const full = Array.from({ length: PROJECT_SAMPLES_MAX }, (_, n) => ({ id: `core-sample:${sha(n + 1_000_000)}`, source: `audio/${sha(n + 1_000_000)}.wav`, rate: 44100, frames: 10, channels: 2, filename: `f${n}.wav`, importedAt: '' }));
    port.values.set('sas-app|project|projectSamples', { v: 1, samples: full });
    const e = await refusal(LOOPS, 'importSamples', [[kick]]);
    expect(e.code).toBe('VALIDATION_ERROR');
    expect(e.details).toEqual(expect.objectContaining({ reason: 'PROJECT_SAMPLES_FULL' }));
    expect(port.writes).toEqual([]);
    expect((await refusal(LOOPS, 'importSamples', ['not-an-array'])).code).toBe('VALIDATION_ERROR');
  });
});

describe('a project sample: by id, the fit, the track', () => {
  it('getSampleById answers it from the project (origin import, its blob in the package); the library is never asked', async () => {
    const r = (await run(LOOPS, 'importSamples', [[kick]])) as PluginSampleImportResult;
    const id = r.samples![0]!.id;
    const info = (await run(LOOPS, 'getSampleById', [id])) as PluginSampleInfo;
    const rec = parseProjectSamples(index())[0]!;
    expect(info).toEqual(expect.objectContaining({ id, filename: 'kick.wav', filePath: path.join(PACKAGE_PATH, rec.source), bpm: null, durationSeconds: 4, origin: 'import' }));
    expect(await run(LOOPS, 'getSampleById', [`core-sample:${'b'.repeat(64)}`])).toBeNull();
    expect(libraryAsked).toEqual([]);
    // any other id is still the library's (a read)
    expect(await run(LOOPS, 'getSampleById', ['smp-lib'])).toBeNull();
    expect(libraryAsked).toEqual(['smp-lib']);
  });

  it('the list a panel shows beside the library holds what was imported, as it is by id', async () => {
    const r = (await run(LOOPS, 'importSamples', [[kick]])) as PluginSampleImportResult;
    const one = await run(LOOPS, 'getSampleById', [r.samples![0]!.id]);
    expect(await projectSamplesListed()).toEqual([one]);
    expect(await projectSamplesListed({ searchQuery: 'KICK' })).toEqual([one]);
    for (const filter of [{ searchQuery: 'snare' }, { category: 'drums' }, { key: { tonic: 'C' } }, { bpm: 90 }]) expect(await projectSamplesListed(filter)).toEqual([]);
  });

  it('fitSampleToScene refuses an id the project does not hold, and an import whose blob is not in the package', async () => {
    const r = (await run(LOOPS, 'importSamples', [[kick]])) as PluginSampleImportResult;
    const id = r.samples![0]!.id;
    // the fixture's package is not on this disk: the blob is missing
    const missing = await refusal(LOOPS, 'fitSampleToScene', [id]);
    expect([missing.code, missing.message]).toEqual(['FILE_NOT_FOUND', expect.stringMatching(/missing from the project/)]);
    expect((await refusal(LOOPS, 'fitSampleToScene', [`core-sample:${'c'.repeat(64)}`])).code).toBe('FILE_NOT_FOUND');
    expect(libraryAsked).toEqual([]);
  });

  it('createSampleTrack places the blob with ONE audioClip.insert (no re-import, no audio.addClip), in the create\'s group', async () => {
    const r = (await run(LOOPS, 'importSamples', [[kick]])) as PluginSampleImportResult;
    const id = r.samples![0]!.id;
    const rec = parseProjectSamples(index())[0]!;
    const imports = fake.imports.length;
    const n = fake.allGroups().length;
    const h = (await run(LOOPS, 'createSampleTrack', [id])) as PluginTrackHandle;
    expect(h.name).toBe('kick.wav');
    expect(fake.imports.length).toBe(imports);
    expect(fake.adds).toEqual([]);
    const cmds = fake.appSubmits().map((s) => s.command);
    expect(cmds).toEqual(['track.insert', 'audioClip.insert']);
    const groups = fake.allGroups().slice(n);
    expect(groups.length).toBe(2);
    expect(new Set(groups).size).toBe(1);
    const t = trackOf(h.id)!;
    expect(t.meta['app.sample']).toEqual({ sampleId: id, filename: 'kick.wav' });
    expect(t.audioClips).toEqual([expect.objectContaining({ source: rec.source, rate: rec.rate, startFrames: 0, offsetFrames: 0, lengthFrames: rec.frames })]);
    expect(libraryAsked).toEqual([]);
  });

  it('an id the project does not hold is refused before anything is sent', async () => {
    const e = await refusal(LOOPS, 'createSampleTrack', [`core-sample:${'d'.repeat(64)}`]);
    expect(e.code).toBe('FILE_NOT_FOUND');
    expect(e.message).toMatch(/import it again/);
    expect(fake.appSubmits()).toEqual([]);
  });
});

describe('the fit (S-871 P3a fit: the legacy bar fit of the blob, no library read)', () => {
  let pkg: string;
  const SEC_2_BARS = 4; // 2 bars at the fixture's 120 BPM; the verse is 4 bars (8 s)

  /** A real WAV `sec` long at `file`, and the same bytes as its blob in a package on this disk. */
  function wav(file: string, sec: number): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, makeWavBuffer({ sampleRate: FAKE_CLIP_RATE, channels: 2, bits: 16, segments: [{ durationSec: sec, amp: 0.5, freq: 220 }] }));
    fake.framesOf.set(file, Math.round(sec * FAKE_CLIP_RATE));
  }

  async function importOne(file: string): Promise<string> {
    const r = (await run(LOOPS, 'importSamples', [[file]])) as PluginSampleImportResult;
    const id = r.samples![0]!.id;
    const rec = parseProjectSamples(index()).find((x) => x.id === id)!;
    fs.mkdirSync(path.join(pkg, 'audio'), { recursive: true });
    fs.copyFileSync(file, path.join(pkg, rec.source));
    return id;
  }

  beforeEach(() => {
    pkg = path.join(dir, 'Song.sasproject');
    const real = coreProjectState.getCurrentCoreProject();
    if (!real) throw new Error('the fake core opened no project');
    jest.spyOn(coreProjectState, 'getCurrentCoreProject').mockReturnValue({ ...real, path: pkg });
  });

  it('the import keeps the v1 row\'s tempo hints: a folder label, else a filename label, else the audio tool rounded', async () => {
    const folder = path.join(dir, '124', 'groove.wav');
    const named = path.join(dir, 'drums', 'beat_90bpm.wav');
    const plain = path.join(dir, 'drums', 'untitled.wav');
    const silent = path.join(dir, 'drums', 'pad.wav');
    for (const f of [folder, named, plain, silent]) wav(f, 1);
    readings.set(plain, 119.6);
    const r = (await run(LOOPS, 'importSamples', [[folder, named, plain, silent]])) as PluginSampleImportResult;
    expect(r.imported).toBe(4);
    const kept = parseProjectSamples(index());
    expect(kept.map((x) => [x.filename, x.folderBpm, x.bpm])).toEqual([
      ['groove.wav', 124, 124],
      ['beat_90bpm.wav', null, 90],
      ['untitled.wav', null, 120],
      ['pad.wav', null, null],
    ]);
    // a label wins: only the unlabelled files are analysed, from the SOURCE (before the write lane)
    expect(analysed).toEqual([plain, silent]);
    // no folder name or path is kept, only the number
    expect(JSON.stringify(index())).not.toContain(dir);
    expect(((await run(LOOPS, 'getSampleById', [r.samples![0]!.id])) as PluginSampleInfo).bpm).toBe(124);
  });

  it('a labelled loop is fitted to the scene (a 2-bar loop stitched to the 4-bar verse); the track records the import with the fit', async () => {
    const loop = path.join(dir, 'drums', 'loop_120bpm.wav');
    wav(loop, SEC_2_BARS);
    const id = await importOne(loop);
    const fitted = (await run(LOOPS, 'fitSampleToScene', [id])) as PluginSampleInfo;
    expect(fitted.id).toMatch(/^core-fit:/);
    expect(fitted.durationSeconds).toBeCloseTo(8, 3);
    const kept = _coreFitsForTests().get(fitted.id)!;
    expect(kept.sourceId).toBe(id);
    expect(kept.filePath.startsWith(pkg)).toBe(false); // a scratch copy, never written into the package by the app
    const h = (await run(LOOPS, 'createSampleTrack', [fitted.id])) as PluginTrackHandle;
    // the fitted file goes through the core's import of a file (audio.addClip), not the blob's insert
    expect(fake.adds.length).toBe(1);
    expect(trackOf(h.id)!.meta['app.sample']).toEqual({ sampleId: id, filename: expect.stringMatching(/^loop_120bpm_fit_v6_4b_120bpm\.wav$/), fit: { bars: 4, bpm: 120 } });
    expect(_coreFitsForTests().has(fitted.id)).toBe(false);
    // D-488: no library row asked, no music DB opened, nothing analysed (the label decided)
    expect(libraryAsked).toEqual([]);
    expect(analysed).toEqual([]);
  });

  it('a file whose tempo is not confirmed is handed back unfitted, and add_sample_track says why in the fit\'s words', async () => {
    const plain = path.join(dir, 'misc', 'texture.wav');
    wav(plain, 3.3);
    const id = await importOne(plain);
    expect(((await run(LOOPS, 'fitSampleToScene', [id])) as PluginSampleInfo).id).toBe(id);
    const add = await tool('add_sample_track', { sampleId: id });
    expect(add).toMatchObject({ success: true, changes: { sampleId: id, operation: 'unfitted', warnings: [expect.stringMatching(/^placed unfitted: Couldn't confirm the tempo of texture\.wav/)] } });
    const t = trackOf(String((add.changes as { trackId: string }).trackId))!;
    // placed as it is: the blob itself, by ONE audioClip.insert
    expect(fake.adds).toEqual([]);
    expect(t.audioClips).toEqual([expect.objectContaining({ lengthFrames: Math.round(3.3 * FAKE_CLIP_RATE) })]);
  });

  it('add_sample_track fits a labelled import first and places the fitted copy', async () => {
    const loop = path.join(dir, 'drums', 'loop_120bpm.wav');
    wav(loop, SEC_2_BARS);
    const id = await importOne(loop);
    const add = await tool('add_sample_track', { sampleId: id });
    expect(add).toMatchObject({ success: true, changes: { originalSampleId: id, operation: 'fit', fit: { bars: 4, bpm: 120 }, warnings: [] } });
    expect(String((add.changes as { sampleId: string }).sampleId)).toMatch(/^core-fit:/);
    expect(add.message).toMatch(/fitted to the scene/);
    expect(fake.adds.length).toBe(1);
  });

  it('a record from before the fit (no tempo hints) is analysed from its blob and filename at fit time, never rewritten', async () => {
    const loop = path.join(dir, 'drums', 'old_120bpm.wav');
    wav(loop, SEC_2_BARS);
    const id = await importOne(loop);
    const v = index() as { v: number; samples: Array<Record<string, unknown>> };
    port.values.set('sas-app|project|projectSamples', { v: 1, samples: v.samples.map(({ folderBpm: _f, bpm: _b, ...rest }) => rest) });
    const writes = port.writes.length;
    const fitted = (await run(LOOPS, 'fitSampleToScene', [id])) as PluginSampleInfo;
    expect(fitted.id).toMatch(/^core-fit:/);
    expect(port.writes.length).toBe(writes);
  });

  it('#608: a Loop & Sample Library row is fitted with no music-DB read (the panel add and the tool)', async () => {
    const root = path.join(dir, 'library');
    wav(path.join(root, '120', 'drum-loop.wav'), SEC_2_BARS);
    const { buildInitialIndex, libraryEntryToDbSample } = jest.requireActual('../loop-library-index') as typeof import('../loop-library-index');
    const index = buildInitialIndex(root, 'sas-loop-library', '1');
    const row = libraryEntryToDbSample(root, index.entries[0]!, index.builtAt);
    const asked: string[] = [];
    _setCoreSampleLibraryForTests({
      getSampleById: (id: string) => { asked.push(id); return id === row.id ? row : null; },
      getSampleByFilePath: () => { throw new Error('the fit walked the library'); },
    });
    const fitted = (await run(LOOPS, 'fitSampleToScene', [row.id])) as PluginSampleInfo;
    expect(fitted.id).toMatch(/^core-fit:/);
    expect(fitted.durationSeconds).toBeCloseTo(8, 3);
    expect(_coreFitsForTests().get(fitted.id)!.sourceId).toBe(row.id);
    expect(asked).toEqual([row.id]);
    // the tool finds the row through the app's library service (in the app: the installed packs' indexes)
    const { getSampleLibraryService } = jest.requireActual('../sample-library-service') as typeof import('../sample-library-service');
    jest.spyOn(getSampleLibraryService(), 'getSampleById').mockImplementation((id: string) => (id === row.id ? row : null));
    const r = await tool('fit_sample_to_scene', { sampleId: row.id, sceneId: IDS.verse });
    expect(r).toMatchObject({ success: true, changes: { originalSampleId: row.id, operation: expect.stringMatching(/stitch|chop|fit/) } });
  });

  it('fit_sample_to_scene takes a project import (headless, D-499)', async () => {
    const loop = path.join(dir, 'drums', 'loop_120bpm.wav');
    wav(loop, SEC_2_BARS);
    const id = await importOne(loop);
    const r = await tool('fit_sample_to_scene', { sampleId: id, sceneId: IDS.verse });
    expect(r).toMatchObject({ success: true, changes: { originalSampleId: id, sceneBars: 4, projectBpm: 120, inLibrary: false, inProject: false } });
    expect(String((r.changes as { fittedSampleId: string }).fittedSampleId)).toMatch(/^core-fit:/);
    const gone = await tool('fit_sample_to_scene', { sampleId: `core-sample:${'f'.repeat(64)}`, sceneId: IDS.verse });
    expect(gone).toMatchObject({ success: false, error: 'sample_not_found' });
    expect(libraryAsked).toEqual([]);
  });
});

describe('the tools (D-499: the same path headless)', () => {
  it('import_samples takes files and folders (audio only, depth first), into the project; add_sample_track places one', async () => {
    const sub = path.join(dir, 'loops');
    fs.mkdirSync(sub);
    const hat = path.join(sub, 'hat.flac');
    fs.writeFileSync(hat, 'fLaC');
    fs.writeFileSync(path.join(sub, 'readme.txt'), 'x');
    const r = await tool('import_samples', { paths: [kick, sub] });
    expect(r).toMatchObject({ success: true, changes: { imported: 2, duplicates: 0, destination: 'project', failed: [] } });
    expect(r.message).toMatch(/^Imported 2 samples into this project/);
    expect(fake.imports.map((i) => i.filePath)).toEqual([kick, `${hat}.wav`]);
    const ids = (r.changes as { sampleIds: string[] }).sampleIds;
    expect(ids.length).toBe(2);
    expect(r.events).toEqual([expect.objectContaining({ type: 'sample:imported' })]);

    const add = await tool('add_sample_track', { sampleId: ids[1] });
    // the fixture's package is not on this disk: the fit fails, and the import is placed as it is, in words
    expect(add).toMatchObject({ success: true, changes: { sampleId: ids[1], originalSampleId: ids[1], operation: 'unfitted', warnings: [expect.stringMatching(/^placed unfitted: the fit to the scene failed .*missing from the project/)] } });
    const t = trackOf(String((add.changes as { trackId: string }).trackId))!;
    expect(t.audioClips.length).toBe(1);
    expect(libraryAsked).toEqual([]);
  });

  it('import_samples refuses a missing path and an empty list before anything is sent; all-failed is a failure', async () => {
    expect(await tool('import_samples', { paths: [] })).toMatchObject({ success: false, error: 'paths is empty' });
    expect(await tool('import_samples', { paths: [path.join(dir, 'nope')] })).toMatchObject({ success: false, message: expect.stringMatching(/^Path not found/) });
    const txt = path.join(dir, 'a.txt');
    fs.writeFileSync(txt, 'x');
    expect(await tool('import_samples', { paths: [txt] })).toMatchObject({ success: false, error: 'import_failed', changes: { imported: 0 } });
    expect(fake.imports).toEqual([]);
  });

  it('add_sample_track with an id the project does not hold says to import it again', async () => {
    const r = await tool('add_sample_track', { sampleId: `core-sample:${'e'.repeat(64)}` });
    expect(r).toMatchObject({ success: false, error: 'sample_not_found' });
  });

  it('the library writers stay refused in words, pointing at import_samples', async () => {
    for (const name of ['library_import_directory', 'library_sync']) {
      const r = await tool(name, { path: dir, paths: [dir], packId: 'x' });
      expect([name, r.success, r.error]).toEqual([name, false, 'library_import_not_on_new_engine']);
      expect(JSON.stringify(r.remediation)).toMatch(/import_samples/);
    }
    // #608: pack_download installs a stock folder pack; the retired library (family loops) is refused in plain words
    const lib = await tool('pack_download', { packId: 'x' });
    expect([lib.success, lib.error]).toEqual([false, 'library_pack_not_available']);
    expect(JSON.stringify(lib.remediation)).toMatch(/track_place_audio_clip/);
    expect(fake.imports).toEqual([]);
  });
});

describe('the index write is awaited (S-871 P3a live proof, sas-app-mgmt #133 finding H1)', () => {
  it('a refused index write fails the import: nothing is answered as kept (the blob would be trashed after 24 h)', async () => {
    port.acceptedFailures.push(new Error('INTERNAL_ERROR: injected'));
    const r = await tool('import_samples', { paths: [kick] });
    expect(r).toMatchObject({ success: false });
    expect(r.message).toMatch(/could not be kept in the project: INTERNAL_ERROR: injected/);
    expect(index()).toBeNull();
    port.acceptedFailures.push(new Error('INTERNAL_ERROR: injected'));
    const e = await refusal(LOOPS, 'importSamples', [[kick]]);
    expect(e.code).toBe('ENGINE_ERROR');
    expect(index()).toBeNull();
    // the next import keeps it (the core's cache hit: same id)
    const ok = (await run(LOOPS, 'importSamples', [[kick]])) as PluginSampleImportResult;
    expect(ok.imported).toBe(1);
    expect(parseProjectSamples(index()).map((s) => s.id)).toEqual([ok.samples![0]!.id]);
    expect(port.acceptedWrites).toEqual(['projectSamples', 'projectSamples', 'projectSamples']);
  });

  it('a storage that cannot confirm a write cannot keep an import (refused, nothing sent)', async () => {
    const { setAccepted: _drop, ...rest } = { setAccepted: port.setAccepted, get: port.get.bind(port), getAll: port.getAll.bind(port), set: port.set.bind(port), delete: port.delete.bind(port) };
    void _drop;
    registerCorePanelDataPort(rest);
    const e = await refusal(LOOPS, 'importSamples', [[kick]]);
    expect(e.code).toBe('NOT_IMPLEMENTED');
    expect(e.details).toEqual(expect.objectContaining({ reason: 'NO_DATA_STORAGE' }));
    expect(port.writes).toEqual([]);
    expect(fake.imports).toEqual([]);
  });
});
