/**
 * @jest-environment node
 *
 * S-374 (D-166) — a scene's LEVEL: storage (scene-level-store), the service (scene-level-service: S-591C, no legacy
 * project is ever bound, so it holds no level and only probes and maps engine ids) and the card meters' stream
 * (scene-level-stream). Real in-memory
 * SQLite with the full migrations; the engine is a fake with the S-374 engine's exact shapes
 * (shape-checked against sas-audio-engine IPCServer.cpp `scene.setVolume` / `scene.getVolume` /
 * `scene.getLevels` / `scene.setLevelStreaming`, the `sceneStateChanged {property: 'volume'}` echo
 * and the batched `sceneLevels` event keyed by the scene folder id).
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import type Database from 'better-sqlite3';

import type { BridgeResult, SceneInfo } from '../../../audio-engine/bridge-interface';
import { createTestDatabase, seedProject, seedScene } from '../../../test/helpers/create-test-database';
import {
  SCENE_LEVEL_KEY,
  SCENE_LEVEL_NS,
  clampSceneLevelDb,
  readSceneLevelDb,
  readSceneLevels,
  sceneLevelLinear,
  writeSceneLevelDb,
} from '../scene-level-store';
import { SceneLevelService, type SceneLevelEngine } from '../scene-level-service';
import { SceneLevelStream, type SceneLevelStreamEngine } from '../scene-level-stream';

/** The S-374 engine, as far as the app sees it. */
class FakeSceneEngine implements SceneLevelEngine, SceneLevelStreamEngine {
  scenes: Array<{ id: string; name: string }> = [];
  volumes = new Map<string, number>();
  supported = true;
  deckGain = 1;
  streaming = false;
  echoes: Array<{ sceneId: string; property: string; value: number }> = [];
  calls: string[] = [];

  async getSceneList(): Promise<BridgeResult<SceneInfo[]>> {
    this.calls.push('scene.list');
    return { ok: true, data: this.scenes.map((s) => ({ ...s, muted: false, solo: false, trackIds: [] })) };
  }

  async sceneSetVolume(sceneId: string, volumeDb: number): Promise<BridgeResult<{ success: boolean; volumeDb: number }>> {
    this.calls.push(`scene.setVolume ${sceneId} ${volumeDb}`);
    if (!this.supported) return { ok: false, error: 'Method not found', errorCode: 'METHOD_NOT_FOUND' };
    if (!this.scenes.some((s) => s.id === sceneId)) return { ok: false, error: `No scene '${sceneId}'`, errorCode: 'SCENE_NOT_FOUND' };
    const applied = Math.round(Math.min(6, Math.max(-60, volumeDb)) * 1e4) / 1e4;
    this.volumes.set(sceneId, applied);
    this.echoes.push({ sceneId, property: 'volume', value: applied });
    return { ok: true, data: { success: true, volumeDb: applied } };
  }

  async sceneGetVolume(sceneId: string): Promise<BridgeResult<{ volumeDb: number }>> {
    this.calls.push(`scene.getVolume ${sceneId}`);
    if (!this.supported) return { ok: false, error: 'Method not found', errorCode: 'METHOD_NOT_FOUND' };
    if (!this.scenes.some((s) => s.id === sceneId)) return { ok: false, error: `No scene '${sceneId}'`, errorCode: 'SCENE_NOT_FOUND' };
    return { ok: true, data: { volumeDb: this.volumes.get(sceneId) ?? 0 } };
  }

  async performanceDeckSetGain(gain: number): Promise<BridgeResult<{ success: boolean; gain: number }>> {
    this.deckGain = Math.min(4, Math.max(0, gain));
    return { ok: true, data: { success: true, gain: this.deckGain } };
  }

  async sceneSetLevelStreaming(enabled: boolean): Promise<BridgeResult<{ enabled: boolean; intervalMs: number }>> {
    this.calls.push(`scene.setLevelStreaming ${enabled}`);
    if (!this.supported) return { ok: false, error: 'Method not found', errorCode: 'METHOD_NOT_FOUND' };
    this.streaming = enabled;
    return { ok: true, data: { enabled, intervalMs: 66 } };
  }
}

let db: Database.Database;
let projectId: string;
let verse: string;
let chorus: string;
let fake: FakeSceneEngine;
let clock: number;

function service(): SceneLevelService {
  return new SceneLevelService({ engine: async () => fake, now: () => clock });
}

beforeEach(async () => {
  db = await createTestDatabase();
  projectId = seedProject(db, { name: 'the-endless-stair' }).id;
  verse = seedScene(db, projectId, { name: 'Verse' }).id;
  chorus = seedScene(db, projectId, { name: 'Chorus' }).id;
  fake = new FakeSceneEngine();
  // Engine scene names ARE the DB ids; ids are the engine's own (folder ids).
  fake.scenes = [
    { id: '1001', name: verse },
    { id: '1002', name: chorus },
    { id: '2001', name: 'perf_clone_of_chorus' },
  ];
  clock = 1_000_000;
});
afterEach(() => {
  db.close();
});

describe('storage (no migration: a host plugin_data row)', () => {
  it('no row = 0 dB; a level is stored in sas.scene / level; 0 dB deletes the row', () => {
    expect(readSceneLevelDb(db, projectId, verse)).toBe(0);
    expect(writeSceneLevelDb(db, projectId, verse, -3.5)).toBe(-3.5);
    const row = db.prepare(`SELECT plugin_id, scope, scope_id, key, value FROM plugin_data WHERE project_id = ?`).get(projectId);
    expect(row).toEqual({ plugin_id: SCENE_LEVEL_NS, scope: 'scene', scope_id: verse, key: SCENE_LEVEL_KEY, value: '{"volumeDb":-3.5}' });
    expect(readSceneLevels(db, projectId)).toEqual(new Map([[verse, -3.5]]));
    expect(writeSceneLevelDb(db, projectId, verse, 0)).toBe(0);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM plugin_data`).get()).toEqual({ n: 0 });
  });

  it('clamps to −60..+6, rounds to 0.01 dB, never −0; a malformed row reads 0', () => {
    expect(clampSceneLevelDb(9)).toBe(6);
    expect(clampSceneLevelDb(-80)).toBe(-60);
    expect(clampSceneLevelDb(-1.23456)).toBe(-1.23);
    expect(Object.is(clampSceneLevelDb(-0.001), 0)).toBe(true);
    expect(clampSceneLevelDb(Number.NaN)).toBe(0);
    db.prepare(
      `INSERT INTO plugin_data (id, plugin_id, project_id, scope, scope_id, key, value) VALUES ('x', ?, ?, 'scene', ?, ?, 'not json')`
    ).run(SCENE_LEVEL_NS, projectId, chorus, SCENE_LEVEL_KEY);
    expect(readSceneLevelDb(db, projectId, chorus)).toBe(0);
    expect(readSceneLevels(db, projectId).size).toBe(0);
  });

  it('project-scoped: another project\'s level is invisible', () => {
    const other = seedProject(db, { name: 'SecondRain' }).id;
    writeSceneLevelDb(db, other, verse, -6);
    expect(readSceneLevelDb(db, projectId, verse)).toBe(0);
    expect(readSceneLevels(db, projectId).size).toBe(0);
  });

  it('dB → linear', () => {
    expect(sceneLevelLinear(0)).toBe(1);
    expect(sceneLevelLinear(-6)).toBeCloseTo(0.5012, 4);
    expect(sceneLevelLinear(6)).toBeCloseTo(1.9953, 4);
  });
});

describe('S-591C: the service has no legacy project, so no level (the DB port is gone)', () => {
  it('the cards read no level; a set (one or Match\'s batch) is refused no_project; nothing reaches the engine', async () => {
    const svc = service();
    expect(svc.view()).toEqual({ levels: {}, legacy: {}, gains: {} });
    expect(svc.levels()).toEqual({});
    expect(await svc.setLevel(verse, -3)).toEqual({ ok: false, reason: 'no_project', message: 'No project is open.' });
    expect(await svc.setLevels([{ sceneId: verse, levelDb: -3 }, { sceneId: chorus, levelDb: 2, provenance: { source: 'kick-match' } }], 'agent')).toEqual({
      ok: false,
      reason: 'no_project',
      message: 'No project is open.',
    });
    await svc.ensureApplied(verse);
    expect(fake.calls).toEqual([]);
    expect(readSceneLevels(db, projectId).size).toBe(0);
  });

  it('the probe asks the engine once: an S-374 engine is \'yes\'; a (re)load asks again', async () => {
    const svc = service();
    expect(svc.getSupport()).toBe('unknown');
    expect(await svc.probe()).toBe('yes');
    expect(await svc.probe()).toBe('yes');
    expect(fake.calls).toEqual(['scene.getVolume __sas_scene_level_probe__']);
    await svc.onProjectLoaded();
    expect(fake.calls).toHaveLength(1); // nothing to re-apply
    expect(svc.getSupport()).toBe('unknown');
    await svc.probe();
    expect(fake.calls).toHaveLength(2);
  });

  it('an engine from before S-374 (METHOD_NOT_FOUND): \'no\', logged once', async () => {
    fake.supported = false;
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const svc = service();
    expect(await svc.probe()).toBe('no');
    await svc.onProjectLoaded();
    expect(await svc.probe()).toBe('no');
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('translateEngineIds (the meter stream): known ids map, no engine call per frame; a miss refreshes at most every 2 s', async () => {
    const svc = service();
    expect(svc.translateEngineIds(['1001'])).toEqual(new Map()); // the first frame fills the map
    await new Promise((resolve) => setImmediate(resolve));
    fake.calls = [];
    clock += 3000;
    expect(svc.translateEngineIds(['1001', '1002'])).toEqual(new Map([['1001', verse], ['1002', chorus]]));
    expect(fake.calls).toEqual([]);
    svc.translateEngineIds(['9999']);
    svc.translateEngineIds(['9999']);
    await new Promise((resolve) => setImmediate(resolve));
    expect(fake.calls.filter((c) => c === 'scene.list')).toHaveLength(1);
  });

  it('a (re)load forgets the map: the next frame refreshes it', async () => {
    const svc = service();
    svc.translateEngineIds(['1001']);
    await new Promise((resolve) => setImmediate(resolve));
    await svc.onProjectLoaded();
    clock += 3000;
    expect(svc.translateEngineIds(['1001'])).toEqual(new Map());
    await new Promise((resolve) => setImmediate(resolve));
    expect(fake.calls.filter((c) => c === 'scene.list')).toHaveLength(2);
  });

  it('deck clones / the pool stream levels too: never mapped, never a reason to re-read the list; an unknown id is re-asked after 30 s', async () => {
    fake.scenes.push({ id: '3001', name: `perf_${verse}` }, { id: '3002', name: '__pool' }, { id: '3003', name: 'Deck: B' });
    const svc = service();
    svc.translateEngineIds(['1001']); // fills the map
    await new Promise((resolve) => setImmediate(resolve));
    fake.calls = [];
    for (let i = 0; i < 5; i++) {
      clock += 3000;
      expect(svc.translateEngineIds(['1001', '3001', '3002', '3003'])).toEqual(new Map([['1001', verse]]));
    }
    await new Promise((resolve) => setImmediate(resolve));
    expect(fake.calls).toEqual([]);
    // An id the list doesn't know: one refresh, then quiet until 30 s have passed.
    clock += 3000;
    svc.translateEngineIds(['4004']);
    await new Promise((resolve) => setImmediate(resolve));
    for (let i = 0; i < 5; i++) {
      clock += 3000;
      svc.translateEngineIds(['4004']);
    }
    await new Promise((resolve) => setImmediate(resolve));
    expect(fake.calls.filter((c) => c === 'scene.list')).toHaveLength(1);
    clock += 30_000;
    svc.translateEngineIds(['4004']);
    await new Promise((resolve) => setImmediate(resolve));
    expect(fake.calls.filter((c) => c === 'scene.list')).toHaveLength(2);
  });
});

describe('the card meters\' stream', () => {
  const translate = (ids: readonly string[]): Map<string, string> =>
    new Map(ids.filter((id) => id === '1001' || id === '1002').map((id) => [id, id === '1001' ? 'verse' : 'chorus']));

  it('refcounted: on with the first meter, off with the last', async () => {
    const stream = new SceneLevelStream({ engine: async () => fake, translate });
    const a = stream.acquire();
    const b = stream.acquire();
    await stream.settle();
    expect(fake.streaming).toBe(true);
    a();
    a(); // idempotent
    await stream.settle();
    expect(fake.streaming).toBe(true);
    b();
    await stream.settle();
    expect(fake.streaming).toBe(false);
    expect(fake.calls.filter((c) => c.startsWith('scene.setLevelStreaming'))).toEqual([
      'scene.setLevelStreaming true',
      'scene.setLevelStreaming false',
    ]);
  });

  it('the window: hidden → off (the count kept), shown → on again; frames reach it as scene:levels', async () => {
    const handlers: Record<string, () => void> = {};
    const sent: Array<[string, unknown]> = [];
    const win = {
      isVisible: (): boolean => true,
      isMinimized: (): boolean => false,
      isDestroyed: (): boolean => false,
      on: (event: string, fn: () => void): void => {
        handlers[event] = fn;
      },
      webContents: { send: (channel: string, payload: unknown): void => void sent.push([channel, payload]) },
    } as unknown as import('electron').BrowserWindow;
    const stream = new SceneLevelStream({ engine: async () => fake, translate });
    stream.wireWindow(win);
    stream.acquire();
    await stream.settle();
    expect(fake.streaming).toBe(true);
    handlers.minimize();
    await stream.settle();
    expect(fake.streaming).toBe(false);
    handlers.restore();
    await stream.settle();
    expect(fake.streaming).toBe(true);
    stream.handleEngineEvent('sceneLevels', { scenes: [{ sceneId: '1002', leftDb: -9, rightDb: -10, clipped: false }] });
    expect(sent).toEqual([['scene:levels', { levels: { chorus: { leftDb: -9, rightDb: -10, clipped: false } } }]]);
  });

  it('a failed switch-on is tried again after a second while a meter wants it', async () => {
    jest.useFakeTimers();
    try {
      let asked = 0;
      const stream = new SceneLevelStream({
        engine: async () => {
          asked++;
          if (asked === 1) throw new Error('timed out');
          return fake;
        },
        translate,
      });
      const release = stream.acquire();
      await stream.settle();
      expect(fake.streaming).toBe(false);
      await jest.advanceTimersByTimeAsync(1_000);
      await stream.settle();
      expect(fake.streaming).toBe(true);
      await jest.advanceTimersByTimeAsync(60_000);
      expect(asked).toBe(2);
      release();
      await stream.settle();
      expect(fake.streaming).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  it('frames: engine ids → DB ids, deck clones / unknown ids dropped, nothing pushed for an empty frame', () => {
    const stream = new SceneLevelStream({ engine: async () => fake, translate });
    expect(
      stream.translate({
        scenes: [
          { sceneId: '1001', leftDb: -12, rightDb: -14, clipped: false },
          { sceneId: '2001', leftDb: -3, rightDb: -3, clipped: true },
          { sceneId: '1002', leftDb: -120, rightDb: -120, clipped: false },
        ],
      })
    ).toEqual({ levels: { verse: { leftDb: -12, rightDb: -14, clipped: false }, chorus: { leftDb: -120, rightDb: -120, clipped: false } } });
    expect(stream.translate({ scenes: [{ sceneId: '2001', leftDb: -3, rightDb: -3, clipped: false }] })).toBeNull();
    expect(stream.translate({ nope: 1 })).toBeNull();
  });

  it('an engine from before S-374: asked once, never again until it (re)loads', async () => {
    fake.supported = false;
    const stream = new SceneLevelStream({ engine: async () => fake, translate });
    const release = stream.acquire();
    await stream.settle();
    release();
    stream.acquire();
    await stream.settle();
    expect(fake.calls.filter((c) => c.startsWith('scene.setLevelStreaming'))).toHaveLength(1);
    fake.supported = true;
    stream.handleEngineEvent('projectLoaded', {});
    await stream.settle();
    expect(fake.streaming).toBe(true);
  });
});
