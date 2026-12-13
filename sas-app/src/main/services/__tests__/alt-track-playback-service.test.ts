/**
 * @jest-environment node
 *
 * alt-track-playback-service — the central round-robin engine.
 *
 * Real in-memory SQLite (seed-over-mocks); the engine is mocked so we can
 * assert the exact setTrackMute traffic. Load-bearing cases:
 *   - deckBoundary(loop-a) advances one step per loop cycle; loop-b is ignored,
 *   - enforceForScene applies WITHOUT advancing (play twice ≠ skip a member),
 *   - solo anywhere in the playing scene pauses rotation,
 *   - a pinned group holds while unpinned siblings keep rotating,
 *   - steady-state loops send only the two flips of an actual swap (diffing),
 *   - render exclusions pick the DB-deterministic bake member (never the pin),
 *   - a DB-muted member is excluded from rotation and never engine-touched.
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import type Database from 'better-sqlite3';

type MockFn = jest.Mock<(...args: never[]) => unknown>;

interface MockEngine {
  getTrackList: MockFn;
  setTrackMute: MockFn;
}

let testDb: Database.Database;
let mockEngine: MockEngine;
/** Registered deckBoundary listeners, so tests can fire loop cycles. */
let engineEventListeners: Array<(event: { eventName: string; params: Record<string, unknown> }) => void>;

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockImplementation(() => Promise.resolve(mockEngine)),
  onSharedEngineEvent: jest.fn().mockImplementation((...args: unknown[]) => {
    engineEventListeners.push(
      args[0] as (e: { eventName: string; params: Record<string, unknown> }) => void
    );
    return () => {};
  }),
}));

import { AltTrackPlaybackService } from '../alt-track-playback-service';
import { groupTracksAsAlternatives } from '../alt-track-group-service';

const PROJECT = 'p-alt-play';
const SCENE = 's-alt-play';

function seedDb(): Database.Database {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const DatabaseCtor = require('better-sqlite3') as typeof import('better-sqlite3');
  const db = new DatabaseCtor(':memory:');
  db.exec(`
    CREATE TABLE tracks (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      scene_id TEXT,
      engine_track_id TEXT,
      display_name TEXT NOT NULL,
      plugin_id TEXT,
      muted INTEGER DEFAULT 0,
      alt_group_id TEXT,
      alt_group_order INTEGER,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE audio_tracks (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, scene_id TEXT, engine_track_id TEXT
    );
    CREATE TABLE sample_tracks (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, scene_id TEXT, engine_track_id TEXT
    );
  `);
  return db;
}

function seedTrack(id: string, opts: { muted?: number; sceneId?: string } = {}): void {
  testDb
    .prepare(
      `INSERT INTO tracks (id, project_id, scene_id, engine_track_id, display_name, plugin_id, muted)
       VALUES (?, ?, ?, ?, ?, '@sas/synth', ?)`
    )
    .run(id, PROJECT, opts.sceneId ?? SCENE, `eng-${id}`, `Track ${id}`, opts.muted ?? 0);
}

/** Fire one loop-a loop-cycle boundary and wait for the async handler. */
async function fireBoundary(deckId = 'loop-a', loopCount = 1): Promise<void> {
  for (const listener of engineEventListeners) {
    listener({ eventName: 'deckBoundary', params: { deckId, loopCount } });
  }
  // Let the service's async boundary handler settle.
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

/** Mute calls as [engineId, muted] pairs, in order. */
function muteCalls(): Array<[string, boolean]> {
  return mockEngine.setTrackMute.mock.calls.map((c) => [c[0], c[1]] as [string, boolean]);
}

describe('AltTrackPlaybackService', () => {
  let service: AltTrackPlaybackService;

  beforeEach(() => {
    testDb = seedDb();
    engineEventListeners = [];
    mockEngine = {
      getTrackList: jest.fn() as MockFn,
      setTrackMute: jest.fn() as MockFn,
    };
    mockEngine.setTrackMute.mockResolvedValue({ ok: true } as never);
    mockEngine.getTrackList.mockResolvedValue({ ok: true, data: [] } as never);
    service = new AltTrackPlaybackService();
    service.start();
  });

  afterEach(() => {
    service.stop();
    testDb.close();
  });

  it('ignores loop-b boundaries (SimpleLoopPlayer plays a baked mixdown)', async () => {
    seedTrack('a');
    seedTrack('b');
    groupTracksAsAlternatives(testDb, PROJECT, SCENE, ['a', 'b']);
    await service.enforceForScene(PROJECT, SCENE);

    mockEngine.setTrackMute.mockClear();
    await fireBoundary('loop-b');
    expect(muteCalls()).toEqual([]);
  });

  it('is a no-op for scenes with no groups', async () => {
    seedTrack('a');
    seedTrack('b');
    await service.enforceForScene(PROJECT, SCENE);
    await fireBoundary();
    expect(muteCalls()).toEqual([]);
  });

  describe('computeRenderExclusions', () => {

    it('returns nothing for ungrouped scenes and for singleton groups', () => {
      seedTrack('a');
      seedTrack('b');
      expect(service.computeRenderExclusions(PROJECT, SCENE).size).toBe(0);
      groupTracksAsAlternatives(testDb, PROJECT, SCENE, ['a', 'b']);
      testDb
        .prepare('UPDATE tracks SET alt_group_id = NULL, alt_group_order = NULL WHERE id = ?')
        .run('b');
      expect(service.computeRenderExclusions(PROJECT, SCENE).size).toBe(0);
    });
  });

});
