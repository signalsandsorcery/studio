/**
 * @jest-environment node
 *
 * set_musical_context contract-lock closure (Migration 078 stroke): the tool
 * previously had NO lock check — an agent could rewrite key/chords/genre on
 * a scene full of tracks, silently desyncing the contract from the audio.
 * Now key/chords/genre writes are refused once the scene has ANY content
 * (tracks / audio_tracks / sample_tracks via countSceneContent); BPM stays
 * unlocked (engine-global, dsl_set_tempo parity).
 *
 * Real in-memory SQLite for the lock predicate (never mock the DB layer);
 * the binding-service write surface is mocked because the assertions are
 * "was the write refused/allowed", not the persistence itself.
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import type Database from 'better-sqlite3';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockBinding = {
  getCurrentProject: jest.fn<any>(),
  setSceneGenre: jest.fn<any>(),
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockEngine = {
  transportSetBPM: jest.fn<any>(),
};

jest.mock('../../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: mockBinding,
}));
jest.mock('../../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => mockEngine),
}));

import {
  createTestDatabase,
  seedProject,
  seedScene,
  seedTrack,
} from '../../../../test/helpers/create-test-database';
import { set_musical_context } from '../../musical-context-tools';

describe('set_musical_context — contract lock (scene has tracks)', () => {
  let db: Database.Database;
  let projectId: string;
  let sceneId: string;

  beforeEach(async () => {
    jest.clearAllMocks();
    db = await createTestDatabase();

    const project = seedProject(db);
    projectId = project.id;
    const scene = seedScene(db, projectId);
    sceneId = scene.id;

    mockBinding.getCurrentProject.mockReturnValue({
      id: projectId,
      name: 'T',
      activeSceneId: sceneId,
    });
    mockBinding.setSceneGenre.mockResolvedValue(undefined);
    mockEngine.transportSetBPM.mockResolvedValue({ ok: true });
  });

  afterEach(() => {
    db.close();
  });

  it('BPM-ONLY writes stay unlocked on a tracked scene', async () => {
    seedTrack(db, { project_id: projectId, scene_id: sceneId });

    const result = await set_musical_context.handler({ bpm: 95 });

    expect(result.success).toBe(true);
    expect(mockEngine.transportSetBPM).toHaveBeenCalledWith(95);
  });
});
