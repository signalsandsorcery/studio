/**
 * @jest-environment node
 *
 * Tier-B 3 — audio-clip editing (trim / offset / cue reads) through the
 * extracted audio-clip-edit-service, plus the three agent tools over it.
 *
 * Real in-memory SQLite + REAL PluginDataService (the scene-data keys are
 * the contract shared with the panels); engine + audio-texture DSP helpers
 * mocked. The trim DSP itself (sas-audio-tool) is out of scope — its
 * invocation contract is asserted, its output faked.
 */

import Database from 'better-sqlite3';
import * as os from 'os';
import * as path from 'path';
import * as fsSync from 'fs';

let testDb: Database.Database;

const mockEngine = {
  getTrackList: jest.fn(),
  clearAudioClips: jest.fn(),
  addAudioClip: jest.fn(),
  addAudioClipAtSample: jest.fn(),
};
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => mockEngine),
}));

const mockProjectBindingService = { getCurrentProject: jest.fn() };
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: mockProjectBindingService,
}));

let tmpDir: string;
const mockTrimRange = jest.fn();
jest.mock('../../services/audio-texture-service', () => ({
  resolveAudioPath: (p: string) => p,
  toRelativePath: (abs: string) => `~rel/${path.basename(abs)}`,
  trimRangeBySamples: (...a: unknown[]) => mockTrimRange(...a),
}));

jest.mock('../../../shared/paths', () => ({
  getConsistentUserDataPath: () => tmpDir,
}));

import {
  shiftCuesForTrim,
  setAudioOffsetSamplesCore,
  commitTrimWindowCore,
  readClipEditState,
  type AudioClipEditCtx,
} from '../../services/audio-clip-edit-service';
import { PluginDataService } from '../../services/plugin-data-service';
import { track_audio_cues, track_audio_offset, track_audio_trim } from '../track-operations';
import type { EngineClient } from '../../../audio-engine/engine-client';
import {
  createTestDatabase,
  seedProject,
  seedScene,
  seedTrack,
} from '../../../test/helpers/create-test-database';
import type { PluginCuePoints } from '../../../shared/types/plugin-sdk.types';
import { LegacyDatabaseRetiredError } from '../../../music-engine/legacy-db-retirement';

// Plugin data lived in the retired music DB (D-672): the host logic under test binds an in-memory stand-in.
jest.mock('../../services/plugin-data-service', () => require('../../../test/helpers/in-memory-plugin-data-service'));

const STEMS = '@signalsandsorcery/stems';
const engine = mockEngine as unknown as EngineClient;

const RAW_CUES: PluginCuePoints = {
  schema: 1,
  sample_rate: 44100,
  detected_bpm: 120,
  downbeat_sample: 22050,
  beats: [0, 22050, 44100, 66150, 88200],
  detected_at: '2026-07-26T00:00:00.000Z',
};

interface World {
  ctx: AudioClipEditCtx;
  ds: PluginDataService;
  rawWav: string;
}

function seedWorld(): World {
  const project = seedProject(testDb);
  const scene = seedScene(testDb, project.id, { display_name: 'Verse', length_bars: 4 });
  const track = seedTrack(testDb, {
    project_id: project.id,
    scene_id: scene.id,
    engine_track_id: 'eng-stems',
    display_name: 'Stems 1',
    role: null,
    plugin_id: STEMS,
  });
  mockProjectBindingService.getCurrentProject.mockReturnValue({
    id: project.id,
    name: project.name,
    projectPath: null,
  });
  mockEngine.getTrackList.mockResolvedValue({
    ok: true,
    data: [{ id: 'eng-stems', name: 'Stems 1', muted: false, soloed: false }],
  });
  const ctx: AudioClipEditCtx = {
    projectId: project.id,
    pluginId: STEMS,
    sceneId: scene.id,
    dbId: track.id,
    engineTrackId: 'eng-stems',
  };
  const ds = new PluginDataService(STEMS, project.id);
  const rawWav = path.join(tmpDir, 'take.wav');
  fsSync.writeFileSync(rawWav, 'RIFF');
  ds.set('scene', scene.id, `track:${track.id}:raw_audio_file_path`, rawWav);
  ds.set('scene', scene.id, `track:${track.id}:audio_file_path`, rawWav);
  ds.set('scene', scene.id, `track:${track.id}:raw_cue_points`, RAW_CUES);
  ds.set('scene', scene.id, `track:${track.id}:cue_points`, RAW_CUES);
  return { ctx, ds, rawWav };
}

beforeEach(async () => {
  jest.clearAllMocks();
  testDb = await createTestDatabase();
  tmpDir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'sas-audio-edit-'));
  mockEngine.clearAudioClips.mockResolvedValue({ ok: true });
  mockEngine.addAudioClip.mockResolvedValue({ ok: true, data: 'clip-1' });
  mockEngine.addAudioClipAtSample.mockResolvedValue({ ok: true });
  mockTrimRange.mockImplementation(async (args: { outputPath: string }) => {
    fsSync.writeFileSync(args.outputPath, 'RIFF-trimmed');
    return { success: true };
  });
});

afterEach(() => {
  testDb.close();
  fsSync.rmSync(tmpDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// shiftCuesForTrim (pure)
// ---------------------------------------------------------------------------

describe('shiftCuesForTrim', () => {
  it('shifts surviving beats by -start and keeps an in-window downbeat', () => {
    const out = shiftCuesForTrim(RAW_CUES, 22050, 44100);
    expect(out).not.toBeNull();
    // Exclusive upper bound: raw 66150 → 44100 is NOT < durationSamples.
    expect(out?.beats).toEqual([0, 22050]);
    expect(out?.downbeat_sample).toBe(0);
    expect(out?.sample_rate).toBe(44100);
  });

  it('falls back to the first surviving beat when the downbeat left the window', () => {
    const out = shiftCuesForTrim(RAW_CUES, 44100, 44100);
    // downbeat 22050 is before the window → falls to first surviving beat (0).
    expect(out?.downbeat_sample).toBe(0);
    expect(out?.beats).toEqual([0, 22050]);
  });

  it('null in → null out', () => {
    expect(shiftCuesForTrim(null, 0, 100)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// setAudioOffsetSamplesCore
// ---------------------------------------------------------------------------

describe('setAudioOffsetSamplesCore', () => {
  it('persists the signed offset and re-seats the clip at the clamped sample position', async () => {
    const w = seedWorld();
    const res = await setAudioOffsetSamplesCore(engine, w.ctx, -500);
    // This stub engine does not echo sourceOffsetSamples (an engine older than S-475): applied 0.
    expect(res).toEqual({ changed: true, appliedSamples: 0 });
    // Signed value persists (the scrubber renders it)…
    expect(readClipEditState(w.ctx).offsetSamples).toBe(-500);
    // …and the engine is asked (S-474) to place the clip at 0 skipping its first 500 frames, in the cue sample domain.
    expect(mockEngine.addAudioClipAtSample).toHaveBeenCalledWith('eng-stems', w.rawWav, 0, 44100, { frames: 500, sampleRate: 44100 });
  });

  it('skips the engine round-trip when the offset is unchanged', async () => {
    const w = seedWorld();
    await setAudioOffsetSamplesCore(engine, w.ctx, 4410);
    mockEngine.clearAudioClips.mockClear();
    mockEngine.addAudioClipAtSample.mockClear();
    const res = await setAudioOffsetSamplesCore(engine, w.ctx, 4410);
    expect(res.changed).toBe(false);
    expect(mockEngine.clearAudioClips).not.toHaveBeenCalled();
    expect(mockEngine.addAudioClipAtSample).not.toHaveBeenCalled();
  });

  it('rejects non-integer offsets', async () => {
    const w = seedWorld();
    await expect(setAudioOffsetSamplesCore(engine, w.ctx, 1.5)).rejects.toThrow(/finite integer/);
  });
});

// ---------------------------------------------------------------------------
// commitTrimWindowCore
// ---------------------------------------------------------------------------

describe('commitTrimWindowCore', () => {
  it('slices the RAW file, shifts cues, re-seats at 0, resets offset, persists keys', async () => {
    const w = seedWorld();
    w.ds.set('scene', w.ctx.sceneId, `track:${w.ctx.dbId}:offset_samples`, 4410);

    const res = await commitTrimWindowCore(engine, w.ctx, 22050, 44100, { projectPath: null });
    expect(res.filePath).toMatch(/^~rel\/take_processed_/);
    expect(res.cuePoints?.beats).toEqual([0, 22050]);

    // DSP invoked on the RAW file with the exact window.
    expect(mockTrimRange).toHaveBeenCalledWith(
      expect.objectContaining({ inputPath: w.rawWav, startSample: 22050, durationSamples: 44100 }),
    );
    // Clip re-seated at position 0 on the PROCESSED file.
    expect(mockEngine.clearAudioClips).toHaveBeenCalledWith('eng-stems');
    const addedPath = mockEngine.addAudioClip.mock.calls[0][1] as string;
    expect(addedPath).toContain('take_processed_');
    expect(mockEngine.addAudioClip.mock.calls[0][2]).toBe(0);

    const state = readClipEditState(w.ctx);
    expect(state.audioFilePath).toBe(res.filePath);
    expect(state.offsetSamples).toBe(0);
    expect(state.trimWindow).toEqual({ start_sample: 22050, duration_samples: 44100 });
    expect(state.cuePoints?.beats).toEqual([0, 22050]);
    // RAW source untouched — re-trimming stays possible.
    expect(state.rawAudioFilePath).toBe(w.rawWav);
    expect(fsSync.readFileSync(w.rawWav, 'utf8')).toBe('RIFF');
  });

  it('refuses tracks without a raw source', async () => {
    const w = seedWorld();
    w.ds.delete('scene', w.ctx.sceneId, `track:${w.ctx.dbId}:raw_audio_file_path`);
    await expect(commitTrimWindowCore(engine, w.ctx, 0, 100)).rejects.toThrow(
      /no raw_audio_file_path/,
    );
    expect(mockTrimRange).not.toHaveBeenCalled();
  });

  it('propagates DSP failure without touching the engine clip', async () => {
    const w = seedWorld();
    mockTrimRange.mockResolvedValue({ success: false, error: 'ffmpeg exploded' });
    await expect(commitTrimWindowCore(engine, w.ctx, 0, 100)).rejects.toThrow(/ffmpeg exploded/);
    expect(mockEngine.clearAudioClips).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Tools over the core
// ---------------------------------------------------------------------------

describe('track_audio_cues / track_audio_offset / track_audio_trim', () => {
  // Off a core project the track's row was the retired music DB's (D-672): each tool refuses after its gates (the services
  // above keep their own cases). On a core project they are core-routed (core-clip-edit-handlers.s637).
  it.each([
    ['track_audio_cues', () => track_audio_cues.handler({ track: 'Stems 1' })],
    ['track_audio_offset', () => track_audio_offset.handler({ track: 'Stems 1', offsetSamples: 100 })],
    ['track_audio_trim', () => track_audio_trim.handler({ track: 'Stems 1', startSample: 0, endSample: 1000 })],
  ])('%s refuses off a core project', async (_name, run) => {
    seedWorld();
    await expect(run()).rejects.toBeInstanceOf(LegacyDatabaseRetiredError);
  });

});
