/**
 * Secure token storage using Electron's safeStorage API
 * Falls back to electron-store with base64 encoding if safeStorage is unavailable
 */
import { safeStorage } from 'electron';
import Store from 'electron-store';

/** Importing this module must not open settings; preserve one store per module on first use. */
let store: Store | undefined;
function getStore(): Store {
  if (!store) store = new Store();
  return store;
}
const TOKEN_KEY = 'clerk_id_token';
const REFRESH_TOKEN_KEY = 'clerk_refresh_token';

/**
 * Store a secret under `key`, encrypted with the system keychain when available
 * (falls back to base64). `${key}_encrypted` records which path was used so the
 * matching read can decode correctly.
 */
function setSecure(key: string, value: string): void {
  if (safeStorage.isEncryptionAvailable()) {
    const encrypted = safeStorage.encryptString(value);
    getStore().set(key, encrypted.toString('base64'));
    getStore().set(`${key}_encrypted`, true);
  } else {
    console.warn('[TokenStorage] Encryption not available, using base64 encoding');
    getStore().set(key, Buffer.from(value).toString('base64'));
    getStore().set(`${key}_encrypted`, false);
  }
}

/** Read a secret stored by `setSecure`. Returns null if absent or undecodable. */
function getSecure(key: string): string | null {
  const storedValue = getStore().get(key) as string | undefined;
  if (!storedValue) return null;

  const isEncrypted = getStore().get(`${key}_encrypted`, true) as boolean;
  if (isEncrypted && safeStorage.isEncryptionAvailable()) {
    const buffer = Buffer.from(storedValue, 'base64');
    return safeStorage.decryptString(buffer);
  }
  return Buffer.from(storedValue, 'base64').toString('utf-8');
}

function clearSecure(key: string): void {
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
export function storeToken(token: string): void {
  try {
    setSecure(TOKEN_KEY, token);
  } catch (error) {
    console.error('[TokenStorage] Failed to store token:', error);
    throw new Error('Failed to store authentication token');
  }
  announceToken(true);
}

/**
 * Retrieve the stored authentication token
 */
export function getToken(): string | null {
  try {
    return getSecure(TOKEN_KEY);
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
export function storeRefreshToken(token: string): void {
  try {
    setSecure(REFRESH_TOKEN_KEY, token);
  } catch (error) {
    console.error('[TokenStorage] Failed to store refresh token:', error);
    // Non-fatal: a missing refresh token only means we can't silently refresh.
  }
}

/** Retrieve the stored refresh token, or null if none was ever captured. */
export function getRefreshToken(): string | null {
  try {
    return getSecure(REFRESH_TOKEN_KEY);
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
export function getTokenExpiry(): number | null {
  try {
    const token = getToken();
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
export function isTokenExpired(): boolean {
  const exp = getTokenExpiry();
  if (exp === null) return true;
  return exp < Math.floor(Date.now() / 1000);
}
