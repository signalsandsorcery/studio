/**
 * Token Storage Tests
 *
 * Tests secure token storage using Electron's safeStorage API
 * with fallback to base64 encoding.
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';

// Mock electron
const mockSafeStorage = {
  isEncryptionAvailable: jest.fn(),
  encryptString: jest.fn(),
  decryptString: jest.fn(),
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
} from '../token-storage';

describe('token-storage', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('storeToken', () => {
    it('should encrypt and store token when encryption is available', () => {
      mockSafeStorage.isEncryptionAvailable.mockReturnValue(true);
      const fakeEncrypted = Buffer.from('encrypted-data');
      mockSafeStorage.encryptString.mockReturnValue(fakeEncrypted);

      storeToken('my-secret-token');

      expect(mockSafeStorage.encryptString).toHaveBeenCalledWith('my-secret-token');
      expect(mockStore.set).toHaveBeenCalledWith('clerk_id_token', fakeEncrypted.toString('base64'));
      expect(mockStore.set).toHaveBeenCalledWith('clerk_id_token_encrypted', true);
    });

    it('should store base64-encoded token when encryption is not available', () => {
      mockSafeStorage.isEncryptionAvailable.mockReturnValue(false);

      storeToken('my-secret-token');

      const expectedBase64 = Buffer.from('my-secret-token').toString('base64');
      expect(mockStore.set).toHaveBeenCalledWith('clerk_id_token', expectedBase64);
      expect(mockStore.set).toHaveBeenCalledWith('clerk_id_token_encrypted', false);
    });

    it('should throw error when storage fails', () => {
      mockSafeStorage.isEncryptionAvailable.mockImplementation(() => {
        throw new Error('System error');
      });

      expect(() => storeToken('my-secret-token')).toThrow('Failed to store authentication token');
    });
  });

  describe('getToken', () => {
    it('should return null when no token is stored', () => {
      mockStore.get.mockReturnValue(undefined);

      const result = getToken();

      expect(result).toBeNull();
    });

    it('should decrypt and return token when encrypted', () => {
      const originalToken = 'my-secret-token';
      const encrypted = Buffer.from('encrypted-data');
      const storedBase64 = encrypted.toString('base64');

      mockStore.get.mockImplementation((key: unknown) => {
        if (key === 'clerk_id_token') return storedBase64;
        if (key === 'clerk_id_token_encrypted') return true;
        return undefined;
      });

      mockSafeStorage.isEncryptionAvailable.mockReturnValue(true);
      mockSafeStorage.decryptString.mockReturnValue(originalToken);

      const result = getToken();

      expect(result).toBe(originalToken);
      expect(mockSafeStorage.decryptString).toHaveBeenCalledWith(encrypted);
    });

    it('should decode base64 token when not encrypted', () => {
      const originalToken = 'my-secret-token';
      const base64Token = Buffer.from(originalToken).toString('base64');

      mockStore.get.mockImplementation((key: unknown) => {
        if (key === 'clerk_id_token') return base64Token;
        if (key === 'clerk_id_token_encrypted') return false;
        return undefined;
      });

      mockSafeStorage.isEncryptionAvailable.mockReturnValue(false);

      const result = getToken();

      expect(result).toBe(originalToken);
    });

    it('should return null on error', () => {
      mockStore.get.mockImplementation(() => {
        throw new Error('Store error');
      });

      const result = getToken();

      expect(result).toBeNull();
    });
  });

  describe('clearToken', () => {
    it('should delete token and encryption flag', () => {
      clearToken();

      expect(mockStore.delete).toHaveBeenCalledWith('clerk_id_token');
      expect(mockStore.delete).toHaveBeenCalledWith('clerk_id_token_encrypted');
    });

    it('should not throw on error', () => {
      mockStore.delete.mockImplementation(() => {
        throw new Error('Delete error');
      });

      expect(() => clearToken()).not.toThrow();
    });
  });

  describe('refresh token (store/get/clear)', () => {
    it('encrypts + stores the refresh token under its own key', () => {
      mockSafeStorage.isEncryptionAvailable.mockReturnValue(true);
      const fakeEncrypted = Buffer.from('encrypted-refresh');
      mockSafeStorage.encryptString.mockReturnValue(fakeEncrypted);

      storeRefreshToken('refresh-abc');

      expect(mockSafeStorage.encryptString).toHaveBeenCalledWith('refresh-abc');
      expect(mockStore.set).toHaveBeenCalledWith('clerk_refresh_token', fakeEncrypted.toString('base64'));
      expect(mockStore.set).toHaveBeenCalledWith('clerk_refresh_token_encrypted', true);
    });

    it('round-trips the refresh token (store → get)', () => {
      const original = 'refresh-abc';
      const encrypted = Buffer.from('encrypted-refresh');
      mockStore.get.mockImplementation((key: unknown) => {
        if (key === 'clerk_refresh_token') return encrypted.toString('base64');
        if (key === 'clerk_refresh_token_encrypted') return true;
        return undefined;
      });
      mockSafeStorage.isEncryptionAvailable.mockReturnValue(true);
      mockSafeStorage.decryptString.mockReturnValue(original);

      expect(getRefreshToken()).toBe(original);
    });

    it('returns null when no refresh token is stored', () => {
      mockStore.get.mockReturnValue(undefined);
      expect(getRefreshToken()).toBeNull();
    });

    it('does not throw when storing the refresh token fails (non-fatal)', () => {
      mockSafeStorage.isEncryptionAvailable.mockImplementation(() => {
        throw new Error('keychain down');
      });
      expect(() => storeRefreshToken('refresh-abc')).not.toThrow();
    });

    it('clears the refresh token + its encryption flag', () => {
      // A prior clearToken test installs a throwing delete impl; clearAllMocks
      // resets call history but NOT implementations, so reset it here to assert
      // both deletes run cleanly.
      mockStore.delete.mockReset();
      clearRefreshToken();
      expect(mockStore.delete).toHaveBeenCalledWith('clerk_refresh_token');
      expect(mockStore.delete).toHaveBeenCalledWith('clerk_refresh_token_encrypted');
    });
  });

  describe('hasToken', () => {
    it('should return true when token exists', () => {
      mockStore.has.mockReturnValue(true);

      expect(hasToken()).toBe(true);
      expect(mockStore.has).toHaveBeenCalledWith('clerk_id_token');
    });

    it('should return false when token does not exist', () => {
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

    it('should return exp claim from a valid JWT', () => {
      const exp = Math.floor(Date.now() / 1000) + 3600;
      const token = makeJwt({ sub: 'user_123', exp });

      // Mock getToken to return this JWT
      const base64Token = Buffer.from(token).toString('base64');
      mockStore.get.mockImplementation((key: unknown) => {
        if (key === 'clerk_id_token') return base64Token;
        if (key === 'clerk_id_token_encrypted') return false;
        return undefined;
      });
      mockSafeStorage.isEncryptionAvailable.mockReturnValue(false);

      expect(getTokenExpiry()).toBe(exp);
    });

    it('should return null when no token is stored', () => {
      mockStore.get.mockReturnValue(undefined);
      expect(getTokenExpiry()).toBeNull();
    });

    it('should return null for a malformed token', () => {
      const base64Token = Buffer.from('not-a-jwt').toString('base64');
      mockStore.get.mockImplementation((key: unknown) => {
        if (key === 'clerk_id_token') return base64Token;
        if (key === 'clerk_id_token_encrypted') return false;
        return undefined;
      });
      mockSafeStorage.isEncryptionAvailable.mockReturnValue(false);

      expect(getTokenExpiry()).toBeNull();
    });

    it('should return null when JWT payload has no exp', () => {
      const token = makeJwt({ sub: 'user_123' });
      const base64Token = Buffer.from(token).toString('base64');
      mockStore.get.mockImplementation((key: unknown) => {
        if (key === 'clerk_id_token') return base64Token;
        if (key === 'clerk_id_token_encrypted') return false;
        return undefined;
      });
      mockSafeStorage.isEncryptionAvailable.mockReturnValue(false);

      expect(getTokenExpiry()).toBeNull();
    });
  });

  describe('isTokenExpired', () => {
    function makeJwt(payload: Record<string, unknown>): string {
      const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
      const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
      return `${header}.${body}.fake-signature`;
    }

    it('should return true for a past expiry', () => {
      const exp = Math.floor(Date.now() / 1000) - 3600; // 1 hour ago
      const token = makeJwt({ sub: 'user_123', exp });
      const base64Token = Buffer.from(token).toString('base64');
      mockStore.get.mockImplementation((key: unknown) => {
        if (key === 'clerk_id_token') return base64Token;
        if (key === 'clerk_id_token_encrypted') return false;
        return undefined;
      });
      mockSafeStorage.isEncryptionAvailable.mockReturnValue(false);

      expect(isTokenExpired()).toBe(true);
    });

    it('should return false for a future expiry', () => {
      const exp = Math.floor(Date.now() / 1000) + 3600; // 1 hour from now
      const token = makeJwt({ sub: 'user_123', exp });
      const base64Token = Buffer.from(token).toString('base64');
      mockStore.get.mockImplementation((key: unknown) => {
        if (key === 'clerk_id_token') return base64Token;
        if (key === 'clerk_id_token_encrypted') return false;
        return undefined;
      });
      mockSafeStorage.isEncryptionAvailable.mockReturnValue(false);

      expect(isTokenExpired()).toBe(false);
    });

    it('should return true when no token exists', () => {
      mockStore.get.mockReturnValue(undefined);
      expect(isTokenExpired()).toBe(true);
    });
  });
});
