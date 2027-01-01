import { join } from 'path';
/**
 * Token Storage Tests
 *
 * Tests secure token storage using Electron's safeStorage API
 * with fallback to base64 encoding.
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';

// Mock electron
const mockSafeStorage = {
  isAsyncEncryptionAvailable: jest.fn<() => Promise<boolean>>(),
  encryptStringAsync: jest.fn<(text: string) => Promise<Buffer>>(),
  decryptStringAsync: jest.fn<(bytes: Buffer) => Promise<{ result: string; shouldReEncrypt: boolean }>>(),
};

jest.mock('electron', () => ({
  safeStorage: mockSafeStorage,
}));

// Mock electron-store
const mockStore = {
  get: jest.fn(),
  set: jest.fn(),
  delete: jest.fn(),
  has: jest.fn(),
};

jest.mock('electron-store', () => {
  return jest.fn().mockImplementation(() => mockStore);
});

import {
  storeToken,
  getToken,
  clearToken,
  hasToken,
  getTokenExpiry,
  isTokenExpired,
  storeRefreshToken,
  getRefreshToken,
  clearRefreshToken,
  onAuthTokenChanged,
} from '../token-storage';

describe('token-storage', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('storeToken', () => {
    it('should encrypt and store token when encryption is available', async () => {
      mockSafeStorage.isAsyncEncryptionAvailable.mockResolvedValue(true);
      const fakeEncrypted = Buffer.from('encrypted-data');
      mockSafeStorage.encryptStringAsync.mockResolvedValue(fakeEncrypted);

      await storeToken('my-secret-token');

      expect(mockSafeStorage.encryptStringAsync).toHaveBeenCalledWith('my-secret-token');
      expect(mockStore.set).toHaveBeenCalledWith('clerk_id_token', fakeEncrypted.toString('base64'));
      expect(mockStore.set).toHaveBeenCalledWith('clerk_id_token_encrypted', true);
    });

    it('should store base64-encoded token when encryption is not available', async () => {
      mockSafeStorage.isAsyncEncryptionAvailable.mockResolvedValue(false);

      await storeToken('my-secret-token');

      const expectedBase64 = Buffer.from('my-secret-token').toString('base64');
      expect(mockStore.set).toHaveBeenCalledWith('clerk_id_token', expectedBase64);
      expect(mockStore.set).toHaveBeenCalledWith('clerk_id_token_encrypted', false);
    });

    it('should throw error when storage fails', async () => {
      mockSafeStorage.isAsyncEncryptionAvailable.mockRejectedValue(new Error('System error'));

      await expect(storeToken('my-secret-token')).rejects.toThrow('Failed to store authentication token');
    });
  });

  describe('getToken', () => {
    it('should return null when no token is stored', async () => {
      mockStore.get.mockReturnValue(undefined);

      const result = await getToken();

      expect(result).toBeNull();
    });

    it('should decrypt and return token when encrypted', async () => {
      const originalToken = 'my-secret-token';
      const encrypted = Buffer.from('encrypted-data');
      const storedBase64 = encrypted.toString('base64');

      mockStore.get.mockImplementation((key: unknown) => {
        if (key === 'clerk_id_token') return storedBase64;
        if (key === 'clerk_id_token_encrypted') return true;
        return undefined;
      });

      mockSafeStorage.isAsyncEncryptionAvailable.mockResolvedValue(true);
      mockSafeStorage.decryptStringAsync.mockResolvedValue({ result: originalToken, shouldReEncrypt: false });

      const result = await getToken();

      expect(result).toBe(originalToken);
      expect(mockSafeStorage.decryptStringAsync).toHaveBeenCalledWith(encrypted);
    });

    it('should decode base64 token when not encrypted', async () => {
      const originalToken = 'my-secret-token';
      const base64Token = Buffer.from(originalToken).toString('base64');

      mockStore.get.mockImplementation((key: unknown) => {
        if (key === 'clerk_id_token') return base64Token;
        if (key === 'clerk_id_token_encrypted') return false;
        return undefined;
      });

      mockSafeStorage.isAsyncEncryptionAvailable.mockResolvedValue(false);

      const result = await getToken();

      expect(result).toBe(originalToken);
    });

    it('should return null on error', async () => {
      mockStore.get.mockImplementation(() => {
        throw new Error('Store error');
      });

      const result = await getToken();

      expect(result).toBeNull();
    });
  });

  describe('clearToken', () => {
    it('should delete token and encryption flag', async () => {
      clearToken();

      expect(mockStore.delete).toHaveBeenCalledWith('clerk_id_token');
      expect(mockStore.delete).toHaveBeenCalledWith('clerk_id_token_encrypted');
    });

    it('should not throw on error', async () => {
      mockStore.delete.mockImplementation(() => {
        throw new Error('Delete error');
      });

      expect(() => clearToken()).not.toThrow();
    });
  });

  describe('refresh token (store/get/clear)', () => {
    it('encrypts + stores the refresh token under its own key', async () => {
      mockSafeStorage.isAsyncEncryptionAvailable.mockResolvedValue(true);
      const fakeEncrypted = Buffer.from('encrypted-refresh');
      mockSafeStorage.encryptStringAsync.mockResolvedValue(fakeEncrypted);

      await storeRefreshToken('refresh-abc');

      expect(mockSafeStorage.encryptStringAsync).toHaveBeenCalledWith('refresh-abc');
      expect(mockStore.set).toHaveBeenCalledWith('clerk_refresh_token', fakeEncrypted.toString('base64'));
      expect(mockStore.set).toHaveBeenCalledWith('clerk_refresh_token_encrypted', true);
    });

    it('round-trips the refresh token (store → get)', async () => {
      const original = 'refresh-abc';
      const encrypted = Buffer.from('encrypted-refresh');
      mockStore.get.mockImplementation((key: unknown) => {
        if (key === 'clerk_refresh_token') return encrypted.toString('base64');
        if (key === 'clerk_refresh_token_encrypted') return true;
        return undefined;
      });
      mockSafeStorage.isAsyncEncryptionAvailable.mockResolvedValue(true);
      mockSafeStorage.decryptStringAsync.mockResolvedValue({ result: original, shouldReEncrypt: false });

      expect(await getRefreshToken()).toBe(original);
    });

    it('returns null when no refresh token is stored', async () => {
      mockStore.get.mockReturnValue(undefined);
      expect(await getRefreshToken()).toBeNull();
    });

    it('does not throw when storing the refresh token fails (non-fatal)', async () => {
      mockSafeStorage.isAsyncEncryptionAvailable.mockRejectedValue(new Error('keychain down'));
      await expect(storeRefreshToken('refresh-abc')).resolves.toBeUndefined();
    });

    it('clears the refresh token + its encryption flag', async () => {
      // A prior clearToken test installs a throwing delete impl; clearAllMocks
      // resets call history but NOT implementations, so reset it here to assert
      // both deletes run cleanly.
      mockStore.delete.mockReset();
      clearRefreshToken();
      expect(mockStore.delete).toHaveBeenCalledWith('clerk_refresh_token');
      expect(mockStore.delete).toHaveBeenCalledWith('clerk_refresh_token_encrypted');
    });
  });

  describe('while the keychain takes its time', () => {
    /** A store that keeps, and a keychain that answers when it is told to. */
    const kept = new Map<string, unknown>();
    const waiting: Array<() => void> = [];
    const answer = async (): Promise<void> => { waiting.splice(0).forEach(go => go()); await new Promise(resolve => setImmediate(resolve)); };
    beforeEach(() => {
      kept.clear(); waiting.length = 0;
      mockStore.get.mockReset().mockImplementation(((key: string, other: unknown) => (kept.has(key) ? kept.get(key) : other)) as never);
      mockStore.set.mockReset().mockImplementation(((key: string, value: unknown) => { kept.set(key, value); }) as never);
      mockStore.delete.mockReset().mockImplementation(((key: string) => { kept.delete(key); }) as never);
      mockSafeStorage.isAsyncEncryptionAvailable.mockReset().mockResolvedValue(true);
      mockSafeStorage.encryptStringAsync.mockReset().mockImplementation((text) => new Promise(resolve => waiting.push(() => resolve(Buffer.from(`new:${text}`)))));
      mockSafeStorage.decryptStringAsync.mockReset().mockImplementation(async (bytes) => ({ result: bytes.toString().replace(/^\w+:/, ''), shouldReEncrypt: bytes.toString().startsWith('old:') }));
    });
    const stored = (): string => Buffer.from(String(kept.get('clerk_id_token')), 'base64').toString();
    const asked = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

    it('a sign-out before the sign-in is kept leaves nothing, and nobody is told of a sign-in', async () => {
      const said: boolean[] = [], off = onAuthTokenChanged(signedIn => said.push(signedIn));
      const storing = storeToken('mine');
      await asked();
      clearToken();
      await answer(); await storing;
      expect([...kept]).toEqual([]);
      expect(said).toEqual([false]);
      off();
    });

    it('of two sign-ins the later one is kept, whichever the keychain does first', async () => {
      const first = storeToken('first'), second = storeToken('second');
      await asked();
      waiting.reverse();
      await answer(); await Promise.all([first, second]);
      expect(stored()).toBe('new:second');
    });

    it('what an older key of the keychain sealed is read and sealed anew, but never over a newer sign-in', async () => {
      kept.set('clerk_id_token', Buffer.from('old:mine').toString('base64')); // no flag, as the first Studio stored it
      const reading = getToken();
      await asked(); await answer();
      expect(await reading).toBe('mine');
      expect(stored()).toBe('new:mine');

      kept.set('clerk_id_token', Buffer.from('old:mine').toString('base64'));
      const storing = storeToken('next');
      await asked();
      const again = getToken();
      await asked(); await answer(); await Promise.all([storing, again]);
      expect(stored()).toBe('new:next');
    });

    it('a sign-in that the keychain does not give is none, and stays stored', async () => {
      kept.set('clerk_id_token', Buffer.from('old:mine').toString('base64'));
      mockSafeStorage.decryptStringAsync.mockRejectedValue(new Error('locked'));
      expect(await getToken()).toBeNull();
      expect(stored()).toBe('old:mine');
    });
  });

  describe('hasToken', () => {
    it('should return true when token exists', async () => {
      mockStore.has.mockReturnValue(true);

      expect(hasToken()).toBe(true);
      expect(mockStore.has).toHaveBeenCalledWith('clerk_id_token');
    });

    it('should return false when token does not exist', async () => {
      mockStore.has.mockReturnValue(false);

      expect(hasToken()).toBe(false);
    });
  });

  describe('getTokenExpiry', () => {
    function makeJwt(payload: Record<string, unknown>): string {
      const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
      const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
      return `${header}.${body}.fake-signature`;
    }

    it('should return exp claim from a valid JWT', async () => {
      const exp = Math.floor(Date.now() / 1000) + 3600;
      const token = makeJwt({ sub: 'user_123', exp });

      // Mock getToken to return this JWT
      const base64Token = Buffer.from(token).toString('base64');
      mockStore.get.mockImplementation((key: unknown) => {
        if (key === 'clerk_id_token') return base64Token;
        if (key === 'clerk_id_token_encrypted') return false;
        return undefined;
      });
      mockSafeStorage.isAsyncEncryptionAvailable.mockResolvedValue(false);

      expect(await getTokenExpiry()).toBe(exp);
    });

    it('should return null when no token is stored', async () => {
      mockStore.get.mockReturnValue(undefined);
      expect(await getTokenExpiry()).toBeNull();
    });

    it('should return null for a malformed token', async () => {
      const base64Token = Buffer.from('not-a-jwt').toString('base64');
      mockStore.get.mockImplementation((key: unknown) => {
        if (key === 'clerk_id_token') return base64Token;
        if (key === 'clerk_id_token_encrypted') return false;
        return undefined;
      });
      mockSafeStorage.isAsyncEncryptionAvailable.mockResolvedValue(false);

      expect(await getTokenExpiry()).toBeNull();
    });

    it('should return null when JWT payload has no exp', async () => {
      const token = makeJwt({ sub: 'user_123' });
      const base64Token = Buffer.from(token).toString('base64');
      mockStore.get.mockImplementation((key: unknown) => {
        if (key === 'clerk_id_token') return base64Token;
        if (key === 'clerk_id_token_encrypted') return false;
        return undefined;
      });
      mockSafeStorage.isAsyncEncryptionAvailable.mockResolvedValue(false);

      expect(await getTokenExpiry()).toBeNull();
    });
  });

  describe('isTokenExpired', () => {
    function makeJwt(payload: Record<string, unknown>): string {
      const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
      const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
      return `${header}.${body}.fake-signature`;
    }

    it('should return true for a past expiry', async () => {
      const exp = Math.floor(Date.now() / 1000) - 3600; // 1 hour ago
      const token = makeJwt({ sub: 'user_123', exp });
      const base64Token = Buffer.from(token).toString('base64');
      mockStore.get.mockImplementation((key: unknown) => {
        if (key === 'clerk_id_token') return base64Token;
        if (key === 'clerk_id_token_encrypted') return false;
        return undefined;
      });
      mockSafeStorage.isAsyncEncryptionAvailable.mockResolvedValue(false);

      expect(await isTokenExpired()).toBe(true);
    });

    it('should return false for a future expiry', async () => {
      const exp = Math.floor(Date.now() / 1000) + 3600; // 1 hour from now
      const token = makeJwt({ sub: 'user_123', exp });
      const base64Token = Buffer.from(token).toString('base64');
      mockStore.get.mockImplementation((key: unknown) => {
        if (key === 'clerk_id_token') return base64Token;
        if (key === 'clerk_id_token_encrypted') return false;
        return undefined;
      });
      mockSafeStorage.isAsyncEncryptionAvailable.mockResolvedValue(false);

      expect(await isTokenExpired()).toBe(false);
    });

    it('should return true when no token exists', async () => {
      mockStore.get.mockReturnValue(undefined);
      expect(await isTokenExpired()).toBe(true);
    });
  });
});

it('nothing in the app uses the keychain calls that stand still and that Electron 46 no longer has', () => {
  const { readdirSync, readFileSync } = jest.requireActual<typeof import('fs')>('fs');
  const root = join(__dirname, '../../..');
  const files = (readdirSync(root, { recursive: true }) as string[]).filter((file) => /\.tsx?$/.test(file) && !file.includes('__tests__'));
  const old = files.filter((file) => /\b(isEncryptionAvailable|encryptString|decryptString)\b/.test(readFileSync(join(root, file), 'utf8')));
  expect(files.length).toBeGreaterThan(500);
  expect(old).toEqual([]);
});
