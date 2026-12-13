/**
 * Plugin secrets (API keys, OAuth tokens): one plugin's values by name, in the app's settings store under
 * `pluginSecrets` (plugin id → name → { value, method }), encrypted with Electron's safeStorage where the OS offers it
 * (`method: 'safeStorage'`), else base64 (`'base64'`, as before). Machine state: never in a project document.
 *
 * They lived in the legacy music DB's `plugin_secrets` table. That DB is retired (D-672): every store, read and delete
 * threw, so a plugin could not keep a key at all (the Freesound panel could not save its API key).
 *
 * D-872 (an unmet requirement is said, with the reason and the remedy): where the OS does not protect the secrets
 * (no encryption, or on Linux Electron's `basic_text` backend, a fixed key used when no keyring answers), the user is
 * told once, after the first such store, how to enable a keyring; every such store is also logged.
 */
import { appSettings, readPluginMap, type SettingsHandle } from './plugin-settings-handle';

export const PLUGIN_SECRETS_KEY = 'pluginSecrets';
/** Set once the user was told their secrets are not protected by the OS (so it is said once per install). */
export const UNPROTECTED_NOTICE_KEY = 'pluginSecretsUnprotectedNoticeShown';

interface StoredSecret {
  value: string;
  method: 'safeStorage' | 'base64';
}

export interface SecretCrypto {
  available(): boolean;
  /** Whether what `encrypt` produces is protected by the OS (a keychain / keyring), not a fixed key. */
  protectedByOs(): boolean;
  encrypt(plain: string): Buffer;
  decrypt(cipher: Buffer): string;
}

function electronCrypto(): SecretCrypto {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { safeStorage } = require('electron') as typeof import('electron');
    const available = (): boolean => safeStorage.isEncryptionAvailable();
    return {
      available,
      protectedByOs: (): boolean => {
        if (!available()) return false;
        if (process.platform !== 'linux') return true;
        // Linux: with no keyring answering, Electron encrypts with a fixed password ('basic_text').
        const backend = safeStorage.getSelectedStorageBackend();
        return backend !== 'basic_text' && backend !== 'unknown';
      },
      encrypt: (plain: string): Buffer => safeStorage.encryptString(plain),
      decrypt: (cipher: Buffer): string => safeStorage.decryptString(cipher),
    };
  } catch {
    return { available: (): boolean => false, protectedByOs: (): boolean => false, encrypt: (): Buffer => Buffer.alloc(0), decrypt: (): string => '' };
  }
}

function pluginSecrets(settings: SettingsHandle, pluginId: string): Record<string, StoredSecret> {
  const all = readPluginMap(settings, PLUGIN_SECRETS_KEY);
  const mine = all[pluginId];
  return mine !== null && typeof mine === 'object' && !Array.isArray(mine) ? (mine as Record<string, StoredSecret>) : {};
}

function write(settings: SettingsHandle, pluginId: string, secrets: Record<string, StoredSecret>): void {
  const all = { ...readPluginMap(settings, PLUGIN_SECRETS_KEY) };
  if (Object.keys(secrets).length === 0) delete all[pluginId];
  else all[pluginId] = secrets;
  settings.set(PLUGIN_SECRETS_KEY, all);
}

export type UnprotectedNotice = (title: string, message: string) => void;

/** What the user is told (D-872): the reason and the remedy, for this platform. */
export function unprotectedNoticeText(platform: NodeJS.Platform = process.platform): { title: string; message: string } {
  const title = 'API keys are stored without OS encryption';
  const message =
    platform === 'linux'
      ? 'No unlocked keyring answered on this system, so keys that panels save (such as the Freesound API key) are ' +
        "kept in Signals & Sorcery's settings file without OS protection. To protect them, install and unlock a " +
        'keyring such as GNOME Keyring or KWallet (on Ubuntu: sudo apt install gnome-keyring), restart the app, ' +
        'then save the key again.'
      : "This system did not offer OS encryption, so keys that panels save are kept in Signals & Sorcery's settings " +
        'file without OS protection. Make sure your user keychain is available and unlocked, restart the app, then ' +
        'save the key again.';
  return { title, message };
}

function toastUnprotected(title: string, message: string): void {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { showToast } = require('../toast-helper') as typeof import('../toast-helper');
    showToast({ type: 'warning', title, message, duration: 15000 });
  } catch {
    /* no window (headless): the log line below says it */
  }
}

function tellUnprotectedOnce(settings: SettingsHandle, tell: UnprotectedNotice): void {
  const { title, message } = unprotectedNoticeText();
  console.warn(`[PluginSecrets] ${title}: ${message}`);
  try {
    if (settings.get(UNPROTECTED_NOTICE_KEY) === true) return;
    settings.set(UNPROTECTED_NOTICE_KEY, true);
  } catch {
    return; // cannot remember it was said: say it in the log only, never on every store
  }
  tell(title, message);
}

/**
 * Keep `value` under `key` for `pluginId` (throws if the settings store cannot be written). Where the OS does not
 * protect it, the user is told once (D-872).
 */
export function storePluginSecret(
  pluginId: string,
  key: string,
  value: string,
  settings: SettingsHandle = appSettings(),
  crypto: SecretCrypto = electronCrypto(),
  tell: UnprotectedNotice = toastUnprotected
): void {
  let stored: StoredSecret;
  try {
    stored = crypto.available()
      ? { value: crypto.encrypt(value).toString('base64'), method: 'safeStorage' }
      : { value: Buffer.from(value).toString('base64'), method: 'base64' };
  } catch {
    stored = { value: Buffer.from(value).toString('base64'), method: 'base64' };
  }
  write(settings, pluginId, { ...pluginSecrets(settings, pluginId), [key]: stored });
  let protectedByOs = false;
  try {
    protectedByOs = stored.method === 'safeStorage' && crypto.protectedByOs();
  } catch {
    protectedByOs = false;
  }
  if (!protectedByOs) tellUnprotectedOnce(settings, tell);
}

/** The value under `key` for `pluginId`, or null when none is kept. */
export function getPluginSecret(
  pluginId: string,
  key: string,
  settings: SettingsHandle = appSettings(),
  crypto: SecretCrypto = electronCrypto()
): string | null {
  const stored = pluginSecrets(settings, pluginId)[key];
  if (!stored || typeof stored.value !== 'string') return null;
  if (stored.method === 'safeStorage') {
    try {
      return crypto.decrypt(Buffer.from(stored.value, 'base64'));
    } catch {
      // as before: fall through to the base64 reading
    }
  }
  return Buffer.from(stored.value, 'base64').toString('utf-8');
}

/** Forget `key` for `pluginId` (a key it never kept is fine). */
export function deletePluginSecret(pluginId: string, key: string, settings: SettingsHandle = appSettings()): void {
  const secrets = { ...pluginSecrets(settings, pluginId) };
  if (!(key in secrets)) return;
  delete secrets[key];
  write(settings, pluginId, secrets);
}
