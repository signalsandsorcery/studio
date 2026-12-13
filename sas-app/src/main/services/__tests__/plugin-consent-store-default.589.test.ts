/**
 * @jest-environment node
 *
 * #589: the default store (no seam) keeps "allow always" in the app's settings store, so a plugin's web consent
 * survives a restart (a fresh module over the same settings file).
 */
import { describe, it, expect, jest } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';

const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'consents-')), 'config.json');
jest.mock('../../config-store', () => ({
  get store(): unknown {
    const read = (): Record<string, unknown> => (fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>) : {});
    return { get: (k: string): unknown => read()[k], set: (k: string, v: unknown): void => fs.writeFileSync(file, JSON.stringify({ ...read(), [k]: v })) };
  },
}));

describe('#589: the default consent store', () => {
  it('"allow always" survives a restart', () => {
    const before = jest.requireActual<typeof import('../plugin-consent-store')>('../plugin-consent-store');
    const rec = before.PluginConsentStore.getInstance().allow('@x/plugin', 'web', 'https://example.com');
    expect(rec.persisted).toBe(true);
    jest.resetModules();
    const after = jest.requireActual<typeof import('../plugin-consent-store')>('../plugin-consent-store');
    expect(after.PluginConsentStore.getInstance().isAllowed('@x/plugin', 'web', 'https://example.com')).toBe(true);
  });
});
