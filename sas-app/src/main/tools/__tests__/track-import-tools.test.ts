/**
 * Integration tests for import_track_from_scene.
 *
 * Per sas-app/CLAUDE.md: real in-memory SQLite with seed data; only the audio
 * engine and the project-binding singleton's engine-facing reads are mocked.
 * Asserts the faithful DB copy, project_id scoping, the harmonic/length gate,
 * and the self-import guard.
 */

import type Database from 'better-sqlite3';

let mockTestDb: Database.Database;

const mockEngine = {
  getSceneList: jest.fn(),
  copyTrackToScene: jest.fn(),
  createTrack: jest.fn(),
  addAudioClip: jest.fn(),
  createMidiClip: jest.fn(),
  clearMidiClips: jest.fn(),
  deleteTrack: jest.fn(),
  setTrackName: jest.fn(),
};

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockResolvedValue(mockEngine),
}));

const mockPBS = {
  getCurrentProject: jest.fn(),
  listScenesInCurrentProject: jest.fn(),
  getSceneMusicalContext: jest.fn(),
  getTrackMidiData: jest.fn(),
};

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: mockPBS,
}));

import {
  createTestDatabase,
  seedProject,
  seedScene,
  seedTrack,
  seedChordProgression,
  type ProjectSeed,
  type SceneSeed,
} from '../../../test/helpers/create-test-database';
import { import_track_from_scene } from '../track-import-tools';

interface World {
  project: ProjectSeed;
  source: SceneSeed;
  dest: SceneSeed;
  bassId: string;
  bassEngineId: string;
}

/** Seed a project with a source + dest scene; configure the mocks to match. */
async function setupWorld(opts: {
  sourceKey?: { tonic: string; mode: string };
  destKey?: { tonic: string; mode: string };
  sourceBars?: number;
  destBars?: number;
}): Promise<World> {
  mockTestDb = await createTestDatabase();
  const project = seedProject(mockTestDb, { active_scene_id: null });

  const srcCp = seedChordProgression(mockTestDb, {
    project_id: project.id,
    key_tonic: opts.sourceKey?.tonic ?? 'C',
    key_mode: opts.sourceKey?.mode ?? 'major',
  });
  const destCp = seedChordProgression(mockTestDb, {
    project_id: project.id,
    key_tonic: opts.destKey?.tonic ?? 'C',
    key_mode: opts.destKey?.mode ?? 'major',
  });

  const source = seedScene(mockTestDb, project.id, {
    name: '11111111-1111-1111-1111-111111111111',
    display_name: 'Verse',
    length_bars: opts.sourceBars ?? 4,
    chord_progression_id: srcCp.id,
  });
  const dest = seedScene(mockTestDb, project.id, {
    name: '22222222-2222-2222-2222-222222222222',
    display_name: 'Chorus',
    length_bars: opts.destBars ?? 4,
    chord_progression_id: destCp.id,
  });

  const bassEngineId = 'eng-src-bass';
  const bass = seedTrack(mockTestDb, {
    project_id: project.id,
    scene_id: source.id,
    engine_track_id: bassEngineId,
    display_name: 'Bass',
    role: 'bass',
    plugin_id: '@signalsandsorcery/synth-generator',
    content_type: 'midi',
  });
  // Give it a preset blob so we can prove faithful copy.
  mockTestDb.prepare('UPDATE tracks SET preset_state = ?, layer_family = ? WHERE id = ?')
    .run('{"pluginState":"SURGE-BLOB"}', 'harmonic', bass.id);

  // Project: active scene = dest.
  mockPBS.getCurrentProject.mockReturnValue({ id: project.id, activeSceneId: dest.id, tempo: 120 });

  // Engine scene list — name === DB UUID (S&S convention).
  mockEngine.getSceneList.mockResolvedValue({
    ok: true,
    data: [
      { id: 'eng-src', name: source.id, muted: false, solo: false, trackIds: [] },
      { id: 'eng-dest', name: dest.id, muted: false, solo: false, trackIds: [] },
    ],
  });

  // DB scene enrichment for findSceneBySelector.
  mockPBS.listScenesInCurrentProject.mockReturnValue([
    { id: source.id, displayName: 'Verse', key: opts.sourceKey?.tonic ?? 'C', mode: opts.sourceKey?.mode ?? 'major', lengthBars: opts.sourceBars ?? 4 },
    { id: dest.id, displayName: 'Chorus', key: opts.destKey?.tonic ?? 'C', mode: opts.destKey?.mode ?? 'major', lengthBars: opts.destBars ?? 4 },
  ]);

  mockPBS.getSceneMusicalContext.mockImplementation(async (sceneId: string) => {
    if (sceneId === source.id) return { key: opts.sourceKey?.tonic ?? 'C', mode: opts.sourceKey?.mode ?? 'major', genre: null, chords: null, barsPerChord: null };
    return { key: opts.destKey?.tonic ?? 'C', mode: opts.destKey?.mode ?? 'major', genre: null, chords: null, barsPerChord: null };
  });

  mockPBS.getTrackMidiData.mockResolvedValue([
    { pitch: 36, startTime: 0, duration: 1, velocity: 100, channel: 0 },
    { pitch: 36, startTime: 2, duration: 1, velocity: 100, channel: 0 },
  ]);

  mockEngine.copyTrackToScene.mockResolvedValue({ ok: true, data: { trackId: 'new-eng-id' } });
  mockEngine.clearMidiClips.mockResolvedValue({ ok: true });
  mockEngine.createMidiClip.mockResolvedValue({ ok: true, data: 'clip-1' });
  mockEngine.setTrackName.mockResolvedValue({ ok: true });
  mockEngine.deleteTrack.mockResolvedValue({ ok: true });

  return { project, source, dest, bassId: bass.id, bassEngineId };
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('import_track_from_scene — MIDI happy path', () => {

  it('does not touch the source scene', async () => {
    const w = await setupWorld({});
    await import_track_from_scene.handler({ sourceSceneId: w.source.id, trackId: 'Bass' });
    const srcRows = mockTestDb.prepare('SELECT * FROM tracks WHERE scene_id = ? AND project_id = ?').all(w.source.id, w.project.id);
    expect(srcRows).toHaveLength(1); // original untouched
  });
});

describe('import_track_from_scene — harmonic gate', () => {

});

describe('import_track_from_scene — guards', () => {
  // Off a core project the source track's rows were the retired music DB's (D-672): after the scene gates the tool
  // refuses there, in its caught envelope, touching no engine. On a core project it is core-routed (core-track-import.j2).
  it('off a core project refuses after the scene gates, with no engine call', async () => {
    const w = await setupWorld({});
    const res = await import_track_from_scene.handler({ sourceSceneId: w.source.id, trackId: 'Bass' });
    expect(res.success).toBe(false);
    expect(res.remediation?.category).toBe('engine_unreachable');
    expect(res.error).toMatch(/import_track_from_scene: /);
    expect(mockEngine.copyTrackToScene).not.toHaveBeenCalled();
    expect(mockEngine.createTrack).not.toHaveBeenCalled();
  });

  it('rejects importing a scene into itself', async () => {
    const w = await setupWorld({});
    const res = await import_track_from_scene.handler({ sourceSceneId: w.source.id, trackId: 'Bass', destSceneId: w.source.id });
    expect(res.success).toBe(false);
    expect(res.message).toMatch(/same scene/i);
    expect(mockEngine.copyTrackToScene).not.toHaveBeenCalled();
  });

  it('returns a no-project remediation when nothing is bound', async () => {
    const w = await setupWorld({});
    mockPBS.getCurrentProject.mockReturnValue(null);
    const res = await import_track_from_scene.handler({ sourceSceneId: w.source.id, trackId: 'Bass' });
    expect(res.success).toBe(false);
    expect(res.remediation?.category).toBe('no_project_bound');
  });
});

describe('import_track_from_scene — MIDI tiling', () => {
});
