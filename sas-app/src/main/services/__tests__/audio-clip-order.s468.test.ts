/**
 * @jest-environment node
 *
 * S-468 R4 (doc 12 §3.2; L5 audit §2 rows 4, 16): the clear-then-add clip writes never leave a
 * track silent while reporting success.
 *
 * The engine has no per-clip remove (audio.clearClips clears the track), so "add first, then
 * remove the old one" is not possible. The rule instead: a failed clear stops before the add (no
 * stacked clips); a failed add puts the previous clip back and reports the failure, so nothing
 * claims "playing at N" and the offset is not saved.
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
jest.mock('../audio-texture-service', () => ({
  resolveAudioPath: (p: string) => p,
  toRelativePath: (abs: string) => `~rel/${path.basename(abs)}`,
  trimRangeBySamples: (...a: unknown[]) => mockTrimRange(...a),
}));

jest.mock('../../../shared/paths', () => ({
  getConsistentUserDataPath: () => tmpDir,
}));

import {
  setAudioOffsetSamplesCore,
  readClipEditState,
  type AudioClipEditCtx,
} from '../audio-clip-edit-service';
import { PluginDataService } from '../plugin-data-service';
import type { EngineClient } from '../../../audio-engine/engine-client';
import {
  createTestDatabase,
  seedProject,
  seedScene,
  seedTrack,
} from '../../../test/helpers/create-test-database';
import type { PluginCuePoints } from '../../../shared/types/plugin-sdk.types';

// Plugin data lived in the retired music DB (D-672): the host logic under test binds an in-memory stand-in.
jest.mock('../plugin-data-service', () => require('../../../test/helpers/in-memory-plugin-data-service'));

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

describe('S-468 R4: offset nudge', () => {
  it('a failed add re-seats the clip at the PREVIOUS offset, keeps the old offset and throws ENGINE', async () => {
    const w = seedWorld();
    await setAudioOffsetSamplesCore(engine, w.ctx, 4410);
    mockEngine.addAudioClipAtSample.mockClear();
    mockEngine.addAudioClipAtSample
      .mockResolvedValueOnce({ ok: false, error: 'engine busy' })
      .mockResolvedValueOnce({ ok: true });

    await expect(setAudioOffsetSamplesCore(engine, w.ctx, 8820)).rejects.toMatchObject({ code: 'ENGINE' });

    const calls = mockEngine.addAudioClipAtSample.mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual(['eng-stems', w.rawWav, 4410, 44100]);
    expect(readClipEditState(w.ctx).offsetSamples).toBe(4410);
  });

  it('a failed clear stops before the add (never stacks a second clip) and keeps the old offset', async () => {
    const w = seedWorld();
    mockEngine.clearAudioClips.mockResolvedValueOnce({ ok: false, error: 'rpc down' });

    await expect(setAudioOffsetSamplesCore(engine, w.ctx, 4410)).rejects.toMatchObject({ code: 'ENGINE' });

    expect(mockEngine.addAudioClipAtSample).not.toHaveBeenCalled();
    expect(readClipEditState(w.ctx).offsetSamples).toBe(0);
  });

  it('success still persists the new offset', async () => {
    const w = seedWorld();
    await expect(setAudioOffsetSamplesCore(engine, w.ctx, 4410)).resolves.toEqual({ changed: true, appliedSamples: 4410 });
    expect(readClipEditState(w.ctx).offsetSamples).toBe(4410);
  });
});

describe('S-468 R4: writeAudioClip (source contract)', () => {
  const fs = jest.requireActual<typeof import('fs')>('fs');
  const host = fs.readFileSync(path.resolve(__dirname, '../plugin-host-impl.ts'), 'utf8');

  it('writeAudioClip reads the clear result and restores the previous clip on a failed add', () => {
    expect(host).toContain('const cleared = await engine.clearAudioClips(trackId);');
    expect(host).toContain('await this.restorePreviousAudioClip(engine, trackId, dbId);');
  });

});
