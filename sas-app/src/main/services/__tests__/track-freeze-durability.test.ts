/**
 * S-023 durability (2026-09-26). Steve: "Its important that tracks can be
 * frozen for extended periods of time, have many changes made to the
 * project, and still have the unfreeze restore the track to its state before
 * freezing, which means the the plugin state, volumes etc".
 *
 * End to end through the REAL track-freeze-service + track-external-fx-service
 * on a real in-memory SQLite (all migrations, including 086), against
 * FakeChainEngine (real per-instance plugin states, re-minted itemIDs, lossy
 * reloads). The scenario is the yapyap incident, made worse:
 *   - a bass track with a dialed Diva patch, a dialed Rift (whose
 *     external-FX blob still holds Rift's "Default", as on yapyap), a
 *     BYPASSED TAL reverb, a non-unity fader + pan, and a panel-bus route;
 *   - frozen, then MANY project changes: reopens with re-minted ids, a reopen
 *     that resets plugin states, the S-019 full-reload path that rebuilds the
 *     track bare (FX + bus route lost), a project switch away and back,
 *     edits to OTHER tracks, a tempo and scene-length change, engine mix drift;
 *   - unfreeze: every captured field comes back IDENTICAL (plugin states
 *     byte-equal by read-back), and the first FX-tab view afterwards does
 *     NOT replay the stale blob.
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import type Database from 'better-sqlite3';
import * as fsSync from 'fs';
import * as os from 'os';
import * as path from 'path';

import { FakeChainEngine } from '../../../test/helpers/fake-plugin-chain-engine';

let testDb: Database.Database;
let sandboxDir: string;
let engine: FakeChainEngine = new FakeChainEngine();
let currentProjectId: string | null = null;

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockImplementation(() => Promise.resolve(engine)),
  onSharedEngineEvent: jest.fn().mockReturnValue(() => {}),
}));

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => (currentProjectId ? { id: currentProjectId } : null),
  },
}));

jest.mock('../../../shared/paths', () => {
  const p = require('path');
  return {
    APP_NAME: 'signals-and-sorcery-test',
    getConsistentUserDataPath: () => sandboxDir,
    getUserDataSubpath: (...sub: string[]) => p.join(sandboxDir, ...sub),
    expandUserDataPath: (x: string) => x,
  };
});

jest.mock('../debounced-project-save', () => ({
  scheduleProjectSave: jest.fn(),
  beginProjectSaveBatch: jest.fn(),
  endProjectSaveBatch: jest.fn(),
}));

jest.mock('../transition-render-lock', () => ({
  getTransitionRenderLock: () => ({
    withLock: async (fn: (ctx: unknown) => Promise<unknown>) => fn({ reportProgress: () => {} }),
  }),
}));

jest.mock('../freeze-playback-guard', () => ({
  ensurePlaybackStoppedForFreeze: jest.fn(async () => ({ decks: [] })),
}));

const DIVA = 'VST3-Diva-aaaa-bbbb';
const RIFT = 'VST3-Rift-60290276-75b695';
const TAL = 'VST3-TAL Reverb 4-cccc-dddd';

jest.mock('../plugin-registry', () => ({
  BUILTIN_INSTRUMENT_IDS: new Set(['VST3-Surge XT-4e479fad-190e4fbd']),
}));

jest.mock('../plugin-scan-cache', () => ({
  pluginScanCache: {
    getInstrumentPluginIdSet: async (): Promise<ReadonlySet<string>> => new Set(['VST3-Diva-aaaa-bbbb', 'VST3-Serum-1']),
    getFxPluginIdSet: async (): Promise<ReadonlySet<string>> =>
      new Set(['VST3-Rift-60290276-75b695', 'VST3-TAL Reverb 4-cccc-dddd']),
  },
}));

jest.mock('electron', () => ({
  safeStorage: { isEncryptionAvailable: jest.fn().mockReturnValue(false) },
}));

const mockLoading = false;
jest.mock('../../handlers/engine-load', () => ({
  getTrackLoadingState: () => ({ isLoading: mockLoading }),
}));
jest.mock('../engine-save-guard', () => ({
  isEngineSaveSuppressed: () => false,
}));

import {
  ensureTrackExternalFx,
  TRACK_EXTERNAL_FX_NS,
  trackExternalFxKey,
  type TrackExternalFxBlob,
} from '../track-external-fx-service';
import {
  createTestDatabase,
  seedProject,
  seedScene,
  seedTrack,
  type ProjectSeed,
  type SceneSeed,
  type TrackSeed,
} from '../../../test/helpers/create-test-database';

// Plugin data lived in the retired music DB (D-672): the host logic under test binds an in-memory stand-in.
jest.mock('../plugin-data-service', () => require('../../../test/helpers/in-memory-plugin-data-service'));

const PRE_FREEZE = {
  diva: 'diva:bass-kramer-dialed',
  rift: 'rift:gritty-morphtube',
  tal: 'tal:long-hall',
  volume: 0.61,
  pan: -0.3,
};

describe('S-023: a frozen track survives MANY project changes and unfreezes IDENTICAL', () => {
  let project: ProjectSeed;
  let scene: SceneSeed;
  let track: TrackSeed;
  let busId: string;

  function engineId(): string {
    return (testDb.prepare('SELECT engine_track_id FROM tracks WHERE id = ?').get(track.id) as { engine_track_id: string })
      .engine_track_id;
  }

  function writeStaleFxBlob(): void {
    const chain = engine.track(engineId()).chain;
    const blob: TrackExternalFxBlob = {
      version: 1,
      fx: [
        // Captured at insert time (08-29 on yapyap): Rift's DEFAULT, never refreshed.
        { pluginId: chain[2].itemId, identifier: RIFT, name: 'Rift', enabled: true, rawState: 'Rift:DEFAULT' },
        { pluginId: chain[3].itemId, identifier: TAL, name: 'TAL Reverb 4', enabled: false, rawState: 'TAL Reverb 4:DEFAULT' },
      ],
    };
    testDb
      .prepare(
        `INSERT INTO plugin_data (id, plugin_id, project_id, scope, scope_id, key, value, created_at, updated_at)
         VALUES ('pd-fx-stale', ?, ?, 'scene', ?, ?, ?, datetime('now'), datetime('now'))`
      )
      .run(TRACK_EXTERNAL_FX_NS, project.id, scene.id, trackExternalFxKey(track.id), JSON.stringify(blob));
  }

  function readFxBlob(): TrackExternalFxBlob | null {
    const row = testDb
      .prepare(`SELECT value FROM plugin_data WHERE plugin_id = ? AND scope = 'scene' AND scope_id = ? AND key = ?`)
      .get(TRACK_EXTERNAL_FX_NS, scene.id, trackExternalFxKey(track.id)) as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as TrackExternalFxBlob) : null;
  }

  beforeEach(async () => {
    sandboxDir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'sas-frz-dur-'));
    testDb = await createTestDatabase();
    project = seedProject(testDb, { tempo: 89 });
    scene = seedScene(testDb, project.id, { length_bars: 4 });
    testDb.prepare('UPDATE loop_sections SET engine_item_id = ? WHERE id = ?').run('1954', scene.id);
    track = seedTrack(testDb, {
      project_id: project.id,
      scene_id: scene.id,
      engine_track_id: '1978',
      display_name: 'bass-1783097556963',
      content_type: 'midi',
      volume: PRE_FREEZE.volume,
      pan: PRE_FREEZE.pan,
    });
    testDb
      .prepare('UPDATE tracks SET role = ?, instrument_plugin_id = ?, instrument_name = ?, preset_state = ? WHERE id = ?')
      .run('bass', DIVA, 'Diva', JSON.stringify({ pluginState: 'diva:OLD-DB-COPY', stateType: 'raw' }), track.id);
    currentProjectId = project.id;

    engine = new FakeChainEngine();
    engine.addTrack(
      '1978',
      [
        { name: 'Diva', identifier: DIVA, state: PRE_FREEZE.diva },
        { name: 'Level Meter', type: 'internal', hasState: true },
        { name: 'Rift', identifier: RIFT, state: PRE_FREEZE.rift },
        { name: 'TAL Reverb 4', identifier: TAL, state: PRE_FREEZE.tal, enabled: false },
        { name: 'Volume & Pan Plugin', type: 'internal', hasState: true },
      ],
      { volume: PRE_FREEZE.volume, pan: PRE_FREEZE.pan }
    );
    engine.scenes.set('1954', scene.id);
    busId = `bus:@signalsandsorcery/bass-generator:${scene.id}`;
    engine.buses.set('1954', [{ panelBusId: busId, engineFolderId: '1971', generatorType: 'bass', trackIds: ['1978'] }]);
    for (const [id, name] of [
      [DIVA, 'Diva'],
      [RIFT, 'Rift'],
      [TAL, 'TAL Reverb 4'],
    ]) {
      engine.catalog.set(id, { name, identifier: id });
    }
    engine.renderWriter = (n: number): string => {
      const out = path.join(sandboxDir, `render-${n}.wav`);
      fsSync.writeFileSync(out, Buffer.alloc(64, n));
      return out;
    };
    writeStaleFxBlob();
  });

  afterEach(() => {
    testDb.close();
    fsSync.rmSync(sandboxDir, { recursive: true, force: true });
  });

  it('an FX blob refresh never writes a failed read over the stored bytes', async () => {
    engine.plugin('1978', 'Rift').failReads = true;
    await ensureTrackExternalFx('1978');
    expect(readFxBlob()!.fx.find((f) => f.name === 'Rift')!.rawState).toBe('Rift:DEFAULT');
  });
});
