/**
 * settings-tools (Phase 4.1) — allowlisted writes, redacted reads.
 */

const storeData = new Map<string, unknown>();
const mockStore = {
  get: jest.fn((key: string) => storeData.get(key)),
  set: jest.fn((key: string, value: unknown) => {
    storeData.set(key, value);
  }),
  delete: jest.fn((key: string) => {
    storeData.delete(key);
  }),
  get store(): Record<string, unknown> {
    return Object.fromEntries(storeData);
  },
};

jest.mock('../../index', () => ({
  store: mockStore,
}));

import { settings_get, settings_set } from '../settings-tools';

beforeEach(() => {
  jest.clearAllMocks();
  storeData.clear();
  storeData.set('appSettings', { theme: 'dark' });
  storeData.set('providerConfig', { apiKey: 'SECRET' });
  storeData.set('analytics.installationId', 'abc-123');
  storeData.set('setupComplete', true);
});

describe('settings_get', () => {
  it('reads a single key', async () => {
    const result = await settings_get.handler({ key: 'appSettings' });
    expect(result.success).toBe(true);
    expect(result.changes).toEqual({ key: 'appSettings', value: { theme: 'dark' } });
  });

  it('returns null for missing keys', async () => {
    const result = await settings_get.handler({ key: 'nope' });
    expect(result.success).toBe(true);
    expect(result.changes).toEqual({ key: 'nope', value: null });
  });

  it('refuses secret-bearing keys', async () => {
    const result = await settings_get.handler({ key: 'providerConfig' });
    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('unsupported_value');
  });

  it('full dump redacts secret-bearing keys but keeps the rest', async () => {
    const result = await settings_get.handler({});
    expect(result.success).toBe(true);
    const settings = (result.changes as { settings: Record<string, unknown> }).settings;
    expect(settings.providerConfig).toBe('[redacted]');
    expect(settings['analytics.installationId']).toBe('[redacted]');
    expect(settings.appSettings).toEqual({ theme: 'dark' });
    expect(settings.setupComplete).toBe(true);
  });
});

describe('settings_set', () => {
  it('writes an allowlisted key and returns the domain event', async () => {
    const result = await settings_set.handler({ key: 'appSettings.theme', value: 'light' });
    expect(result.success).toBe(true);
    expect(mockStore.set).toHaveBeenCalledWith('appSettings.theme', 'light');
    expect(result.events).toHaveLength(1);
    expect(result.events?.[0]).toMatchObject({
      type: 'settings:changed',
      payload: { key: 'appSettings.theme' },
    });
    expect(result.changes).toMatchObject({ key: 'appSettings.theme', value: 'light' });
  });

  it('null value deletes the key', async () => {
    const result = await settings_set.handler({ key: 'appSettings', value: null });
    expect(result.success).toBe(true);
    expect(mockStore.delete).toHaveBeenCalledWith('appSettings');
  });

  it.each(['setupComplete', 'analytics.installationId', 'providerConfig', 'audioDevice.selectedId', 'updateChecker.dismissedVersion'])(
    'refuses non-allowlisted key %s',
    async (key) => {
      const result = await settings_set.handler({ key, value: 'x' });
      expect(result.success).toBe(false);
      expect(result.remediation?.category).toBe('unsupported_value');
      expect(mockStore.set).not.toHaveBeenCalled();
    },
  );

  it('refuses prefix-tricks (appSettingsEvil is not appSettings.*)', async () => {
    const result = await settings_set.handler({ key: 'appSettingsEvil', value: 'x' });
    expect(result.success).toBe(false);
  });

  it('requires a key', async () => {
    const result = await settings_set.handler({ value: 'x' });
    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('validation_failed');
  });
});
