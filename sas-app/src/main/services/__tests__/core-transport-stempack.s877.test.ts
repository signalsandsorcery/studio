/**
 * @jest-environment node
 *
 * S-877 (D-694 / D-698 / D-499): `arrangement_export` writes a stempack/0 package on the Rust core, headless: the tool
 * param `stempack` (or `outputs: ["stempack"]`), the same handler the HTTP door (`POST /api/v1/execute`) and the CLI
 * reach. Against the S4 fake core (the document) and the S-522 fake transport (the render job), with a fake render that
 * writes real float WAVs whose panel stems sum to the mix. No engine, no DB.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

jest.mock('electron', () => ({
  ipcMain: { handle: (): void => undefined, on: (): void => undefined, removeHandler: (): void => undefined },
}));
// No transition was made on this computer.
jest.mock('../../../shared/paths', () => ({ ...jest.requireActual<object>('../../../shared/paths'), getConsistentUserDataPath: () => '/nowhere/studio' }));
jest.mock('worker_threads', () => jest.requireActual<object>('../arranger/__tests__/song-files-thread-source'));
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { FakeCore, installFakeCore, uninstallFakeCore } from './fixtures/core-s4-fake-core';
import { everySceneOnce, FakeCoreTransport } from './fixtures/core-s522-fake-transport';
import { heldByAnotherProgram } from './fixtures/held-file';
import { activeCoreDocument } from '../core-document-runtime';
import { coreScenes } from '../core-document';
import { _setCoreArrangementClientForTests, _setCoreArrangementListingForTests, arrangementListing } from '../core-arrangement-doc';
import { _setCoreTransportEngineForTests } from '../core-arrangement-transport';
import { CORE_TRANSPORT_TOOL_HANDLERS, _setCoreExportMasteringForTests, _setCoreExportTimingForTests, _setCoreStempackSourceForTests, type CoreExportMastering } from '../../tools/core/core-transport-handlers';
import { readSong, spoiled } from '../../../../tests/e2e-electron/player-file';
import type { MasterArgs } from '../arranger/audio-tool-master';
import { WavReader } from '../arranger/wav-stream';
import { arrangement_export } from '../../tools/arrangement-export-tools';
import { JobManager } from '../job-manager';
import { stempackCrossMemberErrors, type StempackManifest } from '../arranger/stempack-export';
import { decodeFlac } from '../arranger/__tests__/flac-decode-fixture';
import { runStempackValidate, stempackCli, stempackSchemaValidator, stemSignal, writeFloatWavSync } from '../arranger/__tests__/stempack-fixtures';

jest.setTimeout(90_000);

const ARR = '77777777-7777-4777-8777-777777777777';
const H = CORE_TRANSPORT_TOOL_HANDLERS;

let fake: FakeCoreTransport;
let dir: string;
let renderRate = 48_000;
let resampledTo: number[] = [];
let mastering: Partial<CoreExportMastering>;
/** S-877 F1: how many renderStart calls answer SAMPLES_PENDING (the cue's stems still loading) before one starts. */
let pendingStarts = 0;
const PENDING_WORDS = "The arrangement's stems are still loading; retry";

async function job(id: unknown): Promise<{ status: string; result?: unknown; error?: string }> {
  const end = Date.now() + 80_000;
  for (;;) {
    const j = JobManager.getInstance().getJob(String(id));
    if (j && (j.status === 'completed' || j.status === 'failed')) return j;
    if (Date.now() > end) throw new Error(`job ${String(id)} did not finish`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** A level that somebody set for a scene: then the song's scenes are left as loud as they are, and it is rendered in one piece. */
const setSceneLevel = (): void => { (coreScenes(activeCoreDocument()!.doc.project)[0].scene as { levelDb: number }).levelDb = -3; };

function changesOf(j: { result?: unknown }): Record<string, unknown> {
  return ((j.result as { changes?: Record<string, unknown> }).changes ?? j.result) as Record<string, unknown>;
}

/** The fake render: every bus / unbussed-layer output gets its own signal, the mix their exact sum (a preBus output is a layer before its bus: not in the sum). */
function installFakeRender(): void {
  let outputs: Array<{ path: string; busKeys?: string[]; trackKeys?: string[]; preBus?: boolean }> = [];
  const start = fake.arrangementRenderStart.bind(fake);
  jest.spyOn(fake, 'arrangementRenderStart').mockImplementation(async (params) => {
    if (pendingStarts > 0) {
      pendingStarts -= 1;
      fake.calls.push({ method: 'arrangement.renderStart', params: { pending: true } });
      return { ok: false, errorCode: 'SAMPLES_PENDING', error: PENDING_WORDS, details: { retryable: true } };
    }
    outputs = (params as { outputs: typeof outputs }).outputs;
    return start(params);
  });
  fake.onOutputWritten = (outputPath): void => {
    expect(path.resolve(outputPath).startsWith(path.resolve(dir) + path.sep)).toBe(true);
    const frames = Math.round((fake.lengthFrames() * renderRate) / 48_000);
    const at = outputs.findIndex((o) => o.path === outputPath);
    const o = outputs[at];
    const buf = new Float32Array(frames * 2);
    const sumOf = o.busKeys || o.trackKeys ? [at] : outputs.map((x, i) => (x.busKeys || x.trackKeys) && !x.preBus ? i : -1).filter((i) => i >= 0);
    if (outputs.length === 1) sumOf.push(0); // the mix alone, without its stems
    for (const i of sumOf) for (let f = 0; f < frames; f++) for (let c = 0; c < 2; c++) buf[f * 2 + c] += stemSignal(i, f, c, 0.15);
    writeFloatWavSync(outputPath, buf, 2, renderRate);
  };
}

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  installFakeCore(new FakeCore());
  // a fast tempo keeps the renders short (3 s): the fake render and the package follow the document's tempo
  (activeCoreDocument()?.doc.project as { tempo: number }).tempo = 960;
  _setCoreArrangementListingForTests(() => [arrangementListing(ARR)]);
  _setCoreArrangementClientForTests(everySceneOnce);
  fake = new FakeCoreTransport(() => activeCoreDocument()?.doc ?? null);
  fake.arrangements.add(ARR);
  _setCoreTransportEngineForTests(fake);
  // the fake transport plans every scene once, in scene order: so does the package's timeline
  _setCoreStempackSourceForTests({
    timeline: async (t) => ({
      ok: true,
      data: {
        title: 'Test Song',
        bpm: t.doc.project.tempo,
        pickupBars: 0,
        sections: coreScenes(t.doc.project).map(({ scene }, i) => ({ instanceId: `${ARR}:i${i + 1}`, label: scene.name, lengthBars: scene.lengthBars, meter: scene.meter, sceneId: scene.id })),
      },
    }),
  });
  resampledTo = [];
  mastering = {
    tool: async () => ({ command: '/fake/sas-audio-tool' }),
    master: async () => {
      throw new Error('no master in these tests');
    },
    // a fake `convert`: nearest-frame to exactly round(N × to / from) frames (the real one is SINC_BEST)
    resample: async (_tool, input, output, rate) => {
      resampledTo.push(rate);
      const { WavReader } = await import('../arranger/wav-stream');
      const r = new WavReader(input);
      const n = Math.round((r.info.frames * rate) / r.info.sampleRate);
      const x = r.read(0, r.info.frames);
      const from = r.info.sampleRate;
      r.close();
      const out = new Float32Array(n * 2);
      for (let f = 0; f < n; f++) {
        const s = Math.min(r.info.frames - 1, Math.round((f * from) / rate));
        out[f * 2] = x[s * 2];
        out[f * 2 + 1] = x[s * 2 + 1];
      }
      writeFloatWavSync(output, out, 2, rate);
    },
  };
  _setCoreExportMasteringForTests(mastering);
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 's877-export-'));
  renderRate = 48_000;
  pendingStarts = 0;
  installFakeRender();
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  _setCoreStempackSourceForTests(null);
  _setCoreExportMasteringForTests(null);
  _setCoreExportTimingForTests(null);
  _setCoreTransportEngineForTests(null);
  _setCoreArrangementListingForTests(null);
  _setCoreArrangementClientForTests(null);
  uninstallFakeCore();
  jest.restoreAllMocks();
});

describe('arrangement_export writes a stem package on the core (S-877)', () => {
  it('outputs ["stempack"]: renders the mix + panel stems, packages them, and keeps only the package', async () => {
    const r = await H.arrangement_export({ path: dir, name: 'Song', outputs: ['stempack'] });
    expect(r.success).toBe(true);
    const j = await job((r.changes as { jobId?: string }).jobId);
    expect(j.error).toBeUndefined();
    expect(j.status).toBe('completed');
    const start = fake.calls.find((c) => c.method === 'arrangement.renderStart');
    const outputs = (start?.params.outputs ?? []) as Array<{ path: string; busKeys?: string[]; trackKeys?: string[]; preBus?: boolean }>;
    expect(outputs[0].path).toMatch(/Song Mix\.wav$/);
    expect(outputs.slice(1).every((o) => !o.preBus && (o.busKeys?.length ?? 0) + (o.trackKeys?.length ?? 0) === 1)).toBe(true);

    const ch = changesOf(j);
    const pack = ch.stempack as { folder: string; manifestPath: string; frames: number; tailFrames: number; resampled: boolean; nullTest: { pass: boolean }; stems: Array<{ id: string; role: string }> };
    expect(pack).toMatchObject({ schema: 'stempack/0', formatVersion: '0.1.0', sampleRate: 48000, sourceSampleRate: 48000, resampled: false, nullTest: { pass: true }, sections: 3 });
    // the renders the package was made from were not asked for as files: only the package folder is left, and
    // (S-877 F6) the export reports the package's own files: the manifest, every stem, the fallback mix
    const files = ch.files as Array<{ kind: string; label: string; path: string; bitDepth: number | null; sampleRate: number | null }>;
    expect(files[0]).toMatchObject({ kind: 'stempack-manifest', path: pack.manifestPath, bitDepth: null, sampleRate: null });
    expect(files.filter((f) => f.kind === 'stempack-stem').length).toBe(pack.stems.length);
    expect(files.filter((f) => f.kind === 'stempack-mix')).toEqual([expect.objectContaining({ path: path.join(pack.folder, 'fallback', 'mix.flac'), bitDepth: 24, sampleRate: 48000 })]);
    for (const f of files) expect(fs.existsSync(f.path)).toBe(true);
    expect(files.map((f) => path.relative(pack.folder, f.path).split(path.sep).join('/')).sort()).toEqual(['manifest.json', ...(JSON.parse(fs.readFileSync(pack.manifestPath, 'utf8')) as StempackManifest).files.map((f) => f.path)].sort());
    const folder = String(ch.folder);
    expect(fs.readdirSync(folder)).toEqual(['Song stempack']);
    expect(pack.folder).toBe(path.join(folder, 'Song stempack'));

    const m = JSON.parse(fs.readFileSync(pack.manifestPath, 'utf8')) as StempackManifest;
    const validate = stempackSchemaValidator();
    expect(validate(m) ? [] : validate.errors).toEqual([]);
    expect(stempackCrossMemberErrors(m)).toEqual([]);
    expect(m.title).toBe('Test Song');
    expect(m.rights).toBeUndefined(); // the project has no author
    expect(m.extensions).toEqual({ sas: expect.objectContaining({ projectId: expect.any(String), arrangementId: ARR, exporter: 'sas-app/stempack-export 1' }) });
    // tempo 960, Verse 4 bars 4/4, Chorus 8 bars 3/4, Verse to Chorus 2 bars 4/4
    expect(m.timeline).toEqual({
      sampleRate: 48000,
      tempo: [{ atBar: 1, bpm: 960 }],
      meters: [{ atBar: 1, num: 4, den: 4 }, { atBar: 5, num: 3, den: 4 }, { atBar: 13, num: 4, den: 4 }],
      pickupBars: 0,
      tailFrames: 0,
    });
    expect(m.sections.map((s) => [s.id, s.bars, s.frames])).toEqual([['verse', 4, 48000], ['chorus', 8, 72000], ['verse-to-chorus', 2, 24000]]);
    expect(m.sections.reduce((n, s) => n + s.frames, 0)).toBe(fake.lengthFrames());
    // one stem per bus + one per unbussed layer, each with its role: the drums layer is the bus's
    expect(m.stems.length).toBe(outputs.length - 1);
    const roles = Object.fromEntries(m.stems.map((s) => [s.label, s.role]));
    expect(Object.entries(roles).find(([label]) => /^Bass/.test(label))?.[1]).toBe('bass');
    expect(Object.entries(roles).find(([label]) => /^Pad|Chorus/.test(label))?.[1]).toBe('harmony');
    const bus = m.stems.find((s) => (s.extensions?.sas as { busKey?: string } | undefined)?.busKey !== undefined);
    expect(bus).toMatchObject({ role: 'drums', extensions: { sas: { layers: [{ role: 'drums' }] } } });

    // face value: Σ decoded stems at their gains = the decoded fallback mix, within the export's null tolerance
    const mix = decodeFlac(path.join(pack.folder, m.fallback.mixes[0].file));
    expect(mix.totalFrames).toBe(pack.frames);
    const sum = [new Float64Array(pack.frames), new Float64Array(pack.frames)];
    for (const s of m.stems) {
      const d = decodeFlac(path.join(pack.folder, s.source.file));
      expect([d.sampleRate, d.totalFrames, d.md5Ok]).toEqual([48000, pack.frames, true]);
      const g = 10 ** (s.gainDb / 20);
      for (let c = 0; c < 2; c++) for (let f = 0; f < pack.frames; f++) sum[c][f] += (d.samples[c][f] / 2 ** 23) * g;
    }
    let peak = 0;
    for (let c = 0; c < 2; c++) for (let f = 0; f < pack.frames; f++) peak = Math.max(peak, Math.abs(sum[c][f] - mix.samples[c][f] / 2 ** 23));
    expect(20 * Math.log10(peak || 1e-12)).toBeLessThan(-60);

    const cli = stempackCli();
    if (cli) expect(runStempackValidate(cli, pack.folder)).toEqual({ ok: true, out: expect.stringMatching(/: valid \(0 warnings\)/) });
  });

  it('with the mix and stems asked for too, their WAVs stay beside the package; a 44.1 kHz render is resampled to 48 kHz', async () => {
    renderRate = 44_100;
    const r = await H.arrangement_export({ path: dir, name: 'Both', outputs: ['mix'], stems: true, stempack: true });
    const j = await job((r.changes as { jobId?: string }).jobId);
    expect(j.error).toBeUndefined();
    const ch = changesOf(j);
    const files = ch.files as Array<{ kind: string; path: string }>;
    expect(files.filter((f) => f.kind === 'mix').length).toBe(1);
    expect(files.filter((f) => f.kind === 'stem').length).toBeGreaterThan(1);
    for (const f of files) expect(fs.existsSync(f.path)).toBe(true);
    const pack = ch.stempack as { manifestPath: string; resampled: boolean; sourceSampleRate: number };
    expect(pack).toMatchObject({ resampled: true, sourceSampleRate: 44100 });
    expect(resampledTo.every((x) => x === 48000)).toBe(true);
    // every WAV (the mix + the panel stems) is resampled once; the package's files are listed beside them
    expect(resampledTo.length).toBe(files.filter((f) => !f.kind.startsWith('stempack-')).length);
    expect(files.filter((f) => f.kind.startsWith('stempack-')).length).toBe(files.filter((f) => !f.kind.startsWith('stempack-')).length + 1);
    const m = JSON.parse(fs.readFileSync(pack.manifestPath, 'utf8')) as StempackManifest;
    expect(stempackCrossMemberErrors(m)).toEqual([]);
    expect(new Set([...m.stems.map((s) => s.source.frames), m.fallback.mixes[0].frames]).size).toBe(1);
  });

  it('a timeline the format cannot carry fails before anything renders; a failed package leaves no folder', async () => {
    _setCoreStempackSourceForTests({ timeline: async () => ({ ok: true, data: { title: 'x', bpm: 120, pickupBars: 0, sections: [] } }) });
    const r = await H.arrangement_export({ path: dir, outputs: ['stempack'] });
    const j = await job((r.changes as { jobId?: string }).jobId);
    expect(j.status).toBe('failed');
    expect(j.error).toMatch(/^STEMPACK_FAILED: STEMPACK_EMPTY/);
    expect(fake.methods()).not.toContain('arrangement.renderStart');
    expect(fs.readdirSync(dir)).toEqual([]);

    // the render at 44.1 kHz with no audio tool to resample: the export fails and removes its folder
    renderRate = 44_100;
    _setCoreStempackSourceForTests(null);
    _setCoreStempackSourceForTests({
      timeline: async (t) => ({ ok: true, data: { title: 'x', bpm: t.doc.project.tempo, pickupBars: 0, sections: [{ instanceId: 'i', label: 'A', lengthBars: 4, meter: { num: 4, den: 4 } }] } }),
    });
    _setCoreExportMasteringForTests({ tool: async () => null });
    const r2 = await H.arrangement_export({ path: dir, outputs: ['stempack'] });
    const j2 = await job((r2.changes as { jobId?: string }).jobId);
    expect(j2.status).toBe('failed');
    expect(j2.error).toMatch(/^STEMPACK_FAILED: .*AUDIO_TOOL_MISSING/);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('the tool definition takes stempack (outputs and the flag)', async () => {
    const props = arrangement_export.inputSchema.properties as Record<string, { items?: { enum?: string[] } }>;
    expect(props.outputs.items?.enum).toContain('stempack');
    expect(props.stempack).toBeDefined();
    const { parseExportParams } = await import('../../tools/arrangement-export-tools');
    expect(parseExportParams({ outputs: ['stempack'] }, dir)).toMatchObject({ ok: true });
  });
});

describe('arrangement_export writes the song for the player', () => {
  /** A stand-in for the audio tool: half as loud, and it says what was asked. */
  const master = (asked: unknown[]) => async (_tool: unknown, args: MasterArgs): Promise<never> => {
    asked.push([args.targetLufs, args.ceilingDbtp, args.bitDepth]);
    const reader = new WavReader(args.input);
    const sound = reader.read(0, reader.info.frames);
    reader.close();
    writeFloatWavSync(args.output, sound.map((v) => v / 2), 2, reader.info.sampleRate);
    return undefined as never;
  };
  const made = async (params: Record<string, unknown>) => job(((await H.arrangement_export({ path: dir, name: 'Song', outputs: ['sasplay'], ...params })).changes as { jobId?: string }).jobId);

  it.each([48_000, 44_100])('one file, of the mix at the streaming loudness, a scene for each section; rendered at %i Hz', async (rate) => {
    setSceneLevel();
    renderRate = rate;
    const asked: unknown[] = [];
    _setCoreExportMasteringForTests({ ...mastering, master: master(asked) });
    const j = await made({});
    expect(j.error).toBeUndefined();
    const { folder, files, sasplay } = changesOf(j) as { folder: string; files: unknown[]; sasplay: { path: string; scenes: number; frames: number; bytes: number } };
    expect(asked).toEqual([[-14, -1, 32]]);
    expect(resampledTo).toEqual(rate === 48_000 ? [] : [48_000]);
    expect(fs.readdirSync(folder)).toEqual(['Song.sasplay']);
    expect(files).toEqual([{ kind: 'sasplay', label: 'Playable song', path: sasplay.path, bitDepth: 16, sampleRate: 48_000, peakDbfs: null }]);
    // Verse 1 s, Chorus 1.5 s, the way back 0.5 s
    expect(sasplay).toMatchObject({ scenes: 3, frames: 144_000, bytes: fs.statSync(sasplay.path).size });
    const song = readSong(fs.readFileSync(sasplay.path));
    expect(spoiled(song)).toEqual([]);
    const { scenes, arrangement } = song.manifest.song;
    expect(arrangement.map(({ scene }) => scenes[scene].displayName)).toEqual(['Verse', 'Chorus', 'Verse to Chorus']);
    if (rate !== 48_000) return;
    // The second scene is the mix from where the second section starts, at half the level.
    const flac = path.join(dir, 'chorus.flac');
    fs.writeFileSync(flac, song.files.get(song.manifest.assets[scenes[arrangement[1].scene].asset].path)!);
    const heard = decodeFlac(flac).samples;
    const at = [5000, 20_000, 60_000];
    for (const side of [0, 1]) expect(at.map((frame) => heard[side][frame])).toEqual(at.map((frame) => Math.round(stemSignal(0, 48_000 + frame, side, 0.15) * 16_384) + 0));
  });

  it('a song the player can not take is refused in the words of the Web, before anything renders', async () => {
    const sections = (count: number, lengthBars: number): void => _setCoreStempackSourceForTests({ timeline: async () => ({ ok: true, data: { title: 'x', bpm: 120, pickupBars: 0,
      sections: Array.from({ length: count }, (_, i) => ({ instanceId: `i${i}`, label: `S${i}`, lengthBars, meter: { num: 4, den: 4 } })) } }) });
    sections(0, 4);
    expect((await made({})).error).toBe('SASPLAY_FAILED: Add a section to publish the arrangement. Nothing was exported.');
    sections(15, 128);
    expect((await made({})).error).toBe('SASPLAY_FAILED: This song is too long to publish. Nothing was exported.');
    expect(fake.methods()).not.toContain('arrangement.renderStart');
    expect(fs.readdirSync(dir)).toEqual([]);
    _setCoreExportMasteringForTests({ tool: async () => null });
    expect(await H.arrangement_export({ path: dir, outputs: ['sasplay'] })).toMatchObject({ success: false, error: 'AUDIO_TOOL_MISSING', message: expect.stringContaining('without the playable song') });
  });

  // A virus scanner reads the new mix, and has it open for good or for a moment. Only Windows then refuses to delete it.
  (process.platform === 'win32' ? it : it.skip).each(['for good', 'for a moment'])('a mix that another program has open %s: the song is exported all the same', async (how) => {
    setSceneLevel();
    let held: Awaited<ReturnType<typeof heldByAnotherProgram>> | null = null;
    const plain = master([]);
    _setCoreExportMasteringForTests({ ...mastering, master: async (tool, args) => {
      held = await heldByAnotherProgram(args.input);
      if (how === 'for a moment') setTimeout(() => void held?.letGo(), 700);
      return plain(tool, args);
    } });
    try {
      const j = await made({});
      expect(j.error).toBeUndefined();
      const { folder, files, warnings } = changesOf(j) as { folder: string; files: Array<{ kind: string; path: string }>; warnings: string[] };
      expect(files.map((f) => f.kind)).toEqual(['sasplay']);
      expect(spoiled(readSong(fs.readFileSync(files[0].path)))).toEqual([]);
      const said = "Another program has Song Mix.wav open, so it is still in the export's folder. The song does not need it: you can delete it.";
      expect(warnings.filter((w) => /Another program/.test(w))).toEqual(how === 'for good' ? [said] : []);
      expect(fs.readdirSync(folder).sort()).toEqual(how === 'for good' ? ['Song Mix.wav', 'Song.sasplay'] : ['Song.sasplay']);
    } finally {
      await (held as { letGo: () => Promise<void> } | null)?.letGo();
    }
  });

  it('beside the mix, which stays; and nothing stays when it fails', async () => {
    _setCoreExportMasteringForTests({ ...mastering, master: master([]) });
    const both = changesOf(await made({ outputs: ['mix', 'sasplay'] }));
    expect(fs.readdirSync(String(both.folder)).sort()).toEqual(['Song Mix.wav', 'Song.sasplay']);
    fs.rmSync(String(both.folder), { recursive: true });
    _setCoreExportMasteringForTests({ ...mastering, master: async () => { throw Error('There is nothing to master: the song is silent.'); } });
    expect((await made({})).error).toBe('SASPLAY_FAILED: There is nothing to master: the song is silent. Nothing was exported.');
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});

/** S-877 F6: every progress report of the export job (percent + words), in order. */
function recordProgress(): Array<{ pct: number; msg: string }> {
  const jm = JobManager.getInstance();
  const real = jm.updateProgress.bind(jm);
  const seen: Array<{ pct: number; msg: string }> = [];
  jest.spyOn(jm, 'updateProgress').mockImplementation((jobId: string, pct: number, msg?: string) => {
    real(jobId, pct, msg);
    seen.push({ pct, msg: msg ?? '' });
  });
  return seen;
}

describe('S-877 F1: the export waits out stems that are still loading (SAMPLES_PENDING)', () => {
  it('renderStart answers SAMPLES_PENDING twice, then starts: one export, no failure', async () => {
    _setCoreExportTimingForTests({ pollMs: 5 });
    pendingStarts = 2;
    const seen = recordProgress();
    const r = await H.arrangement_export({ path: dir, name: 'Wait', outputs: ['stempack'] });
    const j = await job((r.changes as { jobId?: string }).jobId);
    expect(j.error).toBeUndefined();
    expect(j.status).toBe('completed');
    expect(fake.calls.filter((c) => c.method === 'arrangement.renderStart').length).toBe(3);
    expect(fake.calls.filter((c) => c.method === 'arrangement.renderStart' && (c.params as { pending?: boolean }).pending).length).toBe(2);
    expect(fs.readdirSync(dir)).toHaveLength(1); // one export folder
    expect(seen.some((p) => /Waiting for the arrangement's stems to load/.test(p.msg))).toBe(true);
  });

  it('stems that never finish loading: refused after the bound, in the core\'s words, and nothing is left', async () => {
    _setCoreExportTimingForTests({ pollMs: 5, pendingWaitMs: 120 });
    pendingStarts = Number.POSITIVE_INFINITY;
    const t0 = Date.now();
    const r = await H.arrangement_export({ path: dir, outputs: ['stempack'] });
    const j = await job((r.changes as { jobId?: string }).jobId);
    expect(j.status).toBe('failed');
    expect(j.error).toBe(PENDING_WORDS);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(100);
    // it waited (polled) rather than failing on the first answer
    expect(fake.calls.filter((c) => c.method === 'arrangement.renderStart').length).toBeGreaterThan(3);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('a cancel during the wait ends the export at once and leaves nothing; the reply names the phase', async () => {
    _setCoreExportTimingForTests({ pollMs: 5, pendingWaitMs: 60_000 });
    pendingStarts = Number.POSITIVE_INFINITY;
    const r = await H.arrangement_export({ path: dir, outputs: ['stempack'] });
    const id = (r.changes as { jobId?: string }).jobId;
    const until = Date.now() + 10_000;
    while (fake.calls.filter((c) => c.method === 'arrangement.renderStart').length < 3) {
      if (Date.now() > until) throw new Error('the export never started waiting');
      await new Promise((res) => setTimeout(res, 5));
    }
    const c = await H.arrangement_export_cancel({}); // the wait alone would take a minute
    expect(c).toMatchObject({ success: true, changes: { cancelled: true, phase: 'loading' } });
    expect(c.message).toMatch(/^Cancelling the export \(loading\): .*no render had started/);
    const j = await job(id);
    expect(j.status).toBe('failed');
    expect(j.error).toMatch(/^CANCELLED: the export was cancelled; nothing was exported/);
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(fake.methods()).not.toContain('arrangement.renderStatus'); // no render job was ever started
  }, 30_000);
});

describe('S-877 F6: the package phase reports itself', () => {
  it('progress spreads the package over 62-99 and moves per stem; a cancel in the package names its phase', async () => {
    const seen = recordProgress();
    const r = await H.arrangement_export({ path: dir, name: 'Prog', outputs: ['stempack'] });
    const j = await job((r.changes as { jobId?: string }).jobId);
    expect(j.status).toBe('completed');
    const render = seen.filter((p) => p.msg === 'Rendering' || /^Rendering \d+ file/.test(p.msg));
    expect(Math.max(...render.map((p) => p.pct))).toBeLessThanOrEqual(60);
    const encodes = seen.filter((p) => /^Encoding /.test(p.msg));
    const stems = ((changesOf(j).stempack as { stems: unknown[] }).stems).length;
    expect(encodes.length).toBe(stems + 1); // one per stem + the mix
    const pcts = encodes.map((p) => p.pct);
    for (let i = 1; i < pcts.length; i++) expect(pcts[i]).toBeGreaterThan(pcts[i - 1]); // moves per stem
    expect(pcts[0]).toBeGreaterThanOrEqual(62);
    expect(pcts[pcts.length - 1]).toBeLessThanOrEqual(99);
    expect(seen[seen.length - 1]).toMatchObject({ pct: 100, msg: `Exported ${(changesOf(j).files as unknown[]).length} file(s)` });
    expect((changesOf(j).files as unknown[]).length).toBe(stems + 2);
  });

  it('the cancel reply names encode while a stem encodes, and package while the package is checked', async () => {
    for (const [when, phase] of [[/^Encoding /, 'encode'], [/^Checking that the stems sum/, 'package']] as const) {
      let reply: Promise<Awaited<ReturnType<typeof H.arrangement_export_cancel>>> | null = null;
      const jm = JobManager.getInstance();
      const real = jm.updateProgress.bind(jm);
      const spy = jest.spyOn(jm, 'updateProgress').mockImplementation((jobId: string, pct: number, msg?: string) => {
        real(jobId, pct, msg);
        if (reply === null && msg && when.test(msg)) reply = H.arrangement_export_cancel({});
      });
      const r = await H.arrangement_export({ path: dir, outputs: ['stempack'] });
      const j = await job((r.changes as { jobId?: string }).jobId);
      spy.mockRestore();
      expect(reply).not.toBeNull();
      const c = await (reply as unknown as Promise<Awaited<ReturnType<typeof H.arrangement_export_cancel>>>);
      expect(c).toMatchObject({ success: true, changes: { cancelled: true, phase } });
      expect(c.message).toContain(`(${phase})`);
      expect(c.message).not.toMatch(/layer stem or the render/);
      expect(j.error).toMatch(/^CANCELLED/);
      expect(fs.readdirSync(dir)).toEqual([]);
    }
  });
});

describe('S-877 F5: stem labels are unique within a package', () => {
  it('two scene buses of one panel are labelled with their scene; their ids stay as minted', async () => {
    // give the Chorus layer the Verse's bus panel: two buses of one panel in two scenes (both labelled by the panel)
    const scenes = coreScenes(activeCoreDocument()!.doc.project).map(({ scene }) => scene);
    const bussed = scenes.flatMap((sc) => sc.tracks.filter((t) => t.busId !== null).map((t) => ({ sc, t })))[0];
    expect(bussed).toBeDefined();
    const other = scenes.find((sc) => sc.id !== bussed.sc.id && sc.tracks.some((t) => t.busId === null))!;
    (other.tracks.find((t) => t.busId === null) as { busId: string | null }).busId = bussed.t.busId;
    const r = await H.arrangement_export({ path: dir, name: 'Dup', outputs: ['stempack'] });
    const j = await job((r.changes as { jobId?: string }).jobId);
    expect(j.error).toBeUndefined();
    const m = JSON.parse(fs.readFileSync((changesOf(j).stempack as { manifestPath: string }).manifestPath, 'utf8')) as StempackManifest;
    const labels = m.stems.map((s) => s.label);
    expect(new Set(labels).size).toBe(labels.length);
    const busStems = m.stems.filter((s) => (s.extensions?.sas as { busKey?: string } | undefined)?.busKey !== undefined);
    expect(busStems).toHaveLength(2);
    const panel = (busStems[0]?.label ?? '').replace(/ \(.*\)$/, '');
    expect(busStems.map((s) => s.label)).toEqual([`${panel} (${bussed.sc.name})`, `${panel} (${other.name})`]);
    const base = busStems[0].id;
    expect(busStems.map((s) => s.id)).toEqual([base, `${base}-2`]);
    expect(validateIds(m)).toEqual([]);
    expect(stempackCrossMemberErrors(m)).toEqual([]);
  });
});

function validateIds(m: StempackManifest): string[] {
  const ids = m.stems.map((s) => s.id);
  return ids.filter((id, i) => ids.indexOf(id) !== i);
}
