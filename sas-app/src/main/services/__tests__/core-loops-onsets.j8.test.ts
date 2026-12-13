/**
 * @jest-environment node
 *
 * J8 of the P5-P8 survey (S-871, app Rust-only cutover). Steve, verbatim (D-684): port everything left to the core; (D-499): "Signals & Sorcery must be able to
 * operate 100% headless for 100% of functionality".
 *
 * Two panel host methods on a project of the engine core (routed in plugin-host-core-classification.ts):
 *   - `renderSampleEffect` (the loops panel's audio transitions): the same audio-tool render, kept in a scratch scope
 *     (`core-fit:<uuid>`, never a library row or a file in <userData>/samples); createSampleTrack places it (the core
 *     imports the file into the package) and drops the scratch;
 *   - `readTrackOnsets` (S-411): the same measurement over the core's bounce of the track, from the document (never the
 *     music DB), cached by the track's content, never stopping playback.
 * The legacy engine and the music DB are never touched (D-452, D-488).
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called on a core project');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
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

import { PluginError } from '../../../shared/types/plugin-sdk.types';
import type { DbSample } from '../../../shared/types/sample-library.types';
import type { OnsetResult } from '../audio-feature-service';
import { CORE_HOST_HANDLERS, type CoreHostCall } from '../core-host-methods';
import { _resetCoreHostingForTests, _setCoreHostingEngineForTests } from '../core-plugin-hosting';
import { _coreFitsForTests, _resetCoreFitsForTests, _setCoreSampleLibraryForTests } from '../core-sample-tracks';
import { _setCoreOnsetDepsForTests } from '../core-track-onsets';
import { activeCoreDocument } from '../core-document-runtime';
import { TICKS_PER_QUARTER, findCoreScene } from '../core-document';
import { classifyHostMethodForCore } from '../plugin-host-core-classification';
import { installFakeCore, uninstallFakeCore } from './fixtures/core-s4-fake-core';
import { FakeSampleCore } from './fixtures/core-sample-fake';
import { IDS, PROJECT_REF_ID } from './fixtures/core-s3-transcripts';
import { wrapFramesFor } from '../track-onsets/onset-audio';
import { makeDrumLoopBars, writePcm16Wav } from '../track-onsets/__tests__/drum-loop-fixture';

const LOOPS = '@signalsandsorcery/loops';
const BPM = 120;
const SR = 44100;
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-j8-'));
afterAll(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

let fake: FakeSampleCore;
const call = (pluginId: string = LOOPS): CoreHostCall => ({ pluginId, activeSceneId: IDS.verse, projectRef: PROJECT_REF_ID });
const handler = (name: string): ((c: CoreHostCall, a: readonly unknown[]) => Promise<unknown>) => {
  const h = CORE_HOST_HANDLERS[name];
  if (!h) throw new Error(`no core handler ${name}`);
  return h;
};

function libSample(id: string, filename: string): DbSample {
  const filePath = path.join(tmpRoot, filename);
  if (!fs.existsSync(filePath)) fs.writeFileSync(filePath, 'RIFF-loop');
  return { id, filename, storageFilename: null, filePath, originalPath: null, fileSizeBytes: 9, durationSeconds: 8, durationBars: 4, bpm: BPM, keyTonic: 'A', keyMode: 'minor', chords: null, barsPerChord: null, timeSignature: { numerator: 4, denominator: 4 }, category: 'drums', tags: ['break'], md5Hash: id, createdAt: '', updatedAt: '' };
}

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  mockEffects.length = 0;
  fake = new FakeSampleCore();
  installFakeCore(fake);
  _setCoreHostingEngineForTests(async () => fake);
  _resetCoreHostingForTests();
  _setCoreSampleLibraryForTests({ getSampleById: (id) => (id === 'lib-1' ? libSample(id, 'break.wav') : null), getSampleByFilePath: () => null });
});

afterEach(async () => {
  await _resetCoreFitsForTests();
  _setCoreSampleLibraryForTests(null);
  _setCoreOnsetDepsForTests(null);
  _setCoreHostingEngineForTests(null);
  uninstallFakeCore();
  jest.restoreAllMocks();
});

describe('J8: the ledger', () => {
  it('renderSampleEffect and readTrackOnsets are routed on core; timeStretchSample stays retired (D-686)', () => {
    expect(classifyHostMethodForCore('renderSampleEffect')).toEqual({ core: 'route' });
    expect(classifyHostMethodForCore('readTrackOnsets')).toEqual({ core: 'route' });
    expect(classifyHostMethodForCore('timeStretchSample').core).not.toBe('unsupported');
  });
});

describe('J8: renderSampleEffect on core', () => {
  it('renders the library loop into a scratch copy (no library row) that createSampleTrack places and drops', async () => {
    const info = (await handler('renderSampleEffect')(call(), ['lib-1', { effect: 'tape-stop', bars: 4, bpm: BPM, tapeDirection: 'stop' }])) as { id: string; filename: string; bpm: number; filePath: string };
    expect(info.id.startsWith('core-fit:')).toBe(true);
    expect(info).toMatchObject({ filename: 'break_tape-stop.wav', bpm: BPM });
    expect(mockEffects).toHaveLength(1);
    expect(mockEffects[0]).toMatchObject({ input: path.join(tmpRoot, 'break.wav'), spec: { effect: 'tape-stop', bars: 4, bpm: BPM } });
    const kept = _coreFitsForTests().get(info.id);
    expect(kept?.sourceId).toBe('lib-1');
    expect(kept && fs.existsSync(kept.filePath)).toBe(true);
    expect(kept?.dir.startsWith(path.join(os.tmpdir(), 'sas-core-fx-'))).toBe(true);
    // the render itself is gone (keepInScratch copied it beside)
    expect(fs.existsSync(mockEffects[0]!.out)).toBe(false);

    const handle = (await handler('createSampleTrack')(call(), [info.id])) as { id: string };
    const scene = findCoreScene(activeCoreDocument()!.doc.project, IDS.verse)!.scene;
    const t = scene.tracks.find((x) => x.id === handle.id)!;
    expect(t.meta).toMatchObject({ 'app.owner': LOOPS, 'app.sample': { sampleId: 'lib-1', filename: 'break_tape-stop.wav', fit: { bars: 4, bpm: BPM } } });
    expect(fake.adds).toHaveLength(1);
    expect(_coreFitsForTests().has(info.id)).toBe(false);
    expect(fs.existsSync(kept!.dir)).toBe(false);
  });

  it('a scratch copy can be rendered again (its source stays the library loop)', async () => {
    const first = (await handler('renderSampleEffect')(call(), ['lib-1', { effect: 'stutter', bars: 4, bpm: BPM }])) as { id: string };
    const second = (await handler('renderSampleEffect')(call(), [first.id, { effect: 'filter', bars: 4, bpm: BPM, filterType: 'highpass', startHz: 20, endHz: 2400 }])) as { id: string };
    expect(_coreFitsForTests().get(second.id)?.sourceId).toBe('lib-1');
    expect(mockEffects[1]!.input).toBe(_coreFitsForTests().get(first.id)!.filePath);
  });

  it('refuses an unknown sample, a bad effect or spec', async () => {
    await expect(handler('renderSampleEffect')(call(), ['nope', { effect: 'stutter', bars: 4, bpm: BPM }])).rejects.toMatchObject({ code: 'FILE_NOT_FOUND' });
    await expect(handler('renderSampleEffect')(call(), ['lib-1', { effect: 'reverse', bars: 4, bpm: BPM }])).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(handler('renderSampleEffect')(call(), ['lib-1', { effect: 'stutter', bars: 0, bpm: BPM }])).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(mockEffects).toHaveLength(0);
  });
});

describe('J8: readTrackOnsets on core', () => {
  /** The verse is 4 bars: a 16-beat drum loop at BPM, written once. */
  const loop = makeDrumLoopBars({ bpm: BPM, beats: 16, sampleRate: SR });
  const wav = path.join(tmpRoot, 'bounce.wav');
  writePcm16Wav(wav, loop.samples, SR);
  const hits = [...new Set([...loop.kicks, ...loop.snares])].sort((a, b) => a - b);
  const detectorTimes = (): number[] => {
    const pad = wrapFramesFor(loop.samples.length, SR);
    return hits.map((b) => (b * 60) / BPM + pad / SR);
  };

  function rig(over: { playing?: boolean } = {}): { bounces: string[] } {
    const bounces: string[] = [];
    _setCoreOnsetDepsForTests({
      bounce: async (trackId) => {
        bounces.push(trackId);
        return { renderedPath: wav, bpm: BPM };
      },
      detectOnsets: async (): Promise<OnsetResult> => ({ success: true, detection: { onsets: detectorTimes() } as unknown as NonNullable<OnsetResult['detection']> }),
      isPlaying: async () => over.playing === true,
      tempDir: async () => path.join(tmpRoot, 'onsets'),
    });
    return { bounces };
  }

  it('measures a MIDI track over the core bounce, from the document; an unchanged track reads from the cache', async () => {
    fake.clips.set(IDS.clipLead, [{ start: 0, dur: TICKS_PER_QUARTER, pitch: 64, vel: 100 }]);
    const r = rig();
    const read = (await handler('readTrackOnsets')(call('@signalsandsorcery/animate'), [IDS.lead])) as { onsets: Array<{ timeSec: number; beat: number }>; bpm: number; durationSec: number };
    expect(read.bpm).toBe(BPM);
    expect(read.durationSec).toBeCloseTo((4 * 4 * 60) / BPM, 6);
    expect(read.onsets.map((o) => Math.round(o.beat * 4) / 4)).toEqual(hits);
    expect(r.bounces).toEqual([IDS.lead]);
    await handler('readTrackOnsets')(call('@signalsandsorcery/animate'), [IDS.lead, { maxCount: 2 }]);
    expect(r.bounces).toEqual([IDS.lead]); // cached
    // the temp copy is deleted
    expect(fs.readdirSync(path.join(tmpRoot, 'onsets'))).toEqual([]);
  });

  it('null for an unknown track or one with nothing to sound; a bad maxCount is refused', async () => {
    const r = rig();
    expect(await handler('readTrackOnsets')(call(), ['nope'])).toBeNull();
    fake.clips.set(IDS.clipLead, []);
    expect(await handler('readTrackOnsets')(call(), [IDS.lead])).toBeNull();
    expect(r.bounces).toEqual([]);
    await expect(handler('readTrackOnsets')(call(), [IDS.lead, { maxCount: 0 }])).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('never stops playback: playing is a retryable TRANSPORT_PLAYING refusal, nothing bounced', async () => {
    fake.clips.set(IDS.clipLead, [{ start: 0, dur: TICKS_PER_QUARTER, pitch: 64, vel: 100 }]);
    const r = rig({ playing: true });
    const err = await handler('readTrackOnsets')(call(), [IDS.lead]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PluginError);
    expect(err).toMatchObject({ code: 'ENGINE_ERROR', details: { retryable: true, reason: 'TRANSPORT_PLAYING' } });
    expect(r.bounces).toEqual([]);
  });
});
