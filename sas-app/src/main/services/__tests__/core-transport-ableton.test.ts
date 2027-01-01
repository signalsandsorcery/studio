/**
 * @jest-environment node
 *
 * The arrangement for Ableton Live: the writer, read by the extension's own planner
 * (sas-ableton-extension/src/plan-arrangement.ts), then `arrangement_export` with `ableton` on a made-up engine whose
 * renders write real WAV files. Live's folder is a temporary one: nothing is written to the real one.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

jest.mock('electron', () => ({
  ipcMain: { handle: (): void => undefined, on: (): void => undefined, removeHandler: (): void => undefined },
}));
let abletonRoot = '';
jest.mock('../ableton-bundle', () => {
  const actual = jest.requireActual('../ableton-bundle') as Record<string, unknown>;
  return { ...actual, abletonBundlePath: async (name: string): Promise<string> => require('path').join(abletonRoot, `${name} (Ableton)`) };
});
jest.mock('worker_threads', () => jest.requireActual<object>('../arranger/__tests__/song-files-thread-source'));
jest.mock('../core-song-lyrics', () => ({ ...jest.requireActual<object>('../core-song-lyrics'), readCoreSongLyrics: async () => ({ ok: true, data: { doc: null, sha: null } }) }));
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
import { activeCoreDocument } from '../core-document-runtime';
import { coreScenes } from '../core-document';
import { _setCoreArrangementClientForTests, _setCoreArrangementListingForTests, arrangementListing } from '../core-arrangement-doc';
import { _setCoreTransportEngineForTests } from '../core-arrangement-transport';
import { CORE_TRANSPORT_TOOL_HANDLERS, _setCoreExportMasteringForTests, _setCoreExportTimingForTests, _setCoreStempackSourceForTests } from '../../tools/core/core-transport-handlers';
import { JobManager } from '../job-manager';
import { stemSignal, writeFloatWavSync } from '../arranger/__tests__/stempack-fixtures';
import { arrangementGrid, qnPerBar, writeArrangementBundle } from '../ableton-arrangement-bundle';
import type { AbletonArrangementManifest } from '../../../shared/types/ableton-export.types';
import { planArrangementImport } from '../../../../../sas-ableton-extension/src/plan-arrangement';

jest.setTimeout(90_000);

const ARR = '77777777-7777-4777-8777-777777777777';
const H = CORE_TRANSPORT_TOOL_HANDLERS;

let fake: FakeCoreTransport;
let dir: string;
let renderRate = 48_000;

async function job(id: unknown): Promise<{ status: string; result?: unknown; error?: string }> {
  const end = Date.now() + 80_000;
  for (;;) {
    const j = JobManager.getInstance().getJob(String(id));
    if (j && (j.status === 'completed' || j.status === 'failed')) return j;
    if (Date.now() > end) throw new Error(`job ${String(id)} did not finish`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

function changesOf(j: { result?: unknown }): Record<string, unknown> {
  return ((j.result as { changes?: Record<string, unknown> }).changes ?? j.result) as Record<string, unknown>;
}

/** The fake render: every bus / unbussed-layer output gets its own signal, the mix their exact sum (a preBus output is a layer before its bus: not in the sum). */
function installFakeRender(): void {
  let outputs: Array<{ path: string; busKeys?: string[]; trackKeys?: string[]; preBus?: boolean }> = [];
  const start = fake.arrangementRenderStart.bind(fake);
  jest.spyOn(fake, 'arrangementRenderStart').mockImplementation(async (params) => {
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
  _setCoreExportMasteringForTests({
    tool: async () => ({ command: '/fake/sas-audio-tool' }),
    master: async () => {
      throw new Error('no master in these tests');
    },
  });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arrangement-export-'));
  abletonRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'arrangement-ableton-'));
  renderRate = 48_000;
  installFakeRender();
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(abletonRoot, { recursive: true, force: true });
  _setCoreStempackSourceForTests(null);
  _setCoreExportMasteringForTests(null);
  _setCoreExportTimingForTests(null);
  _setCoreTransportEngineForTests(null);
  _setCoreArrangementClientForTests(null);
  _setCoreArrangementListingForTests(null);
  uninstallFakeCore();
  jest.restoreAllMocks();
});

const readManifest = (d: string): AbletonArrangementManifest => JSON.parse(fs.readFileSync(path.join(d, 'arrangement.json'), 'utf8')) as AbletonArrangementManifest;

describe('the arrangement bundle writer', () => {
  it('full-length stems at 120 BPM are unwarped clips at 0, cue points per section, editable and reference muted, no fader mapping', async () => {
    const src = fs.mkdtempSync(path.join(os.tmpdir(), 'arrangement-src-'));
    const wav = (n: string): string => {
      const f = path.join(src, `${n}.wav`);
      fs.writeFileSync(f, 'RIFF');
      return f;
    };
    const out = path.join(abletonRoot, 'Song - Arrangement (Ableton)');
    const r = await writeArrangementBundle({
      outputDir: out,
      project: 'Song',
      draftId: 'local:arr@7',
      tempoBpm: 120,
      sampleRate: 48000,
      lengthSeconds: 7,
      pickupBars: 0,
      sections: [{ label: 'Verse', lengthBars: 2, meter: { num: 4, den: 4 } }, { label: 'Bridge', lengthBars: 2, meter: { num: 3, den: 4 } }],
      files: [{ path: wav('d'), label: 'Drums', kind: 'stem' }, { path: wav('k'), label: 'Kick (editable)', kind: 'editable' }, { path: wav('m'), label: 'Mix (reference)', kind: 'reference' }],
      appVersion: '6.0.1',
    });
    expect(r).toMatchObject({ outputDir: out, tracks: 3, totalQn: 14 });
    const m = readManifest(out);
    expect(m).toMatchObject({ schemaVersion: 1, kind: 'arrangement', source: 'local', sampleRate: 48000, project: 'Song', draftId: 'local:arr@7', tempoBpm: 120, totalQn: 14 });
    expect(m.contractHash).toMatch(/^[0-9a-f]{64}$/);
    const plan = planArrangementImport(m as never, (rel) => path.join(out, rel));
    expect(plan.tracks).toEqual([
      { name: 'Drums', muted: false, volumeParam: null },
      { name: 'Kick (editable)', muted: true, volumeParam: null },
      { name: 'Mix (reference)', muted: true, volumeParam: null },
    ]);
    expect(plan.clips.map((c) => [c.args.startTime, c.args.duration, c.args.isWarped])).toEqual([[0, 14, false], [0, 14, false], [0, 14, false]]);
    expect(plan.cuePoints).toEqual([{ time: 0, name: 'Verse' }, { time: 8, name: 'Bridge' }]);
    for (const c of plan.clips) expect(fs.existsSync(c.audioPath)).toBe(true);
    // the same input gives the same contract hash (not the time or the audio bytes)
    const again = await writeArrangementBundle({ outputDir: out, project: 'Song', draftId: 'local:arr@7', tempoBpm: 120, sampleRate: 48000, lengthSeconds: 0, pickupBars: 0, sections: [{ label: 'Verse', lengthBars: 2, meter: { num: 4, den: 4 } }, { label: 'Bridge', lengthBars: 2, meter: { num: 3, den: 4 } }], files: [{ path: wav('d'), label: 'Drums', kind: 'stem' }, { path: wav('k'), label: 'Kick (editable)', kind: 'editable' }, { path: wav('m'), label: 'Mix (reference)', kind: 'reference' }], appVersion: '6.0.2' });
    expect(readManifest(again.outputDir).contractHash).toBe(m.contractHash);
    expect(fs.readdirSync(abletonRoot)).toEqual(['Song - Arrangement (Ableton)']);
    fs.rmSync(src, { recursive: true, force: true });
  });

  it('the grid: a pickup gets its own cue at 0 and the first section its downbeat; quarter notes per bar follow the meter', () => {
    expect([qnPerBar({ num: 4, den: 4 }), qnPerBar({ num: 6, den: 8 }), qnPerBar({ num: 7, den: 8 })]).toEqual([4, 3, 3.5]);
    expect(arrangementGrid({ pickupBars: 1, sections: [{ label: 'Intro', lengthBars: 4, meter: { num: 4, den: 4 } }, { label: 'Verse', lengthBars: 8, meter: { num: 6, den: 8 } }] })).toEqual({
      cuePoints: [{ timeQn: 0, name: 'Pickup' }, { timeQn: 4, name: 'Intro' }, { timeQn: 16, name: 'Verse' }],
      totalQn: 40,
    });
  });

  it('what rings on after the song is in the clips, and the locators stay on the bars', async () => {
    const wav = path.join(dir, 'd.wav');
    fs.writeFileSync(wav, 'RIFF');
    const out = path.join(abletonRoot, 'ring');
    await writeArrangementBundle({ outputDir: out, project: 'P', draftId: 'd', tempoBpm: 120, sampleRate: 48000, lengthSeconds: 10, pickupBars: 0, sections: [{ label: 'A', lengthBars: 4, meter: { num: 4, den: 4 } }], files: [{ path: wav, label: 'Drums', kind: 'stem' }], appVersion: 'x' });
    const m = readManifest(out);
    expect([m.totalQn, m.clips[0].durationQn]).toEqual([16, 20]);
    expect(planArrangementImport(m as never, (rel) => rel).clips[0].args).toMatchObject({ startTime: 0, duration: 20, isWarped: false });
  });

  it('no files or no length is refused, and nothing is published', async () => {
    const out = path.join(abletonRoot, 'x');
    await expect(writeArrangementBundle({ outputDir: out, project: 'P', draftId: 'd', tempoBpm: 120, sampleRate: 48000, lengthSeconds: 0, pickupBars: 0, sections: [{ label: 'A', lengthBars: 1, meter: { num: 4, den: 4 } }], files: [], appVersion: 'x' })).rejects.toThrow(/no track to send/);
    await expect(writeArrangementBundle({ outputDir: out, project: 'P', draftId: 'd', tempoBpm: 120, sampleRate: 48000, lengthSeconds: 0, pickupBars: 0, sections: [], files: [{ path: '/nope.wav', label: 'A', kind: 'stem' }], appVersion: 'x' })).rejects.toThrow(/no length/);
    await expect(writeArrangementBundle({ outputDir: out, project: 'P', draftId: 'd', tempoBpm: 120, sampleRate: 48000, lengthSeconds: 0, pickupBars: 0, sections: [{ label: 'A', lengthBars: 1, meter: { num: 4, den: 4 } }], files: [{ path: '/nope.wav', label: 'A', kind: 'stem' }], appVersion: 'x' })).rejects.toThrow(/ENOENT/);
    expect(fs.readdirSync(abletonRoot)).toEqual([]);
  });
});

describe('arrangement_export with ableton', () => {
  it('renders the mix, panel stems and editable stems, writes the Ableton bundle, and keeps only what was asked for as files', async () => {
    const r = await H.arrangement_export({ path: dir, name: 'Song', outputs: ['mix'], ableton: true, tail: 0 });
    expect(r.success).toBe(true);
    const j = await job((r.changes as { jobId?: string }).jobId);
    expect(j.error).toBeUndefined();
    expect(j.status).toBe('completed');
    const ch = changesOf(j);
    const bundle = ch.abletonBundle as string; // the dialog shows this folder
    expect(path.dirname(bundle)).toBe(abletonRoot);
    const m = readManifest(bundle);
    const kinds = m.tracks.map((t) => t.kind);
    expect(kinds.filter((k) => k === 'reference')).toEqual(['reference']);
    expect(kinds.filter((k) => k === 'stem').length).toBeGreaterThan(0);
    expect(m.tracks.filter((t) => t.kind !== 'stem').every((t) => t.muted)).toBe(true);
    // tempo 960: Verse 4 bars 4/4 (16 qn), Chorus 8 bars 3/4 (24 qn), Verse to Chorus 2 bars 4/4 (8 qn)
    expect(m.totalQn).toBe(48);
    expect(m.cuePoints.map((c) => c.timeQn)).toEqual([0, 16, 40]);
    const plan = planArrangementImport(m as never, (rel) => path.join(bundle, rel));
    expect(plan.clips.every((c) => c.args.startTime === 0 && c.args.duration === 48 && !c.args.isWarped)).toBe(true);
    for (const c of plan.clips) expect(fs.statSync(c.audioPath).size).toBeGreaterThan(44);
    // the stems and editable stems were transient: only the mix stays in the export folder
    expect(fs.readdirSync(String(ch.folder))).toEqual(['Song - export.json', 'Song Mix.wav']);
    expect((ch.files as Array<{ kind: string }>).map((f) => f.kind)).toEqual(['mix']);
    expect(ch.notDone).toEqual([]);
  });

  it('ableton alone: no empty export folder is left, Show leads to the bundle, and it has the reference mix', async () => {
    const r = await H.arrangement_export({ path: dir, name: 'Song', outputs: ['ableton'] });
    const j = await job((r.changes as { jobId?: string }).jobId);
    expect(j.status).toBe('completed');
    const ch = changesOf(j);
    expect(ch.folder).toBe(ch.abletonBundle);
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(readManifest(ch.abletonBundle as string).tracks.some((t) => t.kind === 'reference')).toBe(true);
  });

  it('a timeline that cannot be read fails before anything renders, in ABLETON_FAILED words', async () => {
    _setCoreStempackSourceForTests({ timeline: async () => ({ ok: false, error: 'The open arrangement changed while the export ran.' }) });
    const r = await H.arrangement_export({ path: dir, name: 'Song', outputs: ['ableton'] });
    const j = await job((r.changes as { jobId?: string }).jobId);
    expect(j.status).toBe('failed');
    expect(String(j.error)).toMatch(/^ABLETON_FAILED: The open arrangement changed/);
    expect(fake.calls.some((c) => c.method === 'arrangement.renderStart')).toBe(false);
    expect(fs.readdirSync(abletonRoot)).toEqual([]);
  });

  it('a hand-off that cannot be written fails the whole export: no folder is left behind', async () => {
    fs.writeFileSync(path.join(abletonRoot, 'keep'), 'x');
    const real = abletonRoot;
    abletonRoot = path.join(real, 'keep'); // a file where the folder should be
    const r = await H.arrangement_export({ path: dir, name: 'Song', outputs: ['mix', 'ableton'] });
    const j = await job((r.changes as { jobId?: string }).jobId);
    abletonRoot = real;
    expect(j).toMatchObject({ status: 'failed', error: expect.stringMatching(/^ABLETON_FAILED: .*Nothing was exported[.]$/) });
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});
