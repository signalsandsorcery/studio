/**
 * @jest-environment node
 *
 * S-258 — the shared single-track bounce recipe: findTrackScene finds a track's OWN scene in tracks /
 * audio_tracks / sample_tracks, always project-scoped (engine ids repeat across projects); bounceTrack
 * renders only that track with the scene's bars + meter, as heard, under the render lock.
 */
import type Database from 'better-sqlite3';

const mockWithLock = jest.fn(async (fn: () => Promise<unknown>, _opts?: unknown): Promise<unknown> => fn());
jest.mock('../transition-render-lock', () => ({
  getTransitionRenderLock: () => ({ withLock: mockWithLock }),
}));
jest.mock('../engine-sample-rate', () => ({
  getEngineSampleRate: jest.fn(async () => 44100),
}));

import { bounceTrack, findTrackScene, type TrackBounceEngine } from '../track-bounce';
import { createTestDatabase, seedProject, seedScene, seedTrack } from '../../../test/helpers/create-test-database';

let db: Database.Database;
beforeEach(async () => {
  db = await createTestDatabase();
  mockWithLock.mockClear();
});
afterEach(() => db.close());

describe('findTrackScene', () => {
  it("the track's own scene, never another project's track with the same engine id", () => {
    const a = seedProject(db);
    const b = seedProject(db);
    const sceneA = seedScene(db, a.id, { display_name: 'A', length_bars: 8, time_signature: '6/8' });
    const sceneB = seedScene(db, b.id, { display_name: 'B', length_bars: 2 });
    seedTrack(db, { project_id: a.id, scene_id: sceneA.id, engine_track_id: 'engine-1', display_name: 'Lead', role: 'lead' });
    seedTrack(db, { project_id: b.id, scene_id: sceneB.id, engine_track_id: 'engine-1', display_name: 'Lead', role: 'lead' });
    expect(findTrackScene(db, a.id, 'engine-1')).toEqual({ found: true, scene: expect.objectContaining({ id: sceneA.id, length_bars: 8, time_signature: '6/8' }) });
    expect(findTrackScene(db, b.id, 'engine-1').scene?.id).toBe(sceneB.id);
    expect(findTrackScene(db, a.id, 'engine-unknown')).toEqual({ found: false, scene: null });
  });

  it('a track with no scene is found, with no scene', () => {
    const a = seedProject(db);
    const scene = seedScene(db, a.id, { display_name: 'A' });
    const t = seedTrack(db, { project_id: a.id, scene_id: scene.id, engine_track_id: 'engine-2', display_name: 'Loose', role: 'lead' });
    db.prepare('UPDATE tracks SET scene_id = NULL WHERE id = ? AND project_id = ?').run(t.id, a.id);
    expect(findTrackScene(db, a.id, 'engine-2')).toEqual({ found: true, scene: null });
  });
});

describe('bounceTrack', () => {
  const engine = (): TrackBounceEngine & { sceneRenderOnly: jest.Mock; transportGetBPM: jest.Mock } => ({
    sceneRenderOnly: jest.fn(async () => ({ ok: true, data: { success: true, outputPath: '/cache/x.wav', durationSeconds: 6, fileSizeBytes: 9, peakDb: -9.5 } })),
    transportGetBPM: jest.fn(async () => ({ ok: true, data: 90 })),
  });

  it('renders only the track with the meter, as heard, under the track-bounce lock', async () => {
    const e = engine();
    const out = await bounceTrack(e, { engineSceneId: 'es', engineTrackId: 'et', lengthBars: 8, timeSignature: '3/4' });
    expect(e.sceneRenderOnly).toHaveBeenCalledWith('es', expect.objectContaining({
      trackIds: ['et'], loopBars: 8, timeSigNumerator: 3, timeSigDenominator: 4, sampleRate: 44100, bpm: 90,
      normaliseByRMS: false, peakLimitEnabled: false, endAllowanceSeconds: 0, restorePluginState: true,
    }));
    expect(mockWithLock.mock.calls[0][1]).toMatchObject({ kind: 'track-bounce-export' });
    expect(out).toEqual({ renderedPath: '/cache/x.wav', durationSeconds: 6, peakDb: -9.5, bpm: 90, sampleRate: 44100 });
  });

  it('no meter → the engine default (no time-signature fields); no bars → the engine default', async () => {
    const e = engine();
    await bounceTrack(e, { engineSceneId: 'es', engineTrackId: 'et', lengthBars: null, timeSignature: null });
    const opts = e.sceneRenderOnly.mock.calls[0][1] as Record<string, unknown>;
    expect(opts.timeSigNumerator).toBeUndefined();
    expect(opts.timeSigDenominator).toBeUndefined();
    expect(opts.loopBars).toBeUndefined();
  });

  it("a failed render throws the engine's reason", async () => {
    const e = engine();
    e.sceneRenderOnly.mockResolvedValue({ ok: true, data: { success: false, outputPath: '', durationSeconds: 0, fileSizeBytes: 0, errorMessage: 'empty scene' } });
    await expect(bounceTrack(e, { engineSceneId: 'es', engineTrackId: 'et', lengthBars: 4, timeSignature: '4/4' })).rejects.toThrow('empty scene');
  });
});
