/**
 * @jest-environment node
 *
 * S-637 (D-499): the audio-clip edit host methods on projects of the engine core (core-audio-clip-edit.ts), through the
 * S5 dispatch over the fake core's audio-clip wire (fixtures/core-clip-edit-fake.ts):
 *   - the offset IS the clip's placement: ONE audioClip.setPlacement (same clip id), a negative offset skips the head,
 *     the same offset sends nothing, an offset that skips the whole clip is refused before anything is sent;
 *   - cue points are the clip's meta `app.cuePoints` (one meta.patch); a set over the 1 KiB a meta value holds is
 *     refused in words, never cut;
 *   - the raw file is imported into the package (audio.import, never the library) and named by the track's data; the
 *     raw cue points and the trim window are the track's data; a committed trim is ONE batch onto a window of the raw
 *     blob (no file written) and the offset then moves inside that window;
 *   - replaceTrackAudio is the import then ONE batch (an audio track's clips swapped; a MIDI track converted);
 *   - the legacy engine and the music DB are never touched (D-452, D-488, D-490).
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
jest.mock('../core-first-scan', () => ({ coreFirstScanPhase: () => 'settled', coreFirstScanInFlight: () => null }));

import { CORE_HOST_HANDLERS, dispatchCoreHostMethod, type CoreHostCall } from '../core-host-methods';
import { _resetCoreHostingForTests, _setCoreHostingEngineForTests } from '../core-plugin-hosting';
import { _setCoreSampleLibraryForTests, type CoreSampleLibrary } from '../core-sample-tracks';
import { CORE_AUDIO_CLIP_HANDLERS, isOpenCorePackageAudioPath, offsetOfPlacement, placementOfOffset } from '../core-audio-clip-edit';
import { classifyHostMethodForCore } from '../plugin-host-core-classification';
import { registerCorePanelDataPort } from '../core-panel-data-port';
import { FakeClipEditCore, FakePanelDataPort } from './fixtures/core-clip-edit-fake';
import { installFakeCore, uninstallFakeCore } from './fixtures/core-s4-fake-core';
import { IDS, PACKAGE_PATH, PROJECT_REF_ID } from './fixtures/core-s3-transcripts';
import { activeCoreDocument } from '../core-document-runtime';
import { findCoreScene, findCoreTrack, type CoreTrack } from '../core-document';
import { IntentLog } from '../intent-log';
import { PluginError, type PluginCuePoints, type PluginTrackHandle } from '../../../shared/types/plugin-sdk.types';
import type { DbSample } from '../../../shared/types/sample-library.types';

const STEMS = '@signalsandsorcery/stems';
const RATE = 44_100;

let fake: FakeClipEditCore;
let port: FakePanelDataPort;
let dir: string;
let loopPath: string;
let rawPath: string;
let takePath: string;
const samples = new Map<string, DbSample>();

const lib: CoreSampleLibrary = {
  getSampleById: (id: string) => samples.get(id) ?? null,
  getSampleByFilePath: () => null,
};

function call(pluginId: string, patch: Partial<CoreHostCall> = {}): CoreHostCall {
  return { pluginId, activeSceneId: IDS.verse, projectRef: PROJECT_REF_ID, ...patch };
}

async function run(pluginId: string, method: string, args: unknown[]): Promise<unknown> {
  const p = dispatchCoreHostMethod(call(pluginId), method, args);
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

function trackOf(id: string): CoreTrack | null {
  const doc = activeCoreDocument()?.doc;
  return doc ? findCoreTrack(doc.project, id)?.track ?? null : null;
}

function cues(beats: number[], downbeat = beats[0] ?? 0): PluginCuePoints {
  return { schema: 1, sample_rate: RATE, detected_bpm: 120, downbeat_sample: downbeat, beats, detected_at: '2026-11-14T10:00:00.000Z' };
}

/** A panel's audio track holding one clip of `takePath` (1 s, at the scene's start). */
async function audioTrack(pluginId = STEMS): Promise<string> {
  const h = (await run(pluginId, 'createTrack', [{ name: 'Stem 1', loadSynth: false }])) as PluginTrackHandle;
  await run(pluginId, 'writeAudioClip', [h.id, takePath]);
  return h.id;
}

function sentSince(n: number): Array<Record<string, unknown>> {
  return fake.submits().slice(n);
}

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  IntentLog.resetForTests();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 's637-'));
  loopPath = path.join(dir, 'loop.wav');
  rawPath = path.join(dir, 'raw-lyria.wav');
  takePath = path.join(dir, 'take.wav');
  for (const p of [loopPath, rawPath, takePath]) fs.writeFileSync(p, 'RIFF');
  samples.clear();
  fake = new FakeClipEditCore();
  installFakeCore(fake);
  port = new FakePanelDataPort();
  registerCorePanelDataPort(port);
  _setCoreHostingEngineForTests(async () => fake);
  _setCoreSampleLibraryForTests(lib);
  _resetCoreHostingForTests();
});

afterEach(() => {
  uninstallFakeCore();
  registerCorePanelDataPort(null);
  _setCoreHostingEngineForTests(null);
  _setCoreSampleLibraryForTests(null);
  fs.rmSync(dir, { recursive: true, force: true });
  jest.restoreAllMocks();
});

describe('the ledger', () => {
  it('every audio-clip edit method is routed and in the S5 table', () => {
    expect(Object.keys(CORE_AUDIO_CLIP_HANDLERS).sort()).toEqual(
      ['commitTrimWindow', 'getAudioOffsetSamples', 'getCuePoints', 'getRawAudioFilePath', 'getRawCuePoints', 'getTrimWindow', 'replaceTrackAudio', 'setAudioOffsetSamples', 'setCuePoints', 'setRawAudioFilePath', 'setRawCuePoints', 'setTrimWindow'].sort()
    );
    for (const m of Object.keys(CORE_AUDIO_CLIP_HANDLERS)) {
      expect([m, classifyHostMethodForCore(m)]).toEqual([m, { core: 'route' }]);
      expect(CORE_HOST_HANDLERS[m]).toBe(CORE_AUDIO_CLIP_HANDLERS[m]);
    }
  });

  it('the placement arithmetic: a positive offset is the start, a negative one the head skipped past the base', () => {
    const w = { base: 100, end: 1100 };
    expect(placementOfOffset(50, w)).toEqual({ startFrames: 50, offsetFrames: 100, lengthFrames: 1000 });
    expect(placementOfOffset(-30, w)).toEqual({ startFrames: 0, offsetFrames: 130, lengthFrames: 970 });
    expect(placementOfOffset(-999, w)).toEqual({ startFrames: 0, offsetFrames: 1099, lengthFrames: 1 });
    expect(placementOfOffset(-1000, w)).toBeNull();
    expect(offsetOfPlacement({ startFrames: 50, offsetFrames: 100 }, 100)).toBe(50);
    expect(offsetOfPlacement({ startFrames: 0, offsetFrames: 130 }, 100)).toBe(-30);
    expect(offsetOfPlacement({ startFrames: 0, offsetFrames: 100 }, 100)).toBe(0); // never -0
  });
});

describe('the offset (audioClip.setPlacement)', () => {
  it('moves the clip in place: same id, one placement, one undo group; reads back from the placement', async () => {
    const id = await audioTrack();
    const clipId = trackOf(id)!.audioClips[0]!.id;
    expect(await run(STEMS, 'getAudioOffsetSamples', [id])).toBe(0);
    const n = fake.allGroups().length;
    await run(STEMS, 'setAudioOffsetSamples', [id, 4410]);
    expect(fake.placements).toEqual([expect.objectContaining({ clipId, startFrames: 4410, offsetFrames: 0, lengthFrames: RATE, actor: `plugin:${STEMS}` })]);
    expect(trackOf(id)!.audioClips.map((c) => [c.id, c.startFrames, c.offsetFrames, c.lengthFrames])).toEqual([[clipId, 4410, 0, RATE]]);
    expect(await run(STEMS, 'getAudioOffsetSamples', [id])).toBe(4410);
    expect(groupsSince(n).length).toBe(1);
    // a negative offset starts at 0 with the head skipped
    await run(STEMS, 'setAudioOffsetSamples', [id, -2205]);
    expect(trackOf(id)!.audioClips.map((c) => [c.id, c.startFrames, c.offsetFrames, c.lengthFrames])).toEqual([[clipId, 0, 2205, RATE - 2205]]);
    expect(await run(STEMS, 'getAudioOffsetSamples', [id])).toBe(-2205);
    // and back: the window's end never moved
    await run(STEMS, 'setAudioOffsetSamples', [id, 0]);
    expect(trackOf(id)!.audioClips.map((c) => [c.startFrames, c.offsetFrames, c.lengthFrames])).toEqual([[0, 0, RATE]]);
  });

  it('the same offset sends nothing; the legacy engine and the music DB are never reached', async () => {
    const id = await audioTrack();
    await run(STEMS, 'setAudioOffsetSamples', [id, 100]);
    const placed = fake.placements.length;
    const sent = fake.submits().length;
    await run(STEMS, 'setAudioOffsetSamples', [id, 100]);
    expect(fake.placements.length).toBe(placed);
    expect(fake.submits().length).toBe(sent);
  });

  it('refuses before anything is sent: not an integer, another panel, the whole clip skipped, no clip', async () => {
    const id = await audioTrack();
    const sent = fake.submits().length;
    expect((await refusal(STEMS, 'setAudioOffsetSamples', [id, 1.5])).code).toBe('VALIDATION_ERROR');
    expect((await refusal('sas-synth', 'setAudioOffsetSamples', [id, 10])).code).toBe('NOT_OWNED');
    const whole = await refusal(STEMS, 'setAudioOffsetSamples', [id, -RATE]);
    expect([whole.code, whole.details?.reason]).toEqual(['VALIDATION_ERROR', 'CLIP_BEFORE_ZERO']);
    const empty = (await run(STEMS, 'createTrack', [{ name: 'Empty', loadSynth: false }])) as PluginTrackHandle;
    const sentBefore = fake.submits().length;
    expect((await refusal(STEMS, 'setAudioOffsetSamples', [empty.id, 10])).details?.reason).toBe('NO_AUDIO_CLIP');
    await run(STEMS, 'setAudioOffsetSamples', [empty.id, 0]); // nothing to move: a no-op, as the stems panel's reset
    expect(fake.submits().length).toBe(sentBefore);
    expect(fake.placements).toEqual([]);
    expect(sent).toBeLessThanOrEqual(sentBefore);
  });

  it('a refused placement says the clip stays where it was', async () => {
    const id = await audioTrack();
    jest.spyOn(fake, 'coreHostingCall').mockImplementationOnce(async () => ({ ok: false, errorCode: 'ENGINE_BUSY', error: 'busy (fake)' }));
    const e = await refusal(STEMS, 'setAudioOffsetSamples', [id, 10]);
    expect(e.message).toMatch(/stays where it was/);
    expect(e.details).toEqual(expect.objectContaining({ reason: 'ENGINE_BUSY', retryable: true }));
    expect(trackOf(id)!.audioClips[0]!.startFrames).toBe(0);
  });
});

function groupsSince(n: number): Array<string | undefined> {
  return fake.allGroups().slice(n);
}

describe('cue points (the clip meta app.cuePoints)', () => {
  it('one meta.patch on the clip; read back; null removes them', async () => {
    const id = await audioTrack();
    const clipId = trackOf(id)!.audioClips[0]!.id;
    expect(await run(STEMS, 'getCuePoints', [id])).toBeNull();
    const c = cues([0, 22050, 44100 - 1]);
    const n = fake.submits().length;
    await run(STEMS, 'setCuePoints', [id, c]);
    const sent = sentSince(n);
    expect(sent.map((s) => [s.command, (s.params as Record<string, unknown>).target])).toEqual([['meta.patch', { kind: 'audioClip', id: clipId }]]);
    expect(trackOf(id)!.audioClips[0]!.meta).toEqual({ 'app.cuePoints': c });
    expect(await run(STEMS, 'getCuePoints', [id])).toEqual(c);
    await run(STEMS, 'setCuePoints', [id, null]);
    expect(trackOf(id)!.audioClips[0]!.meta).toBeUndefined();
    expect(await run(STEMS, 'getCuePoints', [id])).toBeNull();
    // clearing what is not there sends nothing
    const m = fake.submits().length;
    await run(STEMS, 'setCuePoints', [id, null]);
    expect(fake.submits().length).toBe(m);
  });

  it('refuses an invalid payload, a set over the 1 KiB a meta value holds (never cut), and a track with no clip', async () => {
    const id = await audioTrack();
    const sent = fake.submits().length;
    expect((await refusal(STEMS, 'setCuePoints', [id, { schema: 2 }])).code).toBe('VALIDATION_ERROR');
    const big = cues(Array.from({ length: 300 }, (_, i) => i * 22050));
    const e = await refusal(STEMS, 'setCuePoints', [id, big]);
    expect([e.code, e.details?.reason]).toEqual(['VALIDATION_ERROR', 'CUE_POINTS_TOO_LARGE']);
    expect(e.message).toMatch(/300 beats/);
    const empty = (await run(STEMS, 'createTrack', [{ name: 'Empty', loadSynth: false }])) as PluginTrackHandle;
    const m = fake.submits().length;
    expect((await refusal(STEMS, 'setCuePoints', [empty.id, cues([0])])).details?.reason).toBe('NO_AUDIO_CLIP');
    expect(fake.submits().length).toBe(m);
    expect(m - sent).toBeGreaterThan(0); // only the createTrack went out between
    expect(trackOf(id)!.audioClips[0]!.meta).toBeUndefined();
  });
});

describe('the raw file, its cue points, the trim window, the commit', () => {
  async function stemsTrack(): Promise<{ id: string; raw: string }> {
    const id = await audioTrack();
    fake.framesOf.set(rawPath, 10 * RATE);
    await run(STEMS, 'setRawAudioFilePath', [id, rawPath]);
    const raw = port.trackValue(STEMS, id, 'raw_audio') as { source: string };
    return { id, raw: raw.source };
  }

  it('setRawAudioFilePath imports the file (no clip, no library) and the track data names the blob', async () => {
    const { id, raw } = await stemsTrack();
    expect(fake.imports).toEqual([expect.objectContaining({ filePath: rawPath, actor: `plugin:${STEMS}` })]);
    expect(port.trackValue(STEMS, id, 'raw_audio')).toEqual({ source: raw, rate: RATE, frames: 10 * RATE, channels: 2, filename: 'raw-lyria.wav' });
    expect(trackOf(id)!.audioClips.length).toBe(1); // the import placed nothing
    expect(await run(STEMS, 'getRawAudioFilePath', [id])).toBe(path.join(PACKAGE_PATH, raw));
    expect(isOpenCorePackageAudioPath(path.join(PACKAGE_PATH, raw))).toBe(true);
    await run(STEMS, 'setRawAudioFilePath', [id, null]);
    expect(await run(STEMS, 'getRawAudioFilePath', [id])).toBeNull();
    expect((await refusal(STEMS, 'setRawAudioFilePath', [id, path.join(dir, 'nope.wav')])).code).toBe('FILE_NOT_FOUND');
    expect((await refusal(STEMS, 'setRawAudioFilePath', [id, 42])).code).toBe('VALIDATION_ERROR');
  });

  it('S-747: a database file is refused by name (INVALID_FORMAT, not retryable) and the track data is untouched', async () => {
    const { id, raw } = await stemsTrack();
    const db = path.join(dir, 'music.db.wav');
    fake.databaseFiles.add(db);
    fs.writeFileSync(db, 'SQLite format 3\u0000');
    const e = await refusal(STEMS, 'setRawAudioFilePath', [id, db]);
    expect(e.code).toBe('INVALID_FORMAT');
    expect(e.message).toContain(`That file is a database, not audio, so it was refused. (${db})`);
    expect(e.details).toEqual(expect.objectContaining({ reason: 'DATABASE_FILE_REFUSED', retryable: false }));
    expect((port.trackValue(STEMS, id, 'raw_audio') as { source: string }).source).toBe(raw);
  });

  it('raw cue points and the trim window are the track data (validated as on the legacy engine)', async () => {
    const { id } = await stemsTrack();
    const rc = cues([0, 44100, 88200]);
    await run(STEMS, 'setRawCuePoints', [id, rc]);
    await run(STEMS, 'setTrimWindow', [id, { start_sample: 44100, duration_samples: 88200 }]);
    expect(await run(STEMS, 'getRawCuePoints', [id])).toEqual(rc);
    expect(await run(STEMS, 'getTrimWindow', [id])).toEqual({ start_sample: 44100, duration_samples: 88200 });
    expect((await refusal(STEMS, 'setTrimWindow', [id, { start_sample: -1, duration_samples: 5 }])).code).toBe('VALIDATION_ERROR');
    expect((await refusal(STEMS, 'setRawCuePoints', [id, { beats: 'x' }])).code).toBe('VALIDATION_ERROR');
    await run(STEMS, 'setTrimWindow', [id, null]);
    expect(await run(STEMS, 'getTrimWindow', [id])).toBeNull();
    // every write in the call's own group
    expect(port.writes.every((w) => typeof w.caller.group === 'string')).toBe(true);
  });

  it("a staged trim window does not move the offset's base while the clip plays another file (the processed one)", async () => {
    const { id } = await stemsTrack();
    await run(STEMS, 'setTrimWindow', [id, { start_sample: 1000, duration_samples: 5000 }]);
    await run(STEMS, 'setAudioOffsetSamples', [id, -2205]);
    expect(trackOf(id)!.audioClips.map((c) => [c.startFrames, c.offsetFrames])).toEqual([[0, 2205]]);
    expect(await run(STEMS, 'getAudioOffsetSamples', [id])).toBe(-2205);
  });

  it('commitTrimWindow is ONE batch onto a window of the raw blob, cues shifted into its meta, no file written', async () => {
    const { id, raw } = await stemsTrack();
    await run(STEMS, 'setRawCuePoints', [id, cues([0, 44100, 88200, 132300], 44100)]);
    const before = fs.readdirSync(dir).sort();
    const old = trackOf(id)!.audioClips[0]!.id;
    const n = fake.submits().length;
    const res = (await run(STEMS, 'commitTrimWindow', [id, 44100, 88200])) as { filePath: string; cuePoints: PluginCuePoints | null };
    const sent = sentSince(n);
    expect(sent.map((s) => s.command)).toEqual(['intent.batch']);
    const members = ((sent[0]!.params as Record<string, unknown>).intents as Array<{ command: string }>).map((m) => m.command);
    expect(members).toEqual(['audioClip.remove', 'audioClip.insert']);
    const clip = trackOf(id)!.audioClips;
    expect(clip.length).toBe(1);
    expect(clip[0]).toEqual(expect.objectContaining({ source: raw, rate: RATE, startFrames: 0, offsetFrames: 44100, lengthFrames: 88200 }));
    expect(clip[0]!.id).not.toBe(old);
    expect(res.cuePoints?.beats).toEqual([0, 44100]);
    expect(res.cuePoints?.downbeat_sample).toBe(0);
    expect(clip[0]!.meta?.['app.cuePoints']).toEqual(res.cuePoints);
    expect(res.filePath).toBe(path.join(PACKAGE_PATH, raw));
    expect(await run(STEMS, 'getTrimWindow', [id])).toEqual({ start_sample: 44100, duration_samples: 88200 });
    expect(await run(STEMS, 'getCuePoints', [id])).toEqual(res.cuePoints);
    expect(fs.readdirSync(dir).sort()).toEqual(before); // no processed file anywhere near the raw one
    // the offset moves inside the window: its base is the trim's start
    expect(await run(STEMS, 'getAudioOffsetSamples', [id])).toBe(0);
    await run(STEMS, 'setAudioOffsetSamples', [id, -1000]);
    expect(trackOf(id)!.audioClips.map((c) => [c.startFrames, c.offsetFrames, c.lengthFrames])).toEqual([[0, 45100, 87200]]);
    expect(await run(STEMS, 'getAudioOffsetSamples', [id])).toBe(-1000);
    await run(STEMS, 'setAudioOffsetSamples', [id, 0]);
    expect(trackOf(id)!.audioClips.map((c) => [c.startFrames, c.offsetFrames, c.lengthFrames])).toEqual([[0, 44100, 88200]]);
  });

  it('refuses before anything is sent: bad numbers, a window past the raw file, no raw file', async () => {
    const { id } = await stemsTrack();
    const n = fake.submits().length;
    expect((await refusal(STEMS, 'commitTrimWindow', [id, -1, 10])).code).toBe('VALIDATION_ERROR');
    expect((await refusal(STEMS, 'commitTrimWindow', [id, 0, 0])).code).toBe('VALIDATION_ERROR');
    const past = await refusal(STEMS, 'commitTrimWindow', [id, 9 * RATE, 2 * RATE]);
    expect([past.code, past.details?.reason]).toEqual(['VALIDATION_ERROR', 'TRIM_PAST_END']);
    const plain = await audioTrack();
    const m = fake.submits().length;
    expect((await refusal(STEMS, 'commitTrimWindow', [plain, 0, 100])).message).toMatch(/no raw audio file/);
    expect(fake.submits().length).toBe(m);
    expect(m).toBeGreaterThan(n);
    expect(sentSince(n).filter((s) => s.command === 'intent.batch' && JSON.stringify(s).includes(id))).toEqual([]);
  });
});

describe('S-637 NIT 1: a migrated raw path', () => {
  it('a window past the imported frames is refused BEFORE raw_audio is written (a refused trim records nothing)', async () => {
    const id = await audioTrack();
    const sceneId = findCoreTrack(activeCoreDocument()!.doc.project, id)!.scene.id;
    // a migrated project kept only the legacy path (no imported record yet)
    port.values.set(`${STEMS}|${sceneId}|track:${id}:raw_audio_file_path`, rawPath);
    fake.framesOf.set(rawPath, 2 * RATE);
    const past = await refusal(STEMS, 'commitTrimWindow', [id, RATE, 2 * RATE]);
    expect([past.code, past.details?.reason]).toEqual(['VALIDATION_ERROR', 'TRIM_PAST_END']);
    expect(fake.imports.map((i) => i.filePath)).toEqual([rawPath]); // the import ran (it names the frames)
    expect(port.trackValue(STEMS, id, 'raw_audio')).toBeNull();
    expect(port.writes.filter((w) => w.key.endsWith(':raw_audio'))).toEqual([]);
  });
});

describe('replaceTrackAudio', () => {
  it('an audio track: the import, then ONE batch (its clip out, the new one in): one undo group', async () => {
    const id = await audioTrack();
    const old = trackOf(id)!.audioClips[0]!.id;
    const n = fake.submits().length;
    const g = fake.allGroups().length;
    await run(STEMS, 'replaceTrackAudio', [id, loopPath]);
    expect(fake.imports.map((i) => i.filePath)).toEqual([loopPath]);
    expect(sentSince(n).map((s) => s.command)).toEqual(['intent.batch']);
    const clips = trackOf(id)!.audioClips;
    expect(clips.length).toBe(1);
    expect(clips[0]!.id).not.toBe(old);
    expect(clips[0]).toEqual(expect.objectContaining({ startFrames: 0, offsetFrames: 0, lengthFrames: 4 * RATE }));
    expect(groupsSince(g).length).toBe(1);
  });

  it('a MIDI track becomes an audio track in ONE batch (name, panel, bus kept; the old one out)', async () => {
    const h = (await run(STEMS, 'createTrack', [{ name: 'Synth Line', loadSynth: false }])) as PluginTrackHandle;
    const scene = findCoreScene(activeCoreDocument()!.doc.project, IDS.verse)!.scene;
    const at = scene.tracks.findIndex((t) => t.id === h.id);
    const n = fake.submits().length;
    await run(STEMS, 'replaceTrackAudio', [h.id, loopPath]);
    const sent = sentSince(n);
    expect(sent.map((s) => s.command)).toEqual(['intent.batch']);
    expect(((sent[0]!.params as Record<string, unknown>).intents as Array<{ command: string }>).map((m) => m.command)).toEqual(['track.insert', 'audioClip.insert', 'track.remove']);
    expect(trackOf(h.id)).toBeNull();
    const now = findCoreScene(activeCoreDocument()!.doc.project, IDS.verse)!.scene;
    const replaced = now.tracks[at]!;
    expect(replaced.name).toBe('Synth Line');
    expect(replaced.meta['app.owner']).toBe(STEMS);
    expect(replaced.audioClips.length).toBe(1);
    expect(replaced.chain).toEqual([]);
  });

  it('refuses a missing file and another panel before anything is sent', async () => {
    const id = await audioTrack();
    const n = fake.submits().length;
    expect((await refusal(STEMS, 'replaceTrackAudio', [id, path.join(dir, 'gone.wav')])).code).toBe('FILE_NOT_FOUND');
    expect((await refusal('sas-synth', 'replaceTrackAudio', [id, loopPath])).code).toBe('NOT_OWNED');
    expect(fake.submits().length).toBe(n);
    expect(fake.imports).toEqual([]);
  });
});

describe('the blob read sandbox (getAudioFileBytes on core)', () => {
  it('admits the open package audio store only', () => {
    expect(isOpenCorePackageAudioPath(path.join(PACKAGE_PATH, 'audio', 'a.wav'))).toBe(true);
    expect(isOpenCorePackageAudioPath(path.join(PACKAGE_PATH, 'audio', '..', 'project.json'))).toBe(false);
    expect(isOpenCorePackageAudioPath(path.join(PACKAGE_PATH, 'freezes', 'a.wav'))).toBe(false);
    expect(isOpenCorePackageAudioPath(path.join(dir, 'audio', 'a.wav'))).toBe(false);
  });
});
