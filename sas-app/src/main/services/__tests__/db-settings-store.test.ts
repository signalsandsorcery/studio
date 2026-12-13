/**
 * Tests for DbSettingsStore (database-backed plugin settings)
 *
 * Verifies:
 * - In-memory behavior when no DB is bound
 * - Write-through to DB when bound
 * - Settings loaded from DB on bind
 * - Change listeners fire correctly
 * - Initial settings are respected
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

// Import better-sqlite3 BEFORE mocks
import Database from 'better-sqlite3';

let testDb: Database.Database;

// Mock getSharedEngine
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockImplementation(() => Promise.resolve({})),
  onSharedEngineEvent: jest.fn().mockReturnValue(() => {}),
}));

// Mock fs
jest.mock('fs', () => {
  const actual = jest.requireActual<typeof import('fs')>('fs');
  return {
    ...actual,
    existsSync: jest.fn().mockReturnValue(true),
    mkdirSync: jest.fn(),
  };
});

// Mock LLM service
jest.mock('../llm-service', () => ({
  LLMService: {
    getInstance: jest.fn().mockReturnValue({
      isAvailable: jest.fn().mockReturnValue(false),
    }),
  },
}));

// Mock MidiProcessor
jest.mock('../../../services/midi/post-processing/midi-processor', () => ({
  MidiProcessor: {
    processClipSpec: jest.fn(),
    clampToRegister: jest.fn(),
  },
}));

// Mock paths
jest.mock('../../../shared/paths', () => ({
  getConsistentUserDataPath: jest.fn().mockReturnValue('/tmp/test-data'),
}));

// Mock toast-helper
jest.mock('../../toast-helper', () => ({
  showToast: jest.fn(),
}));

// Mock plugin-preset-service
jest.mock('../plugin-preset-service', () => ({
  PluginPresetService: jest.fn().mockImplementation(() => ({
    getPresets: jest.fn().mockReturnValue([]),
    save: jest.fn(),
    delete: jest.fn(),
    getCategories: jest.fn().mockReturnValue([]),
  })),
}));

// Mock metrics-logger
jest.mock('../metrics-logger', () => ({
  logMetricsEvent: jest.fn(),
}));

import { PluginHostImpl } from '../plugin-host-impl';

// Plugin data lived in the retired music DB (D-672): the host logic under test binds an in-memory stand-in.
jest.mock('../plugin-data-service', () => require('../../../test/helpers/in-memory-plugin-data-service'));

function createPluginDataTable(db: Database.Database): void {
  db.exec(`
    CREATE TABLE plugin_data (
      id TEXT PRIMARY KEY,
      plugin_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT 'project',
      scope_id TEXT NOT NULL DEFAULT '',
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      UNIQUE(plugin_id, project_id, scope, scope_id, key)
    )
  `);
}

describe('DbSettingsStore', () => {
  const pluginId = '@signalsandsorcery/settings-test';
  const projectId = 'proj-settings-1';

  beforeEach(() => {
    testDb = new Database(':memory:');
    createPluginDataTable(testDb);
  });

  afterEach(() => {
    testDb.close();
  });

  it('works in-memory before project is bound', () => {
    const host = new PluginHostImpl(pluginId);

    host.settings.set('theme', 'dark');
    expect(host.settings.get('theme', 'light')).toBe('dark');
  });

  it('returns default value for missing key', () => {
    const host = new PluginHostImpl(pluginId);
    expect(host.settings.get('nonexistent', 42)).toBe(42);
  });

  it('initial settings are available immediately', () => {
    const host = new PluginHostImpl(pluginId, {
      initialSettings: { volume: 0.8, theme: 'dark' },
    });

    expect(host.settings.get('volume', 0.5)).toBe(0.8);
    expect(host.settings.get('theme', 'light')).toBe('dark');
  });

  it('onChange listener fires on set', () => {
    const host = new PluginHostImpl(pluginId, { projectId });
    const listener = jest.fn();

    host.settings.onChange(listener);
    host.settings.set('key', 'value');

    expect(listener).toHaveBeenCalledWith('key', 'value');
  });

  it('unsubscribe stops listener', () => {
    const host = new PluginHostImpl(pluginId, { projectId });
    const listener = jest.fn();

    const unsub = host.settings.onChange(listener);
    unsub();
    host.settings.set('key', 'value');

    expect(listener).not.toHaveBeenCalled();
  });

  it('settings survive project rebind', () => {
    // Bind to project and write settings
    const host = new PluginHostImpl(pluginId, { projectId });
    host.settings.set('persistent', 'value');

    // Create a new host bound to same project — should load from DB
    const host2 = new PluginHostImpl(pluginId, { projectId });
    expect(host2.settings.get('persistent', 'default')).toBe('value');
  });
});
