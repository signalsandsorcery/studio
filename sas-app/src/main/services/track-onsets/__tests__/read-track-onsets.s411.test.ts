/**
 * @jest-environment node
 *
 * S-411 — the readTrackOnsets derivation over a REAL in-memory DB (full migrations): which ids read, what "nothing to
 * measure" is, the shape of a reading from a synthetic 140 bpm loop (the bounce and the detector mocked, the strength
 * reader and finishTrackOnsets real), the cache and its sound signature, and the failure codes with the temp WAV
 * always gone. No engine: the bounce is injected; the render lock and the engine rate are mocked.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, jest } from '@jest/globals';
import type Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const mockLock = { busy: false };
const playing = { now: false };
jest.mock('../../transition-render-lock', () => ({
  isTransitionRenderInProgress: (): boolean => mockLock.busy,
  yieldBackgroundRender: async (): Promise<boolean> => true,
  describeActiveRender: (): string => 'a scene render is running',
  getActiveRenderKind: (): string => 'scene-render',
}));
jest.mock('../../engine-sample-rate', () => ({ getKnownEngineSampleRate: (): number => 44100 }));

import { PluginError } from '../../../../shared/types/plugin-sdk.types';
import type { OnsetResult } from '../../audio-feature-service';
import type { TrackBounce, TrackBounceRequest } from '../../track-bounce';
import { wrapFramesFor } from '../onset-audio';
import {
  TrackOnsetsCache,
  readTrackOnsets,
  type ReadTrackOnsetsDeps,
  type TrackOnsetsEngine,
} from '../read-track-onsets';
import { createTestDatabase, seedProject, seedSampleTrack, seedScene, seedTrack } from '../../../../test/helpers/create-test-database';
import { makeDrumLoop, writePcm16Wav } from './drum-loop-fixture';

const BPM = 140;
const SR = 44100;
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-s411-read-'));
afterAll(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

let db: Database.Database;
let projectId: string;
let otherProjectId: string;
let sceneId: string;
let tempDir: string;
let loopWav: string;
let cache: TrackOnsetsCache;

const engine: TrackOnsetsEngine = {
  transportGetBPM: async () => ({ ok: true, data: BPM }),
  sceneRenderOnly: async () => ({ ok: false, error: 'the test injects the bounce' }),
  getSceneList: async () => ({ ok: true, data: [{ id: 'eng-scene', name: sceneId }] }),
};

/** The 2-bar loop's hit times as the detector reports them in the cyclic copy (true attack times, after the wrap). */
function detectorTimesFor(beats: number[], loopFrames: number): number[] {
  const pad = wrapFramesFor(loopFrames, SR);
  return beats.map((b) => (b * 60) / BPM + pad / SR);
}

const loop = makeDrumLoop({ bpm: BPM, beats: 8, sampleRate: SR });
const allHits = [...new Set([...loop.kicks, ...loop.snares, ...loop.hats])].sort((a, b) => a - b);

let bounce: jest.Mock<(e: unknown, req: TrackBounceRequest) => Promise<TrackBounce>>;
let detect: jest.Mock<(wav: string) => Promise<OnsetResult>>;

function deps(over: Partial<ReadTrackOnsetsDeps> = {}): ReadTrackOnsetsDeps {
  return {
    db,
    projectId,
    getEngine: async () => engine,
    tempDir,
    bounce,
    detectOnsets: detect,
    resolveSceneEngineId: async () => 'eng-scene',
    knownSampleRate: () => SR,
    freshFreezeStem: async () => null,
    isPlaybackBusy: async () => (): boolean => playing.now,
    cache,
    ...over,
  };
}

beforeEach(async () => {
  db = await createTestDatabase();
  projectId = seedProject(db, { tempo: BPM }).id;
  otherProjectId = seedProject(db, { tempo: BPM }).id;
  sceneId = seedScene(db, projectId, { length_bars: 2 }).id;
  tempDir = fs.mkdtempSync(path.join(tmpRoot, 'temp-'));
  loopWav = path.join(tmpRoot, `loop-${Date.now()}-${Math.random()}.wav`);
  writePcm16Wav(loopWav, loop.samples, SR, 2);
  cache = new TrackOnsetsCache(64);
  mockLock.busy = false;
  playing.now = false;
  bounce = jest.fn(async () => ({ renderedPath: loopWav, durationSeconds: loop.samples.length / SR, bpm: BPM, sampleRate: SR }));
  detect = jest.fn(async (wav: string) => {
    expect(fs.existsSync(wav)).toBe(true); // the detector reads the host's temp copy
    return {
      success: true,
      detection: { onsets: detectorTimesFor(allHits, loop.samples.length), count: allHits.length, durationSeconds: 0, sampleRate: SR, channels: 1, threshold: 1.5, minIntervalMs: 30 },
    };
  });
});
afterEach(() => {
  db.close();
});

/** A loop track (the Splice-loop case): a sample track of the scene, owned by the loops panel. */
function seedLoop(project = projectId, scene: string | null = sceneId): string {
  return seedSampleTrack(db, { project_id: project, scene_id: scene, engine_track_id: 'eng-loop', display_name: 'Dubstep drums' }).id;
}

describe('readTrackOnsets — what reads', () => {
  it('a loop track of the bound project reads; the same id from another project, an unknown id or no project → null', async () => {
    const id = seedLoop();
    await expect(readTrackOnsets(id, undefined, deps())).resolves.toMatchObject({ source: 'audio', bpm: BPM });
    await expect(readTrackOnsets(id, undefined, deps({ projectId: otherProjectId }))).resolves.toBeNull();
    await expect(readTrackOnsets('no-such-track', undefined, deps())).resolves.toBeNull();
    await expect(readTrackOnsets(id, undefined, deps({ projectId: null }))).resolves.toBeNull();
  });

  it('a track another plugin owns reads — no ownership check (the drum loops belong to other panels)', async () => {
    const id = seedTrack(db, { project_id: projectId, scene_id: sceneId, engine_track_id: 'eng-drums', plugin_id: '@signalsandsorcery/drum-generator' }).id;
    db.prepare('UPDATE tracks SET midi_data = ? WHERE id = ? AND project_id = ?').run(JSON.stringify([{ pitch: 36, startTime: 0, duration: 0.5, velocity: 100 }]), id, projectId);
    const r = await readTrackOnsets(id, undefined, deps());
    expect(r?.onsets.length).toBeGreaterThan(0);
    expect(bounce).toHaveBeenCalledWith(engine, {
      engineSceneId: 'eng-scene',
      engineTrackId: 'eng-drums',
      lengthBars: 2,
      timeSignature: '4/4',
      stepAsideIf: expect.any(Function),
    });
  });

  it('nothing to measure → null, without a bounce: a MIDI track with no notes, an audio track with no file, a track with no scene, a deleted row', async () => {
    const empty = seedTrack(db, { project_id: projectId, scene_id: sceneId, engine_track_id: 'eng-empty' }).id;
    const emptied = seedTrack(db, { project_id: projectId, scene_id: sceneId, engine_track_id: 'eng-emptied' }).id;
    db.prepare("UPDATE tracks SET midi_data = '[]' WHERE id = ? AND project_id = ?").run(emptied, projectId);
    db.prepare('INSERT INTO audio_tracks (id, project_id, scene_id, engine_track_id, display_name) VALUES (?, ?, ?, ?, ?)').run('a-nofile', projectId, sceneId, 'eng-a', 'Rec');
    const loose = seedLoop(projectId, null);
    const gone = seedLoop();
    db.prepare("UPDATE sample_tracks SET binding_status = 'deleted' WHERE id = ? AND project_id = ?").run(gone, projectId);
    for (const id of [empty, emptied, 'a-nofile', loose, gone]) {
      await expect(readTrackOnsets(id, undefined, deps())).resolves.toBeNull();
    }
    expect(bounce).not.toHaveBeenCalled();
  });

  it('a MIDI track with no notes but an audio clip on it, or an active freeze, is measured', async () => {
    const clip = seedTrack(db, { project_id: projectId, scene_id: sceneId, engine_track_id: 'eng-clip' }).id;
    db.prepare("INSERT INTO plugin_data (id, plugin_id, project_id, scope, scope_id, key, value) VALUES ('pd1', 'p', ?, 'scene', ?, ?, '/x.wav')").run(projectId, sceneId, `track:${clip}:audio_file_path`);
    const frozen = seedTrack(db, { project_id: projectId, scene_id: sceneId, engine_track_id: 'eng-frozen' }).id;
    db.prepare(
      `INSERT INTO track_freezes (id, project_id, scene_id, track_id, track_kind, freeze_hash, wav_path, is_active, created_at)
       VALUES ('f1', ?, ?, ?, 'synth', 'h', '/f.wav', 1, datetime('now'))`
    ).run(projectId, sceneId, frozen);
    for (const id of [clip, frozen]) expect(await readTrackOnsets(id, undefined, deps())).not.toBeNull();
    expect(bounce).toHaveBeenCalledTimes(2);
  });

  it('an audio track with a file is measured', async () => {
    db.prepare('INSERT INTO audio_tracks (id, project_id, scene_id, engine_track_id, display_name, raw_file_path) VALUES (?, ?, ?, ?, ?, ?)').run('a-file', projectId, sceneId, 'eng-a', 'Loop', '/loop.wav');
    expect(await readTrackOnsets('a-file', undefined, deps())).not.toBeNull();
  });
});

describe('readTrackOnsets — the reading (140 bpm, 2 bars: kick 0/4, snare 2/6, hats on the eighths)', () => {
  it('beats on the grid, bpm 140, one loop pass, and the snare outweighs the hats (strategy A)', async () => {
    const r = await readTrackOnsets(seedLoop(), undefined, deps());
    expect(r).not.toBeNull();
    if (!r) return;
    expect(r).toMatchObject({ source: 'audio', bpm: BPM, sampleRate: SR, truncated: false });
    expect(r.durationSec).toBeCloseTo((8 * 60) / BPM, 9);
    expect(r.onsets.map((o) => o.beat)).toEqual(allHits.map((b) => expect.closeTo(b, 3)));
    const at = (beat: number): number => r.onsets.find((o) => Math.abs(o.beat - beat) < 0.01)?.strength ?? -1;
    for (const s of loop.snares) for (const h of [0.5, 1.5, 3.5]) expect(at(s)).toBeGreaterThan(at(h));
    expect(Math.max(...r.onsets.map((o) => o.strength))).toBe(1);
    expect(Math.max(...[...loop.kicks, ...loop.snares].map(at))).toBe(1); // a kick or a snare is the loudest hit
  });

  it('maxCount keeps the strongest (the hats go first) and says truncated', async () => {
    const r = await readTrackOnsets(seedLoop(), { maxCount: 4 }, deps());
    expect(r?.truncated).toBe(true);
    expect(r?.onsets.map((o) => o.beat)).toEqual([0, 2, 4, 6].map((b) => expect.closeTo(b, 3)));
  });

  it('bad maxCount (0, 2.5, 5000) rejects with VALIDATION_ERROR before anything is read', async () => {
    const id = seedLoop();
    for (const maxCount of [0, 2.5, 5000]) {
      await expect(readTrackOnsets(id, { maxCount }, deps())).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    }
    expect(bounce).not.toHaveBeenCalled();
  });

  it('a silent bounce is a reading with onsets: [] (the detector is not run)', async () => {
    const silent = path.join(tmpRoot, 'silent.wav');
    writePcm16Wav(silent, new Float32Array(loop.samples.length), SR, 2);
    bounce.mockResolvedValueOnce({ renderedPath: silent, durationSeconds: 1, bpm: BPM, sampleRate: SR });
    await expect(readTrackOnsets(seedLoop(), undefined, deps())).resolves.toMatchObject({ onsets: [], truncated: false, bpm: BPM });
    expect(detect).not.toHaveBeenCalled();
  });

  it('the tool\'s own strengths (S-412 field) are used when present, in place of the interim peak reader', async () => {
    detect.mockImplementationOnce(async () => ({
      success: true,
      detection: {
        onsets: detectorTimesFor([0, 2], loop.samples.length),
        strengths: [5, 10],
        count: 2, durationSeconds: 0, sampleRate: SR, channels: 1, threshold: 1.5, minIntervalMs: 30,
      },
    }));
    const r = await readTrackOnsets(seedLoop(), undefined, deps());
    expect(r?.onsets.map((o) => o.strength)).toEqual([0.5, 1]);
  });
});

describe('readTrackOnsets — never stops playback (a. cache, b. fresh stem, c. playing → busy, d. stopped → bounce)', () => {
  /** A synth (drum-panel) track with notes: the kind a freeze stem exists for. */
  function seedDrumTrack(): string {
    const id = seedTrack(db, { project_id: projectId, scene_id: sceneId, engine_track_id: 'eng-drums', plugin_id: '@signalsandsorcery/drum-generator' }).id;
    db.prepare('UPDATE tracks SET midi_data = ? WHERE id = ? AND project_id = ?').run(JSON.stringify([{ pitch: 36, startTime: 0, duration: 0.5, velocity: 100 }]), id, projectId);
    return id;
  }
  const BUSY = { code: 'ENGINE_ERROR', details: { retryable: true, reason: 'TRANSPORT_PLAYING' } };

  it('a. a cache hit answers even while playing: no stem read, no busy check, no bounce', async () => {
    const id = seedLoop();
    const first = await readTrackOnsets(id, undefined, deps());
    playing.now = true;
    const stem = jest.fn(async () => null);
    const busy = jest.fn(async () => (): boolean => true);
    expect(await readTrackOnsets(id, undefined, deps({ freshFreezeStem: stem, isPlaybackBusy: busy }))).toEqual(first);
    expect(stem).not.toHaveBeenCalled();
    expect(busy).not.toHaveBeenCalled();
    expect(bounce).toHaveBeenCalledTimes(1);
  });

  it('b. a FRESH freeze stem is read while playing: the reading, with no bounce and no busy check', async () => {
    playing.now = true;
    const id = seedDrumTrack();
    const stem = jest.fn(async () => ({ wavPath: loopWav }));
    const busy = jest.fn(async () => (): boolean => true);
    const r = await readTrackOnsets(id, undefined, deps({ freshFreezeStem: stem, isPlaybackBusy: busy }));
    expect(stem).toHaveBeenCalledWith(db, projectId, id);
    expect(r).toMatchObject({ source: 'audio', bpm: BPM, sampleRate: SR });
    expect(r?.durationSec).toBeCloseTo((8 * 60) / BPM, 9);
    expect(r?.onsets.map((o) => o.beat)).toEqual(allHits.map((b) => expect.closeTo(b, 3)));
    expect(bounce).not.toHaveBeenCalled();
    expect(busy).not.toHaveBeenCalled();
    expect(fs.readdirSync(tempDir)).toEqual([]);
  });

  it('b. a stem that is not this loop\'s span (here: 4 bars for a 2-bar loop) is never read as it: playing → busy', async () => {
    playing.now = true;
    const long = path.join(tmpRoot, 'four-bars.wav');
    writePcm16Wav(long, new Float32Array(loop.samples.length * 2).fill(0.1), SR, 2);
    await expect(readTrackOnsets(seedDrumTrack(), undefined, deps({ freshFreezeStem: async () => ({ wavPath: long }) }))).rejects.toMatchObject(BUSY);
    expect(detect).not.toHaveBeenCalled();
  });

  it('b. only synth tracks have freeze stems here: a loop track never asks for one', async () => {
    const stem = jest.fn(async () => ({ wavPath: loopWav }));
    await readTrackOnsets(seedLoop(), undefined, deps({ freshFreezeStem: stem }));
    expect(stem).not.toHaveBeenCalled();
    expect(bounce).toHaveBeenCalledTimes(1);
  });

  it('c. playing, no fresh stem → a retryable TRANSPORT_PLAYING busy refusal; nothing bounced, nothing cached', async () => {
    playing.now = true;
    const id = seedLoop();
    const err = await readTrackOnsets(id, undefined, deps()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PluginError);
    expect(err).toMatchObject(BUSY);
    expect(bounce).not.toHaveBeenCalled();
    expect(cache.size).toBe(0);
    // After the stop, the same read bounces (the plugin's retry).
    playing.now = false;
    expect(await readTrackOnsets(id, undefined, deps())).not.toBeNull();
    expect(bounce).toHaveBeenCalledTimes(1);
  });

  it('d. stopped → the bounce, which carries the playing check to the lock (a Play pressed meanwhile wins)', async () => {
    await readTrackOnsets(seedLoop(), undefined, deps());
    const req = bounce.mock.calls[0][1];
    expect(req.stepAsideIf?.()).toBe(false);
    playing.now = true;
    expect(req.stepAsideIf?.()).toBe(true);
  });

  it('d. a render that took the lock first (ConcurrentTransitionRenderError) → TRANSITION_RENDER_IN_PROGRESS busy refusal', async () => {
    const taken = new Error('Transition render already in progress');
    taken.name = 'ConcurrentTransitionRenderError';
    bounce.mockRejectedValueOnce(taken);
    await expect(readTrackOnsets(seedLoop(), undefined, deps())).rejects.toMatchObject({
      code: 'ENGINE_ERROR',
      details: { retryable: true, reason: 'TRANSITION_RENDER_IN_PROGRESS' },
    });
  });

  it('d. the lock stepping aside for a Play (UserPlaybackActiveError) is the same busy refusal', async () => {
    const aside = new Error('The user is playing — background work waits for the stop');
    aside.name = 'UserPlaybackActiveError';
    bounce.mockRejectedValueOnce(aside);
    await expect(readTrackOnsets(seedLoop(), undefined, deps())).rejects.toMatchObject(BUSY);
  });
});

describe('readTrackOnsets — the cache', () => {
  it('a second read of an unchanged track does not bounce again; a changed sound does', async () => {
    const id = seedLoop();
    const first = await readTrackOnsets(id, undefined, deps());
    expect(await readTrackOnsets(id, undefined, deps())).toEqual(first);
    expect(await readTrackOnsets(id, { maxCount: 2 }, deps())).toMatchObject({ truncated: true }); // maxCount applies to the cached reading
    expect(bounce).toHaveBeenCalledTimes(1);

    // A different loop on the track (its sample → a new md5) is a new sound.
    db.prepare("INSERT INTO samples (id, filename, file_path, md5_hash) VALUES ('s2', 'other.wav', '/other.wav', 'md5-other')").run();
    db.prepare("UPDATE sample_tracks SET sample_id = 's2' WHERE id = ? AND project_id = ?").run(id, projectId);
    await readTrackOnsets(id, undefined, deps());
    expect(bounce).toHaveBeenCalledTimes(2);
  });

  it('a new loop length or tempo is a new signature too', async () => {
    const id = seedLoop();
    await readTrackOnsets(id, undefined, deps());
    db.prepare('UPDATE loop_sections SET length_bars = 4 WHERE id = ? AND project_id = ?').run(sceneId, projectId);
    await readTrackOnsets(id, undefined, deps());
    const slower: TrackOnsetsEngine = { ...engine, transportGetBPM: async () => ({ ok: true, data: 70 }) };
    await readTrackOnsets(id, undefined, deps({ getEngine: async () => slower }));
    expect(bounce).toHaveBeenCalledTimes(3);
  });

  it('concurrent reads queue behind one another instead of colliding on the render lock (one bounce for twins)', async () => {
    const id = seedLoop();
    const [a, b] = await Promise.all([readTrackOnsets(id, undefined, deps()), readTrackOnsets(id, undefined, deps())]);
    expect(a).toEqual(b);
    expect(bounce).toHaveBeenCalledTimes(1);
  });

  it('the LRU evicts the least recently used past its capacity', () => {
    const small = new TrackOnsetsCache(2);
    const raw = { times: [], sampleRate: SR, durationSec: 1, bpm: BPM };
    small.set('a', 's', raw);
    small.set('b', 's', raw);
    expect(small.get('a', 's')).toBe(raw); // a is now the most recent
    small.set('c', 's', raw);
    expect(small.get('b', 's')).toBeNull();
    expect(small.get('a', 's')).toBe(raw);
    expect(small.get('a', 'other-signature')).toBeNull();
    expect(small.size).toBe(2);
  });
});

describe('readTrackOnsets — failures', () => {
  const tempFiles = (): string[] => fs.readdirSync(tempDir);

  it('a failed bounce rejects with ENGINE_ERROR; nothing is cached and no temp WAV is left', async () => {
    bounce.mockRejectedValueOnce(new Error('render failed'));
    const id = seedLoop();
    await expect(readTrackOnsets(id, undefined, deps())).rejects.toMatchObject({ code: 'ENGINE_ERROR', message: expect.stringContaining('render failed') });
    expect(tempFiles()).toEqual([]);
    expect(cache.size).toBe(0);
  });

  it('the render lock timing out is TIMEOUT; a render already running is a retryable ENGINE_ERROR', async () => {
    const timeout = new Error('Render exceeded its 120s timeout');
    timeout.name = 'RenderLockTimeoutError';
    bounce.mockRejectedValueOnce(timeout);
    await expect(readTrackOnsets(seedLoop(), undefined, deps())).rejects.toMatchObject({ code: 'TIMEOUT' });
    mockLock.busy = true;
    await expect(readTrackOnsets(seedLoop(), undefined, deps())).rejects.toMatchObject({
      code: 'ENGINE_ERROR',
      details: { reason: 'TRANSITION_RENDER_IN_PROGRESS', retryable: true },
    });
  });

  it('a failed detection rejects with ENGINE_ERROR (a killed one with TIMEOUT), and its temp WAV is deleted', async () => {
    detect.mockResolvedValueOnce({ success: false, error: 'onset exited with code 1' });
    await expect(readTrackOnsets(seedLoop(), undefined, deps())).rejects.toMatchObject({ code: 'ENGINE_ERROR' });
    detect.mockResolvedValueOnce({ success: false, error: 'onset killed by signal SIGTERM' });
    await expect(readTrackOnsets(seedLoop(), undefined, deps())).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(detect).toHaveBeenCalledTimes(2);
    expect(tempFiles()).toEqual([]);
  });

  it('a successful reading deletes its temp WAV too', async () => {
    await readTrackOnsets(seedLoop(), undefined, deps());
    expect(detect).toHaveBeenCalledTimes(1);
    expect(tempFiles()).toEqual([]);
  });

  it('a track not loaded in the engine, or a scene the engine does not have, is a retryable ENGINE_ERROR', async () => {
    const unbound = seedSampleTrack(db, { project_id: projectId, scene_id: sceneId, engine_track_id: null }).id;
    await expect(readTrackOnsets(unbound, undefined, deps())).rejects.toMatchObject({ code: 'ENGINE_ERROR', details: { retryable: true } });
    await expect(readTrackOnsets(seedLoop(), undefined, deps({ resolveSceneEngineId: async () => null }))).rejects.toBeInstanceOf(PluginError);
    expect(bounce).not.toHaveBeenCalled();
  });

  it('bad host numbers (a zero-tempo bounce) are a host bug: ENGINE_ERROR, logged', async () => {
    const err = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    bounce.mockResolvedValueOnce({ renderedPath: loopWav, durationSeconds: 1, bpm: 0, sampleRate: SR });
    await expect(readTrackOnsets(seedLoop(), undefined, deps())).rejects.toMatchObject({ code: 'ENGINE_ERROR' });
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });
});
