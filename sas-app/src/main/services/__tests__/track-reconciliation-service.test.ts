/**
 * Unit tests for the track reconciliation service's PURE core:
 *   - classifyTracks      : the engine → DB diff (ghost / healthy / container /
 *                           deckClone / dbOrphan) + scene mapping.
 *   - selectHealableGhosts: the stability gate that makes auto-surface safe,
 *                           including the race-with-track-creation regression.
 *
 * These need no engine or DB — fixtures in, classification out. The I/O wrappers
 * (scanTrackSync / surfaceGhostTrack / loadDbTrackRows) are covered separately
 * against a seeded in-memory DB.
 */

import type { TrackInfo } from '../../../audio-engine/bridge-interface';
import {
  buildSceneMembership,
  classifyTracks,
  selectHealableGhosts,
  DEFAULT_STABILITY,
  type DbTrackRow,
  type GhostTrack,
  type SceneFolder,
} from '../track-reconciliation-service';

// --- fixtures --------------------------------------------------------------

let nextIndex = 0;
function et(partial: Partial<TrackInfo> & { id: string; name: string }): TrackInfo {
  return {
    index: nextIndex++,
    muted: false,
    solo: false,
    volume: 0.8,
    pan: 0,
    ...partial,
  };
}

function dbRow(partial: Partial<DbTrackRow> & { id: string }): DbTrackRow {
  return {
    engineTrackId: null,
    displayName: 'Row',
    sceneId: null,
    table: 'tracks',
    ...partial,
  };
}

function ghost(partial: Partial<GhostTrack> & { engineId: string }): GhostTrack {
  return {
    sasTrackId: null,
    name: 'g',
    parentId: 'scene-folder-1',
    sceneId: 'scene-1',
    sceneName: 'Verse',
    muted: false,
    ...partial,
  };
}

const SCENE_FOLDERS: ReadonlyMap<string, SceneFolder> = new Map([
  ['scene-folder-1', { id: 'scene-1', name: 'Verse' }],
]);

beforeEach(() => {
  nextIndex = 0;
});

// --- buildSceneMembership (panel-bus hierarchy) -----------------------------

describe('buildSceneMembership', () => {
  it('maps member track ids to DB scenes and ignores unknown engine folders', () => {
    const membership = buildSceneMembership(
      [
        { id: 'scene-folder-1', trackIds: ['1025', '1026'] },
        // A perf_ clone folder the DB doesn't know — contributes nothing.
        { id: 'perf-folder-x', trackIds: ['2000'] },
      ],
      SCENE_FOLDERS,
    );

    expect(membership.get('1025')).toEqual({ id: 'scene-1', name: 'Verse' });
    expect(membership.get('1026')).toEqual({ id: 'scene-1', name: 'Verse' });
    expect(membership.has('2000')).toBe(false);
  });

  it('first scene wins when a track id appears in two scene lists', () => {
    const folders: ReadonlyMap<string, SceneFolder> = new Map([
      ['scene-folder-1', { id: 'scene-1', name: 'Verse' }],
      ['scene-folder-2', { id: 'scene-2', name: 'Chorus' }],
    ]);
    const membership = buildSceneMembership(
      [
        { id: 'scene-folder-1', trackIds: ['1025'] },
        { id: 'scene-folder-2', trackIds: ['1025'] },
      ],
      folders,
    );
    expect(membership.get('1025')).toEqual({ id: 'scene-1', name: 'Verse' });
  });
});

// --- classifyTracks --------------------------------------------------------

describe('classifyTracks', () => {
  it('attributes a ghost under a nested bus folder via scene membership', () => {
    // The track's DIRECT parent is a panel-bus folder (not a scene folder),
    // so the parentId lookup misses — membership (from SceneInfo.trackIds,
    // ancestor-derived engine-side) resolves the scene instead.
    const engine = [et({ id: '1025', name: '808', parentId: 'bus-folder-9' })];
    const membership = buildSceneMembership(
      [{ id: 'scene-folder-1', trackIds: ['1025'] }],
      SCENE_FOLDERS,
    );

    const result = classifyTracks(engine, [], SCENE_FOLDERS, membership);

    expect(result.ghostTracks).toHaveLength(1);
    expect(result.ghostTracks[0]).toMatchObject({
      engineId: '1025',
      sceneId: 'scene-1',
      sceneName: 'Verse',
    });
  });

  it('leaves a bussed ghost scene-less when no membership map is supplied', () => {
    const engine = [et({ id: '1025', name: '808', parentId: 'bus-folder-9' })];
    const result = classifyTracks(engine, [], SCENE_FOLDERS);

    expect(result.ghostTracks).toHaveLength(1);
    expect(result.ghostTracks[0].sceneId).toBeNull();
  });

  it('direct-parent attribution still wins for flat scenes', () => {
    const engine = [et({ id: '1025', name: '808', parentId: 'scene-folder-1' })];
    // Membership deliberately maps to a DIFFERENT scene to prove precedence.
    const folders: ReadonlyMap<string, SceneFolder> = new Map([
      ['scene-folder-1', { id: 'scene-1', name: 'Verse' }],
      ['scene-folder-2', { id: 'scene-2', name: 'Chorus' }],
    ]);
    const membership = buildSceneMembership(
      [{ id: 'scene-folder-2', trackIds: ['1025'] }],
      folders,
    );

    const result = classifyTracks(engine, [], folders, membership);
    expect(result.ghostTracks[0].sceneId).toBe('scene-1');
  });

  it('flags an engine leaf with no DB row as a ghost and resolves its scene', () => {
    const engine = [et({ id: '1025', name: '808', parentId: 'scene-folder-1' })];
    const result = classifyTracks(engine, [], SCENE_FOLDERS);

    expect(result.ghostTracks).toHaveLength(1);
    expect(result.ghostTracks[0]).toMatchObject({
      engineId: '1025',
      name: '808',
      sceneId: 'scene-1',
      sceneName: 'Verse',
    });
    expect(result.healthyCount).toBe(0);
  });

  it('treats an engine track matched by sasTrackId as healthy (not a ghost)', () => {
    const engine = [
      et({ id: '1025', name: 'Bass', parentId: 'scene-folder-1', sasTrackId: 'db-uuid-1' }),
    ];
    const rows = [dbRow({ id: 'db-uuid-1', engineTrackId: '9999', displayName: 'Bass' })];

    const result = classifyTracks(engine, rows, SCENE_FOLDERS);

    expect(result.ghostTracks).toHaveLength(0);
    expect(result.healthyCount).toBe(1);
  });

  it('matches by engine_track_id when sasTrackId is absent', () => {
    const engine = [et({ id: '1025', name: 'Keys', parentId: 'scene-folder-1' })];
    const rows = [dbRow({ id: 'db-uuid-2', engineTrackId: '1025', displayName: 'Keys' })];

    const result = classifyTracks(engine, rows, SCENE_FOLDERS);

    expect(result.ghostTracks).toHaveLength(0);
    expect(result.healthyCount).toBe(1);
  });

  it('falls back to a unique name match (engine-truncated) before flagging a ghost', () => {
    const longName = 'a-very-long-sample-filename-that-the-engine-will-truncate-to-64-c';
    const engine = [et({ id: '1025', name: longName, parentId: 'scene-folder-1' })];
    // DB row has the FULL (longer) name + a stale engine id; no sasTrackId link.
    const rows = [
      dbRow({ id: 'db-uuid-3', engineTrackId: 'stale', displayName: `${longName}haracters.wav` }),
    ];

    const result = classifyTracks(engine, rows, SCENE_FOLDERS);

    expect(result.ghostTracks).toHaveLength(0);
    expect(result.healthyCount).toBe(1);
  });

  it('classifies a scene folder track as a container, never a ghost', () => {
    const engine = [
      et({ id: 'scene-folder-1', name: 'Verse', parentId: undefined }), // the folder itself
      et({ id: '1025', name: 'Bass', parentId: 'scene-folder-1', sasTrackId: 'db-uuid-1' }),
    ];
    const rows = [dbRow({ id: 'db-uuid-1', displayName: 'Bass' })];

    const result = classifyTracks(engine, rows, SCENE_FOLDERS);

    expect(result.containerCount).toBe(1);
    expect(result.ghostTracks).toHaveLength(0);
  });

  it('treats a track that parents other tracks as a container (deck/folder)', () => {
    const engine = [
      et({ id: 'deck-a', name: 'LOOP-A', parentId: undefined }),
      et({ id: 'perf_x', name: 'perf_Bass', parentId: 'deck-a' }),
    ];
    const result = classifyTracks(engine, [], SCENE_FOLDERS);

    expect(result.containerCount).toBe(1); // deck-a (parent of perf_x)
    expect(result.perfClones).toHaveLength(1); // perf_Bass
    expect(result.ghostTracks).toHaveLength(0);
  });

  it('collects perf_* clones as the stale-deck signal, never a ghost', () => {
    const engine = [et({ id: 'p1', name: 'perf_808', parentId: 'deck-b' })];
    const result = classifyTracks(engine, [], SCENE_FOLDERS);

    expect(result.perfClones).toEqual([
      { engineId: 'p1', name: 'perf_808', parentId: 'deck-b' },
    ]);
    expect(result.ghostTracks).toHaveLength(0);
  });

  it('reports a DB row with no engine track as a dbOrphan', () => {
    const engine: TrackInfo[] = []; // engine cleared
    const rows = [dbRow({ id: 'db-uuid-9', engineTrackId: '1025', displayName: 'Lost' })];

    const result = classifyTracks(engine, rows, SCENE_FOLDERS);

    expect(result.dbOrphans).toHaveLength(1);
    expect(result.dbOrphans[0]).toMatchObject({ id: 'db-uuid-9', displayName: 'Lost' });
  });

  it('leaves a ROOT-parented ghost with a null scene (cannot be surfaced)', () => {
    const engine = [et({ id: '1025', name: 'stray', parentId: undefined })];
    const result = classifyTracks(engine, [], SCENE_FOLDERS);

    expect(result.ghostTracks).toHaveLength(1);
    expect(result.ghostTracks[0].sceneId).toBeNull();
  });
});

// --- selectHealableGhosts (the stability gate) -----------------------------

describe('selectHealableGhosts', () => {
  it('does NOT heal a ghost seen only once', () => {
    const ageMap = new Map();
    const healable = selectHealableGhosts([ghost({ engineId: '1025' })], ageMap, 1_000_000);

    expect(healable).toHaveLength(0);
    expect(ageMap.get('1025')).toMatchObject({ scanCount: 1 });
  });

  it('heals a ghost that persists across 2 scans AND past the grace window', () => {
    const ageMap = new Map();
    const g = ghost({ engineId: '1025' });

    // scan 1 at t0
    expect(selectHealableGhosts([g], ageMap, 0)).toHaveLength(0);
    // scan 2 at t0 + 61s — both gates satisfied
    const healable = selectHealableGhosts([g], ageMap, DEFAULT_STABILITY.minAgeMs + 1_000);

    expect(healable).toHaveLength(1);
    expect(healable[0].engineId).toBe('1025');
  });

  it('does NOT heal across 2 scans when still inside the grace window (time gate)', () => {
    const ageMap = new Map();
    const g = ghost({ engineId: '1025' });

    selectHealableGhosts([g], ageMap, 0); // scan 1
    const healable = selectHealableGhosts([g], ageMap, 5_000); // scan 2, only +5s

    expect(healable).toHaveLength(0);
  });

  it('REGRESSION: a fresh track that gets its DB row inside the window is never healed', () => {
    const ageMap = new Map();
    const g = ghost({ engineId: '1025' });

    // Tick 1: the just-created engine track shows up as a ghost (row not written yet).
    selectHealableGhosts([g], ageMap, 0);
    expect(ageMap.has('1025')).toBe(true);

    // Tick 2 (past the grace window): the normal creation flow wrote the DB row,
    // so it's no longer a ghost. It must be pruned and never healed.
    const healable = selectHealableGhosts([], ageMap, DEFAULT_STABILITY.minAgeMs + 1_000);

    expect(healable).toHaveLength(0);
    expect(ageMap.has('1025')).toBe(false);
  });

  it('never heals a ghost with no scene, even when stable', () => {
    const ageMap = new Map();
    const g = ghost({ engineId: '1025', sceneId: null, sceneName: null });

    selectHealableGhosts([g], ageMap, 0);
    const healable = selectHealableGhosts([g], ageMap, DEFAULT_STABILITY.minAgeMs + 1_000);

    expect(healable).toHaveLength(0);
  });

  it('keeps a continuously-present ghost aging across many scans', () => {
    const ageMap = new Map();
    const g = ghost({ engineId: '1025' });

    selectHealableGhosts([g], ageMap, 0);
    selectHealableGhosts([g], ageMap, 10_000);
    selectHealableGhosts([g], ageMap, 20_000);

    expect(ageMap.get('1025')).toMatchObject({ firstSeenAt: 0, scanCount: 3 });
  });
});
