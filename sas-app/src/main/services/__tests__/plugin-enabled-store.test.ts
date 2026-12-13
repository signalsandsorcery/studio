/**
 * @jest-environment node
 *
 * Panel on/off and order persistence (the legacy music DB that held them is retired, D-672: every choice was lost on
 * restart). The choices live in the app's settings store; an enable made the way Settings and plugin_enable make it
 * (applyPluginEnabled) is read back after a restart; writes that fail throw instead of vanishing.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';

/** A settings store backed by one JSON file, like electron-store's config.json (dot paths nest). */
function fileSettings(file: string): { get(key: string): unknown; set(key: string, value: unknown): void } {
  const read = (): Record<string, unknown> => (fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>) : {});
  return {
    get(key: string): unknown {
      return key.split('.').reduce<unknown>((o, k) => (o && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined), read());
    },
    set(key: string, value: unknown): void {
      const all = read();
      const parts = key.split('.');
      let o = all;
      for (const k of parts.slice(0, -1)) o = (o[k] ??= {}) as Record<string, unknown>;
      o[parts[parts.length - 1]] = value;
      fs.writeFileSync(file, JSON.stringify(all));
    },
  };
}

let configFile = '';
jest.mock('../../config-store', () => ({
  get store(): unknown {
    return fileSettings(configFile);
  },
}));

const ID = '@signalsandsorcery/recorder';

beforeEach(() => {
  configFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-persist-')), 'config.json');
  jest.resetModules();
});

describe('panel on/off persistence', () => {
  it('no choice yet: null (the registration default applies)', () => {
    const { getPersistedEnabled } = jest.requireActual<typeof import('../plugin-enabled-store')>('../plugin-enabled-store');
    expect(getPersistedEnabled(ID)).toBeNull();
  });

  it('an enable through applyPluginEnabled survives a restart (a fresh module reads the same settings file)', async () => {
    jest.doMock('../plugin-registry', () => ({
      PluginRegistry: { getInstance: () => ({ setEnabled: async () => undefined, get: () => ({ manifest: { id: ID }, status: 'active' }), activate: async () => undefined }) },
    }));
    jest.doMock('../plugin-host-impl', () => ({ PluginHostImpl: class {} }));
    const { applyPluginEnabled } = jest.requireActual<typeof import('../plugin-enable-service')>('../plugin-enable-service');
    await applyPluginEnabled(ID, true);
    jest.resetModules(); // the restart
    const after = jest.requireActual<typeof import('../plugin-enabled-store')>('../plugin-enabled-store');
    expect(after.getPersistedEnabled(ID)).toBe(true);
    after.setPersistedEnabled(ID, false);
    jest.resetModules();
    expect(jest.requireActual<typeof import('../plugin-enabled-store')>('../plugin-enabled-store').getPersistedEnabled(ID)).toBe(false);
  });

  it('keeps every plugin\'s choice (ids with / and @ are values, not key paths)', () => {
    const { getPersistedEnabled, setPersistedEnabled } = jest.requireActual<typeof import('../plugin-enabled-store')>('../plugin-enabled-store');
    setPersistedEnabled(ID, true);
    setPersistedEnabled('@signalsandsorcery/stems', false);
    expect(getPersistedEnabled(ID)).toBe(true);
    expect(getPersistedEnabled('@signalsandsorcery/stems')).toBe(false);
    expect(JSON.parse(fs.readFileSync(configFile, 'utf8'))).toEqual({ pluginPanels: { enabled: { [ID]: true, '@signalsandsorcery/stems': false } } });
  });

  it('a write that fails throws; a read that fails falls back to the default and says so', () => {
    const { getPersistedEnabled, setPersistedEnabled } = jest.requireActual<typeof import('../plugin-enabled-store')>('../plugin-enabled-store');
    const broken = { get: (): unknown => { throw new Error('disk'); }, set: (): void => { throw new Error('disk'); } };
    expect(() => setPersistedEnabled(ID, true, broken)).toThrow('disk');
    const err = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(getPersistedEnabled(ID, broken)).toBeNull();
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it('a stored value that is not a boolean is no choice', () => {
    const { getPersistedEnabled } = jest.requireActual<typeof import('../plugin-enabled-store')>('../plugin-enabled-store');
    fileSettings(configFile).set('pluginPanels.enabled', { [ID]: 'yes' });
    expect(getPersistedEnabled(ID)).toBeNull();
  });
});

describe('panel order persistence', () => {
  it('a reorder survives a restart; no reorder is null; a bad value is no choice; a failed write throws', () => {
    const order = jest.requireActual<typeof import('../plugin-sort-order-store')>('../plugin-sort-order-store');
    expect(order.getPersistedSortOrder(ID)).toBeNull();
    order.setPersistedSortOrder(ID, 3);
    order.setPersistedSortOrder('@signalsandsorcery/loops', 0);
    jest.resetModules();
    const after = jest.requireActual<typeof import('../plugin-sort-order-store')>('../plugin-sort-order-store');
    expect(after.getPersistedSortOrder(ID)).toBe(3);
    expect(after.getPersistedSortOrder('@signalsandsorcery/loops')).toBe(0);
    fileSettings(configFile).set('pluginPanels.order', { [ID]: -1 });
    expect(after.getPersistedSortOrder(ID)).toBeNull();
    expect(() => after.setPersistedSortOrder(ID, 1, { get: () => ({}), set: () => { throw new Error('disk'); } })).toThrow('disk');
  });
});
