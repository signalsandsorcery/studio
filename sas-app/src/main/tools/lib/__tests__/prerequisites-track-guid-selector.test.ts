/**
 * S-159: a track selector may be the track's DB id (the GUID the inspect tools and the UI hand
 * out) or the sasTrackId the engine stamps on it — for a track in ANY scene, not only the active
 * one. The resolver knows engine ids only, so `track_freeze` by GUID used to answer "Track not
 * found" (brostep pad B, 2026-10-01); mgmt had to fall back to the engine id. The alias is scoped
 * to the current project and only names a LIVE engine track.
 *
 * Real in-memory SQLite + seed data; the engine's track list (every scene's tracks) is a fake.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import type Database from 'better-sqlite3';

let testDb: Database.Database;
let currentProjectId: string | null = null;
let engineTracks: Array<{ id: string; name: string; sasTrackId?: string }> = [];

jest.mock('../../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => ({
    getTrackList: async () => ({ ok: true, data: engineTracks }),
  })),
}));
jest.mock('../../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => (currentProjectId ? { id: currentProjectId } : null),
  },
}));

import { findTrackBySelector } from '../prerequisites';
import { createTestDatabase, seedProject, seedScene, seedSampleTrack, seedTrack } from '../../../../test/helpers/create-test-database';

describe('S-159: track selectors by DB id / sasTrackId', () => {
  let otherProjectTrack: string;
  let staleTrack: string;

  beforeEach(async () => {
    testDb = await createTestDatabase();
    const p = seedProject(testDb, {});
    const other = seedProject(testDb, {});
    const intro = seedScene(testDb, p.id, { name: 'intro' });
    const fminor = seedScene(testDb, p.id, { name: 'f minor' });
    const otherScene = seedScene(testDb, other.id, { name: 'x' });
    seedTrack(testDb, { project_id: p.id, scene_id: intro.id, engine_track_id: '8701', display_name: 'kick' });
    seedTrack(testDb, { project_id: p.id, scene_id: fminor.id, engine_track_id: '8800', display_name: 'pad-1787430261579-v1' });
    staleTrack = seedTrack(testDb, { project_id: p.id, scene_id: fminor.id, engine_track_id: '9999', display_name: 'gone' }).id;
    // The same engine id in another project (ids are not globally unique) — must never be reached.
    otherProjectTrack = seedTrack(testDb, { project_id: other.id, scene_id: otherScene.id, engine_track_id: '8701', display_name: 'kick' }).id;
    seedSampleTrack(testDb, { project_id: p.id, scene_id: intro.id, engine_track_id: '8702', display_name: 'vox chop' } as never);
    currentProjectId = p.id;
    // The engine lists EVERY scene's tracks (track.list walks the whole Edit); "intro" is active.
    engineTracks = [
      { id: '8701', name: 'kick' },
      { id: '8702', name: 'vox chop' },
      { id: '8800', name: 'pad-1787430261579-v1', sasTrackId: 'stamp-8800' },
    ];
  });

  afterEach(() => {
    testDb.close();
  });

  it("the engine's sasTrackId stamp resolves too", async () => {
    const r = await findTrackBySelector('stamp-8800', 'track_freeze');
    expect(r.ok && r.trackId).toBe('8800');
  });

  it("another project's DB id is not an alias (project-scoped) — not found", async () => {
    const r = await findTrackBySelector(otherProjectTrack, 'track_freeze');
    expect(r.ok).toBe(false);
  });

  it('a DB id whose engine track is not live stays not found', async () => {
    const r = await findTrackBySelector(staleTrack, 'track_freeze');
    expect(r.ok).toBe(false);
  });

  it('engine ids and names resolve as before', async () => {
    const byEngine = await findTrackBySelector('8800', 'track_freeze');
    expect(byEngine.ok && byEngine.trackId).toBe('8800');
    const byName = await findTrackBySelector('kick', 'track_freeze');
    expect(byName.ok && byName.trackId).toBe('8701');
  });
});
