/**
 * @jest-environment node
 *
 * S-577: sample (loop) tracks, a track's audio and the preview on projects of the engine core (core-sample-tracks.ts),
 * through the S5 dispatch (`dispatchCoreHostMethod`) over the fake core's audio-clip wire (fixtures/core-sample-fake.ts):
 *   - createSampleTrack is ONE track.insert (owner, `app.sample`, the legacy default fader) then the core's
 *     audio.addClip, both in ONE D26 group (one undo step); a failed add takes the track out again in that group;
 *   - the panel's sample tracks, a track's sample info and the scene's audio tracks are read from the document;
 *   - writeAudioClip adds the new clip FIRST, then removes the old ones (same group); a failed add changes nothing,
 *     a failed removal takes the new clip out again; another panel's track is refused before anything is sent;
 *   - the preview is the core's preview.* wire (stop, load, play now; on the next bar while loop-a plays);
 *   - the legacy engine and the music DB are never touched (D-452).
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
// S-866 A2: a chunk of this process's store take is attached (recStore.attach), never imported as a loose file.
const mockStore: { chunk: { sessionId: string; chunkIndex: number; filePath: string; sampleRate: number; channels: number } | null; attach: (...a: unknown[]) => Promise<unknown>; calls: unknown[][] } = {
  chunk: null,
  attach: async () => ({ ok: true, clipId: '0b5e0000-0000-4000-8000-0000000a2001' }),
  calls: [],
};
jest.mock('../core-recording-store', () => ({
  storeChunkFor: (p: string) => (mockStore.chunk && p === mockStore.chunk.filePath ? mockStore.chunk : null),
  attachStoreChunk: (...a: unknown[]) => {
    mockStore.calls.push(a);
    return mockStore.attach(...a);
  },
}));
jest.mock('../core-first-scan', () => ({ coreFirstScanPhase: () => 'settled', coreFirstScanInFlight: () => null }));

import { CORE_HOST_HANDLERS, dispatchCoreHostMethod, type CoreHostCall } from '../core-host-methods';
import { _resetCoreHostingForTests, _setCoreHostingEngineForTests } from '../core-plugin-hosting';
import { CORE_SAMPLE_HANDLERS, _setCorePreviewEngineForTests, _setCoreSampleLibraryForTests, type CorePreviewEngine, type CoreSampleLibrary } from '../core-sample-tracks';
import { classifyHostMethodForCore } from '../plugin-host-core-classification';
import { FakeSampleCore } from './fixtures/core-sample-fake';
import { installFakeCore, uninstallFakeCore } from './fixtures/core-s4-fake-core';
import { IDS, PROJECT_REF_ID } from './fixtures/core-s3-transcripts';
import { activeCoreDocument } from '../core-document-runtime';
import { findCoreScene, findCoreTrack, type CoreTrack } from '../core-document';
import { IntentLog } from '../intent-log';
import { ToolRegistry } from '../tool-registry';
import { CORE_ROUTED_TOOLS } from '../../tools/tool-core-classification';
import { sliderToDb } from '../../../shared/utils/volume-conversion';
import { PluginError, type PluginSampleTrackInfo, type PluginTrackHandle, type SceneAudioTrackSummary } from '../../../shared/types/plugin-sdk.types';
import type { DbSample } from '../../../shared/types/sample-library.types';
import type { OperationResult, ToolDefinition } from '../../../shared/types/tool-registry.types';

const LOOPS = '@signalsandsorcery/loops';

let fake: FakeSampleCore;
let dir: string;
let loopPath: string;
let takePath: string;
const samples = new Map<string, DbSample>();

function dbSample(id: string, file: string, extra: Partial<DbSample> = {}): DbSample {
  return {
    id,
    filename: path.basename(file),
    storageFilename: null,
    filePath: file,
    originalPath: null,
    fileSizeBytes: 100,
    durationSeconds: 2,
    durationBars: 1,
    bpm: 120,
    keyTonic: 'A',
    keyMode: 'minor',
    chords: null,
    barsPerChord: null,
    timeSignature: { numerator: 4, denominator: 4 },
    category: 'drums',
    tags: ['break'],
    md5Hash: id,
    createdAt: '2026-11-13 10:00:00',
    updatedAt: '2026-11-13 10:00:00',
    ...extra,
  } as DbSample;
}

const lib: CoreSampleLibrary = {
  getSampleById: (id: string) => samples.get(id) ?? null,
  getSampleByFilePath: (p: string) => [...samples.values()].find((s) => s.filePath === p) ?? null,
};

function call(pluginId: string, patch: Partial<CoreHostCall> = {}): CoreHostCall {
  return { pluginId, activeSceneId: IDS.verse, projectRef: PROJECT_REF_ID, ...patch };
}

async function run(pluginId: string, method: string, args: unknown[], patch: Partial<CoreHostCall> = {}): Promise<unknown> {
  const p = dispatchCoreHostMethod(call(pluginId, patch), method, args);
  if (p === null) throw new Error(`${method} is not routed`);
  return p;
}

async function refusal(pluginId: string, method: string, args: unknown[], patch: Partial<CoreHostCall> = {}): Promise<PluginError> {
  try {
    await run(pluginId, method, args, patch);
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

function groupsSince(n: number): Array<string | undefined> {
  return fake.allGroups().slice(n);
}

function registerTools(): void {
  const registry = ToolRegistry.getInstance();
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
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 's577-'));
  loopPath = path.join(dir, 'break-loop.wav');
  takePath = path.join(dir, 'take.wav');
  fs.writeFileSync(loopPath, 'RIFF');
  fs.writeFileSync(takePath, 'RIFF');
  samples.clear();
  samples.set('smp-break', dbSample('smp-break', loopPath));
  fake = new FakeSampleCore();
  installFakeCore(fake);
  _setCoreHostingEngineForTests(async () => fake);
  _setCoreSampleLibraryForTests(lib);
  _resetCoreHostingForTests();
});

afterEach(() => {
  uninstallFakeCore();
  _setCoreHostingEngineForTests(null);
  _setCoreSampleLibraryForTests(null);
  _setCorePreviewEngineForTests(null);
  fs.rmSync(dir, { recursive: true, force: true });
  jest.restoreAllMocks();
});

describe('the ledger', () => {
  it('every sample handler is routed and in the S5 table', () => {
    for (const m of Object.keys(CORE_SAMPLE_HANDLERS)) {
      expect([m, classifyHostMethodForCore(m)]).toEqual([m, { core: 'route' }]);
      expect(CORE_HOST_HANDLERS[m]).toBe(CORE_SAMPLE_HANDLERS[m]);
    }
    // the fit is routed (scratch scope, core-fit-no-db-write.s577); S-871 P3a routes the import into the project
    // (core-project-samples.p3a.test.ts); S-637 routes the trim family (core-audio-clip-edit.s637.test.ts)
    expect(classifyHostMethodForCore('fitSampleToScene')).toEqual({ core: 'route' });
    expect(classifyHostMethodForCore('importSamples')).toEqual({ core: 'route' });
    // #608: the stock folder packs install on core; the user-pack import wizard stays held
    expect(classifyHostMethodForCore('startSamplePackDownload')).toEqual({ core: 'as-is', why: 'machine' });
    expect(classifyHostMethodForCore('openSampleImportWizard')).toEqual({ core: 'as-is', why: 'ui' });
    for (const m of ['setAudioOffsetSamples', 'setCuePoints', 'setTrimWindow', 'replaceTrackAudio']) expect(classifyHostMethodForCore(m).core).toBe('route');
  });
});

describe('createSampleTrack', () => {
  it('is one track.insert (owner, app.sample, the default fader) then audio.addClip, in ONE group', async () => {
    const n = fake.allGroups().length;
    const h = (await run(LOOPS, 'createSampleTrack', ['smp-break'])) as PluginTrackHandle;
    expect(h).toEqual({ id: expect.any(String), name: 'break-loop.wav', dbId: h.id });
    const insert = fake.appSubmits().find((s) => s.command === 'track.insert');
    const track = ((insert?.params as Record<string, unknown>).track ?? {}) as Record<string, unknown>;
    expect(track.meta).toEqual({ 'app.owner': LOOPS, 'app.sample': { sampleId: 'smp-break', filename: 'break-loop.wav' } });
    expect(track.levelDb).toBeCloseTo(sliderToDb(0.75), 6);
    expect(track.chain).toEqual([]);
    expect(fake.adds).toEqual([expect.objectContaining({ trackId: h.id, filePath: loopPath, position: 0, actor: `plugin:${LOOPS}` })]);
    const groups = groupsSince(n);
    expect(groups.length).toBe(2);
    expect(groups[0]).toBeDefined();
    expect(new Set(groups).size).toBe(1);
    const t = trackOf(h.id);
    expect(t?.audioClips.length).toBe(1);
    expect(t?.audioClips[0]?.startFrames).toBe(0);
  });

  it('the panel lists it with its library sample; info and the scene audio list read the document', async () => {
    const h = (await run(LOOPS, 'createSampleTrack', ['smp-break', { name: 'Break' }])) as PluginTrackHandle;
    const list = (await run(LOOPS, 'getPluginSampleTracks', [])) as PluginSampleTrackInfo[];
    expect(list).toEqual([
      {
        track: { id: h.id, name: 'Break', dbId: h.id },
        sample: expect.objectContaining({ id: 'smp-break', filename: 'break-loop.wav', filePath: loopPath.replace(/\\/g, '/'), bpm: 120, category: 'drums' }),
        volume: expect.any(Number),
        pan: 0,
      },
    ]);
    expect(list[0]?.volume).toBeCloseTo(0.75, 2);
    // another panel lists none of them
    expect(await run('sas-synth', 'getPluginSampleTracks', [])).toEqual([]);
    expect(await run('sas-synth', 'getSampleTrackInfo', [h.id])).toEqual({ sampleId: 'smp-break', fileName: 'break-loop.wav', bpm: 120, key: 'A minor' });
    expect(await run(LOOPS, 'getSampleTrackInfo', ['no-such-track'])).toBeNull();
    const audio = (await run('sas-synth', 'listSceneAudioTracks', [])) as SceneAudioTrackSummary[];
    expect(audio).toEqual([{ dbId: h.id, name: 'Break', kind: 'sample', pluginId: LOOPS, category: 'drums', tags: ['break'], soundSignature: expect.stringMatching(/^[0-9a-f]{32}$/), durationSec: expect.any(Number) }]);
    // From the first clip's start to the last one's end, whatever the rate of each; nothing at all without audio.
    const clips = trackOf(h.id)!.audioClips;
    const one = clips[0]!;
    expect(audio[0]?.durationSec).toBeCloseTo(one.lengthFrames / one.rate, 9);
    const secondsWith = async (...next: Array<Partial<typeof one>>): Promise<number | undefined> => {
      const kept = clips.splice(0, clips.length, ...next.map((change) => ({ ...one, ...change })));
      try {
        return ((await run('sas-synth', 'listSceneAudioTracks', [])) as SceneAudioTrackSummary[])[0]?.durationSec;
      } finally {
        clips.splice(0, clips.length, ...kept);
      }
    };
    expect(await secondsWith({ rate: 48000, startFrames: 48000, lengthFrames: 48000 }, { rate: 44100, startFrames: 88200, lengthFrames: 88200 })).toBeCloseTo(3, 9);
    expect(await secondsWith()).toBeUndefined();
    // By the scene's id: this one, and one that has none.
    expect(await run('sas-synth', 'listSceneAudioTracks', [IDS.verse])).toEqual(audio);
    expect(await run('sas-synth', 'listSceneAudioTracks', [IDS.chorus])).toEqual([]);
  });

  it('a sample the library no longer holds stays listed by what the document knows', async () => {
    const h = (await run(LOOPS, 'createSampleTrack', ['smp-break'])) as PluginTrackHandle;
    samples.clear();
    const list = (await run(LOOPS, 'getPluginSampleTracks', [])) as PluginSampleTrackInfo[];
    expect(list.map((x) => [x.track.id, x.sample.id, x.sample.filename])).toEqual([[h.id, 'smp-break', 'break-loop.wav']]);
    // Its audio is the package's own.
    expect(list[0]!.sample.filePath.replace(/\\/g, '/')).toMatch(/\.sasproject\/audio\/[0-9a-f]+\.wav$/);
  });

  it('#597: the read lists nothing with no active scene or a scene not in the open project (a stale id); writes refuse', async () => {
    await run(LOOPS, 'createSampleTrack', ['smp-break']);
    expect(((await run(LOOPS, 'getPluginSampleTracks', [])) as PluginSampleTrackInfo[]).length).toBe(1);
    expect(await run(LOOPS, 'getPluginSampleTracks', [], { activeSceneId: null })).toEqual([]);
    expect(await run(LOOPS, 'getPluginSampleTracks', [], { activeSceneId: '99999999-9999-4999-8999-999999999999' })).toEqual([]);
    expect((await refusal(LOOPS, 'createSampleTrack', ['smp-break'], { activeSceneId: '99999999-9999-4999-8999-999999999999' })).code).toBe('NO_ACTIVE_SCENE');
  });

  it('refuses with nothing sent: no active scene, an unknown sample, a missing file', async () => {
    const sent = fake.submits().length;
    expect((await refusal(LOOPS, 'createSampleTrack', ['smp-break'], { activeSceneId: null })).code).toBe('NO_ACTIVE_SCENE');
    expect((await refusal(LOOPS, 'createSampleTrack', ['smp-nope'])).code).toBe('FILE_NOT_FOUND');
    samples.set('smp-gone', dbSample('smp-gone', path.join(dir, 'gone.wav')));
    expect((await refusal(LOOPS, 'createSampleTrack', ['smp-gone'])).code).toBe('FILE_NOT_FOUND');
    expect(fake.submits().length).toBe(sent);
    expect(fake.adds).toEqual([]);
  });

  it('a failed clip add takes the new track out again in the same group: nothing was created', async () => {
    const before = activeCoreDocument()!.doc.project;
    const tracksBefore = findCoreScene(before, IDS.verse)!.scene.tracks.length;
    const n = fake.allGroups().length;
    fake.failNextAdd = { errorCode: 'INVALID_PARAMS', error: 'the file is not audio the decoder reads' };
    const e = await refusal(LOOPS, 'createSampleTrack', ['smp-break']);
    expect(e.code).toBe('ENGINE_ERROR');
    expect(e.message).toMatch(/nothing was created/);
    expect(e.details).toEqual(expect.objectContaining({ reason: 'INVALID_PARAMS', trackRemoved: true }));
    expect(findCoreScene(activeCoreDocument()!.doc.project, IDS.verse)!.scene.tracks.length).toBe(tracksBefore);
    const cmds = fake.appSubmits().map((s) => s.command);
    expect(cmds.slice(-2)).toEqual(['track.insert', 'track.remove']);
    expect(new Set(groupsSince(n)).size).toBe(1);
  });

  it('S-747: a database file is refused by name (INVALID_FORMAT, not retryable); nothing was created', async () => {
    const tracksBefore = findCoreScene(activeCoreDocument()!.doc.project, IDS.verse)!.scene.tracks.length;
    fake.failNextAdd = { errorCode: 'DATABASE_FILE_REFUSED', error: 'REFUSED: /x/kick.wav is a database file (SQLite), never imported as audio' };
    const e = await refusal(LOOPS, 'createSampleTrack', ['smp-break']);
    expect(e.code).toBe('INVALID_FORMAT');
    expect(e.message).toContain('That file is a database, not audio, so it was refused.');
    expect(e.message).toMatch(/nothing was created/);
    expect(e.details).toEqual(expect.objectContaining({ reason: 'DATABASE_FILE_REFUSED', retryable: false, trackRemoved: true }));
    expect(findCoreScene(activeCoreDocument()!.doc.project, IDS.verse)!.scene.tracks.length).toBe(tracksBefore);
  });

  it('counts against the panel limit with the creates in flight', async () => {
    await run(LOOPS, 'createSampleTrack', ['smp-break'], { maxTracks: 1 });
    expect((await refusal(LOOPS, 'createSampleTrack', ['smp-break'], { maxTracks: 1 })).code).toBe('TRACK_LIMIT_EXCEEDED');
  });

  it('deleteSampleTrack removes the panel\'s track (the core dsl_track_delete); another panel is refused', async () => {
    const h = (await run(LOOPS, 'createSampleTrack', ['smp-break'])) as PluginTrackHandle;
    expect((await refusal('sas-synth', 'deleteSampleTrack', [h.id])).code).toBe('NOT_OWNED');
    await run(LOOPS, 'deleteSampleTrack', [h.id]);
    expect(trackOf(h.id)).toBeNull();
  });
});

describe('writeAudioClip', () => {
  it('adds the new clip first, then removes the old one, in one group', async () => {
    const h = (await run(LOOPS, 'createSampleTrack', ['smp-break'])) as PluginTrackHandle;
    const old = trackOf(h.id)!.audioClips[0]!.id;
    const n = fake.allGroups().length;
    await run(LOOPS, 'writeAudioClip', [h.id, takePath, 1.5]);
    const t = trackOf(h.id)!;
    expect(t.audioClips.length).toBe(1);
    expect(t.audioClips[0]!.id).not.toBe(old);
    expect(t.audioClips[0]!.startFrames).toBe(Math.floor(1.5 * 44_100 + 0.5));
    expect(fake.adds[fake.adds.length - 1]).toEqual(expect.objectContaining({ trackId: h.id, filePath: takePath, position: 1.5 }));
    const groups = groupsSince(n);
    expect(groups.length).toBe(2);
    expect(new Set(groups).size).toBe(1);
  });

  it('S-866 A2: a store chunk is attached through the recording store (no audio.addClip), then the old clip goes', async () => {
    const h = (await run(LOOPS, 'createSampleTrack', ['smp-break'])) as PluginTrackHandle;
    const old = trackOf(h.id)!.audioClips[0]!.id;
    const adds = fake.adds.length;
    mockStore.chunk = { sessionId: 'a'.repeat(32), chunkIndex: 1, filePath: takePath, sampleRate: 48_000, channels: 1 };
    mockStore.calls = [];
    try {
      await run(LOOPS, 'writeAudioClip', [h.id, takePath, 1.5]);
    } finally {
      mockStore.chunk = null;
    }
    expect(fake.adds.length).toBe(adds);
    expect(mockStore.calls).toEqual([[expect.objectContaining({ chunkIndex: 1, filePath: takePath }), h.id, 72_000]]);
    expect(trackOf(h.id)!.audioClips.map((c) => c.id)).not.toContain(old);
  });

  it('S-866 A2: a refused attach changes nothing and names the store refusal', async () => {
    const h = (await run(LOOPS, 'createSampleTrack', ['smp-break'])) as PluginTrackHandle;
    const old = trackOf(h.id)!.audioClips[0]!.id;
    mockStore.chunk = { sessionId: 'a'.repeat(32), chunkIndex: 2, filePath: takePath, sampleRate: 48_000, channels: 1 };
    mockStore.attach = async () => ({ ok: false, error: 'This take is on a track already.', errorCode: 'ATTACH_ALREADY_CLAIMED', retryable: false, uncertain: false });
    try {
      const e = await refusal(LOOPS, 'writeAudioClip', [h.id, takePath]);
      expect(e.code).toBe('ENGINE_ERROR');
      expect(e.message).toBe('This take is on a track already.');
      expect(e.details).toMatchObject({ reason: 'ATTACH_ALREADY_CLAIMED', retryable: false });
    } finally {
      mockStore.chunk = null;
      mockStore.attach = async () => ({ ok: true, clipId: '0b5e0000-0000-4000-8000-0000000a2001' });
    }
    expect(trackOf(h.id)!.audioClips.map((c) => c.id)).toEqual([old]);
  });

  it('S-747: writeAudioClip of a database file is refused by name and changes nothing', async () => {
    const h = (await run(LOOPS, 'createSampleTrack', ['smp-break'])) as PluginTrackHandle;
    const old = trackOf(h.id)!.audioClips[0]!.id;
    fake.failNextAdd = { errorCode: 'DATABASE_FILE_REFUSED', error: 'REFUSED: /x/kick.wav is a database file (SQLite), never imported as audio' };
    const e = await refusal(LOOPS, 'writeAudioClip', [h.id, takePath]);
    expect(e.code).toBe('INVALID_FORMAT');
    expect(e.message).toContain('That file is a database, not audio, so it was refused.');
    expect(e.details).toEqual(expect.objectContaining({ reason: 'DATABASE_FILE_REFUSED', retryable: false }));
    expect(trackOf(h.id)!.audioClips.map((c) => c.id)).toEqual([old]);
  });

  it('a failed add changes nothing; a failed removal takes the new clip out again', async () => {
    const h = (await run(LOOPS, 'createSampleTrack', ['smp-break'])) as PluginTrackHandle;
    const old = trackOf(h.id)!.audioClips[0]!.id;
    fake.failNextAdd = { errorCode: 'INVALID_PARAMS', error: 'not audio' };
    const e1 = await refusal(LOOPS, 'writeAudioClip', [h.id, takePath]);
    expect(e1.message).toMatch(/nothing was changed/);
    expect(trackOf(h.id)!.audioClips.map((c) => c.id)).toEqual([old]);
    // the add lands, the removal of the old clip is refused: the new clip comes out again
    const orig = fake.coreIntentSubmit.bind(fake);
    let refused = false;
    jest.spyOn(fake, 'coreIntentSubmit').mockImplementation(async (p: Record<string, unknown>) => {
      if (!refused && p.command === 'audioClip.remove' && (p.params as Record<string, unknown>).clipId === old) {
        refused = true;
        return { ok: false, errorCode: 'ENGINE_BUSY', error: 'busy (fake)' };
      }
      return orig(p);
    });
    const e2 = await refusal(LOOPS, 'writeAudioClip', [h.id, takePath]);
    expect(e2.message).toMatch(/taken out again, nothing was changed/);
    expect(trackOf(h.id)!.audioClips.map((c) => c.id)).toEqual([old]);
  });

  it('refuses before anything is sent: another panel\'s track, a missing file, a format, a bad position', async () => {
    const h = (await run(LOOPS, 'createSampleTrack', ['smp-break'])) as PluginTrackHandle;
    const sent = fake.submits().length;
    const adds = fake.adds.length;
    expect((await refusal('sas-synth', 'writeAudioClip', [h.id, takePath])).code).toBe('NOT_OWNED');
    expect((await refusal(LOOPS, 'writeAudioClip', [h.id, path.join(dir, 'nope.wav')])).code).toBe('FILE_NOT_FOUND');
    const txt = path.join(dir, 'notes.txt');
    fs.writeFileSync(txt, 'x');
    expect((await refusal(LOOPS, 'writeAudioClip', [h.id, txt])).code).toBe('INVALID_FORMAT');
    expect((await refusal(LOOPS, 'writeAudioClip', [h.id, takePath, 'soon'])).code).toBe('VALIDATION_ERROR');
    expect(fake.submits().length).toBe(sent);
    expect(fake.adds.length).toBe(adds);
  });

  it('on a track with no audio it is a plain add (an audio track then lists as kind audio)', async () => {
    const h = (await run(LOOPS, 'createTrack', [{ name: 'Take', loadSynth: false }])) as PluginTrackHandle;
    await run(LOOPS, 'writeAudioClip', [h.id, takePath]);
    expect(trackOf(h.id)!.audioClips.length).toBe(1);
    const audio = (await run(LOOPS, 'listSceneAudioTracks', [])) as SceneAudioTrackSummary[];
    expect(audio).toEqual([{ dbId: h.id, name: 'Take', kind: 'audio', pluginId: LOOPS, soundSignature: expect.stringMatching(/^[0-9a-f]{32}$/), durationSec: expect.any(Number) }]);
    // The same sound keeps its signature, and another file on the same track has another one.
    const signature = async (): Promise<string | undefined> => ((await run(LOOPS, 'listSceneAudioTracks', [])) as SceneAudioTrackSummary[])[0]?.soundSignature;
    expect(await signature()).toBe(audio[0]?.soundSignature);
    await run(LOOPS, 'writeAudioClip', [h.id, loopPath]);
    expect(trackOf(h.id)!.audioClips.length).toBe(1);
    expect(await signature()).not.toBe(audio[0]?.soundSignature);
    // the loops panel lists an owned track with audio, by what the document knows
    const list = (await run(LOOPS, 'getPluginSampleTracks', [])) as PluginSampleTrackInfo[];
    expect(list.map((x) => [x.track.id, x.sample.filename])).toEqual([[h.id, 'Take']]);
  });
});

describe('the preview player (the core preview.* wire)', () => {
  function previewFake(deck: { isPlaying: boolean; phase: number; loopLengthSeconds: number; loopBars: number } | null, load: { ok: boolean; data?: Record<string, unknown>; error?: string } = { ok: true, data: { success: true, durationSeconds: 1 } }): { calls: string[]; engine: CorePreviewEngine } {
    const calls: string[] = [];
    const engine = {
      previewStopAndReset: async () => {
        calls.push('stopAndReset');
        return { ok: true, data: { success: true } };
      },
      previewLoadFile: async (p: string) => {
        calls.push(`load:${p}`);
        return load as never;
      },
      previewPlay: async () => {
        calls.push('play');
        return { ok: true, data: { success: true } };
      },
      deckGetState: async () => {
        calls.push('deck');
        return deck ? ({ ok: true, data: { state: deck } } as never) : ({ ok: false, error: 'x' } as never);
      },
    } as CorePreviewEngine;
    return { calls, engine };
  }

  it('stops, loads, plays now when loop-a is stopped; stopPreview stops and rewinds', async () => {
    const f = previewFake({ isPlaying: false, phase: 0, loopLengthSeconds: 8, loopBars: 4 });
    _setCorePreviewEngineForTests(async () => f.engine);
    await run(LOOPS, 'previewSample', [loopPath]);
    expect(f.calls).toEqual(['stopAndReset', `load:${loopPath}`, 'deck', 'play']);
    await run(LOOPS, 'stopPreview', []);
    expect(f.calls[f.calls.length - 1]).toBe('stopAndReset');
    expect(fake.submits().length).toBe(0); // the document is never written
  });

  it('a too-long file is refused by name; an empty path is FILE_NOT_FOUND; stop never throws', async () => {
    const f = previewFake(null, { ok: true, data: { success: false, errorCode: 'FILE_TOO_LONG_FOR_PREVIEW', decodedBytes: 99, limit: 10 } });
    _setCorePreviewEngineForTests(async () => f.engine);
    const e = await refusal(LOOPS, 'previewSample', [loopPath]);
    expect(e.code).toBe('INVALID_FORMAT');
    expect(e.details).toEqual(expect.objectContaining({ reason: 'FILE_TOO_LONG_FOR_PREVIEW', decodedBytes: 99, limit: 10 }));
    expect((await refusal(LOOPS, 'previewSample', [''])).code).toBe('FILE_NOT_FOUND');
    _setCorePreviewEngineForTests(async () => {
      throw new Error('no engine');
    });
    await expect(run(LOOPS, 'stopPreview', [])).resolves.toBeUndefined();
  });

  it('S-747: a database file is refused by name at the load (INVALID_FORMAT, not retryable); nothing plays', async () => {
    const f = previewFake(null, { ok: true, data: { success: false, errorCode: 'DATABASE_FILE_REFUSED', errorMessage: 'REFUSED: a database file (SQLite), never read as audio' } });
    _setCorePreviewEngineForTests(async () => f.engine);
    const e = await refusal(LOOPS, 'previewSample', [loopPath]);
    expect(e.code).toBe('INVALID_FORMAT');
    expect(e.message).toBe('That file is a database, not audio, so it was refused.');
    expect(e.details).toEqual(expect.objectContaining({ reason: 'DATABASE_FILE_REFUSED', retryable: false }));
    expect(f.calls).toEqual(['stopAndReset', `load:${loopPath}`]);
  });

  it('defers the start to the next bar while loop-a plays', async () => {
    jest.useFakeTimers();
    try {
      const f = previewFake({ isPlaying: true, phase: 0.1, loopLengthSeconds: 8, loopBars: 4 });
      _setCorePreviewEngineForTests(async () => f.engine);
      await run(LOOPS, 'previewSample', [loopPath]);
      expect(f.calls).toEqual(['stopAndReset', `load:${loopPath}`, 'deck']);
      await jest.advanceTimersByTimeAsync(2_000);
      expect(f.calls[f.calls.length - 1]).toBe('play');
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('a recorded take the engine refuses leaves no step behind', () => {
  const STEP = 'plan:page-recording-1';
  const REC = '@signalsandsorcery/recorder';
  const inStep = { gesture: STEP };
  const steps = async (): Promise<number> => ((await fake.coreIntentHistory({ limit: 1 })) as { data: { undoDepth: number } }).data.undoDepth;
  const redos = async (): Promise<number> => ((await fake.coreIntentHistory({ limit: 1 })) as { data: { redoDepth: number } }).data.redoDepth;
  const sent = (method: string): number => fake.calls.filter((c) => c.method === method).length;

  /** What the Recorder does with a take: a muted track, then its sound. */
  async function newTake(gesture: Partial<CoreHostCall> = inStep): Promise<string> {
    const track = (await run(REC, 'createTrack', [{ name: 'Take 1' }], gesture)) as PluginTrackHandle;
    await run(REC, 'setTrackMute', [track.id, true], gesture);
    return track.id;
  }

  it('the only take: its own step is undone, so the Undo list is as it was', async () => {
    const before = await steps();
    const id = await newTake();
    expect(await steps()).toBe(before + 1);
    await run(REC, 'deleteTrack', [id], inStep);
    expect(trackOf(id)).toBeNull();
    expect(await steps()).toBe(before);
    expect(fake.calls.filter((c) => c.method === 'intent.undo').map((c) => c.params)).toEqual([expect.objectContaining({ baseSeq: expect.any(Number), baseEpoch: fake.openEpoch })]);
    expect(await redos()).toBe(0);
  });

  it('with an engine that offers the step to Redo all the same, it is taken back as before', async () => {
    fake.undoTakesRedo = false;
    const before = await steps();
    const id = await newTake();
    await run(REC, 'deleteTrack', [id], inStep);
    expect(trackOf(id)).toBeNull();
    expect([await steps(), await redos()]).toEqual([before, 1]);
  });

  it('a take placed before it in the same recording stays, and stays one step', async () => {
    const before = await steps();
    const kept = await newTake();
    const refused = await newTake();
    await run(REC, 'deleteTrack', [refused], inStep);
    expect(trackOf(refused)).toBeNull();
    expect(trackOf(kept)).not.toBeNull();
    expect(await steps()).toBe(before + 1);
    expect(sent('intent.undo')).toBe(0);
  });

  it('somebody edited in between: the track is deleted and the edit stays', async () => {
    const id = await newTake();
    await run('sas-bass', 'setTrackMute', [IDS.bass, true]);
    await run(REC, 'deleteTrack', [id], inStep);
    expect(trackOf(id)).toBeNull();
    expect(trackOf(IDS.bass)?.muted).toBe(true);
    expect(sent('intent.undo')).toBe(0);
  });

  it('an edit that lands after the history was read refuses the undo: the track is deleted and the edit stays', async () => {
    const id = await newTake();
    const read = fake.coreIntentLog.bind(fake);
    jest.spyOn(fake, 'coreIntentLog').mockImplementationOnce(async (params) => {
      const page = await read(params);
      await fake.coreIntentSubmit({ command: 'mix.setMute', params: { strip: IDS.bass, muted: true }, actor: 'app' });
      return page;
    });
    await run(REC, 'deleteTrack', [id], inStep);
    expect(sent('intent.undo')).toBe(1);
    expect(trackOf(id)).toBeNull();
    expect(trackOf(IDS.bass)?.muted).toBe(true);
  });

  it('a take the musician deletes later is a step of its own', async () => {
    const id = await newTake();
    const before = await steps();
    await run(REC, 'deleteTrack', [id]);
    expect(trackOf(id)).toBeNull();
    expect(await steps()).toBe(before + 1);
    expect(sent('intent.undo')).toBe(0);
  });
});
