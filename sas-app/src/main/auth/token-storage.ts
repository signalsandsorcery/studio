/**
 * Secure token storage using Electron's safeStorage API
 * Falls back to electron-store with base64 encoding if safeStorage is unavailable
 */
import { safeStorage } from 'electron';
import Store from 'electron-store';
import { LatestOnly } from '../services/latest-only';

/** Importing this module must not open settings; preserve one store per module on first use. */
let store: Store | undefined;
function getStore(): Store {
  if (!store) store = new Store();
  return store;
}
const TOKEN_KEY = 'clerk_id_token';
const REFRESH_TOKEN_KEY = 'clerk_refresh_token';

const latest = new LatestOnly();

/** `value` as it is stored: encrypted with the system keychain when there is one, else base64. The keychain may ask the person first, so nothing stands still for it. */
async function sealed(value: string): Promise<{ text: string; encrypted: boolean }> {
  const encrypted = await safeStorage.isAsyncEncryptionAvailable();
  if (!encrypted) console.warn('[TokenStorage] Encryption not available, using base64 encoding');
  return { text: (encrypted ? await safeStorage.encryptStringAsync(value) : Buffer.from(value)).toString('base64'), encrypted };
}

/** `${key}_encrypted` records how the value was stored, so the matching read can decode it. */
function put(key: string, { text, encrypted }: { text: string; encrypted: boolean }): void {
  getStore().set(key, text);
  getStore().set(`${key}_encrypted`, encrypted);
}

/** Store a secret under `key`, unless it was stored anew or cleared before the keychain was through. Answers whether it was. */
async function setSecure(key: string, value: string): Promise<boolean> {
  const isLatest = latest.take(key);
  const kept = await sealed(value);
  if (!isLatest()) return false;
  put(key, kept);
  return true;
}

/** Read a secret stored by `setSecure`, or by a Studio that still used the keychain's older call. Null if absent; throws when the keychain does not give it. */
async function getSecure(key: string): Promise<string | null> {
  const storedValue = getStore().get(key) as string | undefined;
  if (!storedValue) return null;

  const bytes = Buffer.from(storedValue, 'base64');
  if (!(getStore().get(`${key}_encrypted`, true) as boolean)) return bytes.toString('utf-8');
  const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(bytes);
  if (shouldReEncrypt) {
    // The keychain has a newer key. A value that was stored meanwhile stays.
    const again = await sealed(result).catch(() => null);
    if (again?.encrypted && getStore().get(key) === storedValue) put(key, again);
  }
  return result;
}

function clearSecure(key: string): void {
  latest.take(key);
  getStore().delete(key);
  getStore().delete(`${key}_encrypted`);
}

const tokenListeners = new Set<(signedIn: boolean) => void>();

/** Sign-in / sign-out as seen by the main process (S-065: the background sync). */
export function onAuthTokenChanged(listener: (signedIn: boolean) => void): () => void {
  tokenListeners.add(listener);
  return (): void => {
    tokenListeners.delete(listener);
  };
}

function announceToken(signedIn: boolean): void {
  for (const listener of tokenListeners) {
    try {
      listener(signedIn);
    } catch {
      // a listener never breaks token storage
    }
  }
}

/**
 * Store the authentication token securely
 */
export async function storeToken(token: string): Promise<void> {
  try {
    if (!(await setSecure(TOKEN_KEY, token))) return;
  } catch (error) {
    console.error('[TokenStorage] Failed to store token:', error);
    throw new Error('Failed to store authentication token');
  }
  announceToken(true);
}

/**
 * Retrieve the stored authentication token
 */
export async function getToken(): Promise<string | null> {
  try {
    return await getSecure(TOKEN_KEY);
  } catch (error) {
    console.error('[TokenStorage] Failed to retrieve token:', error);
    return null;
  }
}

/**
 * Clear the stored authentication token
 */
export function clearToken(): void {
  try {
    clearSecure(TOKEN_KEY);
  } catch (error) {
    console.error('[TokenStorage] Failed to clear token:', error);
  }
  announceToken(false);
}

/**
 * Store the OAuth refresh token securely. Captured from the Clerk token
 * exchange when `offline_access` is granted; used to silently mint a fresh
 * id_token so a short-lived session doesn't force the user to re-login.
 */
export async function storeRefreshToken(token: string): Promise<void> {
  try {
    await setSecure(REFRESH_TOKEN_KEY, token);
  } catch (error) {
    console.error('[TokenStorage] Failed to store refresh token:', error);
    // Non-fatal: a missing refresh token only means we can't silently refresh.
  }
}

/** Retrieve the stored refresh token, or null if none was ever captured. */
export async function getRefreshToken(): Promise<string | null> {
  try {
    return await getSecure(REFRESH_TOKEN_KEY);
  } catch (error) {
    console.error('[TokenStorage] Failed to retrieve refresh token:', error);
    return null;
  }
}

/** Clear the stored refresh token (call alongside clearToken on logout). */
export function clearRefreshToken(): void {
  try {
    clearSecure(REFRESH_TOKEN_KEY);
  } catch (error) {
    console.error('[TokenStorage] Failed to clear refresh token:', error);
  }
}

/**
 * Check if a token is stored
 */
export function hasToken(): boolean {
  return getStore().has(TOKEN_KEY);
}

/**
 * Get the expiry timestamp (seconds since epoch) from the stored JWT token.
 * Returns null if no token is stored or the token cannot be decoded.
 */
export async function getTokenExpiry(): Promise<number | null> {
  try {
    const token = await getToken();
    if (!token) return null;

    // JWT structure: header.payload.signature
    const parts = token.split('.');
    if (parts.length !== 3) return null;

    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf-8'));
    if (typeof payload.exp !== 'number') return null;

    return payload.exp;
  } catch {
    return null;
  }
}

/**
 * Check if the stored token has expired based on the JWT exp claim.
 * Returns true if expired or no valid token exists.
 */
export async function isTokenExpired(): Promise<boolean> {
  const exp = await getTokenExpiry();
  if (exp === null) return true;
  return exp < Math.floor(Date.now() / 1000);
}
