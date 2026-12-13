/**
 * @jest-environment node
 *
 * Plugin secrets live in the settings store (the legacy music DB that held them is retired, D-672: every store and
 * read threw, so a plugin like Freesound could not keep its API key). A secret survives a restart, is encrypted when
 * the OS offers it, stays inside its own plugin, can be deleted, and a failed write throws.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';

function fileSettings(file: string): { get(key: string): unknown; set(key: string, value: unknown): void } {
  const read = (): Record<string, unknown> => (fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>) : {});
  return {
    get: (key: string): unknown => read()[key],
    set: (key: string, value: unknown): void => fs.writeFileSync(file, JSON.stringify({ ...read(), [key]: value })),
  };
}
let configFile = '';
jest.mock('../../config-store', () => ({ get store(): unknown { return fileSettings(configFile); } }));
let electronSafeStorage: Record<string, unknown> = { isEncryptionAvailable: () => false };
jest.mock('electron', () => ({ get safeStorage(): unknown { return electronSafeStorage; } }));
const mockToast = jest.fn();
jest.mock('../../toast-helper', () => ({ showToast: (o: unknown): void => { mockToast(o); } }));

type Store = typeof import('../plugin-secret-store');
const fresh = (): Store => jest.requireActual<Store>('../plugin-secret-store');
const FS = '@signalsandsorcery/freesound';
// A reversible stand-in for safeStorage (its real cipher needs the OS keychain).
const keychain = {
  available: (): boolean => true,
  protectedByOs: (): boolean => true,
  encrypt: (s: string): Buffer => Buffer.from(`enc:${s}`),
  decrypt: (b: Buffer): string => b.toString().replace(/^enc:/, ''),
};

beforeEach(() => {
  configFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-secrets-')), 'config.json');
  jest.resetModules();
  mockToast.mockReset();
  electronSafeStorage = { isEncryptionAvailable: () => false };
  jest.restoreAllMocks();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

describe('plugin secrets', () => {
  it('a stored secret survives a restart (a fresh module reads the same settings file)', () => {
    fresh().storePluginSecret(FS, 'cred:freesound:profile', '{"api_key":"k-123"}');
    jest.resetModules();
    expect(fresh().getPluginSecret(FS, 'cred:freesound:profile')).toBe('{"api_key":"k-123"}');
  });

  it('is encrypted with safeStorage when the OS offers it (never the plain value on disk), base64 otherwise', () => {
    const { storePluginSecret, getPluginSecret } = fresh();
    storePluginSecret(FS, 'token', 'secret-token', undefined, keychain);
    const disk = fs.readFileSync(configFile, 'utf8');
    expect(disk).not.toContain('secret-token');
    expect(JSON.parse(disk).pluginSecrets[FS].token.method).toBe('safeStorage');
    expect(getPluginSecret(FS, 'token', undefined, keychain)).toBe('secret-token');
    storePluginSecret(FS, 'plain', 'abc'); // the module's electron mock: no encryption available
    expect(JSON.parse(fs.readFileSync(configFile, 'utf8')).pluginSecrets[FS].plain.method).toBe('base64');
    expect(getPluginSecret(FS, 'plain')).toBe('abc');
  });

  it('a safeStorage value that cannot be decrypted falls back to the base64 reading, as before', () => {
    const { storePluginSecret, getPluginSecret } = fresh();
    storePluginSecret(FS, 'token', 'x', undefined, keychain);
    const broken = { ...keychain, decrypt: (): string => { throw new Error('keychain locked'); } };
    expect(getPluginSecret(FS, 'token', undefined, broken)).toBe('enc:x');
  });

  it('stays inside its own plugin; unknown keys are null; delete forgets one key', () => {
    const { storePluginSecret, getPluginSecret, deletePluginSecret } = fresh();
    storePluginSecret(FS, 'a', '1');
    storePluginSecret(FS, 'b', '2');
    storePluginSecret('@other/plugin', 'a', 'other');
    expect(getPluginSecret(FS, 'a')).toBe('1');
    expect(getPluginSecret('@other/plugin', 'a')).toBe('other');
    expect(getPluginSecret(FS, 'missing')).toBeNull();
    deletePluginSecret(FS, 'a');
    deletePluginSecret(FS, 'never-kept');
    expect(getPluginSecret(FS, 'a')).toBeNull();
    expect(getPluginSecret(FS, 'b')).toBe('2');
    expect(getPluginSecret('@other/plugin', 'a')).toBe('other');
  });

  it('a write that fails throws (the host reports it as ENGINE_ERROR)', () => {
    const broken = { get: (): unknown => ({}), set: (): void => { throw new Error('disk full'); } };
    expect(() => fresh().storePluginSecret(FS, 'a', '1', broken)).toThrow('disk full');
  });
});

describe('D-872: secrets the OS does not protect are said once, with the reason and the remedy', () => {
  it('a base64 store tells the user once per install (not again on the next store, nor after a restart)', () => {
    const tell = jest.fn();
    fresh().storePluginSecret(FS, 'a', '1', undefined, undefined, tell);
    fresh().storePluginSecret(FS, 'b', '2', undefined, undefined, tell);
    jest.resetModules();
    fresh().storePluginSecret(FS, 'c', '3', undefined, undefined, tell);
    expect(tell).toHaveBeenCalledTimes(1);
    expect(tell.mock.calls[0][0]).toBe('API keys are stored without OS encryption');
    expect(console.warn).toHaveBeenCalledTimes(3); // the log says it on every such store
  });

  it('a keyring-protected store says nothing', () => {
    const tell = jest.fn();
    fresh().storePluginSecret(FS, 'a', '1', undefined, keychain, tell);
    expect(tell).not.toHaveBeenCalled();
  });

  it("encrypted with a fixed key (Linux 'basic_text': no keyring answered) is told as unprotected", () => {
    const tell = jest.fn();
    fresh().storePluginSecret(FS, 'a', '1', undefined, { ...keychain, protectedByOs: () => false }, tell);
    expect(JSON.parse(fs.readFileSync(configFile, 'utf8')).pluginSecrets[FS].a.method).toBe('safeStorage');
    expect(tell).toHaveBeenCalledTimes(1);
  });

  it('the Linux text names the reason and the remedy', () => {
    const { message } = fresh().unprotectedNoticeText('linux');
    expect(message).toMatch(/No unlocked keyring/);
    expect(message).toMatch(/GNOME Keyring or KWallet/);
    expect(message).toMatch(/sudo apt install gnome-keyring/);
    expect(message).toMatch(/save the key again/);
    expect(fresh().unprotectedNoticeText('darwin').message).toMatch(/keychain/);
  });

  it('the default notice is a warning toast', () => {
    fresh().storePluginSecret(FS, 'a', '1');
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', title: 'API keys are stored without OS encryption' }));
  });

  it("Electron's crypto: Linux's basic_text and unknown backends are not OS protection; a keyring is", () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'linux' });
    try {
      for (const [backend, told] of [['basic_text', 1], ['unknown', 1], ['gnome_libsecret', 0], ['kwallet5', 0]] as const) {
        electronSafeStorage = {
          isEncryptionAvailable: () => true,
          getSelectedStorageBackend: () => backend,
          encryptString: (v: string) => Buffer.from(`enc:${v}`),
          decryptString: (b: Buffer) => b.toString().replace(/^enc:/, ''),
        };
        jest.resetModules();
        configFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-secrets-')), 'config.json');
        const tell = jest.fn();
        fresh().storePluginSecret(FS, 'a', '1', undefined, undefined, tell);
        expect([backend, tell.mock.calls.length]).toEqual([backend, told]);
      }
    } finally {
      if (platform) Object.defineProperty(process, 'platform', platform);
    }
  });
});
