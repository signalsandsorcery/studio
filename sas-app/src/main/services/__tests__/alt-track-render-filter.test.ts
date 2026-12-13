/**
 * @jest-environment node
 *
 * alt-track-render-filter — the include-list that makes a scene render bake
 * exactly ONE member per alt group.
 *
 * WHY IT EXISTS (guarded here): the C++ SceneRenderer force-unmutes every
 * track before rendering, so the live round-robin's engine mutes never reach
 * a render. Without this filter loop-b bakes / previews / exports would stack
 * every alternative.
 *
 * The other load-bearing property is the NEGATIVE one: a scene with no
 * alternatives must produce NO `trackIds` key at all, keeping every existing
 * render payload (and its cache entry) byte-identical.
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import type Database from 'better-sqlite3';
import type { PanelBusInfo } from '../../../audio-engine/bridge-interface';

type MockFn = jest.Mock<(...args: never[]) => unknown>;

let testDb: Database.Database;
let mockEngine: { getSceneInfo: MockFn; listPanelBuses: MockFn };
let boundProject: { id: string } | null;

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockImplementation(() => Promise.resolve(mockEngine)),
  onSharedEngineEvent: jest.fn().mockReturnValue(() => {}),
}));

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: () => boundProject },
}));

import { altTrackRenderOptions } from '../alt-track-render-filter';
import { groupTracksAsAlternatives } from '../alt-track-group-service';

const PROJECT = 'p-filter';
const SCENE = 's-filter';
const SCENE_ENGINE_ID = '2001';

function seedDb(): Database.Database {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const DatabaseCtor = require('better-sqlite3') as typeof import('better-sqlite3');
  const db = new DatabaseCtor(':memory:');
  db.exec(`
    CREATE TABLE tracks (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, scene_id TEXT,
      engine_track_id TEXT, display_name TEXT NOT NULL, plugin_id TEXT,
      muted INTEGER DEFAULT 0, alt_group_id TEXT, alt_group_order INTEGER,
      created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE audio_tracks (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, scene_id TEXT, engine_track_id TEXT
    );
    CREATE TABLE sample_tracks (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, scene_id TEXT, engine_track_id TEXT
    );
    CREATE TABLE loop_sections (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, engine_item_id TEXT
    );
  `);
  db.prepare(`INSERT INTO loop_sections (id, project_id, engine_item_id) VALUES (?, ?, ?)`)
    .run(SCENE, PROJECT, SCENE_ENGINE_ID);
  return db;
}

function seedTrack(id: string, opts: { muted?: number } = {}): void {
  testDb
    .prepare(
      `INSERT INTO tracks (id, project_id, scene_id, engine_track_id, display_name, plugin_id, muted)
       VALUES (?, ?, ?, ?, ?, '@sas/synth', ?)`
    )
    .run(id, PROJECT, SCENE, `eng-${id}`, `Track ${id}`, opts.muted ?? 0);
}

describe('altTrackRenderOptions', () => {
  beforeEach(() => {
    testDb = seedDb();
    boundProject = { id: PROJECT };
    mockEngine = { getSceneInfo: jest.fn() as MockFn, listPanelBuses: jest.fn() as MockFn };
    mockEngine.getSceneInfo.mockResolvedValue({ ok: false } as never);
    mockEngine.listPanelBuses.mockResolvedValue({ ok: true, data: [] } as never);
  });

  afterEach(() => {
    testDb.close();
  });

  it('returns NO trackIds key for a scene without alternatives (byte-identical renders)', async () => {
    seedTrack('a');
    seedTrack('b');
    const opts = await altTrackRenderOptions(SCENE);
    expect(opts).toEqual({});
    expect('trackIds' in opts).toBe(false);
  });

  it('falls back to no filter when nothing is bound or the scene is unknown', async () => {
    seedTrack('lead');
    seedTrack('leadAlt');
    groupTracksAsAlternatives(testDb, PROJECT, SCENE, ['lead', 'leadAlt']);

    expect(await altTrackRenderOptions('unknown-scene')).toEqual({});
    boundProject = null;
    expect(await altTrackRenderOptions(SCENE)).toEqual({});
  });

  it('degrades to no-filter instead of emitting an empty include-list', async () => {
    // Pathological: the bake member has no engine id, so subtracting the
    // excluded alternative would leave []. The C++ filter reads an empty list
    // as "render everything", so emitting it would silently undo the
    // exclusion — the helper must omit `trackIds` entirely instead.
    seedTrack('lead');
    seedTrack('leadAlt');
    groupTracksAsAlternatives(testDb, PROJECT, SCENE, ['lead', 'leadAlt']);
    testDb.prepare('UPDATE tracks SET engine_track_id = NULL WHERE id = ?').run('lead');

    const opts = await altTrackRenderOptions(SCENE);
    expect(opts).toEqual({});
    expect(opts.trackIds).toBeUndefined();
  });
});

/**
 * Panel buses on the include-list (2026-08-16 fix).
 *
 * The C++ `trackIds` filter keeps ONLY the ids we list, and a panel bus is a
 * submix FOLDER that `findSceneTracks` gave its own render bit so leaves sum
 * THROUGH the bus FX chain (docs/panel-bus.md §4 fact 2). A leaf-only list
 * therefore dropped the folder bit and baked the scene DRY of every panel bus
 * — silently, for any scene that had both alternatives and a bus.
 */
describe('altTrackRenderOptions — panel buses', () => {
  const BUS_FOLDER = 'folder-drums';

  function bus(overrides: Partial<PanelBusInfo> = {}): PanelBusInfo {
    return {
      panelBusId: `bus:@sas/synth:${SCENE}`,
      engineFolderId: BUS_FOLDER,
      generatorType: 'synth',
      trackIds: ['eng-lead', 'eng-leadAlt'],
      ...overrides,
    };
  }

  beforeEach(() => {
    testDb = seedDb();
    boundProject = { id: PROJECT };
    mockEngine = { getSceneInfo: jest.fn() as MockFn, listPanelBuses: jest.fn() as MockFn };
    mockEngine.getSceneInfo.mockResolvedValue({ ok: false } as never);
    mockEngine.listPanelBuses.mockResolvedValue({ ok: true, data: [] } as never);
  });

  afterEach(() => {
    testDb.close();
  });

  it('never emits a folder-only list (the empty-include guard reads leaves)', async () => {
    // Same pathological setup as the leaf guard above, but with a bus in the
    // scene: a list of nothing but folder ids is non-empty to the C++ filter,
    // so it would sail past the guard and render silence instead of degrading
    // to an unfiltered render.
    seedTrack('lead');
    seedTrack('leadAlt');
    groupTracksAsAlternatives(testDb, PROJECT, SCENE, ['lead', 'leadAlt']);
    testDb.prepare('UPDATE tracks SET engine_track_id = NULL WHERE id = ?').run('lead');
    mockEngine.listPanelBuses.mockResolvedValue({ ok: true, data: [bus()] } as never);

    const opts = await altTrackRenderOptions(SCENE);
    expect(opts).toEqual({});
  });

  it('leaves a scene without alternatives completely unfiltered', async () => {
    // The bus fix must not create a filter where there was none: a scene with
    // no alt group still returns {} so its render payload (and cache entry)
    // stays byte-identical.
    seedTrack('lead');
    seedTrack('bass');
    mockEngine.listPanelBuses.mockResolvedValue({ ok: true, data: [bus()] } as never);

    expect(await altTrackRenderOptions(SCENE)).toEqual({});
  });
});
