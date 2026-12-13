/**
 * @jest-environment node
 *
 * S-411 (mgmt's rule 4) with the REAL render lock and the REAL S-258 bounce: an uncached read never stops the user's
 * playback. The lock is configured with spy deck stops; the engine is a stub whose `sceneRenderOnly` returns a WAV
 * written here; the onset detector is mocked (the real-binary suite covers it). Asserted per branch: whether the lock
 * was taken, whether either deck was stopped, whether the engine rendered.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, jest } from '@jest/globals';
import type Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

jest.mock('../../engine-sample-rate', () => ({
  getEngineSampleRate: async (): Promise<number> => 44100,
  getKnownEngineSampleRate: (): number => 44100,
}));

import { configureTransitionRenderLock, resetTransitionRenderLockForTests, type TransitionRenderLock } from '../../transition-render-lock';
import type { OnsetResult } from '../../audio-feature-service';
import { wrapFramesFor } from '../onset-audio';
import { TrackOnsetsCache, readTrackOnsets, type ReadTrackOnsetsDeps, type TrackOnsetsEngine } from '../read-track-onsets';
import { createTestDatabase, seedProject, seedScene, seedTrack } from '../../../../test/helpers/create-test-database';
import { makeDrumLoop, writePcm16Wav } from './drum-loop-fixture';

const SR = 44100;
const BPM = 140;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-s411-lock-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
const loop = makeDrumLoop({ bpm: BPM, beats: 8, sampleRate: SR });
const loopWav = path.join(tmp, 'loop.wav');
writePcm16Wav(loopWav, loop.samples, SR, 2);
const BUSY = { code: 'ENGINE_ERROR', details: { retryable: true, reason: 'TRANSPORT_PLAYING' } };

let db: Database.Database;
let projectId: string;
let sceneId: string;
let trackId: string;
let lock: TransitionRenderLock;
let stopCueDeck: jest.Mock<() => Promise<void>>;
let stopMainDeck: jest.Mock<() => Promise<void>>;
let withLock: jest.SpiedFunction<TransitionRenderLock['withLock']>;
let sceneRenderOnly: jest.Mock<TrackOnsetsEngine['sceneRenderOnly']>;
let engine: TrackOnsetsEngine;

const detect = async (): Promise<OnsetResult> => {
  const pad = wrapFramesFor(loop.samples.length, SR);
  const onsets = [0, 2, 4, 6].map((b) => (b * 60) / BPM + pad / SR);
  return { success: true, detection: { onsets, count: 4, durationSeconds: 0, sampleRate: SR, channels: 1, threshold: 1.5, minIntervalMs: 30 } };
};

function deps(over: Partial<ReadTrackOnsetsDeps>): ReadTrackOnsetsDeps {
  // No `bounce` override: the production bounceTrack runs, under the real lock.
  return {
    db,
    projectId,
    getEngine: async () => engine,
    tempDir: path.join(tmp, 'temp'),
    detectOnsets: detect,
    resolveSceneEngineId: async () => 'eng-scene',
    freshFreezeStem: async () => null,
    cache: new TrackOnsetsCache(4),
    ...over,
  };
}

beforeEach(async () => {
  db = await createTestDatabase();
  projectId = seedProject(db, { tempo: BPM }).id;
  sceneId = seedScene(db, projectId, { length_bars: 2 }).id;
  trackId = seedTrack(db, { project_id: projectId, scene_id: sceneId, engine_track_id: 'eng-drums', plugin_id: '@signalsandsorcery/drum-generator' }).id;
  db.prepare('UPDATE tracks SET midi_data = ? WHERE id = ? AND project_id = ?').run(JSON.stringify([{ pitch: 36, startTime: 0, duration: 0.5, velocity: 100 }]), trackId, projectId);
  stopCueDeck = jest.fn(async () => undefined);
  stopMainDeck = jest.fn(async () => undefined);
  lock = configureTransitionRenderLock({ deckController: { stopCueDeck, stopMainDeck } });
  withLock = jest.spyOn(lock, 'withLock');
  sceneRenderOnly = jest.fn(async () => ({ ok: true, data: { success: true, outputPath: loopWav, durationSeconds: loop.samples.length / SR, fileSizeBytes: 1 } }));
  engine = { transportGetBPM: async () => ({ ok: true, data: BPM }), sceneRenderOnly, getSceneList: async () => ({ ok: true, data: [] }) };
});
afterEach(() => {
  resetTransitionRenderLockForTests();
  db.close();
});

const untouched = (): void => {
  expect(withLock).not.toHaveBeenCalled();
  expect(stopCueDeck).not.toHaveBeenCalled();
  expect(stopMainDeck).not.toHaveBeenCalled();
  expect(sceneRenderOnly).not.toHaveBeenCalled();
};

describe('readTrackOnsets and the real render lock (S-411 rule 4)', () => {
  it('playing → TRANSPORT_PLAYING busy refusal: the lock is never taken and neither deck is stopped', async () => {
    await expect(readTrackOnsets(trackId, undefined, deps({ isPlaybackBusy: async () => (): boolean => true }))).rejects.toMatchObject(BUSY);
    untouched();
  });

  it('a fresh freeze stem while playing → the reading from the stem: no lock, no stop, no render', async () => {
    const r = await readTrackOnsets(trackId, undefined, deps({
      isPlaybackBusy: async () => (): boolean => true,
      freshFreezeStem: async () => ({ wavPath: loopWav }),
    }));
    expect(r?.onsets.map((o) => o.beat)).toEqual([0, 2, 4, 6].map((b) => expect.closeTo(b, 3)));
    untouched();
  });

  it('a Play pressed after the check but before the lock: the lock steps aside before stopping anything → busy', async () => {
    let calls = 0;
    const busy = (): boolean => calls++ > 0; // false at the check, true at the lock's acquire
    await expect(readTrackOnsets(trackId, undefined, deps({ isPlaybackBusy: async () => busy }))).rejects.toMatchObject(BUSY);
    expect(withLock).toHaveBeenCalledTimes(1);
    expect(stopCueDeck).not.toHaveBeenCalled();
    expect(stopMainDeck).not.toHaveBeenCalled();
    expect(sceneRenderOnly).not.toHaveBeenCalled();
    expect(lock.isHeld()).toBe(false);
  });

  it('another render holds the lock → TRANSITION_RENDER_IN_PROGRESS busy refusal: no second acquire, no stop, no render', async () => {
    let release!: () => void;
    const held = lock.withLock(() => new Promise<void>((r) => { release = r; }), { kind: 'track-freeze' });
    await new Promise((r) => setTimeout(r, 0));
    expect(lock.isHeld()).toBe(true);
    const stopsBefore = stopCueDeck.mock.calls.length + stopMainDeck.mock.calls.length;
    withLock.mockClear();
    await expect(readTrackOnsets(trackId, undefined, deps({ isPlaybackBusy: async () => (): boolean => false }))).rejects.toMatchObject({
      code: 'ENGINE_ERROR',
      details: { retryable: true, reason: 'TRANSITION_RENDER_IN_PROGRESS' },
    });
    expect(withLock).not.toHaveBeenCalled();
    expect(stopCueDeck.mock.calls.length + stopMainDeck.mock.calls.length).toBe(stopsBefore);
    expect(sceneRenderOnly).not.toHaveBeenCalled();
    release();
    await held;
  });

  it('stopped → the bounce under the lock (idle decks are stopped, as for every render), then the reading', async () => {
    const r = await readTrackOnsets(trackId, undefined, deps({ isPlaybackBusy: async () => (): boolean => false }));
    expect(r?.onsets.map((o) => o.beat)).toEqual([0, 2, 4, 6].map((b) => expect.closeTo(b, 3)));
    expect(withLock).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ kind: 'track-bounce-export', stepAsideIf: expect.any(Function) }));
    expect(sceneRenderOnly).toHaveBeenCalledWith('eng-scene', expect.objectContaining({ trackIds: ['eng-drums'], loopBars: 2, bpm: BPM }));
    expect(lock.isHeld()).toBe(false);
  });
});
