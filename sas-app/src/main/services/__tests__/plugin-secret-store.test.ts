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
let electronSafeStorage: Record<string, unknown> = { isAsyncEncryptionAvailable: async () => false };
jest.mock('electron', () => ({ get safeStorage(): unknown { return electronSafeStorage; } }));
const mockToast = jest.fn();
jest.mock('../../toast-helper', () => ({ showToast: (o: unknown): void => { mockToast(o); } }));

type Store = typeof import('../plugin-secret-store');
const fresh = (): Store => jest.requireActual<Store>('../plugin-secret-store');
const FS = '@signalsandsorcery/freesound';
// A reversible stand-in for safeStorage (its real cipher needs the OS keychain).
const keychain = {
  available: async (): Promise<boolean> => true,
  protectedByOs: async (): Promise<boolean> => true,
  encrypt: async (s: string): Promise<Buffer> => Buffer.from(`enc:${s}`),
  decrypt: async (b: Buffer) => ({ result: b.toString().replace(/^\w+:/, ''), shouldReEncrypt: b.toString().startsWith('old:') }),
};

beforeEach(() => {
  configFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-secrets-')), 'config.json');
  jest.resetModules();
  mockToast.mockReset();
  electronSafeStorage = { isAsyncEncryptionAvailable: async () => false };
  jest.restoreAllMocks();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

describe('plugin secrets', () => {
  it('a stored secret survives a restart (a fresh module reads the same settings file)', async () => {
    await fresh().storePluginSecret(FS, 'cred:freesound:profile', '{"api_key":"k-123"}');
    jest.resetModules();
    expect(await fresh().getPluginSecret(FS, 'cred:freesound:profile')).toBe('{"api_key":"k-123"}');
  });

  it('is encrypted with safeStorage when the OS offers it (never the plain value on disk), base64 otherwise', async () => {
    const { storePluginSecret, getPluginSecret } = fresh();
    await storePluginSecret(FS, 'token', 'secret-token', undefined, keychain);
    const disk = fs.readFileSync(configFile, 'utf8');
    expect(disk).not.toContain('secret-token');
    expect(JSON.parse(disk).pluginSecrets[FS].token.method).toBe('safeStorage');
    expect(await getPluginSecret(FS, 'token', undefined, keychain)).toBe('secret-token');
    await storePluginSecret(FS, 'plain', 'abc'); // the module's electron mock: no encryption available
    expect(JSON.parse(fs.readFileSync(configFile, 'utf8')).pluginSecrets[FS].plain.method).toBe('base64');
    expect(await getPluginSecret(FS, 'plain')).toBe('abc');
  });

  it('a value that the keychain does not give is none, not its cipher as a key; it stays stored', async () => {
    const { storePluginSecret, getPluginSecret } = fresh();
    await storePluginSecret(FS, 'token', 'x', undefined, keychain);
    const locked = { ...keychain, decrypt: async (): Promise<never> => { throw new Error('keychain locked'); } };
    expect(await getPluginSecret(FS, 'token', undefined, locked)).toBeNull();
    expect(await getPluginSecret(FS, 'token', undefined, keychain)).toBe('x');
  });

  it('of two values the later one is kept, and a deleted one does not come back, whatever the keychain does first', async () => {
    const { storePluginSecret, getPluginSecret, deletePluginSecret } = fresh();
    const waiting: Array<() => void> = [];
    const slow = { ...keychain, encrypt: (s: string): Promise<Buffer> => new Promise(resolve => waiting.push(() => resolve(Buffer.from(`enc:${s}`)))) };
    const asked = (): Promise<void> => new Promise(resolve => setImmediate(resolve));
    const first = storePluginSecret(FS, 'a', 'first', undefined, slow), second = storePluginSecret(FS, 'a', 'second', undefined, slow), gone = storePluginSecret(FS, 'b', 'gone', undefined, slow);
    await asked();
    deletePluginSecret(FS, 'b');
    waiting.reverse().forEach(go => go());
    await Promise.all([first, second, gone]);
    expect(await getPluginSecret(FS, 'a', undefined, keychain)).toBe('second');
    expect(await getPluginSecret(FS, 'b', undefined, keychain)).toBeNull();
  });

  it('what an older key of the keychain sealed is read, and sealed anew', async () => {
    const { storePluginSecret, getPluginSecret } = fresh();
    await storePluginSecret(FS, 'a', 'mine', undefined, { ...keychain, encrypt: async (s: string) => Buffer.from(`old:${s}`) });
    const disk = (): string => Buffer.from(JSON.parse(fs.readFileSync(configFile, 'utf8')).pluginSecrets[FS].a.value, 'base64').toString();
    expect(disk()).toBe('old:mine');
    expect(await getPluginSecret(FS, 'a', undefined, keychain)).toBe('mine');
    expect(disk()).toBe('enc:mine');
  });

  it('stays inside its own plugin; unknown keys are null; delete forgets one key', async () => {
    const { storePluginSecret, getPluginSecret, deletePluginSecret } = fresh();
    await storePluginSecret(FS, 'a', '1');
    await storePluginSecret(FS, 'b', '2');
    await storePluginSecret('@other/plugin', 'a', 'other');
    expect(await getPluginSecret(FS, 'a')).toBe('1');
    expect(await getPluginSecret('@other/plugin', 'a')).toBe('other');
    expect(await getPluginSecret(FS, 'missing')).toBeNull();
    deletePluginSecret(FS, 'a');
    deletePluginSecret(FS, 'never-kept');
    expect(await getPluginSecret(FS, 'a')).toBeNull();
    expect(await getPluginSecret(FS, 'b')).toBe('2');
    expect(await getPluginSecret('@other/plugin', 'a')).toBe('other');
  });

  it('a write that fails throws (the host reports it as ENGINE_ERROR)', async () => {
    const broken = { get: (): unknown => ({}), set: (): void => { throw new Error('disk full'); } };
    await expect(fresh().storePluginSecret(FS, 'a', '1', broken)).rejects.toThrow('disk full');
  });
});

describe('D-872: secrets the OS does not protect are said once, with the reason and the remedy', () => {
  it('a base64 store tells the user once per install (not again on the next store, nor after a restart)', async () => {
    const tell = jest.fn();
    await fresh().storePluginSecret(FS, 'a', '1', undefined, undefined, tell);
    await fresh().storePluginSecret(FS, 'b', '2', undefined, undefined, tell);
    jest.resetModules();
    await fresh().storePluginSecret(FS, 'c', '3', undefined, undefined, tell);
    expect(tell).toHaveBeenCalledTimes(1);
    expect(tell.mock.calls[0][0]).toBe('API keys are stored without OS encryption');
    expect(console.warn).toHaveBeenCalledTimes(3); // the log says it on every such store
  });

  it('a keyring-protected store says nothing', async () => {
    const tell = jest.fn();
    await fresh().storePluginSecret(FS, 'a', '1', undefined, keychain, tell);
    expect(tell).not.toHaveBeenCalled();
  });

  it("encrypted with a fixed key (Linux 'basic_text': no keyring answered) is told as unprotected", async () => {
    const tell = jest.fn();
    await fresh().storePluginSecret(FS, 'a', '1', undefined, { ...keychain, protectedByOs: async () => false }, tell);
    expect(JSON.parse(fs.readFileSync(configFile, 'utf8')).pluginSecrets[FS].a.method).toBe('safeStorage');
    expect(tell).toHaveBeenCalledTimes(1);
  });

  it('the Linux text names the reason and the remedy', async () => {
    const { message } = fresh().unprotectedNoticeText('linux');
    expect(message).toMatch(/No unlocked keyring/);
    expect(message).toMatch(/GNOME Keyring or KWallet/);
    expect(message).toMatch(/sudo apt install gnome-keyring/);
    expect(message).toMatch(/save the key again/);
    expect(fresh().unprotectedNoticeText('darwin').message).toMatch(/keychain/);
  });

  it('the default notice is a warning toast', async () => {
    await fresh().storePluginSecret(FS, 'a', '1');
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', title: 'API keys are stored without OS encryption' }));
  });

  it("Electron's crypto: Linux's basic_text and unknown backends are not OS protection; a keyring is", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'linux' });
    try {
      for (const [backend, told] of [['basic_text', 1], ['unknown', 1], ['gnome_libsecret', 0], ['kwallet5', 0]] as const) {
        electronSafeStorage = {
          isAsyncEncryptionAvailable: async () => true,
          getSelectedStorageBackend: () => backend,
          encryptStringAsync: async (v: string) => Buffer.from(`enc:${v}`),
          decryptStringAsync: async (b: Buffer) => ({ result: b.toString().replace(/^enc:/, ''), shouldReEncrypt: false }),
        };
        jest.resetModules();
        configFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-secrets-')), 'config.json');
        const tell = jest.fn();
        await fresh().storePluginSecret(FS, 'a', '1', undefined, undefined, tell);
        expect([backend, tell.mock.calls.length]).toEqual([backend, told]);
      }
    } finally {
      if (platform) Object.defineProperty(process, 'platform', platform);
    }
  });
});
