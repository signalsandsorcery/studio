/**
 * settings-tools (Phase 4.1) — allowlisted writes, redacted reads.
 */

const storeData = new Map<string, unknown>();
const mockStore = {
  get: jest.fn((key: string) => storeData.get(key)),
  get store(): Record<string, unknown> {
    return Object.fromEntries(storeData);
  },
};

jest.mock('../../index', () => ({
  store: mockStore,
}));

let mockLogging = true;
jest.mock('../../logger', () => ({
  isLoggingEnabled: () => mockLogging,
  enableLogging: () => { mockLogging = true; },
  disableLogging: () => { mockLogging = false; },
}));

import { settings_get, settings_set } from '../settings-tools';

beforeEach(() => {
  jest.clearAllMocks();
  storeData.clear();
  mockLogging = true;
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
  it('stops and starts the log file, and tells the change', async () => {
    const result = await settings_set.handler({ key: 'loggingEnabled', value: false });
    expect(mockLogging).toBe(false);
    expect(result).toMatchObject({ success: true, changes: { key: 'loggingEnabled', value: false, previousValue: true } });
    expect(result.events).toMatchObject([{ type: 'settings:changed', payload: { key: 'loggingEnabled' } }]);
    await settings_set.handler({ key: 'loggingEnabled', value: true });
    expect(mockLogging).toBe(true);
  });

  it.each(['appSettings.theme', 'appSettings', 'setupComplete', 'analytics.installationId', 'providerConfig', 'audioDevice.selectedId', 'toString'])(
    'refuses %s: nothing would change, or it is not an agent\'s to change',
    async (key) => {
      const result = await settings_set.handler({ key, value: true });
      expect(result).toMatchObject({ success: false, error: 'setting_not_allowlisted', remediation: { category: 'unsupported_value' } });
    },
  );

  it('requires a key, and true or false', async () => {
    expect(await settings_set.handler({ value: true })).toMatchObject({ success: false, remediation: { category: 'validation_failed' } });
    expect(await settings_set.handler({ key: 'loggingEnabled', value: 'no' })).toMatchObject({ success: false, error: 'invalid_value' });
    expect(mockLogging).toBe(true);
  });
});
