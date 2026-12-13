/**
 * S-603: Synth V (@signalsandsorcery/synthv-generator) is no longer a built-in.
 * An install that used it still holds its rows: a `plugins` row (enabled),
 * a `plugin_panel_order` row (here at the top slot) and `plugin_data`, plus
 * audio lanes it owned. Startup must tolerate all of it, on a REAL migrated
 * SQLite DB, with the real enabled/panel-order stores reading the settings store
 * (their home since the legacy DB was retired, D-672), seeded with the same
 * choices (Synth V enabled at the top slot; loops disabled):
 *   - registerBuiltinPlugins() registers the fifteen remaining built-ins,
 *     never Synth V, and logs no error;
 *   - the stale panel-order row does not disturb the others' order, while a
 *     persisted row for a live plugin (loops disabled) still applies (control:
 *     proves the stores really read this DB);
 *   - its tracks take the existing missing-plugin path (reported, baked lanes
 *     not runtime-required, so they keep playing);
 *   - no row is deleted (user data is left as it was).
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import Database from 'better-sqlite3';

const SYNTHV = '@signalsandsorcery/synthv-generator';
const LOOPS = '@signalsandsorcery/loops';

let tmpDir: string;
let db: Database.Database;

// The settings store (config.json), as the enabled/panel-order stores read it: dot paths nest.
const settingsData: Record<string, unknown> = {};
jest.mock('../../main/config-store', () => ({
  store: {
    get: (key: string): unknown =>
      key.split('.').reduce<unknown>((o, k) => (o && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined), settingsData),
    set: (key: string, value: unknown): void => {
      const parts = key.split('.');
      let o = settingsData;
      for (const k of parts.slice(0, -1)) o = (o[k] ??= {}) as Record<string, unknown>;
      o[parts[parts.length - 1]] = value;
    },
  },
}));

jest.mock('../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockImplementation(() => Promise.resolve({})),
  onSharedEngineEvent: jest.fn().mockReturnValue(() => {}),
}));

jest.mock('../../shared/paths', () => ({
  getConsistentUserDataPath: jest.fn((): string => tmpDir),
}));

jest.mock('../../main/toast-helper', () => ({
  showToast: jest.fn(),
}));

jest.mock('../../main/services/metrics-logger', () => ({
  logMetricsEvent: jest.fn(),
}));

jest.mock('../../main/services/llm-service', () => ({
  LLMService: {
    getInstance: jest.fn(() => ({ isAvailable: jest.fn().mockReturnValue(false) })),
  },
}));

import { PluginRegistry } from '../../main/services/plugin-registry';
import { applyV1Schema } from '../../main/services/convert/__tests__/helpers/v1-schema/apply-v1-schema';

// Plugin data lived in the retired music DB (D-672): the host logic under test binds an in-memory stand-in.
jest.mock('../../main/services/plugin-data-service', () => require('../../test/helpers/in-memory-plugin-data-service'));

function count(sql: string, ...params: unknown[]): number {
  return (db.prepare(sql).get(...params) as { c: number }).c;
}

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 's603-synthv-'));
  db = new Database(path.join(tmpDir, 'test.db'));
  db.pragma('foreign_keys = ON');
  applyV1Schema(db);

  db.prepare(
    `INSERT INTO projects (id, engine_project_id, project_path, name, tempo) VALUES ('p1', '{E1}', '/p1', 'P1', 120)`
  ).run();
  db.prepare(
    `INSERT INTO loop_sections (id, project_id, name, position, length_bars) VALUES ('sc1', 'p1', 'A', 0, 4)`
  ).run();
  // What a Synth V user's DB holds: the enabled toggle, the panel moved to the top, its scene data, and a baked lane.
  db.prepare(
    `INSERT INTO plugins (id, display_name, version, generator_type, enabled, install_method, installed_at, updated_at)
     VALUES (?, 'Synth V', '1.0.0', 'audio', 1, 'builtin', datetime('now'), datetime('now'))`
  ).run(SYNTHV);
  db.prepare(`INSERT INTO plugin_panel_order (plugin_id, sort_order) VALUES (?, 0)`).run(SYNTHV);
  db.prepare(
    `INSERT INTO plugin_data (plugin_id, project_id, scope, scope_id, key, value) VALUES (?, 'p1', 'scene', 'sc1', 'synthvConfig', '{"voice":"x"}')`
  ).run(SYNTHV);
  db.prepare(
    `INSERT INTO audio_tracks (id, project_id, scene_id, display_name, plugin_id, plugin_requires_runtime)
     VALUES ('at1', 'p1', 'sc1', 'Lead vocal', ?, 0)`
  ).run(SYNTHV);
  // Control: a persisted row for a live built-in, which must still win over its default (loops ships enabled).
  db.prepare(
    `INSERT INTO plugins (id, display_name, version, generator_type, enabled, install_method, installed_at, updated_at)
     VALUES (?, 'Loops', '1.0.0', 'audio', 0, 'builtin', datetime('now'), datetime('now'))`
  ).run(LOOPS);

  // The same choices in the settings store: Synth V on and at the top slot (stale), loops off (live, the control).
  for (const k of Object.keys(settingsData)) delete settingsData[k];
  settingsData.pluginPanels = { enabled: { [SYNTHV]: true, [LOOPS]: false }, order: { [SYNTHV]: 0 } };

  PluginRegistry.getInstance().clear();
});

afterEach(() => {
  PluginRegistry.getInstance().clear();
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  jest.restoreAllMocks();
});

describe('S-603: a DB that still holds Synth V rows', () => {
  it('registers the fifteen built-ins, never Synth V, with no error logged', async () => {
    const errorSpy = jest.spyOn(console, 'error');
    const { registerBuiltinPlugins } = await import('../index');

    await expect(registerBuiltinPlugins('p1')).resolves.toBeUndefined();

    const registry = PluginRegistry.getInstance();
    expect(registry.size).toBe(15);
    expect(registry.has(SYNTHV)).toBe(false);
    expect(registry.getAllPlugins().map((p) => p.plugin.id)).not.toContain(SYNTHV);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('the stale panel-order row does not move the others; a live persisted row still applies', async () => {
    const { registerBuiltinPlugins } = await import('../index');
    await registerBuiltinPlugins('p1');

    const registry = PluginRegistry.getInstance();
    const ids = registry.getAllPlugins().map((p) => p.plugin.id);
    expect(ids[0]).toBe('@signalsandsorcery/drum-generator');
    expect(ids[ids.length - 1]).toBe('@signalsandsorcery/freesound');
    expect(registry.getStatus(LOOPS)).toBe('disabled');
  });

  it('its baked lanes take the missing-plugin path (reported, not runtime-required)', async () => {
    const { registerBuiltinPlugins } = await import('../index');
    await registerBuiltinPlugins('p1');

    expect(PluginRegistry.getInstance().getMissingPluginsForProject(db, 'p1')).toEqual([
      { pluginId: SYNTHV, requiresRuntime: false, trackIds: [], audioTrackIds: ['at1'] },
    ]);
  });

  it('deletes none of its rows', async () => {
    const { registerBuiltinPlugins } = await import('../index');
    await registerBuiltinPlugins('p1');

    expect(count('SELECT COUNT(*) AS c FROM plugins WHERE id = ?', SYNTHV)).toBe(1);
    expect(count('SELECT COUNT(*) AS c FROM plugin_panel_order WHERE plugin_id = ?', SYNTHV)).toBe(1);
    expect(count('SELECT COUNT(*) AS c FROM plugin_data WHERE plugin_id = ? AND project_id = ?', SYNTHV, 'p1')).toBe(1);
    expect(count('SELECT COUNT(*) AS c FROM audio_tracks WHERE plugin_id = ? AND project_id = ?', SYNTHV, 'p1')).toBe(1);
  });
});
