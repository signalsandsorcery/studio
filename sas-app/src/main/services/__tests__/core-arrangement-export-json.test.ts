/** An export on the engine core writes `<name> - export.json`, as the format's own reader reads it. */
jest.mock('../../../shared/paths', () => ({ ...jest.requireActual<object>('../../../shared/paths'), getConsistentUserDataPath: () => '/nowhere/studio' }));
jest.mock('worker_threads', () => jest.requireActual<object>('../arranger/__tests__/song-files-thread-source'));
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
const lyrics = jest.fn();
jest.mock('../core-song-lyrics', () => ({ ...jest.requireActual<object>('../core-song-lyrics'), readCoreSongLyrics: (id: string) => lyrics(id) }));

import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { FakeCore, installFakeCore, uninstallFakeCore } from './fixtures/core-s4-fake-core';
import { everySceneOnce, FakeCoreTransport } from './fixtures/core-s522-fake-transport';
import { exportReader } from './fixtures/export-reader';
import { stemSignal, writeFloatWavSync } from '../arranger/__tests__/stempack-fixtures';
import type { MasterArgs, MasterReport } from '../arranger/audio-tool-master';
import { _setCoreArrangementClientForTests, _setCoreArrangementListingForTests, arrangementListing } from '../core-arrangement-doc';
import { _setCoreTransportEngineForTests } from '../core-arrangement-transport';
import { coreScenes, TICKS_PER_QUARTER, type CoreScene } from '../core-document';
import { activeCoreDocument } from '../core-document-runtime';
import { JobManager } from '../job-manager';
import { CORE_TRANSPORT_TOOL_HANDLERS, _setCoreExportMasteringForTests } from '../../tools/core/core-transport-handlers';

jest.setTimeout(60_000);

const ARR = '77777777-7777-4777-8777-777777777777';
const RATE = 48_000;
const reader = exportReader();
let core: FakeCore;
let fake: FakeCoreTransport;
let dir: string;
/** What the stems add to the mix's own sound: 0 when they make it up exactly. */
let off = 0;

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

function report(a: MasterArgs): MasterReport {
  const side = (p: string, lufs: number) => ({ path: p, integratedLufs: lufs, lra: 4, truePeakDbtp: -1.2, samplePeakDbfs: -1.5, plrDb: 10, durationS: 3, sampleRate: RATE, channels: 2, bitDepth: a.bitDepth, sampleFormat: 'pcm' as const });
  return {
    elapsedMs: 5, input: side(a.input, -20), output: side(a.output, a.targetLufs),
    applied: { targetLufs: a.targetLufs, ceilingDbtp: a.ceilingDbtp, preGainDb: 6, trimDb: 0, maxGainReductionDb: 1, meanGainReductionDb: 0.2, limitingTimePct: 1, iterations: 1, oversampling: 4, dither: 'tpdf', seed: 1, releaseMode: 'auto', releaseMs: null, lookaheadMs: null },
    warnings: [{ code: 'NOTE', message: `made from ${a.input}` }],
  };
}

/** Each stem has its own sound, and the mix is their sum. */
function renderForReal(): void {
  let outputs: Array<{ path: string; busKeys?: string[]; trackKeys?: string[]; preBus?: boolean }> = [];
  const start = fake.arrangementRenderStart.bind(fake);
  jest.spyOn(fake, 'arrangementRenderStart').mockImplementation(async (params) => {
    outputs = (params as { outputs: typeof outputs }).outputs;
    return start(params);
  });
  fake.onOutputWritten = (file): void => {
    const at = outputs.findIndex((o) => o.path === file);
    const isStem = (o: (typeof outputs)[number]): boolean => !!(o.busKeys || o.trackKeys);
    const heard = isStem(outputs[at]) ? [at] : outputs.flatMap((o, i) => (isStem(o) && !o.preBus ? [i] : []));
    const sound = new Float32Array(fake.lengthFrames() * 2).fill(isStem(outputs[at]) ? 0 : off);
    for (const i of heard.length > 0 ? heard : [0]) for (let n = 0; n < sound.length; n += 1) sound[n] += stemSignal(i, n >> 1, n % 2, 0.15);
    writeFloatWavSync(file, sound, 2, RATE);
  };
}

async function exported(params: Record<string, unknown>): Promise<Json> {
  const r = await CORE_TRANSPORT_TOOL_HANDLERS.arrangement_export({ path: dir, name: 'Song', tail: 0, ...params });
  expect(r).toMatchObject({ success: true });
  for (;;) {
    const j = JobManager.getInstance().getJob(String((r.changes as Json).jobId));
    if (j?.status === 'failed') throw new Error(j.error);
    if (j?.status === 'completed') return (j.result as Json).changes as Json;
    await new Promise((next) => setTimeout(next, 10));
  }
}

/** The file, once the format's reader has found nothing wrong with it. */
function described(ch: Json): Json {
  const json = JSON.parse(fs.readFileSync(ch.metadataPath as string, 'utf8')) as Json;
  expect(reader.validateExport(json)).toMatchObject({ ok: true, errors: [], warnings: [] });
  return json;
}

const scenes = (): CoreScene[] => coreScenes(activeCoreDocument()!.doc.project).map(({ scene }) => scene);

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  off = 0;
  lyrics.mockReset().mockResolvedValue({ ok: true, data: { doc: null, sha: null } });
  core = installFakeCore(new FakeCore());
  (activeCoreDocument()!.doc.project as { tempo: number }).tempo = 960; // short renders
  _setCoreArrangementListingForTests(() => [arrangementListing(ARR)]);
  _setCoreArrangementClientForTests(everySceneOnce);
  fake = new FakeCoreTransport(() => activeCoreDocument()?.doc ?? null);
  fake.arrangements.add(ARR);
  _setCoreTransportEngineForTests(fake);
  renderForReal();
  _setCoreExportMasteringForTests({
    tool: async () => ({ command: '/fake/sas-audio-tool' }),
    master: async (_tool, a) => {
      fs.copyFileSync(a.input, a.output);
      return report(a);
    },
  });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'export-json-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  _setCoreExportMasteringForTests(null);
  _setCoreTransportEngineForTests(null);
  _setCoreArrangementListingForTests(null);
  _setCoreArrangementClientForTests(null);
  uninstallFakeCore();
  jest.restoreAllMocks();
});

it('tells of every file, the loudness, the sections and the score', async () => {
  const ch = await exported({ stems: true, editableStems: true });
  expect(ch).toMatchObject({ notDone: [], nullTest: { pass: true }, monoContent: false, metadataPath: path.join(ch.folder, 'Song - export.json') });
  const json = described(ch);
  expect(json.files.map((f: Json) => [f.kind, f.file]).sort()).toEqual(ch.files.map((f: Json) => [f.kind, path.basename(f.path)]).sort());
  for (const f of json.files as Json[]) {
    const bytes = fs.readFileSync(path.join(ch.folder, f.file));
    expect(f).toMatchObject({ sha256: createHash('sha256').update(bytes).digest('hex'), frames: fake.lengthFrames() });
    if (f.kind === 'stem' || f.kind === 'editable') expect(f.layerIds.length).toBeGreaterThan(0);
  }
  expect(json).toMatchObject({
    exportVersion: '1.5.0', project: { bpm: 960 }, sampleRate: RATE, nullTest: { pass: true, mismatches: [] },
    master: { preset: 'Streaming', input: { integratedLufs: -20 }, output: { integratedLufs: -14 } },
    options: { destination: dir, mix: true, stems: true, score: true, scoreNotes: false },
    arrangement: { id: ARR, endFrame: fake.songFrames() },
  });
  expect(json.arrangement.instances).toHaveLength(scenes().length);
  expect(json.buses.length).toBeGreaterThan(0);
  expect(json.score.layers).toHaveLength(scenes().flatMap((s) => s.tracks).length);
  expect(json.score.layers.every((l: Json) => l.notes === undefined)).toBe(true);
});

it('carries the chords and the words, and the notes when they are asked for', async () => {
  const scene = scenes()[0];
  Object.assign(scene, { key: { tonic: 'A', mode: 'minor' }, chords: { locked: false, seed: null, segments: [{ start: 0, end: 4 * TICKS_PER_QUARTER, root: 'A', quality: 'm' }] } });
  const track = scene.tracks.find((t) => t.clipId)!;
  core.clips.set(track.clipId, [{ start: TICKS_PER_QUARTER, dur: TICKS_PER_QUARTER, pitch: 57, vel: 90 }]);
  const verse = { sceneId: scene.id, voiceTrackDbId: null, role: 'verse', lines: ['One line', 'And another'], locks: [], hints: [] };
  lyrics.mockResolvedValue({ ok: true, data: { doc: { version: 1, arrangementId: ARR, description: '', sections: { [`${ARR}:i1`]: verse }, spare: [], updatedAt: 1 }, sha: 'x' } });
  const json = described(await exported({ outputs: 'mix', scoreNotes: true }));
  expect(json.score.sections[0]).toMatchObject({ role: 'verse', lyrics: { lines: verse.lines } });
  expect(json.score.layers.some((l: Json) => l.role !== null)).toBe(true);
  const frames = (RATE * 60) / 960;
  expect(json.score.layers.find((l: Json) => l.layerId === track.id).notes[0]).toEqual([frames, 57, 90, frames]);
  expect(JSON.stringify(json.score.harmony)).toContain('"symbol":"Am"');
});

it('without the score, and without any path of this computer', async () => {
  const ch = await exported({ score: false, pathFree: true });
  const json = described(ch);
  expect(json).not.toHaveProperty('score');
  expect(json.options).toMatchObject({ score: false, pathFree: true });
  expect(JSON.stringify(json)).not.toContain(dir);
  expect(ch.warnings.join()).toContain(dir); // the answer itself keeps them
});

it('says when the stems do not add up to the mix', async () => {
  off = 0.1;
  const ch = await exported({ outputs: 'mix, stems' }); // the names in one text
  expect(ch.nullTest).toMatchObject({ pass: false });
  expect(described(ch).nullTest).toMatchObject({ pass: false, residualPeakDbfs: expect.closeTo(-20, 0) });
});

it('keeps the audio when the song cannot be described, and says so', async () => {
  lyrics.mockResolvedValue({ ok: false, error: 'the file is damaged' });
  const ch = await exported({ outputs: ['mix'] });
  expect(ch).toMatchObject({ metadataPath: null, notDone: ['export.json'], warnings: [expect.stringContaining('the file is damaged')] });
  expect(fs.readdirSync(ch.folder)).toEqual(['Song Mix.wav']);
});

it.each([['master,lyrics'], [['mix', 'lyrics']]])('refuses a name it does not know before anything starts: %s', async (outputs) => {
  const r = await CORE_TRANSPORT_TOOL_HANDLERS.arrangement_export({ path: dir, outputs });
  expect(r).toMatchObject({ success: false, message: expect.stringMatching(/^outputs must be a list of: mix, .*Not known: lyrics\.$/) });
  expect(fs.readdirSync(dir)).toEqual([]);
});
