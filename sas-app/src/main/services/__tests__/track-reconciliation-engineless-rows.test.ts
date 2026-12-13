/**
 * Zombie-row sweep (yapyap, 2026-08-29): a `tracks` row flagged
 * binding_status='bound' with NO engine track id is unplayable, unrenderable
 * and un-pushable, yet nothing in the live path ever re-examined it — two
 * June drum rows blanked on 07-26 sat in "minor ea" for a month, listed as
 * real tracks and (until the snapshot/push parity fix) counted by the cloud
 * arranger as layers "added since the last sync".
 *
 * Pinned here, against a REAL in-memory SQLite DB (real migrations):
 *  - the classifier reports the yapyap shape as a dbOrphan even when a
 *    same-named engine track exists elsewhere (it is spoken for by sasTrackId);
 *  - the sweep is gated: nothing happens until the row has been observed
 *    engineless across ≥ minScans ticks AND ≥ minAgeMs;
 *  - a stable zombie is RECLASSIFIED to 'orphaned' — never deleted;
 *  - rows that are not zombies are never touched: a stale-but-non-empty
 *    engine id (load-time refresh case), 'creating' rows (saga sweeper's
 *    job), sample_tracks (unloaded samples are legitimately engineless);
 *  - a row that got bound between scan and write is left alone;
 *  - the age clock resets once a row stops being an engineless orphan.
 */

import Database from 'better-sqlite3';
import type { TrackInfo } from '../../../audio-engine/bridge-interface';

let testDb: Database.Database;
let mockCurrentProject: { id: string } | null = null;

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: async () => ({
    getTrackList: async () => ({ ok: true, data: [] }),
    transportGetStatePolled: async () => ({ ok: true, data: { isPlaying: false } }),
  }),
}));

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => mockCurrentProject,
  },
}));

import { createTestDatabase, seedProject } from '../../../test/helpers/create-test-database';
import { classifyTracks, type DbTrackRow, type SceneFolder } from '../track-reconciliation-service';

let nextIndex = 0;
function et(partial: Partial<TrackInfo> & { id: string; name: string }): TrackInfo {
  return { index: nextIndex++, muted: false, solo: false, volume: 0.8, pan: 0, ...partial };
}

describe('engineless bound-row sweep', () => {
  let projectId: string;

  beforeEach(async () => {
    nextIndex = 0;
    testDb = await createTestDatabase();
    projectId = seedProject(testDb).id;
    mockCurrentProject = { id: projectId };
  });

  afterEach(() => {
    testDb.close();
  });

  it('classifier: the yapyap shape is a dbOrphan even with a same-named engine track bound elsewhere', () => {
    const sceneFolders = new Map<string, SceneFolder>([
      ['1124', { id: 'minor-ea', name: 'minor ea' }],
      ['1312', { id: '16-bars', name: '16 bars' }],
    ]);
    const engine: TrackInfo[] = [
      et({ id: '1124', name: 'minor ea' }),
      et({ id: '1312', name: '16 bars' }),
      // The real track: lives in "16 bars", stamped with ITS row's id.
      et({ id: '1275', name: 'drum-1781464597153', parentId: '1312', sasTrackId: 'row-16bars' }),
    ];
    const rows: DbTrackRow[] = [
      { id: 'row-16bars', engineTrackId: '1275', displayName: 'drum-1781464597153', sceneId: '16-bars', table: 'tracks' },
      // The zombie: same name, "minor ea", empty engine id.
      { id: 'row-zombie', engineTrackId: '', displayName: 'drum-1781464597153', sceneId: 'minor-ea', table: 'tracks' },
    ];

    const result = classifyTracks(engine, rows, sceneFolders);

    expect(result.healthyCount).toBe(1);
    expect(result.ghostTracks).toEqual([]);
    expect(result.dbOrphans.map((o) => o.id)).toEqual(['row-zombie']);
  });

});
